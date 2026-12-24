// Analisi dell'architetto eseguite da un agente locale (Claude Code sul Mac dell'utente, via MCP):
// coda, lease e consegna fase per fase. Casello non scarica il codice né chiama modelli: l'agente
// legge il proprio clone, riceve le istruzioni della fase e consegna l'esito, che qui si valida con
// gli stessi schemi Zod del percorso cloud e si registra con `recordPhaseResult`.
//
// Tutto ciò che arriva dall'agente (etichetta, motivo, esito, commit) è dato non attendibile: si
// valida e nei log del server finiscono solo id, nomi di fase e conteggi. Il token della lease esiste
// in chiaro solo nella risposta al claim; a riposo c'è il suo SHA-256.
//
// Al claim Casello legge, per conto dell'agente, il contratto OpenAPI dell'app (l'agente lo consulta
// con read_openapi, perché può non stare nel clone), l'elenco degli strumenti del server MCP dell'app
// (read_mcp_tools; serve anche a controllare i livelli del catalogo) e lo sha del branch
// dall'installazione della GitHub App (il commit atteso). Il token di installazione e le credenziali
// del server MCP restano qui: mai nelle risposte né nei log.

import { createHash, randomBytes } from "node:crypto";
import { and, count, eq, inArray, lt, or, sql } from "drizzle-orm";
import {
  db,
  analysesTable,
  analysisItemsTable,
  analysisPhaseResultsTable,
  appsTable,
  type Analysis,
  type App,
} from "@workspace/db";
import { installationToken } from "../github/app";
import { fetchBranchSha } from "../github/commit";
import { githubConfig, type GithubConfig } from "../github/config";
import { logger } from "../logger";
import type { McpToolInfo } from "../tools/mcp-client";
import type { AppConnection } from "../tools/types";
import { loadMcpSource } from "./mcp-source";
import { formatIssues } from "./phase-loop";
import { existingToolsForPrompt, recordPhaseResult } from "./phase-record";
import { chatPlannedItems } from "./planned";
import { phasePrompt, SYSTEM_BASE } from "./prompts";
import { personalInstructionsBlock, withPersonalInstructions } from "../characters/personal-instructions";
import { architectureBlockFor } from "../architecture/tool";
import { appendLog } from "./run-analysis";
import { PHASES, PHASE_SCHEMAS, checkCatalogAgainstMcp, type AnalysisChapter, type CatalogResult, type PhaseName } from "./schemas";
import { fetchOpenApi, type OpenApiDoc } from "./sources";

/** Durata della lease: rinnovata da ogni consegna e da ogni ping. */
export const LOCAL_LEASE_MS = 900_000;
/** Valore di `analyses.model` per le analisi locali (nessun modello di Casello, `ai_model_id` nullo). */
export const LOCAL_MODEL = "agente-locale";
/** Ogni quanto il job rimette in coda le analisi con la lease scaduta. */
export const LOCAL_LEASE_JOB_MS = 60_000;

export const LABEL_MAX_CHARS = 100;
export const REASON_MAX_CHARS = 300;

/** Premessa del prompt di sistema per l'agente locale (testo fisso). */
export const LOCAL_PREFACE =
  "Esegui questa fase con i tuoi strumenti sul clone locale del repository: gli strumenti di lettura citati sotto (list_dir, read_file, read_files, search) corrispondono ai tuoi; list_operations e read_operation corrispondono allo strumento read_openapi di Botcave; list_mcp_tools e read_mcp_tool corrispondono allo strumento read_mcp_tools di Casello. Consegna l'esito con lo strumento submit_phase di Casello, non con submit_result.";

/** Tetto all'attesa delle sorgenti (OpenAPI, elenco MCP e commit) durante il claim: oltre, il claim risponde comunque. */
const CLAIM_SOURCES_DEADLINE_MS = 15_000;

// Messaggi fissi per l'agente (spec §8)
export const LOCAL_MESSAGES = {
  notFound: "analisi non trovata o non tua",
  leaseExpired: "lease scaduta: chiedi di nuovo il compito",
  invalidLabel: `etichetta non valida: da 1 a ${LABEL_MAX_CHARS} caratteri`,
  invalidReason: `motivo non valido: da 1 a ${REASON_MAX_CHARS} caratteri`,
} as const;

const COMMIT_RE = /^[0-9a-f]{7,40}$/i;

