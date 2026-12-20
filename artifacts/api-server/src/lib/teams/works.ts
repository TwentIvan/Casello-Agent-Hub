// Lavoro su branch unico delle squadre con codice (spec 2026-11-16-botcave-evoluzione-automatica §15.2): il primo compito con
// codice apre il lavoro e il suo branch dalla testa del base dell'App; i compiti con codice partono dal branch del lavoro e
// vanno in fila (uno alla volta, il successivo dopo il merge della PR del precedente). Log: id, numeri e sha a 7.

import { and, eq, gte, inArray, isNull, sql } from "drizzle-orm";
import {
  db,
  appsTable,
  pendingActionsTable,
  teamInstancesTable,
  teamCodeTasksTable,
  teamTasksTable,
  teamTurnsTable,
  teamWorksTable,
  type TeamInstanceRow,
  type TeamWork,
} from "@workspace/db";
import { logger } from "../logger";
import { githubConfig } from "../github/config";
import { createBranch, forceUpdateRef, getBranchHead, getDefaultBranch, type RepoRef } from "../code-writer/github-git";
import { hasMissingPull } from "../code-writer/missing-pulls";
import { enqueueReleaseItem } from "../actions/queue";
import { emitEvent } from "./events";
import { getApprovedPlan, getPlan } from "./plan";
import { checkStagingBranch } from "./staging";
import { isUniqueViolation } from "../pg-errors";
import { codeWrites } from "./manifest";
import { userHasInstallation } from "../github/installations";
import { notifyWorkChanged } from "./work-hooks";

export const WORK_MESSAGES = {
  queueBusy: "un compito con codice è già in corso nel lavoro: aspetta che la sua PR sia unita",
  noCi: "nessuna CI sul branch: aggiungi un workflow che giri sui branch botcave/**",
  alreadyClosed: "lavoro già chiuso: aspetta la decisione su Porta in produzione",
  nothingMerged: "nessun compito unito nel lavoro",
  workPull: "le PR del lavoro le unisce Botcave quando la CI è verde",
  noStaging: "nessuna versione di prova configurata per l'App",
  noAccess: "accesso al repository non disponibile",
  workNotOpen: "il lavoro è in attesa di Porta in produzione: aspetta la decisione dell'utente prima di assegnare compiti con codice",
  stagingFailed: "versione di prova non aggiornata: GitHub ha rifiutato la scrittura del branch di prova",
  closeBusy: "un compito con codice è ancora in corso: aspetta il suo esito prima di chiudere il lavoro",
  closePullPending: "una PR del lavoro ha la CI in corso o verde e Botcave la sta per unire: aspetta il merge prima di chiudere il lavoro",
  closePullMissing: "la PR di un compito finito non è ancora stata aperta e Botcave sta riprovando: aspetta prima di chiudere il lavoro",
  // Risposte di `chiudi_lavoro`
  closedQueued: "lavoro chiuso: versione di prova aggiornata e voce Porta in produzione in «Da confermare»",
  closedAbandoned: "lavoro chiuso senza compiti uniti: nessuna voce Porta in produzione",
  /** Lavoro chiuso ma voce non ancora accodata: il capo sa perché e che Botcave riprova da solo. */
  releasePending: (reason: string) =>
    `lavoro chiuso, ma la voce Porta in produzione non è ancora in «Da confermare»: ${reason}. Botcave riprova da solo ogni minuto e avvisa l'utente nel bollettino se non riesce: non richiamare chiudi_lavoro`,
  /** Bollettino dopo 5 minuti di tentativi falliti (una volta sola per blocco). */
  releaseBlocked: (n: number, reason: string) => `Lavoro ${n}: la voce «Porta in produzione» non è ancora in «Da confermare»: ${reason}`,
  // Motivi fissi di una voce non accodata
  releaseQueueFull: "la coda «Da confermare» è piena: decidi qualche voce in attesa",
  releaseGithub: "GitHub non risponde o nega l'accesso al repository",
} as const;

/** Tentativi falliti di accodare «Porta in produzione»: dopo questo tempo un evento `bloccato` nel bollettino, una volta sola. */
export const RELEASE_BLOCKED_NOTIFY_MS = 5 * 60_000;

/** Stati di un lavoro non ancora chiuso (indice unico parziale `team_works_one_open`). */
export const OPEN_WORK_STATUSES = ["open", "awaiting_release", "releasing"] as const;

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Executor = typeof db | Tx;

export class WorkError extends Error {}

export function workBranch(instanceId: number, n: number): string {
  return `botcave/lavoro-${instanceId}-${n}`;
}

/** Il ruolo scrive codice (`code: write|merge`): i suoi compiti partono dal branch del lavoro e vanno in fila. */
export function roleWritesCode(instance: TeamInstanceRow, roleKey: string): boolean {
  const role = instance.roles.find((r) => r.key === roleKey);
  return role !== undefined && codeWrites(role.code ?? "none");
}

