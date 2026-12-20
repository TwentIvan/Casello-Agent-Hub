import { and, eq, gt, isNull, lt, or, sql } from "drizzle-orm";
import { cyclePausedForTeam } from "../evolution/cycle-team";
import { EVOLUTION_MESSAGES } from "../evolution/messages";
import { appsTable, db, pendingActionsTable, teamCodeTasksTable, teamInstancesTable, teamWorksTable, type PendingActionRow, type TeamCodeTaskRow } from "@workspace/db";
import { githubConfig } from "../github/config";
import { userHasInstallation } from "../github/installations";
import { logger } from "../logger";
import { decryptSecret } from "../secrets";
import { enqueueMergeItem } from "../actions/queue";
import { internalTool } from "../teams/role-tools";
import { enqueueTurnReason, notifyTurnQueued } from "../teams/turn-queue";
import type { CatalogTool, ToolResult } from "../tools/types";
import { ciState } from "./ci-state";
import { requestArchitectureRefresh } from "../architecture/scheduler";
import { requestReanalysisCheck } from "../reanalysis/service";
import { containsCommit, getBranchHead, getPullDetail, listPullFiles, markReadyForReview, mergeCommit, readCi, readFileAt, squashMerge, type PullDetail, type PullFile, type RepoRef } from "./github-git";
import { classifyMigration, isPostMigration, MIGRATION_NAME_RE } from "../migrations/classify";
import { codeBranch, codeErrorMessage, isTransientGithubError } from "./session";
import { protectedPath } from "./protected-paths";
import { WORK_MESSAGES } from "../teams/works";

/**
 * Merge delle PR delle squadre (spec 2026-11-14 e 2026-11-16): strumento `unisci_pr` dei ruoli con `code: merge` e voce
 * `merge` di «Da confermare» per le PR con script `-post` (le migrazioni additive le applica il deploy). Tutti i controlli stanno qui, lato server: PR della squadra
 * aperta verso il base registrato, testa uguale all'ultimo controllo, CI verde letta dal vivo, nessun workflow, limite
 * orario per squadra. Messaggi fissi, mai testo di GitHub né token nei log.
 */

/** Merge fatti da Botcave al più in un'ora, per squadra. */
export const MAX_MERGES_PER_HOUR = 6;
const HOUR_MS = 3_600_000;
/** Una prenotazione rimasta (processo caduto prima del merge) si può riprendere dopo questo tempo. */
const RESERVATION_STALE_MS = 10 * 60_000;
/** File di migrazione elencati nella voce in coda. */
const MAX_LISTED_FILES = 50;
/** Byte UTF-8 complessivi degli script `-post` copiati nella voce in coda. */
export const MAX_POST_SQL_BYTES = 100_000;

