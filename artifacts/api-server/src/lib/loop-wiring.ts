import { APIConnectionTimeoutError, APIUserAbortError } from "openai";
import type { ChatCompletionTool } from "openai/resources/chat/completions";
import type { ChatResult } from "./ai/chat-types";
import { ProviderError } from "./ai/discovery";
import { ModelAccessError, modelChat, resolveModel, type ResolvedModel } from "./ai/executor";
import type { LoopDeps, StepRecord } from "./agent-loop";
import { logger } from "./logger";
import { stepArgsWithSchema } from "./tools/sensitive";

// Collegamenti comuni tra il ciclo dell'agente (puro) e chi lo esegue (run, compiti e turni delle squadre):
// chiamata al modello con token e costo, scrittura dei passi con gli argomenti oscurati.

// Tempo minimo concesso a una chiamata al modello, anche a turno quasi esaurito
export const MIN_MODEL_CALL_MS = 1_000;

/**
 * Uso di un'esecuzione: token e costo sommati chiamata per chiamata. Il costo è parziale se almeno una
 * chiamata con token non ha un costo (prezzo mancante).
 */
export interface LoopUsage {
  promptTokens: number;
  completionTokens: number;
  /** Token di prompt letti dalla cache (già compresi in `promptTokens`) */
  cachedTokens: number;
  costUsd: number;
  costPartial: boolean;
}

export function newUsage(): LoopUsage {
  return { promptTokens: 0, completionTokens: 0, cachedTokens: 0, costUsd: 0, costPartial: false };
}

export function addUsage(usage: LoopUsage, reply: ChatResult & { costUsd?: number | null }): void {
  usage.promptTokens += reply.promptTokens;
  usage.completionTokens += reply.completionTokens;
  usage.cachedTokens += reply.cachedPromptTokens;
  const tokens = reply.promptTokens + reply.completionTokens;
  if (reply.costUsd == null) {
    if (tokens > 0) usage.costPartial = true;
  } else {
    usage.costUsd += reply.costUsd;
  }
}

/**
 * Costo per la colonna numeric: null se nessuna chiamata ha consumato token o se di nessuna si conosce il costo
 * («senza prezzo»). Con un costo parziale (una chiamata senza prezzo o interrotta in volo) resta il costo delle
 * chiamate note, come minimo: azzerarlo toglierebbe dai tetti anche ciò che è stato pagato di sicuro.
 */
export function usageCost(usage: LoopUsage): string | null {
  if (usage.promptTokens + usage.completionTokens === 0) return null;
  if (!Number.isFinite(usage.costUsd)) return null;
  if (usage.costPartial && usage.costUsd === 0) return null;
  return String(Math.round(usage.costUsd * 1e8) / 1e8);
}

/**
 * Colonna `cost_partial`: vera solo se `usageCost` salva un numero che è un minimo (una chiamata senza prezzo o
 * interrotta in volo). Con il costo null («senza prezzo») resta falsa: lì non c'è un importo da qualificare.
 */
export function usageCostPartial(usage: LoopUsage): boolean {
  return usage.costPartial && usageCost(usage) !== null;
}

const MODEL_TIMEOUT_MESSAGE = "il modello non ha risposto in tempo";
const MODEL_UNEXPECTED_MESSAGE = "errore inatteso nella chiamata al modello";

/**
 * Errore di una chiamata all'esecutore dei modelli → messaggio italiano fisso (mai quello grezzo
 * dell'SDK o del provider, che può contenere URL o il corpo della risposta).
 */
function modelErrorMessage(err: unknown): string {
  if (err instanceof ProviderError || err instanceof ModelAccessError) return err.message;
  if (err instanceof APIConnectionTimeoutError || err instanceof APIUserAbortError) return MODEL_TIMEOUT_MESSAGE;
  return MODEL_UNEXPECTED_MESSAGE;
}

/**
 * Errore da rilanciare al ciclo per una chiamata al modello fallita. Un errore inatteso si registra nel
 * log con il contesto e il solo tipo (`errName`): il messaggio grezzo può contenere URL, chiave o corpo del provider.
 */