/** Errore per l'agente locale: il messaggio è fisso e sicuro da restituire. */
export class LocalAnalysisError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LocalAnalysisError";
  }
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export interface LocalAppCard {
  name: string;
  functionalDescription: string | null;
  baseUrl: string;
  /** Solo per le sorgenti GitHub, altrimenti null. */
  sourceRepo: string | null;
  sourceBranch: string | null;
  /** L'app espone un contratto OpenAPI raggiungibile (letto al claim, consultabile con read_openapi). */
  hasOpenApi: boolean;
  /** L'app ha un server MCP raggiungibile (elenco letto al claim, consultabile con read_mcp_tools). */
  hasMcp: boolean;
}

/** Solo per i test: dipendenze esterne delle sorgenti dell'analisi locale. */
export interface LocalSourceOptions {
  /** Configurazione della GitHub App (null = non configurata); default githubConfig(). */
  githubConfig?: GithubConfig | null;
  /** fetch per il documento OpenAPI; default `appFetch` (filtro di rete delle App). */
  fetchImpl?: typeof fetch;
}

export interface LocalAnalysisSummary {
  analysisId: number;
  appId: number;
  appName: string;
  status: Analysis["status"];
  phase: string | null;
  deliveredPhases: PhaseName[];
  leaseLabel: string | null;
  leaseUntil: Date | null;
}

export type SubmitOutcome =
  | { ok: true; nextPhase: PhaseName | null; summary?: Record<AnalysisChapter, number> }
  | { ok: false; issues: string[] };

// --- Commit atteso ------------------------------------------------------------------------------

// Commit del branch dell'app che l'analisi dovrebbe leggere, per analisi: lo imposta chi lo conosce
// (il server MCP, che lo legge da GitHub al claim). Solo in memoria: dopo un riavvio manca e il
// confronto semplicemente non avviene.
const expectedCommits = new Map<number, string>();

/** Imposta (o con null rimuove) il commit atteso di un'analisi locale. */
export function setExpectedCommit(analysisId: number, commit: string | null): void {
  if (commit && COMMIT_RE.test(commit)) expectedCommits.set(analysisId, commit);
  else expectedCommits.delete(analysisId);
}

/**
 * Sha del branch dell'app letto con il token dell'installazione della GitHub App (ristretto al repo).
 * Null se l'app non usa l'App GitHub, GitHub non è configurato o la chiamata fallisce per qualsiasi
 * motivo: il commit atteso è un controllo in più, non deve mai far fallire il claim.
 */
async function branchCommit(app: App, opts: LocalSourceOptions): Promise<string | null> {
  if (app.sourceType !== "github" || !app.sourceRepo || !app.sourceInstallationId) return null;
  const cfg = opts.githubConfig !== undefined ? opts.githubConfig : githubConfig();
  if (!cfg) return null;
  try {
    // Il repo è validato da installationToken (proprietario/nome, senza `.` o `..`)
    const token = await installationToken(cfg, app.sourceInstallationId, { repo: app.sourceRepo });
    return await fetchBranchSha({ apiBase: cfg.apiBase, repo: app.sourceRepo, branch: app.sourceBranch, token });
  } catch {
    return null;
  }
}

// --- OpenAPI dell'app ---------------------------------------------------------------------------

// Contratto OpenAPI per analisi, letto al claim (in corso o concluso: due letture contemporanee
// condividono la stessa). Solo in memoria: dopo un riavvio si rilegge alla prima richiesta.
const openApiDocs = new Map<number, Promise<OpenApiDoc | null>>();

/** OpenAPI dell'app dell'analisi: dalla cache, altrimenti letto ora (GET senza credenziali). Mai un errore. */
function analysisOpenApi(analysisId: number, app: App, opts: LocalSourceOptions): Promise<OpenApiDoc | null> {
  const cached = openApiDocs.get(analysisId);
  if (cached) return cached;
  const baseUrls = [app.internalBaseUrl, app.baseUrl].filter((u): u is string => !!u);
  const loading = fetchOpenApi({ openapiUrl: app.openapiUrl, baseUrls, ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}) }).catch(
    () => null,
  );
  openApiDocs.set(analysisId, loading);
  return loading;
}

// --- Strumenti del server MCP dell'app --------------------------------------------------------

// Elenco MCP per analisi, letto al claim come l'OpenAPI. Solo in memoria: dopo un riavvio si rilegge.
const mcpToolLists = new Map<number, Promise<McpToolInfo[] | null>>();

