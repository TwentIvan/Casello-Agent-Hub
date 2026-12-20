import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { db, pool, catalogRunsTable, modelOffersTable, modelsTable } from "@workspace/db";
import { CatalogBusyError, type startCatalogRefresh } from "./refresh";
import { checkWeeklyRefresh, isRefreshDue, isWeeklyRefreshDue } from "./scheduler";

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date("2026-10-26T12:00:00Z");
const daysAgo = (n: number) => new Date(NOW.getTime() - n * DAY);
const hoursAgo = (n: number) => new Date(NOW.getTime() - n * 60 * 60 * 1000);

function fakeStart() {
  return vi.fn<typeof startCatalogRefresh>(async () => ({
    run: { id: 0, trigger: "scheduled", userId: null, status: "running", startedAt: NOW, finishedAt: null, summary: null, error: null },
    done: Promise.resolve(),
  }));
}

async function cleanup() {
  await pool.query("TRUNCATE catalog_runs RESTART IDENTITY");
  // DELETE e non TRUNCATE CASCADE: ai_models fa riferimento alle offerte (set null)
  await pool.query("DELETE FROM model_offers");
  await pool.query("DELETE FROM models");
}

/** Un'offerta qualsiasi: il catalogo non è vuoto. */
async function someOffer() {
  const [model] = await db.insert(modelsTable).values({ canonicalKey: "deepseek-chat", author: "DeepSeek", family: "DeepSeek", version: "chat" }).returning();
  await db.insert(modelOffersTable).values({ modelId: model!.id, provider: "deepseek", providerModelId: "deepseek-chat" });
}

beforeEach(cleanup);
afterAll(cleanup);

describe("isWeeklyRefreshDue", () => {
  it("dovuto senza esecuzioni o dopo più di 7 giorni", () => {
    expect(isWeeklyRefreshDue(null, NOW)).toBe(true);
    expect(isWeeklyRefreshDue(daysAgo(6), NOW)).toBe(false);
    expect(isWeeklyRefreshDue(daysAgo(8), NOW)).toBe(true);
  });
});

describe("isRefreshDue", () => {
  const base = { hasOffers: true, lastCompletedAt: daysAgo(1), lastAttemptAt: daysAgo(1) };
  it("catalogo vuoto o nessun aggiornamento completo negli ultimi 7 giorni → dovuto", () => {
    expect(isRefreshDue(base, NOW)).toBe(false);
    expect(isRefreshDue({ ...base, hasOffers: false }, NOW)).toBe(true);
    expect(isRefreshDue({ ...base, lastCompletedAt: null }, NOW)).toBe(true);
    expect(isRefreshDue({ ...base, lastCompletedAt: daysAgo(8) }, NOW)).toBe(true);
  });
  it("un tentativo nelle ultime 6 ore rimanda, anche con il catalogo vuoto", () => {
    expect(isRefreshDue({ hasOffers: false, lastCompletedAt: null, lastAttemptAt: hoursAgo(5) }, NOW)).toBe(false);
    expect(isRefreshDue({ hasOffers: false, lastCompletedAt: null, lastAttemptAt: hoursAgo(7) }, NOW)).toBe(true);
  });
});

