// Orchestrazione di un'analisi dell'architetto, eseguita in background nel processo dell'API:
// carica le sorgenti (solo in memoria), esegue le sei fasi in ordine, salva mappa, elementi
// della proposta, log e token. Ogni uscita chiude l'analisi come completed, failed o
// interrupted: nessuna resta `running`.
//
// Il token GitHub (manuale, decifrato, o di installazione dell'App, ristretto al repo) esiste solo
// in memoria subito prima del download e non compare mai in log, `error`, `sources` o eccezioni.
// Degli errori sconosciuti non si salva il messaggio (potrebbe contenere URL o dati): solo un
// testo generico in italiano.

import { setTimeout as sleep } from "node:timers/promises";
import { and, desc, eq, inArray, lt, notInArray, sql } from "drizzle-orm";
import type { StaleWorkFilter } from "../live-work";
import { APIConnectionTimeoutError } from "openai";
import type { ChatCompletionMessageParam, ChatCompletionTool } from "openai/resources/chat/completions";
import {
  db,
  analysesTable,
  analysisItemsTable,
  appArchitectureTable,
  appsTable,
  evolutionRoundsTable,
  type Analysis,
  type AnalysisLogEntry,
  type AnalysisSources,
  type App,
} from "@workspace/db";
import type { ChatResult } from "../ai/chat-types";
import { NODE_MODEL_NOT_ALLOWED } from "../ai/choice";
import { ProviderError } from "../ai/discovery";
import { errorLogFields, errorStatus, ModelAccessError, modelChat as executorChat, resolveModel, type ResolvedModel } from "../ai/executor";
import { logger } from "../logger";
import { decryptSecret } from "../secrets";
import { GITHUB_MESSAGES, GithubError, forgetInstallationTokens, installationToken } from "../github/app";
import { githubConfig, type GithubConfig } from "../github/config";
import { loadAppConnection } from "../tools/catalog";
import type { McpToolInfo } from "../tools/mcp-client";
import { EVOLUTION_MESSAGES } from "../evolution/messages";
import { itemTitle } from "../plan-chat/context";
import { latestCompletedAnalysisId, loadPlanItems } from "../plan-chat/plan-items";
import { registerAnalysisAbort, releaseAnalysisAbort } from "./abort";
import { hasVerifiedNotes, runBestPracticeStep } from "../best-practice/analysis-step";
import { loadMcpSource } from "./mcp-source";
import { EVOLUTION_PHASE_SHARES, PHASE_TOKEN_SHARES, runPhase, type PhaseBudget } from "./phase-loop";
import { existingToolsForPrompt, recordPhaseResult } from "./phase-record";
import { chatPlannedItems } from "./planned";
import { phasePrompt, SYSTEM_BASE } from "./prompts";
import { personalInstructionsBlock, withPersonalInstructions } from "../characters/personal-instructions";
import { buildRepoMap } from "./repo-map";
import { PHASES, type CatalogResult, type PhaseName } from "./schemas";
import { SourceTree, SourceTreeError } from "./source-tree";
import { fetchGithubTree, fetchOpenApi, SourceError, type OpenApiDoc } from "./sources";

export const ANALYSIS_DEFAULT_MAX_TOKENS = 1_000_000;
export const ANALYSIS_MAX_MS = 1_800_000;
/** Analisi cloud senza modello (400 all'avvio; difesa anche qui). */
export const CHOOSE_MODEL = "scegli un modello";
/** Voci massime del log di un'analisi: si tengono le più recenti. */
export const ANALYSIS_LOG_MAX = 500;

/** Fasi eseguite per modalità: l'analisi ridotta del ciclo di evoluzione salta map, capabilities, catalog e agents. */
export const PHASES_BY_MODE: Record<"full" | "evolution", readonly PhaseName[]> = {
  full: PHASES,
  evolution: ["completion", "evolution"],
};
/** Tetti dell'analisi ridotta (`mode = evolution`), al posto di ANALYSIS_DEFAULT_MAX_TOKENS e ANALYSIS_MAX_MS. */
export const EVOLUTION_ANALYSIS_LIMITS = { maxTokens: 150_000, maxMs: 900_000 } as const;
/** Titoli delle voci rifiutate dei giri precedenti del ciclo passati al modello, al massimo. */
const REJECTED_TITLES_MAX = 50;

// --- Fine delle analisi: avvisi a chi aspetta (es. il ciclo di evoluzione) ---

type AnalysisFinishedListener = (analysisId: number) => void | Promise<void>;
const finishedListeners: AnalysisFinishedListener[] = [];

/** Chiamato a ogni fine di un'analisi cloud presa in carico, con qualunque esito, dopo la chiusura. */
export function onAnalysisFinished(listener: AnalysisFinishedListener): void {
  finishedListeners.push(listener);
}

/** Solo per i test: toglie tutti i listener. */
export function clearAnalysisFinishedListeners(): void {
  finishedListeners.length = 0;
}