/** Lavoro non chiuso della squadra, se c'è. */
export async function getOpenWork(instanceId: number, executor: Executor = db): Promise<TeamWork | null> {
  const [row] = await executor
    .select()
    .from(teamWorksTable)
    .where(and(eq(teamWorksTable.instanceId, instanceId), inArray(teamWorksTable.status, [...OPEN_WORK_STATUSES])))
    .limit(1);
  return row ?? null;
}

/** Repository dell'App di riferimento tramite l'App GitHub, con il branch base salvato (null = predefinito). */
export async function workRepo(instance: TeamInstanceRow): Promise<{ ref: RepoRef; sourceBranch: string | null; stagingBranch: string | null; stagingUrl: string | null } | null> {
  const [app] = await db.select().from(appsTable).where(eq(appsTable.id, instance.refAppId)).limit(1);
  const cfg = githubConfig();
  if (!app || !cfg || app.sourceType !== "github" || !app.sourceRepo || app.sourceInstallationId === null) return null;
  // Ogni scrittura del lavoro (branch, versione di prova) vuole l'installazione di chi ha attivato la squadra
  if (instance.activatedBy === null || !(await userHasInstallation(instance.activatedBy, app.sourceInstallationId))) return null;
  return {
    ref: { cfg, installationId: app.sourceInstallationId, repo: app.sourceRepo },
    sourceBranch: app.sourceBranch,
    stagingBranch: app.stagingBranch,
    stagingUrl: app.stagingUrl,
  };
}

/**
 * Lavoro non chiuso della squadra o, se manca, uno nuovo: branch `botcave/lavoro-<squadra>-<n>` creato (mai forzato) dalla
 * testa del base dell'App, poi la riga con il numero successivo. Due aperture concorrenti: l'indice unico parziale ne lascia
 * passare una, l'altra rilegge e riusa. Senza repository dell'App tramite installazione → `WorkError` con il messaggio fisso.
 */
export async function ensureWorkForCodeTask(instance: TeamInstanceRow): Promise<TeamWork> {
  const existing = await getOpenWork(instance.id);
  if (existing) return existing;
  const repo = await workRepo(instance);
  if (!repo) throw new WorkError(WORK_MESSAGES.noAccess);
  const baseBranch = repo.sourceBranch ?? (await getDefaultBranch(repo.ref));
  const baseSha = await getBranchHead(repo.ref, baseBranch);
  if (!baseSha) throw new WorkError(WORK_MESSAGES.noAccess);
  const [{ next } = { next: 1 }] = await db
    .select({ next: sql<number>`coalesce(max(${teamWorksTable.number}), 0)::int + 1` })
    .from(teamWorksTable)
    .where(eq(teamWorksTable.instanceId, instance.id));
  const branch = workBranch(instance.id, next);
  await createBranch(repo.ref, branch, baseSha);
  try {
    const [row] = await db
      .insert(teamWorksTable)
      .values({ instanceId: instance.id, number: next, repo: repo.ref.repo, branch, baseBranch, baseSha, headSha: baseSha })
      .returning();
    logger.info({ instanceId: instance.id, work: next, sha: baseSha.slice(0, 7) }, "Lavoro su branch unico aperto");
    return row!;
  } catch (err) {
    if (!isUniqueViolation(err)) throw err;
    const raced = await getOpenWork(instance.id);
    if (raced) return raced;
    throw err;
  }
}

/**
 * Fila dei compiti con codice (da chiamare con la squadra bloccata): il messaggio fisso se c'è già un compito di un ruolo
 * che scrive codice in coda, in corso o in attesa del nodo, oppure una PR del lavoro ancora aperta.
 */
export async function codeQueueBlock(instance: TeamInstanceRow, workId: number, tx: Executor, planTaskId: string | null = null): Promise<string | null> {
  // Il lavoro deve essere ancora aperto (non in prova né in rilascio)
  const [work] = await tx.select({ status: teamWorksTable.status }).from(teamWorksTable).where(eq(teamWorksTable.id, workId)).limit(1);
  if (work && work.status !== "open") return WORK_MESSAGES.workNotOpen;
  const writers = instance.roles.filter((r) => codeWrites(r.code ?? "none")).map((r) => r.key);
  if (writers.length > 0) {
    const [busy] = await tx
      .select({ id: teamTasksTable.id })
      .from(teamTasksTable)
      .where(
        and(
          eq(teamTasksTable.instanceId, instance.id),
          inArray(teamTasksTable.roleKey, writers),
          inArray(teamTasksTable.status, ["queued", "running", "waiting_node"]),
        ),
      )
      .limit(1);
    if (busy) return WORK_MESSAGES.queueBusy;
  }
  const [open] = await tx
    .select({ id: teamCodeTasksTable.id })
    .from(teamCodeTasksTable)
    .where(
      and(
        eq(teamCodeTasksTable.workId, workId),
        eq(teamCodeTasksTable.prState, "open"),
        // La PR del compito che si riassegna non lo blocca: riparte dal suo branch (CI rossa, CI assente, merge rifiutato)
        ...(planTaskId !== null ? [sql`${teamCodeTasksTable.planTaskId} <> ${planTaskId}`] : []),
      ),
    )
    .limit(1);
  return open ? WORK_MESSAGES.queueBusy : null;
}

