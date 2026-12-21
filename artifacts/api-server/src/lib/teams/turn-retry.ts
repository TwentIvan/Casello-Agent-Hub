import { and, desc, eq, inArray, like } from "drizzle-orm";
import { db, teamEventsTable, teamInstancesTable, teamTurnStepsTable, teamTurnsTable, type TeamTurnReason, type TeamTurnRow } from "@workspace/db";
import { PROVIDER_MESSAGES } from "../ai/discovery";
import { logger } from "../logger";
import { NODE_TURN_MESSAGES } from "../node-turns/messages";
import { emitEvent } from "./events";
import { TASK_MESSAGES } from "./task-runner";
import { enqueueTurnReason, notifyTurnQueued } from "./turn-queue";
import { TURN_MESSAGES } from "./turn-runner";

// Ritento dei turni del capo falliti per un errore temporaneo (revisione 2026-12-18, I9). Un turno che fallisce prima
// di arrivare al modello lascia i suoi motivi al turno successivo (`carriedTurnReasons`), ma nessuno lo crea: qui, dal
// giro periodico di `stalled.ts`, si accoda un turno con il motivo `retry` dopo 2, 5 e 15 minuti. Nessuno stato in
// memoria né colonne in più: tentativi e attese si ricavano dalle righe di `team_turns`. Un turno che non arriva al
// modello non costa token. Log: solo id, conteggi ed esiti.

/** Attese prima del primo, del secondo e del terzo ritento, dalla fine dell'ultimo turno fallito. */
export const TURN_RETRY_DELAYS_MS = [2 * 60_000, 5 * 60_000, 15 * 60_000] as const;
/** Ritenti di fila al più: poi un evento per l'utente e più nessun turno. */
export const MAX_TURN_RETRIES = TURN_RETRY_DELAYS_MS.length;
/** Quanti turni recenti si leggono per squadra (come la catena dei motivi riportati). */
export const RECENT_TURNS = 20;

/** Prefisso che il ciclo dell'agente mette davanti all'errore di una chiamata al modello (`agent-loop.ts`). */
export const MODEL_CALL_ERROR_PREFIX = "errore nella chiamata al modello: ";

// Messaggio fisso del timeout di una chiamata al modello (`MODEL_TIMEOUT_MESSAGE` di `loop-wiring.ts`, non esportato:
// il test lo confronta con quello vero tramite `loopModelCallError`)
const MODEL_TIMEOUT_MESSAGE = "il modello non ha risposto in tempo";

/**
 * Messaggi fissi degli errori temporanei: il problema può sparire da solo e rifare il turno non duplica nulla.
 * Restano fuori tetti di spesa, modello mancante o senza prezzo, squadra non attivata, capo mancante, chiave non
 * valida, credito esaurito, richiesta rifiutata, accesso a Claude mancante, nodo eliminato o fermato.
 */
const TRANSIENT_MESSAGES: ReadonlySet<string> = new Set([
  // Provider cloud: 429, rete o 5xx, timeout della chiamata
  PROVIDER_MESSAGES.rate,
  PROVIDER_MESSAGES.unreachable,
  MODEL_TIMEOUT_MESSAGE,
  // Capo su Claude Code senza ripiego: limite d'uso, nessuna risposta, Mac non più raggiungibile, riavvio dell'API
  NODE_TURN_MESSAGES.usageLimit,
  NODE_TURN_MESSAGES.timeout,
  NODE_TURN_MESSAGES.leaseLost,
  NODE_TURN_MESSAGES.restart,
  // Turno chiuso all'avvio e rimasto senza turno di ripresa; errore inatteso nel turno (es. DB non raggiungibile)
  TASK_MESSAGES.interrupted,
  TURN_MESSAGES.internalError,
]);

// «Il nodo «<nome>» è offline: …» ha il nome del nodo in mezzo: si riconosce da inizio e fine
const [NODE_OFFLINE_HEAD = "", NODE_OFFLINE_TAIL = ""] = NODE_TURN_MESSAGES.offline("\u0000").split("\u0000");

function withoutModelPrefix(error: string): string {
  return error.startsWith(MODEL_CALL_ERROR_PREFIX) ? error.slice(MODEL_CALL_ERROR_PREFIX.length) : error;
}