function notifyFinished(analysisId: number): void {
  // Senza attesa: un listener lento non trattiene l'analisi; errori sincroni e promesse rifiutate finiscono nel log
  for (const listener of finishedListeners) {
    void Promise.resolve()
      .then(() => listener(analysisId))
      .catch((err: unknown) => {
        logger.error({ analysisId, errName: err instanceof Error ? err.name : "unknown" }, "Avviso di fine analisi non riuscito");
      });
  }
}

/**
 * Motivo del rifiuto dell'ultimo «Porta in produzione» nei giri precedenti dello stesso ciclo (3c): nota dell'utente o resoconto
 * del collaudo (marcato come tale), la più recente,
 * null se non ce n'è.
 */
async function releaseNoteForRound(roundId: number): Promise<string | null> {
  const [round] = await db
    .select({ cycleId: evolutionRoundsTable.cycleId, number: evolutionRoundsTable.number })
    .from(evolutionRoundsTable)
    .where(eq(evolutionRoundsTable.id, roundId))
    .limit(1);
  if (!round) return null;
  const [prev] = await db
    .select({ note: evolutionRoundsTable.rejectionNote })
    .from(evolutionRoundsTable)
    .where(
      and(
        eq(evolutionRoundsTable.cycleId, round.cycleId),
        lt(evolutionRoundsTable.number, round.number),
        sql`${evolutionRoundsTable.rejectionNote} is not null`,
      ),
    )
    .orderBy(desc(evolutionRoundsTable.number))
    .limit(1);
  return prev?.note ?? null;
}

/**
 * Titoli delle voci rifiutate dall'utente (`discarded`) nelle analisi dei giri dello stesso ciclo del
 * giro dato, dalle più recenti, al massimo REJECTED_TITLES_MAX.
 */
async function rejectedTitlesForRound(roundId: number): Promise<string[]> {
  const [round] = await db
    .select({ cycleId: evolutionRoundsTable.cycleId })
    .from(evolutionRoundsTable)
    .where(eq(evolutionRoundsTable.id, roundId))
    .limit(1);
  if (!round) return [];
  const rows = await db
    .select({ chapter: analysisItemsTable.chapter, payload: analysisItemsTable.payload })
    .from(analysisItemsTable)
    .innerJoin(analysesTable, eq(analysesTable.id, analysisItemsTable.analysisId))
    .innerJoin(evolutionRoundsTable, eq(evolutionRoundsTable.id, analysesTable.evolutionRoundId))
    .where(
      and(
        eq(evolutionRoundsTable.cycleId, round.cycleId),
        eq(analysisItemsTable.status, "discarded"),
        inArray(analysisItemsTable.chapter, ["endpoint", "completion", "evolution"]),
      ),
    )
    .orderBy(desc(analysisItemsTable.id))
    .limit(REJECTED_TITLES_MAX);
  return rows.map((r) => itemTitle(r.chapter as "endpoint" | "completion" | "evolution", r.payload));
}

/**
 * Titoli delle voci del piano dell'App (`loadPlanItems` sulla base: analisi completa più giri del ciclo) ancora in attesa
 * di decisione, capitoli completion ed evolution, al massimo REJECTED_TITLES_MAX: l'analisi ridotta non le ripropone.
 */
async function pendingPlanTitles(appId: number): Promise<string[]> {
  const base = await latestCompletedAnalysisId(appId);
  if (base === null) return [];
  const items = await loadPlanItems(base, appId);
  return items
    .filter((i) => i.status === "pending" && (i.chapter === "completion" || i.chapter === "evolution"))
    .slice(0, REJECTED_TITLES_MAX)
    .map((i) => itemTitle(i.chapter as "completion" | "evolution", i.payload));
}

// Ogni chiamata al modello dura almeno 1 s, poi la limita la scadenza dell'analisi
const MIN_MODEL_CALL_MS = 1_000;
// Tetto della singola richiesta al modello: gli esiti delle fasi (es. il catalogo) sono JSON lunghi
// e i 120 s delle run degli agenti non bastano. Il limite effettivo è min(questo, tempo rimasto).
export const ARCHITECT_MODEL_TIMEOUT_MS = 300_000;
// Nuovi tentativi: l'SDK non ne fa (maxRetries 0), altrimenti ritenterebbe anche i timeout e un
// modello lento costerebbe 2-3 volte l'attesa. Qui si ritenta solo per errori di rete diversi dal
// timeout e per le risposte 5xx, con pause crescenti (un provider sovraccarico, es. Gemini con 500/503,
// spesso torna dopo qualche decina di secondi) e sempre entro la scadenza dell'analisi.
const TRANSIENT_RETRY_DELAYS_MS = [5_000, 15_000, 30_000, 60_000];
// Limite di richieste del provider (429, es. piano gratuito di Gemini): si aspetta e si riprova fino a
// queste volte, con l'attesa indicata dal provider o con queste pause, sempre entro la scadenza
// dell'analisi. Le richieste rifiutate non costano.
const RATE_LIMIT_DELAYS_MS = [15_000, 30_000, 60_000, 60_000, 60_000];
// Tetto dei token generati per singola risposta (gli esiti delle fasi possono essere lunghi)
const MAX_COMPLETION_TOKENS = 16_000;
const MODEL_TEMPERATURE = 0.2;
// Il log si scrive nel DB a blocchi: ogni LOG_FLUSH_EVERY voci e a ogni fine fase, non a ogni chiamata
const LOG_FLUSH_EVERY = 10;