/**
 * Una PR del lavoro è ancora aperta con la CI in corso o verde: Botcave la unirà nel lavoro, quindi chiuderlo adesso la
 * lascerebbe fuori da «Porta in produzione». Le PR con la CI rossa o senza CI (compito `blocked`) non trattengono il lavoro.
 */
export async function workPullPending(workId: number): Promise<boolean> {
  const [row] = await db
    .select({ id: teamCodeTasksTable.id })
    .from(teamCodeTasksTable)
    .where(and(eq(teamCodeTasksTable.workId, workId), eq(teamCodeTasksTable.prState, "open"), inArray(teamCodeTasksTable.ciState, ["pending", "success"])))
    .limit(1);
  return row !== undefined;
}

/**
 * Riga di `team_code_tasks` di prima del lavoro su branch unico (PR verso il base, `work_id` nullo): il compito continua
 * come prima, sul base registrato, senza lavoro né fila.
 */
async function legacyCodeTask(instanceId: number, planTaskId: string): Promise<{ baseBranch: string } | null> {
  const [row] = await db
    .select({ baseBranch: teamCodeTasksTable.baseBranch })
    .from(teamCodeTasksTable)
    .where(
      and(
        eq(teamCodeTasksTable.instanceId, instanceId),
        eq(teamCodeTasksTable.planTaskId, planTaskId),
        sql`${teamCodeTasksTable.workId} is null`,
        sql`${teamCodeTasksTable.prNumber} is not null`,
      ),
    )
    .limit(1);
  return row ?? null;
}

export async function isLegacyCodeTask(instanceId: number, planTaskId: string): Promise<boolean> {
  return (await legacyCodeTask(instanceId, planTaskId)) !== null;
}

/**
 * Base di un compito con codice: quello registrato per un compito di prima della 3b, altrimenti il branch del lavoro aperto
 * o in attesa di «Porta in produzione» (null = base dell'App). In `awaiting_release` vale ancora il branch del lavoro: un
 * ruolo con il codice in lettura (revisione) deve leggere il lavoro, non il base senza il lavoro. Chi scrive codice non ne
 * risente: `assegna_compito` rifiuta i compiti con codice finché il lavoro non è di nuovo `open` (`workNotOpen`). In
 * `releasing` l'utente ha già deciso e resta il comportamento di prima (base dell'App).
 */
export async function workBaseFor(instanceId: number, planTaskId: string): Promise<string | null> {
  const legacy = await legacyCodeTask(instanceId, planTaskId);
  if (legacy) return legacy.baseBranch;
  const work = await getOpenWork(instanceId);
  return work && (work.status === "open" || work.status === "awaiting_release") ? work.branch : null;
}

/** Un compito di un ruolo che scrive codice è in coda, in corso o in attesa del nodo. */
export async function writerTaskActive(instance: TeamInstanceRow): Promise<boolean> {
  const writers = instance.roles.filter((r) => codeWrites(r.code ?? "none")).map((r) => r.key);
  if (writers.length === 0) return false;
  const [busy] = await db
    .select({ id: teamTasksTable.id })
    .from(teamTasksTable)
    .where(and(eq(teamTasksTable.instanceId, instance.id), inArray(teamTasksTable.roleKey, writers), inArray(teamTasksTable.status, ["queued", "running", "waiting_node"])))
    .limit(1);
  return busy !== undefined;
}

// --- Chiusura del lavoro, versione di prova e voce «Porta in produzione» (§15.3) ----------------------------------------

export type CloseWorkResult = "closed" | "abandoned" | "not_done" | "already" | "none";

/**
 * Esito di `ensureReleaseItem`: `queued` voce accodata ora, `already` voce già legata al lavoro, `not_ready` lavoro non in
 * attesa di «Porta in produzione» (o sparito); gli altri sono tentativi falliti che la sorveglianza ripete: `queue_full`
 * coda «Da confermare» piena, `no_access` repository non più raggiungibile tramite l'installazione di chi ha attivato la
 * squadra (o squadra senza chi l'ha attivata), `github_error` GitHub non ha risposto alle letture.
 */
export type ReleaseItemResult = "queued" | "already" | "not_ready" | "queue_full" | "no_access" | "github_error";

type ReleaseBlock = Extract<ReleaseItemResult, "queue_full" | "no_access" | "github_error">;

const RELEASE_BLOCK_REASONS: Record<ReleaseBlock, string> = {
  queue_full: WORK_MESSAGES.releaseQueueFull,
  no_access: WORK_MESSAGES.noAccess,
  github_error: WORK_MESSAGES.releaseGithub,
};