export const MERGE_MESSAGES = {
  badArgs: "argomenti non validi: indica compito (id del PLAN) oppure numero (della PR)",
  noPull: (what: string) => `nessuna PR aperta della squadra per ${what}`,
  notTeamBranch: "la PR non è sul branch del compito della squadra: Botcave non la unisce",
  baseChanged: "la PR non punta più al branch base del compito: Botcave non la unisce",
  teamNotActive: "la squadra non è attiva",
  access: "accesso al repository non disponibile",
  alreadyMerged: "la PR è già stata unita o chiusa",
  headMoved: "la PR è cambiata dall'ultimo controllo: aspetta l'esito della CI",
  ciPending: "CI ancora in corso: aspetta l'esito prima di unire",
  ciFailure: "CI non superata: correggi prima di unire",
  ciNone: "nessuna CI sulla PR: senza CI verde Botcave non unisce",
  workflows: "la PR modifica i workflow della CI: Botcave non la unisce, la unisce l'utente su GitHub",
  agentConfig: "la PR modifica la configurazione di Claude Code (.claude/, .mcp.json): Botcave non la unisce, la unisce l'utente su GitHub",
  migrationMachinery: "la PR modifica il meccanismo delle migrazioni: Botcave non la unisce, la unisce l'utente su GitHub",
  tooManyFiles: "la PR tocca troppi file per un merge automatico: la unisce l'utente su GitHub",
  tooManyMerges: `limite di merge raggiunto (al massimo ${MAX_MERGES_PER_HOUR} all'ora per squadra): riprova più tardi`,
  inProgress: "merge già in corso per questa PR",
  migrationModified: "la PR modifica una migrazione esistente: scrivi una migrazione nuova",
  migrationName: "nome della migrazione non valido: usa YYYY-MM-DD-slug.sql",
  migrationDestructive: (name: string) =>
    `la migrazione ${name} contiene istruzioni distruttive: dividila in una parte additiva e uno script -post`,
  schemaWithoutMigration: "lo schema cambia senza migrazione: aggiungi uno script in docs/migrations/",
  postTooLong: "script -post troppo lunghi per la voce: dividili",
  queued: (n: number, pr: number) =>
    `la PR #${pr} contiene uno script -post: è in «Da confermare» (voce n. ${n}). Dopo il merge l'utente lo applica su Neon: segnalaglielo con segnala`,
  alreadyQueued: (n: number, pr: number) => `la PR #${pr} è già in «Da confermare» (voce n. ${n}): aspetta la decisione dell'utente`,
  merged: (pr: number, base: string) => `PR #${pr} unita con squash in ${base}: l'esito arriva al capo con la sorveglianza (pr_closed)`,
  internal: "errore interno nel merge della PR",
  /** Esito della voce in coda. */
  done: (pr: number) => `PR #${pr} unita: dopo il deploy applica lo script -post`,
  itemChanged: "la PR è cambiata dopo la richiesta: chiedi un nuovo merge",
  summary: (pr: number, task: string) => `Unisci la PR #${pr} (compito ${task}): dopo il deploy applica su Neon lo script -post`,
} as const;

/** Oltre ai percorsi protetti (`protectedPath`: workflow e configurazione di Claude Code), migrazioni e schema del DB. */
/** Meccanismo che applica le migrazioni al deploy: come i workflow, lo unisce solo l'utente. */
const MACHINERY_PREFIX = "artifacts/api-server/src/lib/migrations/";
const MACHINERY_FILE = "docker/api.Dockerfile";
const MIGRATIONS_DIR = "docs/migrations/";
const SCHEMA_PREFIX = "lib/db/src/schema/";
const SCHEMA_FILE = "docs/schema-casello.sql";

const isMigration = (path: string) => path.startsWith(MIGRATIONS_DIR) && path.endsWith(".sql");
const isSchema = (path: string) => path === SCHEMA_FILE || path.startsWith(SCHEMA_PREFIX);
/** Percorsi di un file della PR: il nome e, per un rinominato, quello precedente. */
const pathsOf = (f: PullFile) => (f.previousFilename === null ? [f.filename] : [f.filename, f.previousFilename]);

/** Migrazioni nuove della PR, di cui serve il contenuto per classificarla. */
export function migrationsToRead(files: PullFile[]): string[] {
  return [...new Set(files.filter((f) => f.status === "added" && isMigration(f.filename)).map((f) => f.filename))];
}

export type PullClass =
  | { kind: "refuse"; message: string }
  | { kind: "queue"; postScripts: { path: string; sql: string }[]; files: string[] }
  | { kind: "merge" };

/**
 * Classifica i file della PR (puro; `contents` = contenuto delle migrazioni nuove, vedi `migrationsToRead`). Ordine dei
 * rifiuti: workflow, meccanismo delle migrazioni, migrazione esistente toccata, nome, istruzioni distruttive, schema senza migrazione. Una PR con script
 * `-post` va all'utente, ogni altra (anche con migrazioni additive) si unisce: le migrazioni additive le applica il deploy.
 */