const GENERIC_ERROR = "Errore interno durante l'analisi.";
const INTERRUPTED_ERROR = "Analisi interrotta dal riavvio del server.";

export interface StartAnalysisOptions {
  /** Archivio caricato dall'utente: resta solo in memoria. */
  zip?: Uint8Array;
  /** Solo per i test: host delle API GitHub (token manuale). */
  githubApiBase?: string;
  /** Solo per i test: configurazione della GitHub App (null = non configurata); default githubConfig(). */
  githubConfig?: GithubConfig | null;
  /** Solo per i test: durata massima dell'analisi (default ANALYSIS_MAX_MS). */
  maxMs?: number;
  /** Solo per i test: tetto della singola chiamata al modello (default ARCHITECT_MODEL_TIMEOUT_MS). */
  modelTimeoutMs?: number;
  /** Solo per i test: pause tra i nuovi tentativi dopo un 5xx o un errore di rete (default TRANSIENT_RETRY_DELAYS_MS). */
  transientRetryDelaysMs?: number[];
  /** Solo per i test: pause tra i nuovi tentativi dopo un 429 (default RATE_LIMIT_DELAYS_MS). */
  rateLimitDelaysMs?: number[];
  /** Solo per i test: orologio. */
  now?: () => number;
}

/** Aggiunge voci al log tenendo al massimo ANALYSIS_LOG_MAX voci, le più recenti. */
export function appendLog(log: AnalysisLogEntry[], entries: AnalysisLogEntry[]): AnalysisLogEntry[] {
  const next = log.concat(entries);
  return next.length > ANALYSIS_LOG_MAX ? next.slice(next.length - ANALYSIS_LOG_MAX) : next;
}

/** Errore con messaggio in italiano, già sicuro da salvare in `error`. */
class AnalysisError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AnalysisError";
  }
}

const BRANCH_NOT_FOUND = "repository o branch non trovato: controlla il branch nelle sorgenti dell'app";

/**
 * Codice dal repo tramite l'installazione della GitHub App: token ristretto al repo e a
 * `contents: read`, generato subito prima del download. 401 sul download con quel token vuol dire
 * accesso revocato: si scarta il token in cache e si usa il messaggio della spec; 404 vuol dire
 * repo o branch inesistente.
 */
async function fetchViaInstallation(app: App & { sourceRepo: string }, installationId: number, opts: StartAnalysisOptions): Promise<SourceTree> {
  const cfg = opts.githubConfig !== undefined ? opts.githubConfig : githubConfig();
  if (!cfg) throw new AnalysisError(GITHUB_MESSAGES.notConfigured);
  let token: string;
  try {
    token = await installationToken(cfg, installationId, { repo: app.sourceRepo });
  } catch (err) {
    if (err instanceof GithubError) throw new AnalysisError(err.message);
    throw err;
  }
  try {
    return await fetchGithubTree({ repo: app.sourceRepo, branch: app.sourceBranch, token, apiBase: cfg.apiBase });
  } catch (err) {
    if (err instanceof SourceError && err.status === 401) {
      forgetInstallationTokens(installationId);
      throw new AnalysisError(GITHUB_MESSAGES.noAccess);
    }
    // Il token appena emesso è ristretto proprio a questo repo: l'installazione lo vede, quindi un
    // 404 vuol dire repo o branch inesistente, non accesso perso (il token resta valido)
    if (err instanceof SourceError && err.status === 404) throw new AnalysisError(BRANCH_NOT_FOUND);
    throw err;
  }
}

function safeMessage(err: unknown): string {
  if (err instanceof AnalysisError || err instanceof SourceError || err instanceof SourceTreeError) {
    return err.message;
  }
  return GENERIC_ERROR;
}

function formatDuration(ms: number): string {
  return ms >= 60_000 ? `${Math.round(ms / 60_000)} minuti` : `${Math.round(ms / 100) / 10} s`;
}

// --- Stato in scrittura: log, fase e token, salvati a blocchi -----------------------------------

/**
 * Costo dell'analisi: somma dei costi delle chiamate; parziale (null) se una chiamata con token non
 * ha costo (prezzo mancante o vecchio gateway).
 */
export class CostTracker {
  private total = 0;
  private partial = false;
  private calls = 0;