/** Motivo fisso di una voce «Porta in produzione» non accodata (null se la voce c'è o il lavoro non la aspetta). */
export function releaseBlockReason(result: ReleaseItemResult): string | null {
  return result === "queue_full" || result === "no_access" || result === "github_error" ? RELEASE_BLOCK_REASONS[result] : null;
}

export interface CloseWorkOutcome {
  result: CloseWorkResult;
  /** Esito della voce «Porta in produzione», solo con `result = closed`. */
  release: ReleaseItemResult | null;
}

/** Come `closeWork`, per chi vuole solo l'esito della chiusura (sorveglianza). */
export async function closeWorkIfDone(instanceId: number, opts: { fromLead?: boolean; bulletin?: string } = {}): Promise<CloseWorkResult> {
  return (await closeWork(instanceId, opts)).result;
}

/**
 * Chiude il lavoro aperto della squadra (dalla sorveglianza, quando non resta nulla da decidere, o da `chiudi_lavoro`):
 * nessuna PR unita → `abandoned` con l'evento; altrimenti `awaiting_release` (UPDATE condizionato a `open`, una volta sola)
 * con l'evento `lavoro_finito`, poi versione di prova e voce `release` (`ensureReleaseItem`, il cui esito torna in `release`).
 * Senza `fromLead` chiude solo se il lavoro è riuscito per intero (`workFinished`): in ogni altro caso (un compito non
 * riuscito, una PR chiusa senza merge, nessuna PR unita, revisione mancante) decide il capo con `chiudi_lavoro`.
 */
export async function closeWork(instanceId: number, opts: { fromLead?: boolean; bulletin?: string } = {}): Promise<CloseWorkOutcome> {
  const only = (result: CloseWorkResult): CloseWorkOutcome => ({ result, release: null });
  const work = await getOpenWork(instanceId);
  if (!work) return only("none");
  if (work.status !== "open") return only("already");
  // Una PR da recuperare resterebbe fuori dal rilascio
  if (hasMissingPull(instanceId)) return only("not_done");
  const [instance] = await db.select().from(teamInstancesTable).where(eq(teamInstancesTable.id, instanceId)).limit(1);
  if (!instance) return only("none");
  // Un lavoro rimandato indietro (rifiuto o rilascio non riuscito) lo richiude solo il capo, dopo le correzioni
  if (!opts.fromLead && (work.rejectionNote !== null || !(await workFinished(instance, work)))) return only("not_done");
  const [{ merged } = { merged: 0 }] = await db
    .select({ merged: sql<number>`count(*)::int` })
    .from(teamCodeTasksTable)
    .where(and(eq(teamCodeTasksTable.workId, work.id), eq(teamCodeTasksTable.prState, "merged")));
  const abandon = merged === 0;
  const won = await db.transaction(async (tx) => {
    const [w] = await tx
      .update(teamWorksTable)
      .set(abandon ? { status: "abandoned", finishedAt: new Date(), updatedAt: new Date() } : { status: "awaiting_release", updatedAt: new Date() })
      .where(and(eq(teamWorksTable.id, work.id), eq(teamWorksTable.status, "open")))
      .returning({ id: teamWorksTable.id });
    if (!w) return false;
    if (abandon) await emitEvent({ instanceId, type: "bloccato", bulletin: WORK_MESSAGES.nothingMerged }, tx);
    else await emitEvent({ instanceId, type: "lavoro_finito", bulletin: (opts.bulletin ?? `Lavoro ${work.number}: compiti finiti`).slice(0, 300) }, tx);
    return true;
  });
  if (!won) return only("already");
  logger.info({ instanceId, work: work.number, merged }, abandon ? "Lavoro abbandonato" : "Lavoro chiuso");
  if (abandon) {
    notifyWorkChanged(instanceId);
    return only("abandoned");
  }
  const release = await ensureReleaseItem(work.id);
  notifyWorkChanged(instanceId);
  return { result: "closed", release };
}

/**
 * Chiusura automatica (sorveglianza): solo un lavoro riuscito per intero. Nessun compito di chi scrive codice in corso,
 * nessuna PR del lavoro aperta, e ogni compito con codice del PLAN approvato è `done` con la PR unita: un compito
 * `blocked`, `failed` o `planned`, una PR chiusa senza merge o un compito finito senza PR lasciano la decisione al capo
 * (che può stare riprovando). Vale la riga unita in questo lavoro o in uno precedente della squadra (i compiti dei lavori
 * già rilasciati restano nel PLAN), ma almeno una PR deve essere unita in questo lavoro: senza, non c'è nulla da portare in
 * produzione e l'abbandono lo decide il capo. Con un ruolo in lettura serve anche la revisione (`reviewedAfterLastMerge`),
 * e in ogni caso nessun turno del capo in coda o in corso.
 */