export function classifyPull(files: PullFile[], contents: Record<string, string>): PullClass {
  const all = files.flatMap(pathsOf);
  const kinds = new Set(all.map(protectedPath));
  if (kinds.has("workflows")) return { kind: "refuse", message: MERGE_MESSAGES.workflows };
  if (kinds.has("agentConfig")) return { kind: "refuse", message: MERGE_MESSAGES.agentConfig };
  if (all.some((p) => p === MACHINERY_FILE || p.startsWith(MACHINERY_PREFIX))) return { kind: "refuse", message: MERGE_MESSAGES.migrationMachinery };
  if (files.some((f) => f.status !== "added" && pathsOf(f).some(isMigration))) return { kind: "refuse", message: MERGE_MESSAGES.migrationModified };
  const added = migrationsToRead(files);
  if (added.some((p) => !MIGRATION_NAME_RE.test(p.slice(MIGRATIONS_DIR.length)))) return { kind: "refuse", message: MERGE_MESSAGES.migrationName };
  for (const path of added) {
    const name = path.slice(MIGRATIONS_DIR.length);
    if (isPostMigration(name)) continue;
    const sql = contents[path];
    if (sql === undefined) return { kind: "refuse", message: MERGE_MESSAGES.internal };
    if (classifyMigration(name, sql).destructive) return { kind: "refuse", message: MERGE_MESSAGES.migrationDestructive(name) };
  }
  if (added.length === 0 && all.some(isSchema)) return { kind: "refuse", message: MERGE_MESSAGES.schemaWithoutMigration };
  const posts = added.filter((p) => isPostMigration(p.slice(MIGRATIONS_DIR.length)));
  if (posts.length === 0) return { kind: "merge" };
  const postScripts: { path: string; sql: string }[] = [];
  for (const path of posts) {
    const sql = contents[path];
    if (sql === undefined) return { kind: "refuse", message: MERGE_MESSAGES.internal };
    postScripts.push({ path, sql });
  }
  if (postScripts.reduce((n, s) => n + Buffer.byteLength(s.sql, "utf8"), 0) > MAX_POST_SQL_BYTES) return { kind: "refuse", message: MERGE_MESSAGES.postTooLong };
  return { kind: "queue", postScripts, files: [...new Set(all.filter((p) => isMigration(p) || isSchema(p)))] };
}

export type MergeTarget = { compito: string } | { numero: number };

export function parseMergeArgs(args: Record<string, unknown>): MergeTarget | null {
  const keys = Object.keys(args ?? {});
  if (keys.some((k) => k !== "compito" && k !== "numero")) return null;
  const compito = args["compito"];
  const numero = args["numero"];
  if (compito !== undefined && numero !== undefined) return null;
  if (typeof compito === "string" && /^[A-Za-z0-9_-]{1,40}$/.test(compito)) return { compito };
  if (Number.isSafeInteger(numero) && (numero as number) > 0) return { numero: numero as number };
  return null;
}

export const MERGE_TOOL: CatalogTool = internalTool(
  "unisci_pr",
  "Unisce con squash la PR di un compito della squadra nel branch base, solo con la CI verde sull'ultima testa controllata; i workflow della CI non si uniscono mai. Le migrazioni additive le applica il deploy: una PR con migrazioni additive si unisce come le altre. Lo schema del DB cambia solo con uno script nuovo docs/migrations/YYYY-MM-DD-slug.sql idempotente; le parti distruttive vanno in uno script -post, e una PR con un -post va in «Da confermare»: l'utente lo applica su Neon dopo il deploy.",
  {
    type: "object",
    properties: {
      compito: { type: "string", description: "Id del compito del PLAN (es. t3)" },
      numero: { type: "integer", minimum: 1, description: "Numero della PR (in alternativa a compito)" },
    },
    additionalProperties: false,
  },
);

class MergeRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MergeRefused";
  }
}

interface Context {
  instance: { id: number; name: string; status: string; activatedBy: number | null; refAppId: number };
  row: TeamCodeTaskRow;
  repo: RepoRef;
}