  add(reply: ChatResult & { costUsd?: number | null }): void {
    this.calls += 1;
    if (reply.costUsd == null) {
      if (reply.promptTokens + reply.completionTokens > 0) this.partial = true;
    } else {
      this.total += reply.costUsd;
    }
  }

  /** Costo già calcolato fuori da una chiamata al modello (es. ricerche web); null = prezzo mancante: costo parziale. */
  addUsd(costUsd: number | null): void {
    this.calls += 1;
    if (costUsd === null) this.partial = true;
    else this.total += costUsd;
  }

  /** Valore per la colonna numeric: null se parziale o senza chiamate. */
  value(): string | null {
    if (this.partial || this.calls === 0 || !Number.isFinite(this.total)) return null;
    return String(Math.round(this.total * 1e8) / 1e8);
  }
}

class ProgressWriter {
  private log: AnalysisLogEntry[];
  private unsaved = 0;
  private chain: Promise<void> = Promise.resolve();
  phase: PhaseName | null = null;

  constructor(
    private readonly analysisId: number,
    initial: AnalysisLogEntry[],
    private readonly budget: PhaseBudget,
    private readonly cost: CostTracker,
  ) {
    this.log = initial;
  }

  /** Voce di log della fase corrente; la scrittura nel DB avviene a blocchi. */
  add(message: string): void {
    this.log = appendLog(this.log, [{ at: new Date().toISOString(), phase: this.phase ?? "sorgenti", message }]);
    this.unsaved += 1;
    if (this.unsaved >= LOG_FLUSH_EVERY) void this.flush().catch(() => {});
  }

  /** Scrive log, fase e token; le scritture sono in fila, mai sovrapposte. */
  flush(extra: Partial<typeof analysesTable.$inferInsert> = {}): Promise<void> {
    this.unsaved = 0;
    const snapshot = {
      log: this.log,
      phase: this.phase,
      tokensUsed: Math.round(this.budget.tokensUsed),
      cachedTokens: this.budget.cachedTokens,
      costUsd: this.cost.value(),
      ...extra,
    };
    const write = async () => {
      await db.update(analysesTable).set(snapshot).where(eq(analysesTable.id, this.analysisId));
    };
    const next = this.chain.then(write, write);
    // La catena prosegue anche se una scrittura fallisce; chi attende `flush` vede l'errore
    this.chain = next.catch((err: unknown) => {
      logger.error({ analysisId: this.analysisId, errName: err instanceof Error ? err.name : "unknown" }, "Scrittura del log dell'analisi non riuscita");
    });
    return next;
  }

  /** Attende le scritture in corso. */
  settle(): Promise<void> {
    return this.chain;
  }
}

// --- Sorgenti -------------------------------------------------------------------------------

interface LoadedSources {
  tree: SourceTree | null;
  openapi: OpenApiDoc | null;
  mcpTools: McpToolInfo[] | null;
  sources: AnalysisSources;
}

async function loadSources(app: App, opts: StartAnalysisOptions, log: (m: string) => void): Promise<LoadedSources> {
  let tree: SourceTree | null = null;
  let code: AnalysisSources["code"] = "none";
  try {
    if (opts.zip) {
      tree = SourceTree.fromZip(opts.zip, { stripTopFolder: true });
      code = "zip";
      log(`codice: archivio zip (${tree.fileCount} file)`);
    } else if (app.sourceType === "github" && app.sourceInstallationId != null) {
      // Tramite l'installazione della GitHub App: nessun token manuale
      if (!app.sourceRepo) throw new AnalysisError("sorgente GitHub senza repo: imposta owner/nome nelle sorgenti dell'app");
      tree = await fetchViaInstallation({ ...app, sourceRepo: app.sourceRepo }, app.sourceInstallationId, opts);
      code = "github";
      log(`codice: GitHub ${app.sourceRepo} tramite l'App (${tree.fileCount} file)`);
    } else if (app.sourceType === "github") {
      if (!app.sourceRepo) throw new AnalysisError("sorgente GitHub senza repo: imposta owner/nome nelle sorgenti dell'app");
      if (!app.sourceTokenEnc) throw new AnalysisError("sorgente GitHub senza token: imposta il token nelle sorgenti dell'app");
      let token: string;
      try {
        token = decryptSecret(app.sourceTokenEnc);
      } catch {
        throw new AnalysisError("token GitHub non leggibile: reimpostalo nelle sorgenti dell'app");
      }
      tree = await fetchGithubTree({
        repo: app.sourceRepo,
        branch: app.sourceBranch,
        token,
        ...(opts.githubApiBase ? { apiBase: opts.githubApiBase } : {}),
      });
      code = "github";
      log(`codice: GitHub ${app.sourceRepo}${app.sourceBranch ? ` (${app.sourceBranch})` : ""} (${tree.fileCount} file)`);
    } else if (app.sourceType === "zip") {
      throw new AnalysisError("archivio zip non fornito: carica lo zip del codice per avviare l'analisi");
    } else {
      log("codice: nessuno");
    }

    // OpenAPI: unica chiamata verso l'app (GET, senza credenziali)
    const conn = await loadAppConnection(app.id);
    const baseUrls = [conn.internalBaseUrl, conn.baseUrl].filter((u): u is string => !!u);
    const openapi = await fetchOpenApi({ openapiUrl: app.openapiUrl, baseUrls });
    log(openapi ? `OpenAPI: ${openapi.operations.length} operazioni` : "OpenAPI: non trovato");

    // Elenco MCP (tools/list), se l'app ha un server MCP: un server spento non ferma l'analisi
    const mcpTools = await loadMcpSource(conn, log);

    const description = !!app.functionalDescription?.trim();
    log(description ? "descrizione funzionale: presente" : "descrizione funzionale: assente");
    return { tree, openapi, mcpTools, sources: { code, openapi: openapi !== null, mcp: mcpTools !== null, description } };
  } catch (err) {
    await tree?.dispose();
    throw err;
  }
}