export function loopModelCallError(logContext: Record<string, unknown>, err: unknown): Error {
  const message = modelErrorMessage(err);
  if (message === MODEL_UNEXPECTED_MESSAGE) {
    const errName = err instanceof Error ? err.name : typeof err;
    logger.warn({ ...logContext, errName }, "Errore inatteso nella chiamata al modello");
  }
  return new Error(message);
}

export interface ModelChatDepsInput {
  aiModelId: number;
  /** Strumenti offerti al modello (function calling) */
  functionTools: ChatCompletionTool[];
  /** Servizio chiamante, per i log */
  caller: string;
  usage: LoopUsage;
  /** Annullamento dall'esterno: interrompe la chiamata in volo */
  signal: AbortSignal;
  /** Contesto dei log degli errori inattesi (es. `{ runId }`, `{ teamTaskId }`) */
  logContext: Record<string, unknown>;
  maxTokens?: number;
  temperature?: number;
  /** Modello già risolto da chi chiama (stesso `aiModelId`): evita una seconda lettura. */
  resolved?: ResolvedModel;
  /**
   * Scrittura intermedia dell'uso (B1, punto 4 della revisione), dopo ogni chiamata al modello conclusa o interrotta
   * dall'annullamento: riceve `usage` con i totali cumulativi dell'esecuzione e li scrive nella riga con un UPDATE non
   * condizionato allo stato (il totale, mai un incremento: una ripetizione non raddoppia). Così il costo resta anche se la
   * riga viene chiusa da un altro processo. Un errore si registra (solo il nome) e non ferma il ciclo.
   */
  onUsage?: (usage: LoopUsage) => Promise<unknown>;
}

/** Esegue la scrittura intermedia dell'uso; un errore si registra con il contesto e il solo nome dell'errore. */
async function writeUsage(input: ModelChatDepsInput): Promise<void> {
  if (!input.onUsage) return;
  try {
    await input.onUsage(input.usage);
  } catch (err) {
    logger.warn({ ...input.logContext, errName: err instanceof Error ? err.name : typeof err }, "Uso dell'esecuzione non registrato");
  }
}

/**
 * `LoopDeps["isAlive"]` per la riga di un lavoro letta per chiave primaria (B1, punto 3): viva se lo stato letto è tra
 * `aliveStatuses`; riga sparita = non viva. Un errore del DB nella lettura si registra (solo il nome) e conta come vivo:
 * il controllo è una sicurezza in più, come `assertStillRunning` delle analisi.
 */
export function rowAliveCheck(
  readStatus: () => Promise<string | null | undefined>,
  aliveStatuses: readonly string[],
  logContext: Record<string, unknown>,
): () => Promise<boolean> {
  return async () => {
    let status: string | null | undefined;
    try {
      status = await readStatus();
    } catch (err) {
      logger.warn({ ...logContext, errName: err instanceof Error ? err.name : typeof err }, "Controllo dello stato del lavoro non riuscito");
      return true;
    }
    const alive = status != null && aliveStatuses.includes(status);
    if (!alive) logger.info({ ...logContext, status: status ?? null }, "Lavoro chiuso da altri: si ferma senza altre chiamate");
    return alive;
  };
}

/** Risposta a una chiamata di Claude Code sul nodo arrivata dopo che la riga del lavoro è stata chiusa da altri. */
export const WORK_CLOSED_REPLY = JSON.stringify({ ok: false, error: "esecuzione chiusa: chiamata non eseguita" });

/** Ogni quanto si ricontrolla la riga mentre un turno delegato al nodo lavora (oltre al controllo a ogni sua chiamata). */
export const NODE_ALIVE_CHECK_MS = 15_000;

/**
 * Sorveglia la riga di un lavoro delegato a Claude Code sul nodo: a ogni chiamata agli strumenti (`guardDispatch`) e ogni
 * `NODE_ALIVE_CHECK_MS` rilegge lo stato con `isAlive`; se la riga è stata chiusa da altri chiama `stop` (che interrompe la
 * delega: il turno del nodo si chiude e Claude Code si ferma al ping successivo). `dispose` ferma il controllo periodico.
 */