async function workFinished(instance: TeamInstanceRow, work: TeamWork): Promise<boolean> {
  const writers = instance.roles.filter((r) => codeWrites(r.code ?? "none")).map((r) => r.key);
  if (writers.length === 0) return false;
  const [busy] = await db
    .select({ id: teamTasksTable.id })
    .from(teamTasksTable)
    .where(and(eq(teamTasksTable.instanceId, instance.id), inArray(teamTasksTable.roleKey, writers), inArray(teamTasksTable.status, ["queued", "running", "waiting_node"])))
    .limit(1);
  if (busy) return false;
  const [open] = await db
    .select({ id: teamCodeTasksTable.id })
    .from(teamCodeTasksTable)
    .where(and(eq(teamCodeTasksTable.workId, work.id), eq(teamCodeTasksTable.prState, "open")))
    .limit(1);
  if (open) return false;
  const approved = await getApprovedPlan(instance.id);
  if (!approved) return false;
  const current = await getPlan(instance.id);
  const status = new Map(current.tasks.map((t) => [t.id, t.status]));
  const codeTasks = approved.tasks.filter((t) => writers.includes(t.roleKey));
  if (codeTasks.length === 0 || !codeTasks.every((t) => status.get(t.id) === "done")) return false;
  const merged = await db
    .select({ planTaskId: teamCodeTasksTable.planTaskId, workId: teamCodeTasksTable.workId })
    .from(teamCodeTasksTable)
    .where(and(eq(teamCodeTasksTable.instanceId, instance.id), eq(teamCodeTasksTable.prState, "merged")));
  const mergedIn = new Map(merged.map((m) => [m.planTaskId, m.workId]));
  if (!codeTasks.every((t) => mergedIn.has(t.id))) return false;
  if (!codeTasks.some((t) => mergedIn.get(t.id) === work.id)) return false;
  if (!(await reviewedAfterLastMerge(instance, work.id))) return false;
  // Il capo ha ancora qualcosa da leggere (l'esito dell'ultima PR o della revisione, che può chiedere una correzione): la
  // chiusura automatica aspetta la fine del suo turno. Se poi non assegna nulla e non chiude, chiude la sorveglianza.
  const [turn] = await db
    .select({ id: teamTurnsTable.id })
    .from(teamTurnsTable)
    .where(and(eq(teamTurnsTable.instanceId, instance.id), inArray(teamTurnsTable.status, ["queued", "running"])))
    .limit(1);
  return turn === undefined;
}

/**
 * Revisione prima della chiusura automatica: se la squadra ha un ruolo non capo con il codice in lettura, serve un suo
 * compito `done` creato dopo l'ultima PR unita del lavoro (una revisione più vecchia non ha visto tutto il lavoro). Il
 * momento del merge è `updated_at` della riga `merged` più recente del lavoro: lo scrive la sorveglianza quando vede la PR
 * unita, e la riga resta com'è finché il compito non viene rieseguito. Quel valore viene dall'orologio del processo (in
 * UTC), `created_at` del compito dall'orologio del DB (`now()` nel fuso della sessione): il confronto avviene nel DB dopo
 * aver portato il primo nel fuso della sessione (su Neon, in UTC, non cambia nulla). Resta lo scarto di qualche secondo tra
 * i due orologi: una revisione richiede un turno del capo e un compito, quindi minuti. Senza ruoli in lettura non si
 * aspetta nulla.
 */
async function reviewedAfterLastMerge(instance: TeamInstanceRow, workId: number): Promise<boolean> {
  const readers = instance.roles.filter((r) => !r.isLead && (r.code ?? "none") === "read").map((r) => r.key);
  if (readers.length === 0) return true;
  const lastMerge = sql`(select max(${teamCodeTasksTable.updatedAt}) from ${teamCodeTasksTable} where ${teamCodeTasksTable.workId} = ${workId} and ${teamCodeTasksTable.prState} = 'merged')`;
  const [row] = await db
    .select({ id: teamTasksTable.id })
    .from(teamTasksTable)
    .where(
      and(
        eq(teamTasksTable.instanceId, instance.id),
        inArray(teamTasksTable.roleKey, readers),
        eq(teamTasksTable.status, "done"),
        sql`${teamTasksTable.createdAt} >= (${lastMerge} at time zone 'UTC')::timestamp`,
      ),
    )
    .limit(1);
  return row !== undefined;
}

/**
 * Lavoro `awaiting_release` senza voce: sposta il branch di prova dell'App alla testa del lavoro (solo se il nome è ancora
 * valido, ricontrollato qui) con l'evento `lavoro_in_prova`, poi accoda la voce `release` all'utente che ha attivato la
 * squadra. Restituisce l'esito vero (`ReleaseItemResult`). Una voce che non si accoda (coda piena, accesso al repository
 * perso, GitHub che non risponde) lascia il lavoro com'è e la sorveglianza riprova al giro dopo: `release_blocked_since`
 * ricorda da quando, e dopo `RELEASE_BLOCKED_NOTIFY_MS` un evento `bloccato` col motivo fisso avvisa l'utente, una volta
 * sola (`release_blocked_notified`); quando la voce entra in coda i due campi si azzerano. `now` serve ai test.
 */