// --- Chiamata al modello con la scadenza dell'analisi ----------------------------------------

/** Durata breve in secondi per i messaggi: "300 s", oppure "0.3 s" sotto il secondo. */
function formatSeconds(ms: number): string {
  return ms >= 1_000 ? `${Math.round(ms / 1_000)} s` : `${Math.round(ms / 100) / 10} s`;
}

/**
 * Errori transitori per cui vale un nuovo tentativo: `unreachable` dell'esecutore dei modelli senza stato
 * (rete, risposta malformata) o con stato 5xx; mai i 3xx, i 4xx, le chiavi non valide né i timeout (che
 * l'esecutore non converte).
 */
function isRetryable(err: unknown): boolean {
  return err instanceof ProviderError && err.kind === "unreachable" && (err.status === null || err.status >= 500);
}

interface ModelChatOptions {
  /** Modello risolto dell'analisi (account AI). */
  resolved: ResolvedModel;
  cost: CostTracker;
  analysisId: number;
  deadline: number;
  maxMs: number;
  timeoutMs: number;
  transientRetryDelaysMs: number[];
  rateLimitDelaysMs: number[];
  log: (message: string) => void;
  now: () => number;
  /** Segnale di annullamento dell'analisi (abortAnalysis). */
  abortSignal: AbortSignal;
}

/**
 * Analisi ancora `running` nel DB: «Ferma» chiude la riga anche quando l'analisi gira in un altro processo o arriva in
 * mezzo alla presa in carico (il segnale in memoria non c'è). Una lettura per chiave primaria prima di ogni chiamata;
 * un errore del DB nella lettura si registra (solo il nome) e non ferma l'analisi.
 */
export async function assertStillRunning(analysisId: number): Promise<void> {
  let status: string | undefined;
  try {
    const [row] = await db.select({ status: analysesTable.status }).from(analysesTable).where(eq(analysesTable.id, analysisId)).limit(1);
    status = row?.status;
  } catch (err) {
    // Errore passeggero del DB: il controllo è solo una sicurezza in più, l'analisi prosegue (il segnale in memoria resta)
    logger.warn({ analysisId, errName: err instanceof Error ? err.name : typeof err }, "Controllo dello stato dell'analisi non riuscito");
    return;
  }
  if (status !== "running") throw new AnalysisError(EVOLUTION_MESSAGES.analysisStopped);
}