export function nodeAliveGuard(
  isAlive: () => Promise<boolean>,
  stop: () => void,
): { guardDispatch: <T>(call: () => Promise<T>, closed: T) => Promise<T>; dispose: () => void } {
  let stopped = false;
  const check = async (): Promise<boolean> => {
    if (stopped) return false;
    if (await isAlive()) return true;
    stopped = true;
    stop();
    return false;
  };
  const timer = setInterval(() => void check().catch(() => undefined), NODE_ALIVE_CHECK_MS);
  timer.unref();
  return {
    guardDispatch: async (call, closed) => ((await check()) ? call() : closed),
    dispose: () => clearInterval(timer),
  };
}

/**
 * `LoopDeps["chat"]` sul modello indicato. Il modello si risolve una volta, alla prima chiamata, così un errore
 * di risoluzione diventa un passo `model` fallito come gli altri; il risultato (con la chiave in memoria) non si
 * copia mai. Ogni chiamata è limitata dal tempo attivo rimasto (minimo 1 s); token e costo vanno in `usage`. Una
 * chiamata interrotta dall'annullamento rende il costo parziale (l'uso è ignoto).
 */
export function modelChatDeps(input: ModelChatDepsInput): LoopDeps["chat"] {
  let resolved: Promise<ResolvedModel> | null = null;
  return async (messages, { remainingMs }) => {
    const signal = AbortSignal.any([input.signal, AbortSignal.timeout(Math.max(MIN_MODEL_CALL_MS, remainingMs))]);
    try {
      resolved ??= input.resolved ? Promise.resolve(input.resolved) : resolveModel(input.aiModelId, { userId: null, mustOwn: false });
      const reply = await modelChat(await resolved, {
        messages,
        tools: input.functionTools,
        caller: input.caller,
        maxTokens: input.maxTokens ?? 2000,
        temperature: input.temperature ?? 0.3,
        signal,
      });
      addUsage(input.usage, reply);
      await writeUsage(input);
      return reply;
    } catch (err) {
      if (input.signal.aborted) {
        input.usage.costPartial = true;
        await writeUsage(input);
      }
      throw loopModelCallError(input.logContext, err);
    }
  };
}

/** Riga di un passo (`run_steps`, `team_task_steps`, `team_turn_steps`) senza la chiave dell'esecuzione. */
export interface StepRow {
  position: number;
  type: string;
  toolName: string | null;
  args: unknown;
  ok: boolean;
  httpStatus: number | null;
  durationMs: number;
  error: string | null;
  /** Solo se il passo ha una nota (colonna di `run_steps`). */
  note?: string;
}

/**
 * Argomenti di un passo, oscurati con lo schema dei parametri dello strumento. `paramsSchema` null = strumento
 * sconosciuto: gli argomenti non si registrano. Un'azione accodata registra numero, destinatario, sintesi e argomenti.
 */
export function stepRowArgs(step: StepRecord, paramsSchema: unknown | null): unknown {
  const toolArgs = step.args === undefined || !step.toolName || paramsSchema === null ? null : stepArgsWithSchema(paramsSchema, step.args);
  if (step.type !== "queued") return toolArgs;
  return {
    numero: step.queuedNumber ?? null,
    destinatario: step.recipient ?? null,
    sintesi: step.summary ?? null,
    argomenti: toolArgs,
  };
}

/**
 * Scrittore dei passi con posizioni crescenti da `startPosition`. `schemaFor` dà lo schema dei parametri dello
 * strumento del passo (null se sconosciuto); `insert` scrive la riga.
 */
export function stepWriter(
  insert: (row: StepRow) => Promise<unknown>,
  schemaFor: (toolName: string) => unknown | null | Promise<unknown | null>,
  startPosition = 0,
): (step: StepRecord) => Promise<void> {
  let position = startPosition;
  return async (step) => {
    const schema = step.toolName && step.args !== undefined ? await schemaFor(step.toolName) : null;
    await insert({
      position: position++,
      type: step.type,
      toolName: step.toolName ?? null,
      args: stepRowArgs(step, schema),
      ok: step.ok,
      httpStatus: step.httpStatus ?? null,
      durationMs: Math.round(step.durationMs),
      error: step.error ?? null,
      ...(step.note !== undefined ? { note: step.note } : {}),
    });
  };
}