function appConnection(app: App): AppConnection {
  return {
    baseUrl: app.baseUrl,
    internalBaseUrl: app.internalBaseUrl,
    userAuth: app.userAuth,
    serviceAuth: app.serviceAuth,
    serviceSecretEnc: app.serviceSecretEnc,
    mcpUrl: app.mcpUrl,
    extraHeaders: app.extraHeaders,
  };
}

/** Strumenti MCP dell'app dell'analisi: dalla cache, altrimenti letti ora. Null senza server o se non risponde; mai un errore. */
function analysisMcpTools(analysisId: number, app: App): Promise<McpToolInfo[] | null> {
  const cached = mcpToolLists.get(analysisId);
  if (cached) return cached;
  const loading = loadMcpSource(appConnection(app)).catch(() => null);
  mcpToolLists.set(analysisId, loading);
  return loading;
}

/** Dimentica OpenAPI, elenco MCP e commit atteso di un'analisi chiusa. */
function forgetLocalSources(analysisId: number): void {
  expectedCommits.delete(analysisId);
  openApiDocs.delete(analysisId);
  mcpToolLists.delete(analysisId);
}

/** Valore della promessa entro `ms`, altrimenti `fallback` (la promessa prosegue per conto suo). */
function within<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(fallback), ms);
    timer.unref();
  });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

/** Commit uguali se uno è il prefisso dell'altro (abbreviato o completo), senza badare alle maiuscole. */
function sameCommit(a: string, b: string): boolean {
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  return x.startsWith(y) || y.startsWith(x);
}

// --- Utilità ------------------------------------------------------------------------------------

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

const ROME_TIME = new Intl.DateTimeFormat("it-IT", { timeZone: "Europe/Rome", hour: "2-digit", minute: "2-digit" });

function logEntry(now: Date, phase: string, message: string) {
  return { at: now.toISOString(), phase, message };
}

const leaseCleared = { leaseTokenHash: null, leaseUntil: null, leaseLabel: null } as const;

function appCard(app: App, hasOpenApi: boolean, hasMcp: boolean): LocalAppCard {
  const github = app.sourceType === "github";
  return {
    name: app.name,
    functionalDescription: app.functionalDescription,
    baseUrl: app.baseUrl,
    sourceRepo: github ? app.sourceRepo : null,
    sourceBranch: github ? app.sourceBranch : null,
    hasOpenApi,
    hasMcp,
  };
}

/** Esiti consegnati di un'analisi, nell'ordine delle fasi (non di consegna). */
async function deliveredResults(analysisId: number, executor: Tx | typeof db = db) {
  const rows = await executor
    .select({ phase: analysisPhaseResultsTable.phase, result: analysisPhaseResultsTable.result })
    .from(analysisPhaseResultsTable)
    .where(eq(analysisPhaseResultsTable.analysisId, analysisId));
  const byPhase = new Map(rows.map((r) => [r.phase, r.result]));
  return PHASES.filter((p) => byPhase.has(p)).map((phase) => ({ phase, result: byPhase.get(phase) }));
}

/** Riga dell'analisi locale bloccata per la transazione; null se non esiste o non è locale. */
async function lockLocal(tx: Tx, analysisId: number): Promise<Analysis | null> {
  const [row] = await tx
    .select()
    .from(analysesTable)
    .where(and(eq(analysesTable.id, analysisId), eq(analysesTable.executor, "local")))
    .for("update");
  return row ?? null;
}

/**
 * Condizione «analisi dell'organizzazione»: la copia sull'analisi e l'App analizzata sono entrambe dell'organizzazione
 * del token (una riga senza organizzazione è invisibile a tutti, come nelle route).
 */
function inOrganization(organizationId: number) {
  return and(
    eq(analysesTable.organizationId, organizationId),
    inArray(analysesTable.appId, db.select({ id: appsTable.id }).from(appsTable).where(eq(appsTable.organizationId, organizationId))),
  );
}

/**
 * Per gli strumenti dell'agente locale su /mcp: l'analisi deve essere un'analisi locale dell'organizzazione del token,
 * altrimenti «non trovata», lo stesso messaggio dell'inesistente (mai un indizio sulle analisi delle altre). Si controlla
 * prima di qualunque lettura delle sorgenti dell'App: l'organizzazione dell'analisi e dell'App non cambia mai.
 */