function architectChat({
  resolved,
  cost,
  analysisId,
  deadline,
  maxMs,
  timeoutMs,
  transientRetryDelaysMs,
  rateLimitDelaysMs,
  log,
  now,
  abortSignal,
}: ModelChatOptions) {
  return async (messages: ChatCompletionMessageParam[], tools: ChatCompletionTool[]): Promise<ChatResult> => {
    if (abortSignal.aborted) throw new AnalysisError(EVOLUTION_MESSAGES.analysisStopped);
    await assertStillRunning(analysisId);
    // La chiamata non può superare la scadenza complessiva (minimo 1 s) e si ferma con l'annullamento
    const timeout = AbortSignal.timeout(Math.max(MIN_MODEL_CALL_MS, deadline - now()));
    const signal = AbortSignal.any([timeout, abortSignal]);
    const options = {
      messages,
      tools,
      caller: "architect",
      maxTokens: MAX_COMPLETION_TOKENS,
      temperature: MODEL_TEMPERATURE,
      signal,
      timeoutMs,
      maxRetries: 0,
    };
    const send = async (): Promise<ChatResult> => {
      const reply = await executorChat(resolved, options);
      cost.add(reply);
      return reply;
    };
    // Limite di richieste (429) e errori transitori (5xx, rete): attesa (quella del provider o la pausa
    // successiva della propria serie) e nuovo tentativo, finché la serie ha tentativi e l'attesa finisce
    // prima della scadenza; altrimenti l'errore passa così com'è. Le due serie si contano a parte.
    const call = async (): Promise<ChatResult> => {
      let rateAttempts = 0;
      let transientAttempts = 0;
      for (;;) {
        try {
          return await send();
        } catch (err) {
          if (signal.aborted) throw err;
          const seconds = (ms: number) => Math.max(1, Math.ceil(ms / 1000));
          let wait: number;
          if (err instanceof ProviderError && err.kind === "rate") {
            if (rateAttempts >= rateLimitDelaysMs.length) throw err;
            wait = err.retryAfterMs ?? rateLimitDelaysMs[rateAttempts]!;
            if (now() + wait >= deadline) throw err;
            rateAttempts += 1;
            log(`limite di richieste del provider: nuovo tentativo tra ${seconds(wait)} s (${rateAttempts} di ${rateLimitDelaysMs.length})`);
          } else if (isRetryable(err)) {
            if (transientAttempts >= transientRetryDelaysMs.length) throw err;
            wait = transientRetryDelaysMs[transientAttempts]!;
            if (now() + wait >= deadline) throw err;
            transientAttempts += 1;
            const status = errorStatus(err);
            const cause = status === null ? "errore di rete" : `HTTP ${status}`;
            log(`provider non raggiungibile (${cause}): nuovo tentativo tra ${seconds(wait)} s (${transientAttempts} di ${transientRetryDelaysMs.length})`);
            logger.warn({ analysisId, ...errorLogFields(err) }, "Chiamata al modello dell'architetto non riuscita: nuovo tentativo");
          } else {
            throw err;
          }
          await sleep(wait, undefined, { signal });
        }
      }
    };
    let reply: ChatResult;
    try {
      reply = await call();
    } catch (err) {
      if (abortSignal.aborted) throw new AnalysisError(EVOLUTION_MESSAGES.analysisStopped);
      // Messaggi propri: quelli dell'SDK potrebbero contenere URL
      if (signal.aborted) {
        throw new AnalysisError(`tempo massimo dell'analisi (${formatDuration(maxMs)}) scaduto durante la chiamata al modello`);
      }
      logger.warn({ analysisId, ...errorLogFields(err) }, "Chiamata al modello dell'architetto non riuscita");
      if (err instanceof APIConnectionTimeoutError) {
        throw new AnalysisError(`il modello non ha risposto entro ${formatSeconds(timeoutMs)} (riprova o scegli un modello più veloce)`);
      }
      // Esecutore dei modelli: messaggio fisso già in italiano e specifico (credito, chiave, HTTP 400…)
      if (err instanceof ProviderError) throw new AnalysisError(err.message);
      throw new AnalysisError("chiamata al modello non riuscita");
    }
    // Annullamento arrivato a chiamata conclusa: la fase non prosegue
    if (abortSignal.aborted) throw new AnalysisError(EVOLUTION_MESSAGES.analysisStopped);
    return reply;
  };
}

// --- Avvio -----------------------------------------------------------------------------------

/**
 * Esegue un'analisi `queued` fino alla fine. Da chiamare in background: non lancia mai.
 * Se l'analisi non esiste o non è `queued` (già presa in carico) non fa nulla.
 */
