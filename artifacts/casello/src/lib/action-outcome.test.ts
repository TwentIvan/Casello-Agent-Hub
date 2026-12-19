import { describe, expect, it } from "vitest";
import { approvalOutcome, userTokenMissing } from "./action-outcome";

describe("esito di un'approvazione", () => {
  it("eseguita: tono neutro con il risultato", () => {
    expect(approvalOutcome({ status: "done", result: "eseguiti 3 passi su 3", errorMessage: null })).toEqual({
      failed: false,
      description: "eseguiti 3 passi su 3",
    });
    expect(approvalOutcome({ status: "done", result: null, errorMessage: null })).toEqual({ failed: false, description: undefined });
  });

  it("fallita: tono d'errore, prima il messaggio d'errore", () => {
    expect(
      approvalOutcome({ status: "failed", result: "eseguiti 1 passi su 3", errorMessage: "eseguiti 1 passi su 3: si è fermata al passo p2" }),
    ).toEqual({ failed: true, description: "eseguiti 1 passi su 3: si è fermata al passo p2" });
    expect(approvalOutcome({ status: "failed", result: null, errorMessage: null })).toEqual({ failed: true, description: undefined });
  });

  it("un errore registrato vale come fallimento anche con un altro stato", () => {
    expect(approvalOutcome({ status: "executing", result: null, errorMessage: "esito incerto: verifica sul servizio" }).failed).toBe(true);
  });

  it("un rilascio in corso non è un fallimento", () => {
    expect(approvalOutcome({ status: "executing", result: null, errorMessage: null }).failed).toBe(false);
  });
});

describe("token dell'utente", () => {
  it("manca solo se la voce lo chiede ed è vuoto o di soli spazi", () => {
    expect(userTokenMissing(true, "")).toBe(true);
    expect(userTokenMissing(true, "   ")).toBe(true);
    expect(userTokenMissing(true, "abc")).toBe(false);
    expect(userTokenMissing(false, "")).toBe(false);
  });
});