export async function requireLocalInOrganization(analysisId: number, organizationId: number): Promise<void> {
  const [row] = await db
    .select({ id: analysesTable.id })
    .from(analysesTable)
    .where(and(eq(analysesTable.id, analysisId), eq(analysesTable.executor, "local"), inOrganization(organizationId)))
    .limit(1);
  if (!row) throw new LocalAnalysisError(LOCAL_MESSAGES.notFound);
}

/**
 * Analisi con la lease valida per questo token, altrimenti l'errore per l'agente: inesistente o non
 * locale → non trovata; chiusa, token diverso o lease scaduta → lease scaduta.
 */
function requireLease(row: Analysis | null | undefined, leaseToken: string, now: Date): Analysis {
  if (!row) throw new LocalAnalysisError(LOCAL_MESSAGES.notFound);
  const valid =
    row.status === "running" &&
    row.leaseTokenHash !== null &&
    row.leaseTokenHash === hashToken(leaseToken) &&
    row.leaseUntil !== null &&
    row.leaseUntil.getTime() > now.getTime();
  if (!valid) throw new LocalAnalysisError(LOCAL_MESSAGES.leaseExpired);
  return row;
}

function currentPhase(row: Analysis): PhaseName {
  const phase = row.phase as PhaseName | null;
  if (!phase || !PHASES.includes(phase)) throw new LocalAnalysisError(LOCAL_MESSAGES.leaseExpired);
  return phase;
}

// --- Elenco e presa in carico -------------------------------------------------------------------

/** Analisi locali in coda o in corso dell'organizzazione, con le fasi già consegnate. */
export async function listOpenLocalAnalyses(organizationId: number): Promise<LocalAnalysisSummary[]> {
  const rows = await db
    .select({ analysis: analysesTable, appName: appsTable.name })
    .from(analysesTable)
    .innerJoin(appsTable, eq(appsTable.id, analysesTable.appId))
    .where(
      and(
        eq(analysesTable.executor, "local"),
        inArray(analysesTable.status, ["queued", "running"]),
        eq(analysesTable.organizationId, organizationId),
        eq(appsTable.organizationId, organizationId),
      ),
    )
    .orderBy(analysesTable.createdAt, analysesTable.id);
  if (rows.length === 0) return [];
  const delivered = await db
    .select({ analysisId: analysisPhaseResultsTable.analysisId, phase: analysisPhaseResultsTable.phase })
    .from(analysisPhaseResultsTable)
    .where(inArray(analysisPhaseResultsTable.analysisId, rows.map((r) => r.analysis.id)));
  return rows.map(({ analysis, appName }) => {
    const phases = new Set(delivered.filter((d) => d.analysisId === analysis.id).map((d) => d.phase));
    return {
      analysisId: analysis.id,
      appId: analysis.appId,
      appName,
      status: analysis.status,
      phase: analysis.phase,
      deliveredPhases: PHASES.filter((p) => phases.has(p)),
      leaseLabel: analysis.leaseLabel,
      leaseUntil: analysis.leaseUntil,
    };
  });
}

/**
 * Prende in carico un'analisi locale: atomica (riga bloccata nella transazione), riesce solo se
 * l'analisi è in coda o la lease precedente è scaduta. Riparte dalla prima fase senza esito. Dopo la
 * transazione legge (al meglio, entro 15 s) l'OpenAPI dell'app, l'elenco MCP e il commit atteso.
 * Con `organizationId` (gli strumenti di /mcp) un'analisi o un'App di un'altra organizzazione è «non trovata».
 */