export async function startAnalysis(analysisId: number, opts: StartAnalysisOptions = {}): Promise<void> {
  const now = opts.now ?? Date.now;

  let analysis: Analysis | undefined;
  try {
    [analysis] = await db
      .update(analysesTable)
      .set({ status: "running" })
      .where(and(eq(analysesTable.id, analysisId), eq(analysesTable.status, "queued")))
      .returning();
  } catch (err) {
    logger.error({ analysisId, errName: err instanceof Error ? err.name : "unknown" }, "Avvio dell'analisi non riuscito");
    return;
  }
  if (!analysis) return;

  const evolution = analysis.mode === "evolution";
  const maxMs = opts.maxMs ?? (evolution ? EVOLUTION_ANALYSIS_LIMITS.maxMs : ANALYSIS_MAX_MS);
  const maxTokens = evolution ? Math.min(analysis.maxTokens, EVOLUTION_ANALYSIS_LIMITS.maxTokens) : analysis.maxTokens;
  const abortSignal = registerAnalysisAbort(analysisId);
  const budget: PhaseBudget = { tokensUsed: 0, cachedTokens: 0, maxTokens, deadline: now() + maxMs };
  const cost = new CostTracker();
  const progress = new ProgressWriter(analysisId, analysis.log ?? [], budget, cost);
  const log = (message: string) => progress.add(message);
  let tree: SourceTree | null = null;
  let closed = false;

  /** Chiusura condizionata: solo un'analisi ancora `running`. */
  const close = async (status: "completed" | "failed", error: string | null) => {
    await progress.settle();
    await db
      .update(analysesTable)
      .set({ status, error, finishedAt: new Date() })
      .where(and(eq(analysesTable.id, analysisId), eq(analysesTable.status, "running")));
    closed = true;
  };

  try {
    const [app] = await db.select().from(appsTable).where(eq(appsTable.id, analysis.appId)).limit(1);
    if (!app) throw new AnalysisError("app non trovata");

    // Modello dell'analisi risolto una volta all'avvio (chi l'ha avviata l'ha già scelto tra i suoi).
    // La chiave resta in memoria nell'oggetto risolto, mai copiato.
    // Un'analisi cloud senza modello non parte.
    if (analysis.aiModelId === null) throw new AnalysisError(CHOOSE_MODEL);
    let resolved: ResolvedModel;
    try {
      resolved = await resolveModel(analysis.aiModelId, { userId: null, mustOwn: false });
    } catch (err) {
      if (err instanceof ModelAccessError || err instanceof ProviderError) throw new AnalysisError(err.message);
      throw err;
    }
    // Scelta già rifiutata all'avvio; un'analisi accodata prima di quel controllo non chiama il nodo
    if (resolved.kind !== "openai_compatible") throw new AnalysisError(NODE_MODEL_NOT_ALLOWED);

    // Analisi ridotta: sintesi e mappa dall'architettura dell'App (sottoprogetto 1), al posto delle prime fasi
    let architectureSummary: string | null = null;
    let savedRepoMap: string | null = null;
    let rejectedTitles: string[] = [];
    let pendingTitles: string[] = [];
    let releaseRejectionNote: string | null = null;
    if (evolution) {
      const [arch] = await db
        .select({ summary: appArchitectureTable.summary, repoMap: appArchitectureTable.repoMap })
        .from(appArchitectureTable)
        .where(eq(appArchitectureTable.appId, app.id))
        .limit(1);
      if (!arch?.summary?.trim()) throw new AnalysisError(EVOLUTION_MESSAGES.waitingArchitecture);
      architectureSummary = arch.summary;
      savedRepoMap = arch.repoMap ?? "";
      rejectedTitles = analysis.evolutionRoundId === null ? [] : await rejectedTitlesForRound(analysis.evolutionRoundId);
      pendingTitles = await pendingPlanTitles(app.id);
      releaseRejectionNote = analysis.evolutionRoundId === null ? null : await releaseNoteForRound(analysis.evolutionRoundId);
      log(
        `analisi ridotta del ciclo di evoluzione: ${rejectedTitles.length} voci rifiutate nei giri precedenti, ${pendingTitles.length} in attesa`,
      );
    }

    const loaded = await loadSources(app, opts, log);
    tree = loaded.tree;
    const { openapi, mcpTools, sources } = loaded;
    // Mappa calcolata una volta (o quella dell'architettura); salvata subito, così resta anche se una fase fallisce
    const repoMap = savedRepoMap ?? buildRepoMap(tree, openapi);
    await progress.flush({ sources, architectureMap: { repoMap } });

    // Senza codice, OpenAPI né elenco MCP i tool derivano solo dalla descrizione: vanno sempre verificati
    const forceVerification = sources.code === "none" && !sources.openapi && !sources.mcp;
    const chat = architectChat({
      resolved,
      cost,
      analysisId,
      deadline: budget.deadline,
      maxMs,
      timeoutMs: opts.modelTimeoutMs ?? ARCHITECT_MODEL_TIMEOUT_MS,
      transientRetryDelaysMs: opts.transientRetryDelaysMs ?? TRANSIENT_RETRY_DELAYS_MS,
      rateLimitDelaysMs: opts.rateLimitDelaysMs ?? RATE_LIMIT_DELAYS_MS,
      log,
      now,
      abortSignal,
    });
    const previous: Partial<Record<PhaseName, unknown>> = {};
    const alreadyPlanned = await chatPlannedItems(app.id, analysisId);
    // Note del passo `best_practice` (eseguito una volta, prima di completion)
    let bestPracticeNotes: string | null = null;

    for (const phase of PHASES_BY_MODE[analysis.mode]) {
      if (abortSignal.aborted) throw new AnalysisError(EVOLUTION_MESSAGES.analysisStopped);
      progress.phase = phase;
      if (phase === "completion" && analysis.bestPractice) {
        log("verifica delle best practice");
        await progress.flush();
        const notes = await runBestPracticeStep({
          analysisId,
          userId: resolved.ownerUserId,
          resolved,
          app,
          mapResult: previous.map ?? null,
          cost,
          budget,
          now,
        });
        log(hasVerifiedNotes(notes) ? "best practice verificate" : "best practice non verificate");
        await progress.flush({ bestPracticeNotes: notes });
        if (hasVerifiedNotes(notes)) bestPracticeNotes = notes;
      }
      log(`inizio fase ${phase}`);
      await progress.flush();

      const user = phasePrompt(phase, {
        appName: app.name,
        baseUrl: app.baseUrl,
        functionalDescription: app.functionalDescription,
        hasCode: tree !== null,
        hasOpenApi: openapi !== null,
        hasMcp: mcpTools !== null,
        repoMap,
        previous,
        alreadyPlanned,
        existingTools: phase === "catalog" ? await existingToolsForPrompt(app.id) : undefined,
        ...(evolution ? { architectureSummary, rejectedTitles, pendingTitles, releaseRejectionNote } : {}),
        bestPracticeNotes,
      });
      // Quota morbida della fase: solo il sollecito a consegnare; il tetto rigido resta il totale
      const share = evolution ? (EVOLUTION_PHASE_SHARES as Partial<Record<PhaseName, number>>)[phase]! : PHASE_TOKEN_SHARES[phase];
      const phaseQuota = Math.floor(share * budget.maxTokens);
      const outcome = await runPhase({
        phase,
        system: withPersonalInstructions(SYSTEM_BASE, await personalInstructionsBlock(resolved.ownerUserId, "lucius")),
        user,
        tree,
        openapi,
        mcpTools,
        chat,
        budget,
        phaseQuota,
        contextTokens: resolved.contextTokens,
        completionReserve: MAX_COMPLETION_TOKENS,
        log,
        now,
      });
      if (!outcome.ok) {
        log(`fase ${phase} non riuscita`);
        await progress.flush();
        // Un annullamento durante la fase arriva come errore della chiamata: vale il messaggio fisso
        await close("failed", abortSignal.aborted ? EVOLUTION_MESSAGES.analysisStopped : outcome.error);
        return;
      }

      let result = outcome.result;
      if (phase === "catalog" && forceVerification) {
        const catalog = result as CatalogResult;
        result = { ...catalog, tools: catalog.tools.map((t) => ({ ...t, needsVerification: true })) };
      }
      previous[phase] = result;

      // Annullamento arrivato dopo l'ultima chiamata: nessuna voce scritta
      if (abortSignal.aborted) throw new AnalysisError(EVOLUTION_MESSAGES.analysisStopped);
      await assertStillRunning(analysisId);
      // Elementi della fase in un'unica INSERT, con `position` che prosegue nell'analisi
      const inserted = await recordPhaseResult({ analysisId, appId: app.id, phase, result });

      log(`fase ${phase} conclusa${inserted ? ` (${inserted} elementi)` : ""}`);
      await progress.flush(phase === "map" ? { architectureMap: { ...(result as object), repoMap } } : {});
    }

    if (abortSignal.aborted) throw new AnalysisError(EVOLUTION_MESSAGES.analysisStopped);
    await close("completed", null);
  } catch (err) {
    if (!(err instanceof AnalysisError || err instanceof SourceError || err instanceof SourceTreeError)) {
      logger.error({ analysisId, errName: err instanceof Error ? err.name : "unknown" }, "Analisi interrotta da un errore inatteso");
    }
    try {
      log("analisi non riuscita");
      await progress.flush().catch(() => {});
      await close("failed", safeMessage(err));
    } catch {
      // gestito nel finally
    }
  } finally {
    await tree?.dispose().catch(() => {});
    if (!closed) {
      // Ultimo tentativo: nessuna analisi resta `running`
      await db
        .update(analysesTable)
        .set({ status: "failed", error: GENERIC_ERROR, finishedAt: new Date() })
        .where(and(eq(analysesTable.id, analysisId), eq(analysesTable.status, "running")))
        .catch((err: unknown) =>
          logger.error({ analysisId, errName: err instanceof Error ? err.name : "unknown" }, "Chiusura dell'analisi non riuscita"),
        );
    }
    releaseAnalysisAbort(analysisId);
    notifyFinished(analysisId);
  }
}