export async function ensureReleaseItem(workId: number, now: Date = new Date()): Promise<ReleaseItemResult> {
  const [work] = await db.select().from(teamWorksTable).where(eq(teamWorksTable.id, workId)).limit(1);
  if (!work || work.status !== "awaiting_release") return "not_ready";
  if (work.pendingActionId !== null) return "already";
  const [instance] = await db.select().from(teamInstancesTable).where(eq(teamInstancesTable.id, work.instanceId)).limit(1);
  if (!instance) return "not_ready";
  const blocked = async (result: ReleaseBlock): Promise<ReleaseBlock> => {
    await trackReleaseBlock(work, result, now);
    return result;
  };
  // Senza chi ha attivato la squadra non c'è né l'installazione né il destinatario della voce (`workRepo` dà null)
  const repo = await workRepo(instance);
  if (!repo || instance.activatedBy === null) return blocked("no_access");
  let head: string;
  let currentBase: string;
  try {
    head = (await getBranchHead(repo.ref, work.branch)) ?? work.headSha ?? work.baseSha;
    // Il branch di prova non è mai il base del lavoro né il base attuale dell'App (che può essere cambiato a metà lavoro)
    currentBase = repo.sourceBranch ?? (await getDefaultBranch(repo.ref));
  } catch (err) {
    logger.warn({ instanceId: instance.id, work: work.number, errName: err instanceof Error ? err.name : "Error" }, "Voce Porta in produzione non accodata: GitHub non letto");
    return blocked("github_error");
  }
  let staging =
    repo.stagingBranch !== null && checkStagingBranch(repo.stagingBranch, work.baseBranch) === null && checkStagingBranch(repo.stagingBranch, currentBase) === null
      ? { branch: repo.stagingBranch, url: repo.stagingUrl }
      : null;
  let stagingNote: string | null = staging ? null : WORK_MESSAGES.noStaging;
  if (staging) {
    try {
      // Idempotente: con il branch di prova già sulla testa del lavoro (giro ripetuto, coda piena) niente scrittura né evento
      if ((await getBranchHead(repo.ref, staging.branch)) !== head) {
        await forceUpdateRef(repo.ref, staging.branch, head);
        await emitEvent({
          instanceId: instance.id,
          type: "lavoro_in_prova",
          bulletin: `Lavoro ${work.number} in prova${staging.url ? ` su ${staging.url}` : ` sul branch ${staging.branch}`}`.slice(0, 300),
        });
      }
    } catch (err) {
      logger.warn({ instanceId: instance.id, work: work.number, errName: err instanceof Error ? err.name : "Error" }, "Branch di prova non aggiornato");
      staging = null;
      stagingNote = WORK_MESSAGES.stagingFailed;
      await emitEvent({ instanceId: instance.id, type: "bloccato", bulletin: `Lavoro ${work.number}: ${WORK_MESSAGES.stagingFailed}`.slice(0, 300) });
    }
  }
  const pulls = await db
    .select({ planTaskId: teamCodeTasksTable.planTaskId, prNumber: teamCodeTasksTable.prNumber, prUrl: teamCodeTasksTable.prUrl })
    .from(teamCodeTasksTable)
    .where(and(eq(teamCodeTasksTable.workId, work.id), eq(teamCodeTasksTable.prState, "merged")));
  const approved = await getApprovedPlan(instance.id);
  const tasks = pulls.map((p) => {
    const t = approved?.tasks.find((x) => x.id === p.planTaskId);
    return { id: p.planTaskId, title: t?.title ?? p.planTaskId, issue: t?.issue ?? null, prNumber: p.prNumber, prUrl: p.prUrl };
  });
  const detail = {
    workId: work.id,
    number: work.number,
    repo: work.repo,
    branch: work.branch,
    baseBranch: work.baseBranch,
    headSha: head,
    stagingBranch: staging?.branch ?? null,
    stagingUrl: staging?.url ?? null,
    stagingNote,
    tasks,
    review: await reviewOutcome(instance, work),
    postScripts: work.postScripts,
  };
  const activatedBy = instance.activatedBy;
  const outcome = await db.transaction(async (tx): Promise<ReleaseItemResult> => {
    const [locked] = await tx.select().from(teamWorksTable).where(eq(teamWorksTable.id, work.id)).for("update").limit(1);
    if (!locked || locked.status !== "awaiting_release") return "not_ready";
    if (locked.pendingActionId !== null) return "already";
    const queued = await enqueueReleaseItem(
      { userId: activatedBy, instanceId: instance.id, recipient: work.repo, summary: `Porta in produzione il lavoro ${work.number} di ${instance.name}`, detail },
      tx,
    );
    if (!queued.ok) {
      logger.warn({ instanceId: instance.id, work: work.number }, "Voce Porta in produzione non accodata: coda piena");
      return "queue_full";
    }
    const [item] = await tx
      .select({ id: pendingActionsTable.id })
      .from(pendingActionsTable)
      .where(and(eq(pendingActionsTable.userId, activatedBy), eq(pendingActionsTable.number, queued.number)))
      .limit(1);
    // Voce in coda: il conto dei tentativi falliti riparte da zero
    await tx
      .update(teamWorksTable)
      .set({ pendingActionId: item!.id, headSha: head, releaseBlockedSince: null, releaseBlockedNotified: false, updatedAt: new Date() })
      .where(eq(teamWorksTable.id, work.id));
    return "queued";
  });
  if (outcome === "queue_full") return blocked("queue_full");
  if (outcome !== "queued") return outcome;
  notifyWorkChanged(instance.id);
  // Collaudo della testa del lavoro: un errore non tocca la voce, già in coda. Import dinamico: il collaudo dipende da release.ts,
  // che dipende da questo modulo
  try {
    const { requestReleaseTest } = await import("../collaudo/service");
    await requestReleaseTest(work.id);
  } catch (err) {
    logger.error({ instanceId: instance.id, work: work.number, errName: err instanceof Error ? err.name : "Error" }, "Collaudo del lavoro non richiesto");
  }
  return "queued";
}