export async function claimLocalAnalysis(
  analysisId: number,
  label: string,
  now: Date = new Date(),
  opts: LocalSourceOptions = {},
  organizationId?: number,
): Promise<{ leaseToken: string; phase: PhaseName; app: LocalAppCard; expectedCommit: string | null }> {
  const cleanLabel = label.trim();
  if (cleanLabel.length === 0 || cleanLabel.length > LABEL_MAX_CHARS) throw new LocalAnalysisError(LOCAL_MESSAGES.invalidLabel);

  const leaseToken = randomBytes(32).toString("base64url");
  const result = await db.transaction(async (tx) => {
    const row = await lockLocal(tx, analysisId);
    if (!row || (row.status !== "queued" && row.status !== "running")) throw new LocalAnalysisError(LOCAL_MESSAGES.notFound);
    if (organizationId !== undefined && row.organizationId !== organizationId) throw new LocalAnalysisError(LOCAL_MESSAGES.notFound);
    if (row.status === "running" && row.leaseUntil && row.leaseUntil.getTime() > now.getTime()) {
      throw new LocalAnalysisError(`analisi già presa da ${row.leaseLabel ?? "un altro agente"} fino alle ${ROME_TIME.format(row.leaseUntil)}`);
    }
    const [app] = await tx.select().from(appsTable).where(eq(appsTable.id, row.appId)).limit(1);
    if (!app || (organizationId !== undefined && app.organizationId !== organizationId)) throw new LocalAnalysisError(LOCAL_MESSAGES.notFound);
    const done = new Set((await deliveredResults(analysisId, tx)).map((d) => d.phase));
    const phase = PHASES.find((p) => !done.has(p));
    // Tutte le fasi consegnate ma analisi aperta: non dovrebbe succedere (l'ultima consegna la chiude)
    if (!phase) throw new LocalAnalysisError(LOCAL_MESSAGES.notFound);

    // Condizionata anche nella WHERE: in coda, oppure in corso con la lease scaduta
    const [updated] = await tx
      .update(analysesTable)
      .set({
        status: "running",
        phase,
        leaseTokenHash: hashToken(leaseToken),
        leaseUntil: new Date(now.getTime() + LOCAL_LEASE_MS),
        leaseLabel: cleanLabel,
        log: appendLog(row.log ?? [], [logEntry(now, phase, `fase ${phase} presa in carico dall'agente locale`)]),
      })
      .where(
        and(
          eq(analysesTable.id, analysisId),
          or(
            eq(analysesTable.status, "queued"),
            and(eq(analysesTable.status, "running"), or(sql`${analysesTable.leaseUntil} is null`, lt(analysesTable.leaseUntil, now))),
          ),
        ),
      )
      .returning({ id: analysesTable.id });
    if (!updated) throw new LocalAnalysisError(LOCAL_MESSAGES.notFound);
    return { phase, app };
  });
  logger.info({ analysisId, phase: result.phase }, "Analisi locale presa in carico");

  // Un nuovo claim rilegge le sorgenti: l'app o il branch possono essere cambiati
  openApiDocs.delete(analysisId);
  mcpToolLists.delete(analysisId);
  const [openapi, mcpTools, expectedCommit] = await within(
    Promise.all([analysisOpenApi(analysisId, result.app, opts), analysisMcpTools(analysisId, result.app), branchCommit(result.app, opts)]),
    CLAIM_SOURCES_DEADLINE_MS,
    [null, null, null],
  );
  setExpectedCommit(analysisId, expectedCommit);
  logger.info(
    { analysisId, openapi: openapi !== null, mcp: mcpTools !== null, expectedCommit: expectedCommit !== null },
    "Sorgenti dell'analisi locale",
  );
  return { leaseToken, phase: result.phase, app: appCard(result.app, openapi !== null, mcpTools !== null), expectedCommit };
}

// --- Istruzioni e consegna ----------------------------------------------------------------------

/** Istruzioni della fase corrente: premessa locale + prompt di sistema, e il prompt della fase. */
export async function localPhaseInstructions(
  analysisId: number,
  leaseToken: string,
  now: Date = new Date(),
  opts: LocalSourceOptions = {},
  userId: number | null = null,
): Promise<{ phase: PhaseName; system: string; user: string }> {
  const [row] = await db
    .select()
    .from(analysesTable)
    .where(and(eq(analysesTable.id, analysisId), eq(analysesTable.executor, "local")))
    .limit(1);
  const analysis = requireLease(row, leaseToken, now);
  const phase = currentPhase(analysis);
  const [app] = await db.select().from(appsTable).where(eq(appsTable.id, analysis.appId)).limit(1);
  if (!app) throw new LocalAnalysisError(LOCAL_MESSAGES.notFound);
  const [openapi, mcpTools] = await Promise.all([analysisOpenApi(analysisId, app, opts), analysisMcpTools(analysisId, app)]);
  const card = appCard(app, openapi !== null, mcpTools !== null);
  const previous: Partial<Record<PhaseName, unknown>> = {};
  for (const d of await deliveredResults(analysisId)) previous[d.phase] = d.result;
  const user = phasePrompt(phase, {
    appName: card.name,
    baseUrl: card.baseUrl,
    functionalDescription: card.functionalDescription,
    hasCode: true,
    hasOpenApi: card.hasOpenApi,
    hasMcp: card.hasMcp,
    // Casello non scarica il codice: la mappa del repository la costruisce l'agente sul suo clone
    repoMap: "",
    previous,
    alreadyPlanned: await chatPlannedItems(app.id, analysisId),
    existingTools: phase === "catalog" ? await existingToolsForPrompt(app.id) : undefined,
    // Con la verifica l'agente cerca da sé con la sua ricerca web: nessun costo per Botcave
    localBestPractice:
      analysis.bestPractice && (phase === "completion" || phase === "evolution")
        ? { summary: phase === "completion" ? (await architectureBlockFor(app.id)) || null : null }
        : undefined,
  });
  const personal = userId === null ? "" : await personalInstructionsBlock(userId, "lucius");
  return { phase, system: withPersonalInstructions(`${LOCAL_PREFACE}\n\n${SYSTEM_BASE}`, personal), user };
}

