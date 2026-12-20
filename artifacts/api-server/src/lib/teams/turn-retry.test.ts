import { describe, expect, it } from "vitest";
import { APIConnectionTimeoutError } from "openai";
import type { TeamTurnReason } from "@workspace/db";
import { PROVIDER_MESSAGES, providerErrorMessage } from "../ai/discovery";
import { unpricedModelMessage } from "../budget";
import { EVOLUTION_MESSAGES } from "../evolution/messages";
import { loopModelCallError } from "../loop-wiring";
import { NODE_TURN_MESSAGES } from "../node-turns/messages";
import { TASK_MESSAGES } from "./task-runner";
import { TEAM_BUDGET_REACHED } from "./team-budget";
import { TURN_MESSAGES } from "./turn-runner";
import {
  MAX_TURN_RETRIES,
  MODEL_CALL_ERROR_PREFIX,
  TURN_RETRY_DELAYS_MS,
  isTransientTurnError,
  retryDecision,
  retryGaveUpBulletin,
  type RetryTurnRow,
} from "./turn-retry";

// Parte pura del ritento dei turni del capo: classificazione degli errori fissi e decisione dalle righe dei turni.
// Il flusso con il DB e il finto provider è in `stalled.test.ts`.

const MIN = 60_000;
const model = (message: string) => `${MODEL_CALL_ERROR_PREFIX}${message}`;
const RATE = model(PROVIDER_MESSAGES.rate);

describe("isTransientTurnError", () => {
  it("errori temporanei: limite di richieste, provider non raggiungibile, timeout, nodo offline o perso, riavvio, errore interno", () => {
    const timeout = loopModelCallError({}, new APIConnectionTimeoutError()).message;
    expect(timeout).toBe("il modello non ha risposto in tempo");
    for (const error of [
      RATE,
      model(PROVIDER_MESSAGES.unreachable),
      model(timeout),
      // Anche senza il prefisso del ciclo
      PROVIDER_MESSAGES.rate,
      NODE_TURN_MESSAGES.offline("Mac di Ivan"),
      NODE_TURN_MESSAGES.offline(""),
      NODE_TURN_MESSAGES.usageLimit,
      NODE_TURN_MESSAGES.timeout,
      NODE_TURN_MESSAGES.leaseLost,
      NODE_TURN_MESSAGES.restart,
      TASK_MESSAGES.interrupted,
      TURN_MESSAGES.internalError,
    ]) {
      expect(isTransientTurnError(error), error).toBe(true);
    }
  });

  it("non sono temporanei: tetti, modello mancante o senza prezzo, squadra non attivata, capo mancante, chiave, credito, richiesta rifiutata", () => {
    for (const error of [
      null,
      "",
      TEAM_BUDGET_REACHED,
      EVOLUTION_MESSAGES.budgetReached,
      'Tetto di spesa mensile del modello "Fake" raggiunto: spesi 2,00 su 1,00 USD. Alzalo in Account o attendi il mese prossimo.',
      "Tetto di spesa mensile raggiunto: spesi 2,00 su 1,00 USD.",
      unpricedModelMessage("Fake"),
      TASK_MESSAGES.noModel,
      TASK_MESSAGES.notActivated,
      TURN_MESSAGES.noLead,
      TURN_MESSAGES.leadOnNode,
      TURN_MESSAGES.teamClosed,
      model(PROVIDER_MESSAGES.auth),
      model(PROVIDER_MESSAGES.credit),
      model(providerErrorMessage("rejected", 400)),
      model(PROVIDER_MESSAGES.bad_url),
      model("modello non disponibile"),
      model("errore inatteso nella chiamata al modello"),
      NODE_TURN_MESSAGES.nodeDeleted,
      NODE_TURN_MESSAGES.notLoggedIn,
      NODE_TURN_MESSAGES.modelUnavailable,
      NODE_TURN_MESSAGES.stopped,
      NODE_TURN_MESSAGES.claudeFailed,
      "limite di 10 giri di strumenti raggiunto",
      "tempo massimo del turno superato",
      // Un testo che contiene un messaggio temporaneo non basta: il confronto è esatto
      `${RATE} e altro`,
    ]) {
      expect(isTransientTurnError(error), String(error)).toBe(false);
    }
  });
});