/**
 * Tentativo fallito di accodare «Porta in produzione»: al primo si segna da quando (`release_blocked_since`); passati
 * `RELEASE_BLOCKED_NOTIFY_MS` un evento `bloccato` col motivo fisso, una volta sola (UPDATE condizionato di
 * `release_blocked_notified`, nella stessa transazione dell'evento). Vale solo finché il lavoro aspetta ancora la voce.
 */
async function trackReleaseBlock(work: TeamWork, result: ReleaseBlock, now: Date): Promise<void> {
  const waiting = and(eq(teamWorksTable.id, work.id), eq(teamWorksTable.status, "awaiting_release"), isNull(teamWorksTable.pendingActionId));
  if (work.releaseBlockedSince === null) {
    await db.update(teamWorksTable).set({ releaseBlockedSince: now }).where(and(waiting, isNull(teamWorksTable.releaseBlockedSince)));
    return;
  }
  if (work.releaseBlockedNotified || now.getTime() - work.releaseBlockedSince.getTime() < RELEASE_BLOCKED_NOTIFY_MS) return;
  const notified = await db.transaction(async (tx) => {
    const [w] = await tx
      .update(teamWorksTable)
      .set({ releaseBlockedNotified: true })
      .where(and(waiting, eq(teamWorksTable.releaseBlockedNotified, false)))
      .returning({ id: teamWorksTable.id });
    if (!w) return false;
    await emitEvent({ instanceId: work.instanceId, type: "bloccato", bulletin: WORK_MESSAGES.releaseBlocked(work.number, RELEASE_BLOCK_REASONS[result]).slice(0, 300) }, tx);
    return true;
  });
  if (notified) logger.info({ instanceId: work.instanceId, work: work.number, result }, "Voce Porta in produzione non accodata: utente avvisato");
}

/** Esito dell'ultima revisione del lavoro: compito finito di un ruolo con il codice in lettura, creato dopo l'apertura del lavoro. */
async function reviewOutcome(instance: TeamInstanceRow, work: TeamWork): Promise<{ roleKey: string; roleName: string; outcome: string } | null> {
  const readers = instance.roles.filter((r) => !r.isLead && (r.code ?? "none") === "read");
  if (readers.length === 0) return null;
  const [row] = await db
    .select({ roleKey: teamTasksTable.roleKey, outcome: teamTasksTable.outcome })
    .from(teamTasksTable)
    .where(
      and(
        eq(teamTasksTable.instanceId, instance.id),
        inArray(
          teamTasksTable.roleKey,
          readers.map((r) => r.key),
        ),
        eq(teamTasksTable.status, "done"),
        // Stesso orologio (default del DB) per il compito e per il lavoro
        gte(teamTasksTable.createdAt, work.createdAt),
      ),
    )
    .orderBy(sql`${teamTasksTable.finishedAt} desc`)
    .limit(1);
  if (!row) return null;
  return { roleKey: row.roleKey, roleName: readers.find((r) => r.key === row.roleKey)?.name ?? row.roleKey, outcome: (row.outcome ?? "").slice(0, 300) };
}

/** Giro della sorveglianza: chiude i lavori aperti finiti e completa quelli in attesa senza voce (al più 20 squadre attive). */
export async function sweepWorks(): Promise<void> {
  const rows = await db
    .select({ id: teamWorksTable.id, instanceId: teamWorksTable.instanceId, status: teamWorksTable.status })
    .from(teamWorksTable)
    .innerJoin(teamInstancesTable, eq(teamInstancesTable.id, teamWorksTable.instanceId))
    .where(and(eq(teamInstancesTable.status, "active"), inArray(teamWorksTable.status, ["open", "awaiting_release"])))
    .limit(20);
  for (const w of rows) {
    try {
      if (w.status === "open") await closeWorkIfDone(w.instanceId);
      else await ensureReleaseItem(w.id);
    } catch (err) {
      logger.error({ instanceId: w.instanceId, errName: err instanceof Error ? err.name : "Error" }, "Controllo del lavoro non riuscito");
    }
  }
}