/**
 * Contratto OpenAPI dell'app per l'agente che ha la lease (null se l'app non ne espone uno
 * raggiungibile). Dalla cache del claim; dopo un riavvio si rilegge.
 */
export async function localOpenApi(
  analysisId: number,
  leaseToken: string,
  now: Date = new Date(),
  opts: LocalSourceOptions = {},
): Promise<OpenApiDoc | null> {
  const [row] = await db
    .select()
    .from(analysesTable)
    .where(and(eq(analysesTable.id, analysisId), eq(analysesTable.executor, "local")))
    .limit(1);
  const analysis = requireLease(row, leaseToken, now);
  const [app] = await db.select().from(appsTable).where(eq(appsTable.id, analysis.appId)).limit(1);
  if (!app) throw new LocalAnalysisError(LOCAL_MESSAGES.notFound);
  return analysisOpenApi(analysisId, app, opts);
}

/**
 * Strumenti del server MCP dell'app per l'agente che ha la lease (null se l'app non ne ha uno
 * raggiungibile). Dalla cache del claim; dopo un riavvio si rileggono.
 */
export async function localMcpTools(analysisId: number, leaseToken: string, now: Date = new Date()): Promise<McpToolInfo[] | null> {
  const [row] = await db
    .select()
    .from(analysesTable)
    .where(and(eq(analysesTable.id, analysisId), eq(analysesTable.executor, "local")))
    .limit(1);
  const analysis = requireLease(row, leaseToken, now);
  const [app] = await db.select().from(appsTable).where(eq(appsTable.id, analysis.appId)).limit(1);
  if (!app) throw new LocalAnalysisError(LOCAL_MESSAGES.notFound);
  return analysisMcpTools(analysisId, app);
}

/**
 * Elenco MCP per il controllo del catalogo, letto prima della transazione della consegna (niente rete
 * con la riga bloccata). La lease si controlla PRIMA di qualsiasi chiamata al server MCP (solo chi ha la
 * lease fa usare a Casello le credenziali di servizio dell'app); nella transazione si ricontrolla con la
 * riga bloccata, insieme alla fase.
 */
async function catalogMcpTools(analysisId: number, leaseToken: string, now: Date): Promise<McpToolInfo[] | null> {
  const [row] = await db
    .select({ analysis: analysesTable, app: appsTable })
    .from(analysesTable)
    .innerJoin(appsTable, eq(appsTable.id, analysesTable.appId))
    .where(and(eq(analysesTable.id, analysisId), eq(analysesTable.executor, "local")))
    .limit(1);
  requireLease(row?.analysis, leaseToken, now);
  return analysisMcpTools(analysisId, row!.app);
}

/** Elementi della proposta per capitolo, tutti i capitoli presenti (anche a zero). */
async function chapterCounts(tx: Tx, analysisId: number): Promise<Record<AnalysisChapter, number>> {
  const rows = await tx
    .select({ chapter: analysisItemsTable.chapter, n: count() })
    .from(analysisItemsTable)
    .where(eq(analysisItemsTable.analysisId, analysisId))
    .groupBy(analysisItemsTable.chapter);
  const summary: Record<AnalysisChapter, number> = { tool: 0, endpoint: 0, agent: 0, skill: 0, completion: 0, evolution: 0 };
  for (const r of rows) summary[r.chapter] = Number(r.n);
  return summary;
}

