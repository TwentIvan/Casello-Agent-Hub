import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { db, pool, aiAccountsTable, aiModelsTable, modelOffersTable, modelsTable, usersTable } from "@workspace/db";
import { encryptSecret } from "../secrets";
import { upsertDiscovered } from "./accounts";

// Account "personalizzato" che punta all'indirizzo predefinito di un provider gestito (es. Gemini): alla lettura
// dei modelli diventa quel provider, così i modelli si abbinano al catalogo (prezzi e strumenti).

const GEMINI_URL = "https://generativelanguage.googleapis.com/v1beta/openai";
let userId: number;

async function cleanup() {
  await pool.query("TRUNCATE users, ai_accounts RESTART IDENTITY CASCADE");
  await pool.query("DELETE FROM model_offers");
  await pool.query("DELETE FROM models");
}

beforeEach(async () => {
  await cleanup();
  const [user] = await db.insert(usersTable).values({ email: "ivan@example.com" }).returning();
  userId = user!.id;
  const [model] = await db
    .insert(modelsTable)
    .values({ canonicalKey: "gemini-2.5-flash", author: "google", family: "Gemini", version: "2.5 Flash" })
    .returning();
  await db.insert(modelOffersTable).values({
    modelId: model!.id,
    provider: "gemini",
    providerModelId: "gemini-2.5-flash",
    supportsTools: true,
    priceInputPerMtok: "0.3",
    priceOutputPerMtok: "2.5",
  });
});

const savedKey = process.env["CASELLO_SECRET_KEY"];
beforeAll(() => {
  process.env["CASELLO_SECRET_KEY"] = "e".repeat(64);
});
afterAll(async () => {
  await cleanup();
  if (savedKey === undefined) delete process.env["CASELLO_SECRET_KEY"];
  else process.env["CASELLO_SECRET_KEY"] = savedKey;
});

async function customAccount(over: Partial<typeof aiAccountsTable.$inferInsert> = {}) {
  const [account] = await db
    .insert(aiAccountsTable)
    .values({ userId, name: "Google", provider: "custom", baseUrl: GEMINI_URL, apiKeyEnc: encryptSecret("k"), status: "ok", ...over })
    .returning();
  return account!;
}

async function discover(accountId: number) {
  await db.transaction((tx) =>
    upsertDiscovered(tx, accountId, [
      { modelId: "models/gemini-2.5-flash", displayName: "Gemini 2.5 Flash", contextTokens: null, priceInput: null, priceOutput: null, priceCachedInput: null, priceSource: null },
    ]),
  );
  const [account] = await db.select().from(aiAccountsTable).where(eq(aiAccountsTable.id, accountId));
  const [model] = await db.select().from(aiModelsTable).where(eq(aiModelsTable.accountId, accountId));
  return { account: account!, model: model! };
}

describe("account personalizzato con l'indirizzo di un provider gestito", () => {
  it("diventa quel provider e i modelli prendono prezzi e strumenti dal catalogo", async () => {
    const { account, model } = await discover((await customAccount({ baseUrl: `${GEMINI_URL}/` })).id);
    expect(account.provider).toBe("gemini");
    expect(model).toMatchObject({ supportsTools: true, priceInputPerMtok: "0.300000", priceOutputPerMtok: "2.500000", priceSource: "catalog" });
    expect(model.offerId).not.toBeNull();
  });

  it("resta personalizzato con un indirizzo diverso, con la rete privata consentita o senza chiave", async () => {
    for (const over of [
      { baseUrl: "https://llm.example.com/v1" },
      { allowPrivateNetwork: true },
      { apiKeyEnc: null },
    ]) {
      const { account, model } = await discover((await customAccount(over)).id);
      expect(account.provider, JSON.stringify(over)).toBe("custom");
      expect(model.offerId).toBeNull();
    }
  });
});

const ONE = (modelId: string) => [
  { modelId, displayName: modelId, contextTokens: null, priceInput: null, priceOutput: null, priceCachedInput: null, priceSource: null },
];

describe("modelli di nuovo elencati dal provider", () => {
  it("un modello segnato unavailable torna a stato non noto quando /models lo elenca di nuovo", async () => {
    const account = await customAccount({ provider: "gemini" });
    await db.transaction((tx) => upsertDiscovered(tx, account.id, ONE("gemini-2.5-flash")));
    await db.update(aiModelsTable).set({ availability: "unavailable" }).where(eq(aiModelsTable.accountId, account.id));
    await db.transaction((tx) => upsertDiscovered(tx, account.id, ONE("gemini-2.5-flash")));
    const [model] = await db.select().from(aiModelsTable).where(eq(aiModelsTable.accountId, account.id));
    expect(model!.availability).toBe("unknown");
  });

  it("un modello available resta available", async () => {
    const account = await customAccount({ provider: "gemini" });
    await db.transaction((tx) => upsertDiscovered(tx, account.id, ONE("gemini-2.5-flash")));
    await db.update(aiModelsTable).set({ availability: "available" }).where(eq(aiModelsTable.accountId, account.id));
    await db.transaction((tx) => upsertDiscovered(tx, account.id, ONE("gemini-2.5-flash")));
    const [model] = await db.select().from(aiModelsTable).where(eq(aiModelsTable.accountId, account.id));
    expect(model!.availability).toBe("available");
  });
});