describe("retryDecision", () => {
  const t0 = new Date("2026-12-20T10:00:00Z");
  const at = (ms: number) => new Date(t0.getTime() + ms);
  let nextId = 100;
  /** Riga di turno fallito prima del modello, finito a `t0`. */
  const failed = (reasons: TeamTurnReason[], over: Partial<RetryTurnRow> = {}): RetryTurnRow => ({
    id: nextId--,
    status: "failed",
    error: RATE,
    reasons,
    promptTokens: 0,
    completionTokens: 0,
    finishedAt: t0,
    ...over,
  });
  const request: TeamTurnReason = { type: "request", text: "vai", source: "user" };
  const retry: TeamTurnReason = { type: "retry" };

  it("attese di 2, 5 e 15 minuti dalla fine dell'ultimo turno fallito", () => {
    expect(TURN_RETRY_DELAYS_MS).toEqual([2 * MIN, 5 * MIN, 15 * MIN]);
    expect(MAX_TURN_RETRIES).toBe(3);

    const first = [failed([request])];
    expect(retryDecision(first, at(2 * MIN - 1))).toEqual({ action: "wait" });
    expect(retryDecision(first, at(2 * MIN))).toEqual({ action: "retry", attempt: 1 });

    const second = [failed([retry]), failed([request])];
    expect(retryDecision(second, at(5 * MIN - 1))).toEqual({ action: "wait" });
    expect(retryDecision(second, at(5 * MIN))).toEqual({ action: "retry", attempt: 2 });

    const third = [failed([retry]), failed([retry]), failed([request])];
    expect(retryDecision(third, at(15 * MIN - 1))).toEqual({ action: "wait" });
    expect(retryDecision(third, at(15 * MIN))).toEqual({ action: "retry", attempt: 3 });
  });

  it("dopo il terzo ritento fallito non si ritenta più", () => {
    const rows = [failed([retry]), failed([retry]), failed([retry]), failed([request])];
    expect(retryDecision(rows, at(60 * MIN))).toEqual({ action: "give_up", error: RATE });
  });

  it("un turno nuovo fallito dopo i ritenti esauriti ha i suoi ritenti: il conto riparte dal turno che non è un ritento", () => {
    const rows = [failed([request]), failed([retry]), failed([retry]), failed([retry]), failed([request])];
    expect(retryDecision(rows, at(2 * MIN))).toEqual({ action: "retry", attempt: 1 });
  });

  it("nessun ritento: nessun turno, turno riuscito, arrivato al modello, errore non temporaneo, turno senza fine", () => {
    expect(retryDecision([], at(60 * MIN))).toEqual({ action: "none" });
    expect(retryDecision([failed([request], { status: "done", error: null })], at(60 * MIN))).toEqual({ action: "none" });
    expect(retryDecision([failed([request], { promptTokens: 40, completionTokens: 0 })], at(60 * MIN))).toEqual({ action: "none" });
    expect(retryDecision([failed([request], { error: TEAM_BUDGET_REACHED })], at(60 * MIN))).toEqual({ action: "none" });
    expect(retryDecision([failed([request], { finishedAt: null })], at(60 * MIN))).toEqual({ action: "wait" });
  });

  it("token mai registrati (turno interrotto dal riavvio rimasto senza turno di ripresa): si ritenta", () => {
    const rows = [failed([request], { promptTokens: null, completionTokens: null, error: TASK_MESSAGES.interrupted })];
    expect(retryDecision(rows, at(2 * MIN))).toEqual({ action: "retry", attempt: 1 });
  });

  it("un ritento riuscito chiude la serie: il turno fallito dopo riparte da capo", () => {
    const rows = [failed([request]), failed([retry], { status: "done", error: null, promptTokens: 10, completionTokens: 5 }), failed([request])];
    expect(retryDecision(rows, at(2 * MIN))).toEqual({ action: "retry", attempt: 1 });
  });
});

describe("retryGaveUpBulletin", () => {
  it("riporta l'errore fisso senza il prefisso del ciclo e l'invito a scrivere al capo", () => {
    expect(retryGaveUpBulletin(RATE)).toBe(
      `Il capo non riesce a partire: ${PROVIDER_MESSAGES.rate}. Scrivigli quando il problema è risolto.`,
    );
    expect(retryGaveUpBulletin(NODE_TURN_MESSAGES.offline("Mac"))).toBe(
      "Il capo non riesce a partire: Il nodo «Mac» è offline: accendilo o scegli un altro modello. Scrivigli quando il problema è risolto.",
    );
  });
});