/**
 * Consegna l'esito della fase corrente. In un'unica transazione con la riga dell'analisi bloccata:
 * controllo di lease e fase, validazione, esito salvato, elementi della proposta registrati, fase
 * successiva e lease rinnovata; dopo `evolution` l'analisi è completata. Un esito non valido torna
 * con le issues e non cambia nulla.
 */
export async function submitLocalPhase(
  analysisId: number,
  leaseToken: string,
  phase: PhaseName,
  result: unknown,
  sourceCommit?: string,
  now: Date = new Date(),
): Promise<SubmitOutcome> {
  const commit = typeof sourceCommit === "string" && COMMIT_RE.test(sourceCommit) ? sourceCommit : null;
  const mcpTools = phase === "catalog" ? await catalogMcpTools(analysisId, leaseToken, now) : null;
  const outcome = await db.transaction(async (tx): Promise<SubmitOutcome & { inserted?: number }> => {
    const analysis = requireLease(await lockLocal(tx, analysisId), leaseToken, now);
    const expected = currentPhase(analysis);
    if (phase !== expected) throw new LocalAnalysisError(`fase attesa: ${expected}`);

    const parsed = PHASE_SCHEMAS[phase].safeParse(result);
    if (!parsed.success) return { ok: false, issues: formatIssues(parsed.error.issues) };
    let data: unknown = parsed.data;
    if (phase === "catalog") {
      // Come nel percorso cloud: strumenti MCP esistenti e livelli non sotto quelli dichiarati
      const checked = checkCatalogAgainstMcp(data as CatalogResult, mcpTools);
      if (!checked.ok) return { ok: false, issues: checked.problems };
      data = checked.result;
    }

    await tx.insert(analysisPhaseResultsTable).values({ analysisId, phase, result: data, submittedAt: now });
    const inserted = await recordPhaseResult({ analysisId, appId: analysis.appId, phase, result: data }, tx);

    const entries = [logEntry(now, phase, `fase ${phase} consegnata dall'agente locale${inserted ? ` (${inserted} elementi)` : ""}`)];
    const expectedCommit = expectedCommits.get(analysisId) ?? null;
    if (commit && expectedCommit && !sameCommit(commit, expectedCommit)) {
      entries.push(logEntry(now, phase, `analizzato il commit ${commit}, atteso ${expectedCommit}`));
    }

    const nextPhase = PHASES[PHASES.indexOf(phase) + 1] ?? null;
    const changes: Partial<typeof analysesTable.$inferInsert> = {
      log: appendLog(analysis.log ?? [], entries),
      ...(commit ? { sourceCommit: commit } : {}),
      ...(phase === "map" ? { architectureMap: { ...(data as object) } } : {}),
    };
    if (nextPhase) {
      Object.assign(changes, { phase: nextPhase, leaseUntil: new Date(now.getTime() + LOCAL_LEASE_MS) });
    } else {
      Object.assign(changes, { status: "completed", finishedAt: now, ...leaseCleared });
    }
    await tx.update(analysesTable).set(changes).where(eq(analysesTable.id, analysisId));
    if (nextPhase) return { ok: true, nextPhase, inserted };
    return { ok: true, nextPhase: null, summary: await chapterCounts(tx, analysisId), inserted };
  });

  if (!outcome.ok) {
    logger.info({ analysisId, phase, issues: outcome.issues.length }, "Esito della fase locale non valido");
    return outcome;
  }
  const { inserted, ...rest } = outcome;
  logger.info({ analysisId, phase, inserted, completed: rest.nextPhase === null }, "Fase dell'analisi locale consegnata");
  if (rest.nextPhase === null) forgetLocalSources(analysisId);
  return rest;
}

// --- Lease: rinnovo, abbandono, rilascio, annullamento, scadenza ---------------------------------

/** Rinnova la lease (l'agente lavora ancora sulla fase). */
export async function pingLocalAnalysis(analysisId: number, leaseToken: string, now: Date = new Date()): Promise<{ leaseUntil: Date }> {
  return db.transaction(async (tx) => {
    requireLease(await lockLocal(tx, analysisId), leaseToken, now);
    const leaseUntil = new Date(now.getTime() + LOCAL_LEASE_MS);
    await tx.update(analysesTable).set({ leaseUntil }).where(eq(analysesTable.id, analysisId));
    return { leaseUntil };
  });
}