/** Vero se l'errore di un turno fallito è uno dei messaggi fissi temporanei (confronto esatto, mai per contenuto). */
export function isTransientTurnError(error: string | null): boolean {
  if (!error) return false;
  const message = withoutModelPrefix(error);
  if (TRANSIENT_MESSAGES.has(message)) return true;
  return message.length >= NODE_OFFLINE_HEAD.length + NODE_OFFLINE_TAIL.length && message.startsWith(NODE_OFFLINE_HEAD) && message.endsWith(NODE_OFFLINE_TAIL);
}

/** Colonne di un turno che servono al ritento e al controllo «squadra ferma». */
export type RetryTurnRow = Pick<TeamTurnRow, "id" | "status" | "error" | "reasons" | "promptTokens" | "completionTokens" | "finishedAt">;

/**
 * Turno fallito senza token registrati: prima del modello (0) o interrotto dal riavvio. Un turno interrotto conta
 * comunque: da quando token e costo si scrivono dopo ogni chiamata al modello (B1, punto 4) può averne, mentre prima
 * restavano null. Per un turno delegato a Claude Code o interrotto 0 token non basta a dire che il capo non ha agito:
 * chi ritenta controlla anche i passi (`turnCalledTools`).
 */
export function failedWithoutTokens(turn: Pick<RetryTurnRow, "status" | "error" | "promptTokens" | "completionTokens">): boolean {
  if (turn.status !== "failed") return false;
  if (turn.error === TASK_MESSAGES.interrupted) return true;
  return (turn.promptTokens ?? 0) === 0 && (turn.completionTokens ?? 0) === 0;
}

const isRetry = (turn: Pick<RetryTurnRow, "reasons">) => turn.reasons.some((r) => r.type === "retry");

export type RetryDecision =
  | { action: "none" }
  /** Errore temporaneo, attesa non ancora passata */
  | { action: "wait" }
  | { action: "retry"; attempt: number }
  /** Ritenti esauriti: `error` è l'errore fisso dell'ultimo turno */
  | { action: "give_up"; error: string };

/**
 * Decisione sul ritento dalle righe dei turni della squadra, dalla più recente. I ritenti già fatti sono i turni con il
 * motivo `retry` falliti di fila per un errore temporaneo, risalendo dall'ultimo: il primo turno che non è un ritento
 * (quello fallito in origine) chiude il conto, così un turno nuovo che fallisce dopo i ritenti esauriti ha i suoi.
 */
export function retryDecision(turns: readonly RetryTurnRow[], now: Date): RetryDecision {
  const last = turns[0];
  if (!last || !failedWithoutTokens(last) || !isTransientTurnError(last.error)) return { action: "none" };
  let attempts = 0;
  for (const turn of turns) {
    if (!isRetry(turn) || !failedWithoutTokens(turn) || !isTransientTurnError(turn.error)) break;
    attempts++;
  }
  if (attempts >= MAX_TURN_RETRIES) return { action: "give_up", error: last.error ?? TURN_MESSAGES.internalError };
  if (last.finishedAt === null) return { action: "wait" };
  const delay = TURN_RETRY_DELAYS_MS[attempts]!;
  return now.getTime() - last.finishedAt.getTime() >= delay ? { action: "retry", attempt: attempts + 1 } : { action: "wait" };
}

export const RETRY_GAVE_UP_PREFIX = "Il capo non riesce a partire";

/** Bollettino dei ritenti esauriti: l'errore fisso dell'ultimo turno, senza il prefisso del ciclo. */
export function retryGaveUpBulletin(error: string): string {
  const message = withoutModelPrefix(error).replace(/[.\s]+$/, "");
  return `${RETRY_GAVE_UP_PREFIX}: ${message}. Scrivigli quando il problema è risolto.`;
}

// ─── Letture e scritture condivise con il controllo «squadra ferma» ────────────

/** Ultimi turni della squadra, dal più recente. */
export async function recentTurns(instanceId: number): Promise<RetryTurnRow[]> {
  return db
    .select({
      id: teamTurnsTable.id,
      status: teamTurnsTable.status,
      error: teamTurnsTable.error,
      reasons: teamTurnsTable.reasons,
      promptTokens: teamTurnsTable.promptTokens,
      completionTokens: teamTurnsTable.completionTokens,
      finishedAt: teamTurnsTable.finishedAt,
    })
    .from(teamTurnsTable)
    .where(eq(teamTurnsTable.instanceId, instanceId))
    .orderBy(desc(teamTurnsTable.id))
    .limit(RECENT_TURNS);
}