async function loadContext(instanceId: number, find: (t: typeof teamCodeTasksTable) => ReturnType<typeof eq>, what: string): Promise<Context> {
  const [instance] = await db
    .select({ id: teamInstancesTable.id, name: teamInstancesTable.name, status: teamInstancesTable.status, activatedBy: teamInstancesTable.activatedBy, refAppId: teamInstancesTable.refAppId })
    .from(teamInstancesTable)
    .where(eq(teamInstancesTable.id, instanceId))
    .limit(1);
  if (!instance || instance.status !== "active") throw new MergeRefused(MERGE_MESSAGES.teamNotActive);
  const [row] = await db
    .select()
    .from(teamCodeTasksTable)
    .where(and(eq(teamCodeTasksTable.instanceId, instanceId), find(teamCodeTasksTable)))
    .limit(1);
  if (!row || row.prNumber === null) throw new MergeRefused(MERGE_MESSAGES.noPull(what));
  if (row.prState !== "open") throw new MergeRefused(MERGE_MESSAGES.alreadyMerged);
  // Il branch si ricalcola: una riga con un branch diverso non è un compito di questa squadra
  if (row.branch !== codeBranch(instanceId, row.planTaskId)) throw new MergeRefused(MERGE_MESSAGES.notTeamBranch);
  const [app] = await db.select().from(appsTable).where(eq(appsTable.id, instance.refAppId)).limit(1);
  const cfg = githubConfig();
  if (!app || !cfg || app.sourceType !== "github" || !app.sourceRepo || app.sourceInstallationId === null || app.sourceRepo !== row.repo) {
    throw new MergeRefused(MERGE_MESSAGES.access);
  }
  if (instance.activatedBy === null || !(await userHasInstallation(instance.activatedBy, app.sourceInstallationId))) {
    throw new MergeRefused(MERGE_MESSAGES.access);
  }
  return { instance, row, repo: { cfg, installationId: app.sourceInstallationId, repo: app.sourceRepo } };
}

/**
 * File della PR e contenuto delle migrazioni nuove alla testa controllata, poi la classificazione. File troppi →
 * rifiuto; una migrazione nuova che non si legge → errore interno.
 */
export async function classifyLivePull(repo: RepoRef, pull: PullDetail): Promise<PullClass> {
  const files = await listPullFiles(repo, pull.number);
  if (files === null) return { kind: "refuse", message: MERGE_MESSAGES.tooManyFiles };
  const contents: Record<string, string> = {};
  for (const path of migrationsToRead(files)) {
    const text = await readFileAt(repo, path, pull.headSha);
    if (text === null) throw new MergeRefused(MERGE_MESSAGES.internal);
    contents[path] = text;
  }
  return classifyPull(files, contents);
}

/** PR e CI dal vivo: PR aperta sul branch e verso il base del compito, testa attesa, CI verde. */
async function checkPull(ctx: Context, expectedHead: string | null): Promise<PullDetail> {
  const { row, repo } = ctx;
  const pull = await getPullDetail(repo, row.prNumber!);
  if (pull.state !== "open") throw new MergeRefused(MERGE_MESSAGES.alreadyMerged);
  if (pull.headRef !== row.branch) throw new MergeRefused(MERGE_MESSAGES.notTeamBranch);
  if (pull.baseRef !== row.baseBranch) throw new MergeRefused(MERGE_MESSAGES.baseChanged);
  if (pull.headSha !== (expectedHead ?? row.headSha)) throw new MergeRefused(expectedHead ? MERGE_MESSAGES.itemChanged : MERGE_MESSAGES.headMoved);
  const since = row.lastCommitAt ? Date.now() - row.lastCommitAt.getTime() : Number.POSITIVE_INFINITY;
  const state = ciState(await readCi(repo, pull.headSha), since);
  if (state === "pending") throw new MergeRefused(MERGE_MESSAGES.ciPending);
  if (state === "failure") throw new MergeRefused(MERGE_MESSAGES.ciFailure);
  if (state === "none") throw new MergeRefused(MERGE_MESSAGES.ciNone);
  return pull;
}

/**
 * Prenota il merge sulla riga (una PR non si unisce due volte in parallelo) e, per lo strumento, controlla il limite
 * orario della squadra, con la riga della squadra bloccata.
 */