/** L'agente rinuncia: l'analisi si chiude come fallita con il suo motivo. */
export async function abandonLocalAnalysis(analysisId: number, leaseToken: string, reason: string, now: Date = new Date()): Promise<void> {
  const cleanReason = reason.trim();
  if (cleanReason.length === 0 || cleanReason.length > REASON_MAX_CHARS) throw new LocalAnalysisError(LOCAL_MESSAGES.invalidReason);
  await db.transaction(async (tx) => {
    const analysis = requireLease(await lockLocal(tx, analysisId), leaseToken, now);
    await tx
      .update(analysesTable)
      .set({
        status: "failed",
        error: `abbandonata dall'agente locale: ${cleanReason}`,
        finishedAt: now,
        log: appendLog(analysis.log ?? [], [logEntry(now, analysis.phase ?? "agente locale", "analisi abbandonata dall'agente locale")]),
        ...leaseCleared,
      })
      .where(eq(analysesTable.id, analysisId));
  });
  forgetLocalSources(analysisId);
  logger.info({ analysisId }, "Analisi locale abbandonata dall'agente");
}

const openLocal = (analysisId: number) =>
  and(eq(analysesTable.id, analysisId), eq(analysesTable.executor, "local"), inArray(analysesTable.status, ["queued", "running"]));

/** Console "Rilascia": lease azzerata, analisi di nuovo in coda. Null se non è un'analisi locale aperta. */
export async function releaseLocalAnalysis(analysisId: number, now: Date = new Date()): Promise<Analysis | null> {
  // Riga bloccata e UPDATE condizionato nella stessa transazione: stato e voce di log restano atomici
  return db.transaction(async (tx) => {
    const [current] = await tx.select().from(analysesTable).where(openLocal(analysisId)).for("update");
    if (!current) return null;
    const [row] = await tx
      .update(analysesTable)
      .set({
        status: "queued",
        log: appendLog(current.log ?? [], [logEntry(now, current.phase ?? "agente locale", "rilasciata dalla console: torna in coda")]),
        ...leaseCleared,
      })
      .where(openLocal(analysisId))
      .returning();
    return row ?? null;
  });
}

/** Console "Annulla": analisi chiusa come fallita. Null se non è un'analisi locale aperta. */
export async function cancelLocalAnalysis(analysisId: number, now: Date = new Date()): Promise<Analysis | null> {
  const row = await db.transaction(async (tx) => {
    const [current] = await tx.select().from(analysesTable).where(openLocal(analysisId)).for("update");
    if (!current) return null;
    const [updated] = await tx
      .update(analysesTable)
      .set({
        status: "failed",
        error: "annullata dalla console",
        finishedAt: now,
        log: appendLog(current.log ?? [], [logEntry(now, current.phase ?? "agente locale", "annullata dalla console")]),
        ...leaseCleared,
      })
      .where(openLocal(analysisId))
      .returning();
    return updated ?? null;
  });
  if (row) forgetLocalSources(analysisId);
  return row;
}

/** Le analisi locali in corso con la lease scaduta tornano in coda. Restituisce quante. */
export async function releaseExpiredLeases(now: Date = new Date()): Promise<number> {
  const expired = and(eq(analysesTable.executor, "local"), eq(analysesTable.status, "running"), lt(analysesTable.leaseUntil, now));
  return db.transaction(async (tx) => {
    // Righe bloccate con le stesse condizioni dell'UPDATE: ognuna si aggiorna con la sua voce di log
    const candidates = await tx.select().from(analysesTable).where(expired).for("update");
    let released = 0;
    for (const current of candidates) {
      const rows = await tx
        .update(analysesTable)
        .set({
          status: "queued",
          log: appendLog(current.log ?? [], [logEntry(now, current.phase ?? "agente locale", "lease scaduta: torna in coda")]),
          ...leaseCleared,
        })
        .where(and(eq(analysesTable.id, current.id), expired))
        .returning({ id: analysesTable.id });
      released += rows.length;
    }
    return released;
  });
}

/** Job delle lease scadute: ogni minuto; il timer non tiene in vita il processo. */
export function startLocalLeaseJob(): void {
  setInterval(() => {
    releaseExpiredLeases()
      .then((n) => {
        if (n > 0) logger.info({ count: n }, "Analisi locali con la lease scaduta rimesse in coda");
      })
      .catch((err: unknown) =>
        logger.error({ errName: err instanceof Error ? err.name : "unknown" }, "Rilascio delle lease scadute non riuscito"),
      );
  }, LOCAL_LEASE_JOB_MS).unref();
}