/** Vero se nel turno il capo ha chiamato strumenti (passi `tool` o `queued`), anche senza token registrati. */
export async function turnCalledTools(turnId: number): Promise<boolean> {
  const [step] = await db
    .select({ id: teamTurnStepsTable.id })
    .from(teamTurnStepsTable)
    .where(and(eq(teamTurnStepsTable.turnId, turnId), inArray(teamTurnStepsTable.type, ["tool", "queued"])))
    .limit(1);
  return step !== undefined;
}

/**
 * Accoda un turno con `reason` solo se `lastTurnId` è ancora l'ultimo turno di una squadra attiva (riga della squadra
 * bloccata): due processi che fanno lo stesso giro (deploy con due container) o un turno nato nel frattempo non
 * producono un turno doppio. Risponde vero se l'ha accodato; il turno parte dopo il commit.
 */
export async function enqueueAfterTurn(instanceId: number, lastTurnId: number, reason: TeamTurnReason): Promise<boolean> {
  const queued = await db.transaction(async (tx) => {
    const [locked] = await tx.select({ status: teamInstancesTable.status }).from(teamInstancesTable).where(eq(teamInstancesTable.id, instanceId)).limit(1).for("update");
    if (!locked || locked.status !== "active") return false;
    const [latest] = await tx.select({ id: teamTurnsTable.id }).from(teamTurnsTable).where(eq(teamTurnsTable.instanceId, instanceId)).orderBy(desc(teamTurnsTable.id)).limit(1);
    if (!latest || latest.id !== lastTurnId) return false;
    await enqueueTurnReason(instanceId, reason, tx);
    return true;
  });
  if (queued) notifyTurnQueued(instanceId);
  return queued;
}

/**
 * Evento `bloccato` legato al turno, una volta sola: se la squadra ha già un evento con quel prefisso per quel turno non
 * ne nasce un altro. «Una volta» si ricava dai dati (`team_events.turn_id`), con la riga della squadra bloccata.
 * Risponde vero se l'ha scritto.
 */
export async function emitOncePerTurn(instanceId: number, turnId: number, prefix: string, bulletin: string): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [locked] = await tx.select({ status: teamInstancesTable.status }).from(teamInstancesTable).where(eq(teamInstancesTable.id, instanceId)).limit(1).for("update");
    if (!locked || locked.status !== "active") return false;
    const [existing] = await tx
      .select({ id: teamEventsTable.id })
      .from(teamEventsTable)
      .where(and(eq(teamEventsTable.instanceId, instanceId), eq(teamEventsTable.turnId, turnId), eq(teamEventsTable.type, "bloccato"), like(teamEventsTable.bulletin, `${prefix}%`)))
      .limit(1);
    if (existing) return false;
    await emitEvent({ instanceId, type: "bloccato", turnId, bulletin }, tx);
    return true;
  });
}

export type RetryOutcome = "retry" | "retry_gave_up" | null;

/**
 * Ritento per una squadra attiva senza turni in coda o in corso, il cui ultimo turno (`turns[0]`) è fallito senza token
 * registrati e senza chiamate agli strumenti. Errore temporaneo e attesa passata → turno con il motivo `retry` (i motivi
 * del turno fallito li riporta `carriedTurnReasons`); ritenti esauriti → evento `bloccato`, una volta sola. Chi chiama
 * ha già escluso le squadre di un ciclo di evoluzione in pausa.
 */
export async function retryFailedTurn(instanceId: number, turns: readonly RetryTurnRow[], now: Date): Promise<RetryOutcome> {
  const last = turns[0];
  const decision = retryDecision(turns, now);
  if (!last || decision.action === "none" || decision.action === "wait") return null;
  if (decision.action === "give_up") {
    const emitted = await emitOncePerTurn(instanceId, last.id, RETRY_GAVE_UP_PREFIX, retryGaveUpBulletin(decision.error));
    if (emitted) logger.info({ instanceId, teamTurnId: last.id }, "Turno del capo: ritenti esauriti");
    return emitted ? "retry_gave_up" : null;
  }
  const queued = await enqueueAfterTurn(instanceId, last.id, { type: "retry" });
  if (queued) logger.info({ instanceId, teamTurnId: last.id, attempt: decision.attempt }, "Turno del capo ritentato dopo un errore temporaneo");
  return queued ? "retry" : null;
}
