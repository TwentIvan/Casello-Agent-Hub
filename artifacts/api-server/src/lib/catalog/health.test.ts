import { describe, expect, it } from "vitest";
import { catalogHealthOf } from "./health";

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date("2026-12-20T12:00:00Z");
const daysAgo = (n: number) => new Date(NOW.getTime() - n * DAY);

describe("catalogHealthOf", () => {
  it("senza esecuzioni concluse il catalogo è a posto (installazione nuova)", () => {
    expect(catalogHealthOf({ lastCompletedAt: null, last: null }, NOW)).toEqual({ state: "ok", lastCompletedAt: null, lastError: null });
  });

  it("ultimo aggiornamento completo e recente → ok", () => {
    const last = { status: "completed" as const, finishedAt: daysAgo(2), error: null };
    expect(catalogHealthOf({ lastCompletedAt: daysAgo(2), last }, NOW).state).toBe("ok");
  });

  it("ultimo aggiornamento parziale o fallito, con uno completo recente → degraded con il motivo", () => {
    const last = { status: "partial" as const, finishedAt: daysAgo(1), error: "aggiornamento parziale: fonte LiteLLM non raggiungibile: dati non aggiornati" };
    expect(catalogHealthOf({ lastCompletedAt: daysAgo(6), last }, NOW)).toEqual({
      state: "degraded",
      lastCompletedAt: daysAgo(6),
      lastError: last.error,
    });
    expect(catalogHealthOf({ lastCompletedAt: daysAgo(6), last: { ...last, status: "failed" } }, NOW).state).toBe("degraded");
  });

  it("nessun aggiornamento completo da oltre 9 giorni → stale", () => {
    const last = { status: "failed" as const, finishedAt: daysAgo(1), error: "aggiornamento non riuscito" };
    expect(catalogHealthOf({ lastCompletedAt: daysAgo(10), last }, NOW)).toMatchObject({ state: "stale", lastError: "aggiornamento non riuscito" });
    expect(catalogHealthOf({ lastCompletedAt: null, last }, NOW).state).toBe("stale");
    // Anche se l'ultima esecuzione conclusa è proprio quella completa, ma vecchia
    expect(catalogHealthOf({ lastCompletedAt: daysAgo(10), last: { status: "completed", finishedAt: daysAgo(10), error: null } }, NOW)).toMatchObject({
      state: "stale",
      lastError: null,
    });
  });
});