async function reserve(ctx: Context, withLimit: boolean): Promise<void> {
  const t = teamCodeTasksTable;
  await db.transaction(async (tx) => {
    await tx.execute(sql`select id from team_instances where id = ${ctx.instance.id} for update`);
    if (withLimit) {
      const [{ n } = { n: 0 }] = await tx
        .select({ n: sql<number>`count(*)::int` })
        .from(t)
        .where(and(eq(t.instanceId, ctx.instance.id), gt(t.botcaveMergedAt, new Date(Date.now() - HOUR_MS))));
      if (n >= MAX_MERGES_PER_HOUR) throw new MergeRefused(MERGE_MESSAGES.tooManyMerges);
    }
    const [won] = await tx
      .update(t)
      .set({ botcaveMergedAt: new Date() })
      .where(and(eq(t.id, ctx.row.id), or(isNull(t.botcaveMergedAt), lt(t.botcaveMergedAt, new Date(Date.now() - RESERVATION_STALE_MS)))))
      .returning({ id: t.id });
    if (!won) throw new MergeRefused(MERGE_MESSAGES.inProgress);
  });
}

async function release(rowId: number): Promise<void> {
  await db.update(teamCodeTasksTable).set({ botcaveMergedAt: null }).where(eq(teamCodeTasksTable.id, rowId));
}

/**
 * Esce dalla bozza e unisce sulla testa controllata, con squash o (`method: "merge"`) con un commit di merge che conserva
 * la storia della PR; un errore toglie la prenotazione.
 */
async function doMerge(ctx: Context, pull: PullDetail, method: "squash" | "merge" = "squash"): Promise<string> {
  try {
    if (pull.draft) await markReadyForReview(ctx.repo, pull.nodeId);
    const title = `${pull.title || `Compito ${ctx.row.planTaskId}`} (#${pull.number})`.slice(0, 250);
    const input = { sha: pull.headSha, title };
    const merged = method === "merge" ? await mergeCommit(ctx.repo, pull.number, input) : await squashMerge(ctx.repo, pull.number, input);
    logger.info(
      { instanceId: ctx.instance.id, planTaskId: ctx.row.planTaskId, pr: pull.number, head: pull.headSha.slice(0, 7), sha: merged.sha.slice(0, 7), method },
      "PR della squadra unita da Botcave",
    );
    // Il codice dell'App è cambiato: la sintesi dell'architettura si aggiorna (in background, mai a scapito del merge)
    void requestArchitectureRefresh(ctx.instance.refAppId, { bypassOff: false, clearBackoff: false }).catch((e: unknown) =>
      logger.error({ appId: ctx.instance.refAppId, errName: e instanceof Error ? e.name : "Error" }, "Aggiornamento della sintesi dell'architettura non richiesto"),
    );
    // Rianalisi automatica: il catalogo dei tool si riallinea al codice unito (solo con `auto_reanalysis`)
    requestReanalysisCheck(ctx.instance.refAppId);
    return merged.sha;
  } catch (err) {
    await release(ctx.row.id).catch((e: unknown) =>
      logger.error({ taskCodeId: ctx.row.id, errName: e instanceof Error ? e.name : "Error" }, "Prenotazione del merge non tolta"),
    );
    throw err;
  }
}

function refusal(err: unknown): string | null {
  if (err instanceof MergeRefused) return err.message;
  return codeErrorMessage(err);
}

/** Motivi che per il merge sul lavoro non sono rifiuti: la sorveglianza li ritrova da sé al giro dopo. */
const STATE_CHANGED: ReadonlySet<string> = new Set([MERGE_MESSAGES.alreadyMerged, MERGE_MESSAGES.inProgress, MERGE_MESSAGES.teamNotActive]);