describe("checkWeeklyRefresh", () => {
  it("avvia l'aggiornamento pianificato se l'ultimo concluso ha più di 7 giorni", async () => {
    await db.insert(catalogRunsTable).values({ trigger: "manual", status: "completed", startedAt: daysAgo(8), finishedAt: daysAgo(8) });
    const start = fakeStart();
    expect(await checkWeeklyRefresh(NOW, start)).toBe(true);
    expect(start).toHaveBeenCalledTimes(1);
    expect(start).toHaveBeenCalledWith({ trigger: "scheduled", userId: null });
  });

  it("non avvia nulla se l'ultimo completo è recente e ci sono offerte", async () => {
    await someOffer();
    await db.insert(catalogRunsTable).values({ trigger: "scheduled", status: "completed", startedAt: daysAgo(1), finishedAt: daysAgo(1) });
    const start = fakeStart();
    expect(await checkWeeklyRefresh(NOW, start)).toBe(false);
    expect(start).not.toHaveBeenCalled();
  });

  it("un aggiornamento parziale non vale come riuscito: si ritenta al controllo dopo", async () => {
    await someOffer();
    await db.insert(catalogRunsTable).values([
      { trigger: "scheduled", status: "completed", startedAt: daysAgo(8), finishedAt: daysAgo(8) },
      { trigger: "scheduled", status: "partial", startedAt: daysAgo(1), finishedAt: daysAgo(1) },
    ]);
    const start = fakeStart();
    expect(await checkWeeklyRefresh(NOW, start)).toBe(true);
  });

  it("dopo un tentativo recente (parziale o fallito) aspetta prima di ritentare", async () => {
    await someOffer();
    await db.insert(catalogRunsTable).values([
      { trigger: "scheduled", status: "completed", startedAt: daysAgo(8), finishedAt: daysAgo(8) },
      { trigger: "scheduled", status: "failed", startedAt: hoursAgo(2), finishedAt: hoursAgo(2) },
    ]);
    const start = fakeStart();
    expect(await checkWeeklyRefresh(NOW, start)).toBe(false);
    expect(start).not.toHaveBeenCalled();
  });

  it("chiude un'esecuzione rimasta in corso da oltre 30 minuti e ne avvia una nuova", async () => {
    await someOffer();
    await db.insert(catalogRunsTable).values([
      { trigger: "scheduled", status: "completed", startedAt: daysAgo(9), finishedAt: daysAgo(9) },
      { trigger: "scheduled", status: "running", startedAt: daysAgo(1) },
    ]);
    const start = fakeStart();
    expect(await checkWeeklyRefresh(NOW, start)).toBe(true);
    const rows = await db.select().from(catalogRunsTable);
    const stuck = rows.find((r) => r.finishedAt !== null && r.status === "failed");
    expect(stuck).toMatchObject({ error: "interrotto: non concluso entro 30 minuti" });
    expect(rows.some((r) => r.status === "running")).toBe(false);
  });

  it("un'esecuzione in corso da poco non si tocca", async () => {
    await db.insert(catalogRunsTable).values({ trigger: "manual", status: "running", startedAt: new Date(NOW.getTime() - 5 * 60 * 1000) });
    const start = vi.fn<typeof startCatalogRefresh>(async () => {
      throw new CatalogBusyError();
    });
    expect(await checkWeeklyRefresh(NOW, start)).toBe(false);
    const [row] = await db.select().from(catalogRunsTable);
    expect(row!.status).toBe("running");
  });

  it("avvia se l'ultimo concluso è recente ma model_offers è vuota", async () => {
    await db.insert(catalogRunsTable).values({ trigger: "manual", status: "completed", startedAt: daysAgo(1), finishedAt: daysAgo(1) });
    const start = fakeStart();
    expect(await checkWeeklyRefresh(NOW, start)).toBe(true);
    expect(start).toHaveBeenCalledTimes(1);
  });

  it("un'esecuzione fallita recente non conta", async () => {
    await db.insert(catalogRunsTable).values([
      { trigger: "scheduled", status: "completed", startedAt: daysAgo(8), finishedAt: daysAgo(8) },
      { trigger: "manual", status: "failed", startedAt: daysAgo(1), finishedAt: daysAgo(1) },
    ]);
    const start = fakeStart();
    expect(await checkWeeklyRefresh(NOW, start)).toBe(true);
    expect(start).toHaveBeenCalledTimes(1);
  });

  it("un aggiornamento già in corso non è un errore", async () => {
    const start = vi.fn<typeof startCatalogRefresh>(async () => {
      throw new CatalogBusyError();
    });
    expect(await checkWeeklyRefresh(NOW, start)).toBe(false);
  });
});