describe("prezzo di riserva da OpenRouter", () => {
  /** Offerta di OpenRouter per un modello che il provider diretto non ha ancora nel catalogo. */
  async function openRouterOffer(id: string, over: Partial<typeof modelOffersTable.$inferInsert> = {}) {
    const canonicalKey = id.slice(id.indexOf("/") + 1);
    await db.insert(modelsTable).values({ canonicalKey, author: "google", family: "Gemini", version: "9" }).onConflictDoNothing();
    const [model] = await db.select().from(modelsTable).where(eq(modelsTable.canonicalKey, canonicalKey));
    await db.insert(modelOffersTable).values({
      modelId: model!.id,
      provider: "openrouter",
      providerModelId: id,
      supportsTools: true,
      priceInputPerMtok: "1.25",
      priceOutputPerMtok: "10",
      priceCachedInputPerMtok: "0.125",
      ...over,
    });
  }
  const modelOf = async (accountId: number) => (await db.select().from(aiModelsTable).where(eq(aiModelsTable.accountId, accountId)))[0]!;

  it("un modello nuovo del provider diretto, senza offerta diretta, prende prezzi e strumenti dall'offerta OpenRouter dell'autore", async () => {
    await openRouterOffer("google/gemini-9-pro");
    const account = await customAccount({ provider: "gemini" });
    await db.transaction((tx) => upsertDiscovered(tx, account.id, ONE("models/Gemini-9-Pro")));
    const model = await modelOf(account.id);
    expect(model).toMatchObject({
      priceInputPerMtok: "1.250000",
      priceOutputPerMtok: "10.000000",
      priceCachedInputPerMtok: "0.125000",
      priceSource: "catalog",
      supportsTools: true,
    });
    // L'offerta resta di OpenRouter: capacità e dismissione di un altro provider non si collegano al modello
    expect(model.offerId).toBeNull();
  });

  it("l'offerta diretta vince su quella di OpenRouter", async () => {
    await openRouterOffer("google/gemini-2.5-flash");
    const account = await customAccount({ provider: "gemini" });
    await db.transaction((tx) => upsertDiscovered(tx, account.id, ONE("gemini-2.5-flash")));
    const model = await modelOf(account.id);
    expect(model).toMatchObject({ priceInputPerMtok: "0.300000", priceOutputPerMtok: "2.500000" });
    expect(model.offerId).not.toBeNull();
  });

  it("un prezzo inserito a mano non cambia; senza prezzi nell'offerta OpenRouter nulla cambia", async () => {
    await openRouterOffer("google/gemini-9-pro");
    await openRouterOffer("google/gemini-9-flash", { priceInputPerMtok: null });
    const account = await customAccount({ provider: "gemini" });
    await db.transaction((tx) => upsertDiscovered(tx, account.id, ONE("gemini-9-pro")));
    await db
      .update(aiModelsTable)
      .set({ priceInputPerMtok: "9", priceOutputPerMtok: "9", priceSource: "manual" })
      .where(eq(aiModelsTable.accountId, account.id));
    await db.transaction((tx) => upsertDiscovered(tx, account.id, [...ONE("gemini-9-pro"), ...ONE("gemini-9-flash")]));
    const rows = await db.select().from(aiModelsTable).where(eq(aiModelsTable.accountId, account.id));
    const byId = new Map(rows.map((r) => [r.modelId, r]));
    expect(byId.get("gemini-9-pro")).toMatchObject({ priceInputPerMtok: "9.000000", priceSource: "manual" });
    expect(byId.get("gemini-9-flash")).toMatchObject({ priceInputPerMtok: null, priceSource: null });
  });

  it("un provider senza autore OpenRouter non prende prezzi di riserva", async () => {
    await openRouterOffer("groq/llama-9");
    const account = await customAccount({ provider: "groq", baseUrl: "https://api.groq.com/openai/v1" });
    await db.transaction((tx) => upsertDiscovered(tx, account.id, ONE("llama-9")));
    expect((await modelOf(account.id)).priceInputPerMtok).toBeNull();
  });
});