/** Voce `merge` già aperta per la stessa PR (una sola alla volta). */
async function openMergeItem(userId: number, instanceId: number, taskCodeId: number): Promise<number | null> {
  const [row] = await db
    .select({ number: pendingActionsTable.number })
    .from(pendingActionsTable)
    .where(
      and(
        eq(pendingActionsTable.userId, userId),
        eq(pendingActionsTable.kind, "merge"),
        eq(pendingActionsTable.teamInstanceId, instanceId),
        eq(pendingActionsTable.status, "pending"),
        sql`(${pendingActionsTable.argsPublic} ->> 'taskCodeId')::int = ${taskCodeId}`,
      ),
    )
    .limit(1);
  return row?.number ?? null;
}

/** Strumento `unisci_pr` (ruoli con `code: merge`, capo compreso): `{ok:false}` con messaggi fissi, mai eccezioni. */
export async function mergeTeamPull(instanceId: number, args: Record<string, unknown>): Promise<ToolResult> {
  const target = parseMergeArgs(args);
  if (!target) return { ok: false, content: MERGE_MESSAGES.badArgs };
  // Squadra di un ciclo di evoluzione fermato: niente merge finché il ciclo non riprende
  if (await cyclePausedForTeam(instanceId)) return { ok: false, content: EVOLUTION_MESSAGES.cyclePaused };
  try {
    const ctx =
      "compito" in target
        ? await loadContext(instanceId, (t) => eq(t.planTaskId, target.compito), `il compito ${target.compito}`)
        : await loadContext(instanceId, (t) => eq(t.prNumber, target.numero), `la PR #${target.numero}`);
    // Le PR dei compiti di un lavoro su branch unico le unisce la sorveglianza con la CI verde
    if (ctx.row.workId !== null) return { ok: false, content: WORK_MESSAGES.workPull };
    const pull = await checkPull(ctx, null);
    const verdict = await classifyLivePull(ctx.repo, pull);
    if (verdict.kind === "refuse") return { ok: false, content: verdict.message };
    if (verdict.kind === "queue") {
      const userId = ctx.instance.activatedBy!;
      const existing = await openMergeItem(userId, instanceId, ctx.row.id);
      if (existing !== null) return { ok: false, content: MERGE_MESSAGES.alreadyQueued(existing, pull.number) };
      const queued = await enqueueMergeItem({
        userId,
        instanceId,
        recipient: ctx.repo.repo,
        summary: MERGE_MESSAGES.summary(pull.number, ctx.row.planTaskId),
        detail: {
          taskCodeId: ctx.row.id,
          planTaskId: ctx.row.planTaskId,
          repo: ctx.repo.repo,
          prNumber: pull.number,
          prUrl: pull.url,
          headSha: pull.headSha,
          baseBranch: ctx.row.baseBranch,
          files: verdict.files.slice(0, MAX_LISTED_FILES),
          moreFiles: Math.max(0, verdict.files.length - MAX_LISTED_FILES),
          postScripts: verdict.postScripts,
        },
      });
      if (!queued.ok) return { ok: false, content: queued.message };
      logger.info(
        { instanceId, planTaskId: ctx.row.planTaskId, pr: pull.number, files: verdict.files.length, postScripts: verdict.postScripts.length },
        "Merge con script -post messo in coda",
      );
      return { ok: false, content: MERGE_MESSAGES.queued(queued.number, pull.number) };
    }
    await reserve(ctx, true);
    await doMerge(ctx, pull);
    return { ok: true, content: MERGE_MESSAGES.merged(pull.number, ctx.row.baseBranch) };
  } catch (err) {
    const msg = refusal(err);
    if (msg !== null) return { ok: false, content: msg };
    logger.error({ instanceId, errName: err instanceof Error ? err.name : "Error" }, "Merge della PR non riuscito");
    return { ok: false, content: MERGE_MESSAGES.internal };
  }
}

export type MergeDecision = { ok: true; action: PendingActionRow } | { ok: false; status: 404 | 409 | 500; message: string };

async function finishItem(id: number, set: { status: "done" | "failed"; result?: string; errorMessage?: string }): Promise<PendingActionRow | undefined> {
  const [row] = await db.update(pendingActionsTable).set({ ...set, finishedAt: new Date() }).where(eq(pendingActionsTable.id, id)).returning();
  return row;
}