/**
 * Le analisi cloud girano nel processo dell'API: se il processo si ferma (riavvio, container vecchio spento durante un
 * deploy) quelle in coda o in corso non finiranno mai e bloccherebbero l'App (un'analisi alla volta). Si chiudono come
 * `interrupted`; gli elementi già salvati restano. Con `filter` (avvio e giro periodico) solo quelle create prima della
 * soglia (un'analisi cloud parte subito dopo la creazione: `created_at` vale come inizio) e mai quelle di questo processo.
 * Senza filtro (test) tutte. Le analisi locali no: le esegue l'agente, che riprende con la sua lease (o la perde allo scadere).
 */
export async function failInterruptedAnalyses(filter?: StaleWorkFilter): Promise<number> {
  const rows = await db
    .update(analysesTable)
    .set({ status: "interrupted", error: INTERRUPTED_ERROR, finishedAt: new Date() })
    .where(
      and(
        eq(analysesTable.executor, "cloud"),
        inArray(analysesTable.status, ["queued", "running"]),
        filter ? lt(analysesTable.createdAt, filter.olderThan) : undefined,
        filter && filter.exclude.length > 0 ? notInArray(analysesTable.id, filter.exclude) : undefined,
      ),
    )
    .returning({ id: analysesTable.id });
  return rows.length;
}