// --- Viste del lavoro (capo e console) -----------------------------------------------------------------------------

export interface WorkSummary {
  numero: number;
  stato: TeamWork["status"];
  branch: string;
  prUnite: number;
  compitoInFila: string | null;
}

async function mergedCount(workId: number): Promise<number> {
  const [{ n } = { n: 0 }] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(teamCodeTasksTable)
    .where(and(eq(teamCodeTasksTable.workId, workId), eq(teamCodeTasksTable.prState, "merged")));
  return n;
}

/** Compito con codice in fila: PR aperta nel lavoro, altrimenti un compito di un ruolo che scrive codice in corso. */
async function queuedTask(instance: TeamInstanceRow, workId: number): Promise<string | null> {
  const [open] = await db
    .select({ id: teamCodeTasksTable.planTaskId })
    .from(teamCodeTasksTable)
    .where(and(eq(teamCodeTasksTable.workId, workId), eq(teamCodeTasksTable.prState, "open")))
    .limit(1);
  if (open) return open.id;
  const writers = instance.roles.filter((r) => codeWrites(r.code ?? "none")).map((r) => r.key);
  if (writers.length === 0) return null;
  const [busy] = await db
    .select({ id: teamTasksTable.planTaskId })
    .from(teamTasksTable)
    .where(and(eq(teamTasksTable.instanceId, instance.id), inArray(teamTasksTable.roleKey, writers), inArray(teamTasksTable.status, ["queued", "running", "waiting_node"])))
    .limit(1);
  return busy?.id ?? null;
}

/** Ultimo lavoro della squadra per `leggi_piano` (null se la squadra non ne ha mai aperto uno). */
export async function workSummary(instanceId: number): Promise<WorkSummary | null> {
  const [work] = await db.select().from(teamWorksTable).where(eq(teamWorksTable.instanceId, instanceId)).orderBy(sql`${teamWorksTable.number} desc`).limit(1);
  if (!work) return null;
  const [instance] = await db.select().from(teamInstancesTable).where(eq(teamInstancesTable.id, instanceId)).limit(1);
  return {
    numero: work.number,
    stato: work.status,
    branch: work.branch,
    prUnite: await mergedCount(work.id),
    compitoInFila: instance && work.status === "open" ? await queuedTask(instance, work.id) : null,
  };
}

export interface WorkView {
  id: number;
  number: number;
  status: TeamWork["status"];
  repo: string;
  branch: string;
  baseBranch: string;
  headSha: string | null;
  mergedPulls: number;
  queuedTask: string | null;
  postScripts: string[];
  stagingBranch: string | null;
  stagingUrl: string | null;
  releaseActionNumber: number | null;
  releasePrNumber: number | null;
  releasePrUrl: string | null;
  rejectionNote: string | null;
  createdAt: string;
  finishedAt: string | null;
}

/** Ultimi lavori della squadra (al più 20), dal più recente, per la console. */
export async function listWorks(instanceId: number, limit = 20): Promise<WorkView[]> {
  const rows = await db
    .select({ work: teamWorksTable, actionNumber: pendingActionsTable.number })
    .from(teamWorksTable)
    .leftJoin(pendingActionsTable, eq(pendingActionsTable.id, teamWorksTable.pendingActionId))
    .where(eq(teamWorksTable.instanceId, instanceId))
    .orderBy(sql`${teamWorksTable.number} desc`)
    .limit(Math.min(limit, 20));
  if (rows.length === 0) return [];
  const [instance] = await db.select().from(teamInstancesTable).where(eq(teamInstancesTable.id, instanceId)).limit(1);
  const [app] = instance ? await db.select().from(appsTable).where(eq(appsTable.id, instance.refAppId)).limit(1) : [];
  const out: WorkView[] = [];
  for (const { work, actionNumber } of rows) {
    out.push({
      id: work.id,
      number: work.number,
      status: work.status,
      repo: work.repo,
      branch: work.branch,
      baseBranch: work.baseBranch,
      headSha: work.headSha,
      mergedPulls: await mergedCount(work.id),
      queuedTask: instance && work.status === "open" ? await queuedTask(instance, work.id) : null,
      postScripts: work.postScripts,
      stagingBranch: app?.stagingBranch ?? null,
      stagingUrl: app?.stagingUrl ?? null,
      releaseActionNumber: actionNumber ?? null,
      releasePrNumber: work.releasePrNumber,
      releasePrUrl: work.releasePrUrl,
      rejectionNote: work.rejectionNote,
      createdAt: work.createdAt.toISOString(),
      finishedAt: work.finishedAt ? work.finishedAt.toISOString() : null,
    });
  }
  return out;
}