/**
 * Approvazione di una voce `merge`: stessi controlli dello strumento con la testa uguale a quella della voce e la PR ancora
 * con lo script `-post` (lo applica l'utente dopo il deploy), niente limite orario (decide l'utente). Esito sulla voce; un fallimento torna al capo.
 */
export async function approveMerge(userId: number, action: PendingActionRow): Promise<MergeDecision> {
  const [claimed] = await db
    .update(pendingActionsTable)
    .set({ status: "executing", decidedBy: userId, decidedAt: new Date() })
    .where(and(eq(pendingActionsTable.id, action.id), eq(pendingActionsTable.status, "pending")))
    .returning();
  if (!claimed) return { ok: false, status: 409, message: "azione già decisa" };
  let detail: { taskCodeId?: unknown; headSha?: unknown };
  try {
    detail = JSON.parse(decryptSecret(action.argsEnc)) as typeof detail;
  } catch {
    detail = {};
  }
  const instanceId = action.teamInstanceId;
  const taskCodeId = typeof detail.taskCodeId === "number" ? detail.taskCodeId : null;
  const headSha = typeof detail.headSha === "string" ? detail.headSha : null;
  let failure: string;
  let prNumber: number | null = null;
  try {
    if (instanceId === null || taskCodeId === null || headSha === null) throw new MergeRefused(MERGE_MESSAGES.itemChanged);
    const ctx = await loadContext(instanceId, (t) => eq(t.id, taskCodeId), "questa voce");
    prNumber = ctx.row.prNumber;
    const pull = await checkPull(ctx, headSha);
    // Stessa testa, quindi stessi file: la voce resta valida se la PR va ancora all'utente o se oggi si unirebbe da sola
    // (voci accodate con la regola precedente per PR con sole migrazioni additive: l'utente ha già approvato)
    const verdict = await classifyLivePull(ctx.repo, pull);
    if (verdict.kind !== "queue" && verdict.kind !== "merge") throw new MergeRefused(MERGE_MESSAGES.itemChanged);
    await reserve(ctx, false);
    await doMerge(ctx, pull);
    const row = await finishItem(action.id, { status: "done", result: MERGE_MESSAGES.done(pull.number) });
    return row ? { ok: true, action: row } : { ok: false, status: 404, message: "azione non trovata" };
  } catch (err) {
    const msg = refusal(err);
    if (msg === null) logger.error({ actionId: action.id, errName: err instanceof Error ? err.name : "Error" }, "Merge della voce in coda non riuscito");
    failure = msg ?? MERGE_MESSAGES.internal;
  }
  const row = await finishItem(action.id, { status: "failed", errorMessage: failure }).catch(() => undefined);
  if (instanceId !== null && taskCodeId !== null) {
    try {
      await enqueueTurnReason(instanceId, { type: "merge_failed", taskCodeId, message: failure });
      notifyTurnQueued(instanceId);
    } catch (err) {
      logger.error({ instanceId, pr: prNumber, errName: err instanceof Error ? err.name : "Error" }, "Motivo del merge non riuscito non accodato");
    }
  }
  return row ? { ok: true, action: row } : { ok: false, status: 500, message: "errore interno: esito dell'azione non registrato" };
}

/** Rifiuto di una voce `merge`: il capo lo sa al turno dopo (motivo `decision`). */
export async function notifyMergeRejected(action: PendingActionRow): Promise<void> {
  if (action.kind !== "merge" || action.teamInstanceId === null) return;
  await enqueueTurnReason(action.teamInstanceId, { type: "decision", number: action.number, outcome: "rejected", note: action.decisionNote });
  notifyTurnQueued(action.teamInstanceId);
}

/**
 * Vero se la PR porta nel lavoro la testa del branch base che il lavoro non ha ancora (il compito ha unito il base nel suo
 * branch): va unita con un commit di merge, altrimenti lo squash farebbe perdere la storia del base e «Porta in produzione»
 * ritroverebbe gli stessi conflitti. Testa del base non leggibile → falso (squash, come prima).
 */
async function bringsBase(repo: RepoRef, baseBranch: string, workBranch: string, prHead: string): Promise<boolean> {
  const baseHead = await getBranchHead(repo, baseBranch);
  const workHead = await getBranchHead(repo, workBranch);
  if (baseHead === null || workHead === null) return false;
  // Confronti fra sha: i nomi dei branch con «/» nell'indirizzo del confronto non servono
  if (await containsCommit(repo, baseHead, workHead)) return false;
  return containsCommit(repo, baseHead, prHead);
}

/**
 * Merge automatico di una PR di un compito sul branch del suo lavoro (spec §15.2), chiamato dalla sorveglianza con la CI
 * verde: stessi controlli di `unisci_pr` (squadra attiva, installazione, branch, base = branch del lavoro, testa invariata,
 * CI letta dal vivo, workflow e meccanismo delle migrazioni rifiutati, migrazioni classificate) ma senza limite orario né
 * ruolo `code: merge`; gli script `-post` si uniscono e restano elencati nel lavoro per «Porta in produzione». Squash, oppure merge vero se la
 * PR porta la testa del branch base che il lavoro non ha ancora (`bringsBase`).
 * Risponde `merged`, `{refused}` con il messaggio fisso (il chiamante blocca il compito) o `skipped`: stato cambiato, oppure
 * errore temporaneo di GitHub (rete, timeout, 5xx, limite di richieste), che non è un rifiuto e si ritenta al giro dopo.
 */
export async function mergeIntoWork(code: TeamCodeTaskRow): Promise<"merged" | "skipped" | { refused: string }> {
  if (code.workId === null) return "skipped";
  // Ciclo di evoluzione fermato: il merge sul branch del lavoro aspetta «Riprendi» (la sorveglianza riprova a ogni giro)
  if (await cyclePausedForTeam(code.instanceId)) return "skipped";
  try {
    const ctx = await loadContext(code.instanceId, (t) => eq(t.id, code.id), `il compito ${code.planTaskId}`);
    const [work] = await db.select().from(teamWorksTable).where(eq(teamWorksTable.id, code.workId)).limit(1);
    if (!work || work.status !== "open" || work.branch !== ctx.row.baseBranch) return "skipped";
    const pull = await checkPull(ctx, null);
    const verdict = await classifyLivePull(ctx.repo, pull);
    if (verdict.kind === "refuse") return { refused: verdict.message };
    const method = (await bringsBase(ctx.repo, work.baseBranch, work.branch, pull.headSha)) ? "merge" : "squash";
    await reserve(ctx, false);
    const mergedSha = await doMerge(ctx, pull, method);
    const posts = verdict.kind === "queue" ? verdict.postScripts.map((p) => p.path) : [];
    await db
      .update(teamWorksTable)
      .set({
        headSha: mergedSha,
        ...(posts.length > 0 ? { postScripts: sql`${teamWorksTable.postScripts} || ${JSON.stringify(posts)}::jsonb` } : {}),
        updatedAt: new Date(),
      })
      .where(eq(teamWorksTable.id, work.id));
    return "merged";
  } catch (err) {
    if (isTransientGithubError(err)) {
      logger.warn({ taskCodeId: code.id, errName: err instanceof Error ? err.name : "Error" }, "Merge sul branch del lavoro rimandato: GitHub non disponibile");
      return "skipped";
    }
    // Stato cambiato nel frattempo (PR già unita o chiusa, merge prenotato da un altro giro, squadra non più attiva): non è un rifiuto
    if (err instanceof MergeRefused && STATE_CHANGED.has(err.message)) return "skipped";
    const msg = refusal(err);
    if (msg !== null) return { refused: msg };
    logger.error({ taskCodeId: code.id, errName: err instanceof Error ? err.name : "Error" }, "Merge sul branch del lavoro non riuscito");
    return "skipped";
  }
}
