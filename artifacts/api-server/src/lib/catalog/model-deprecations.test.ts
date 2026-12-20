import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import {
  db,
  pool,
  agentsTable,
  aiAccountsTable,
  aiModelsTable,
  appsTable,
  evolutionCyclesTable,
  modelOffersTable,
  modelsTable,
  teamInstancesTable,
  usersTable,
} from "@workspace/db";
import { encryptSecret } from "../secrets";
import { findDeprecatingUses } from "./model-deprecations";

// Usi (tutte le sedi) con il modello ritirato o in dismissione, con il sostituto

process.env["CASELLO_SECRET_KEY"] ??= "d".repeat(64);

const NOW = new Date("2026-11-24T10:00:00Z");
const DAY = 24 * 60 * 60 * 1000;
const CLEAN = "TRUNCATE users, apps, team_instances, team_templates, ai_accounts, models RESTART IDENTITY CASCADE";

async function seed() {
  const [owner] = await db.insert(usersTable).values({ email: "uno@example.com" }).returning();
  const [other] = await db.insert(usersTable).values({ email: "due@example.com" }).returning();
  const account = async (userId: number, name: string) =>
    (
      await db
        .insert(aiAccountsTable)
        .values({ userId, name, provider: "custom", baseUrl: "https://api.example.com/v1", apiKeyEnc: encryptSecret("sk-test"), status: "ok" })
        .returning()
    )[0]!;
  const mine = await account(owner!.id, "Mio");
  const theirs = await account(other!.id, "Altro");
  const [catalogModel] = await db.insert(modelsTable).values({ canonicalKey: "k", author: "A", family: "F", version: "1" }).returning();
  const offer = async (id: string, over: Partial<typeof modelOffersTable.$inferInsert>) =>
    (
      await db
        .insert(modelOffersTable)
        .values({ modelId: catalogModel!.id, provider: "custom", providerModelId: id, supportsTools: true, ...over })
        .returning()
    )[0]!;
  const soon = await offer("soon", { status: "deprecated", deprecationDate: new Date(NOW.getTime() + 10 * DAY) });
  const far = await offer("far", { status: "deprecated", deprecationDate: new Date(NOW.getTime() + 90 * DAY) });
  const gone = await offer("gone", { status: "retired" });
  const ok = await offer("ok", {});
  const model = async (accountId: number, modelId: string, offerId: number | null, price: string | null) =>
    (
      await db
        .insert(aiModelsTable)
        .values({ accountId, modelId, displayName: modelId, offerId, priceInputPerMtok: price, priceOutputPerMtok: price })
        .returning()
    )[0]!;
  const mSoon = await model(mine.id, "soon", soon.id, "1");
  const mFar = await model(mine.id, "far", far.id, "1");
  const mGone = await model(theirs.id, "gone", gone.id, "1");
  const mCheap = await model(mine.id, "cheap", ok.id, "0.5");
  const mOtherCheap = await model(theirs.id, "other-cheap", ok.id, "0.2");
  // Senza offerta del catalogo: mai in dismissione
  const mPlain = await model(mine.id, "plain", null, "9");

  const [app] = await db.insert(appsTable).values({ name: "The Hub Up", slug: "hub-up", baseUrl: "http://hub.example" }).returning();
  const [agent] = await db.insert(agentsTable).values({ appId: app!.id, name: "Smistatore", aiModelId: mSoon.id }).returning();
  await db.insert(agentsTable).values({ appId: app!.id, name: "Lontano", aiModelId: mFar.id });
  await db.insert(agentsTable).values({ appId: app!.id, name: "Sano", aiModelId: mCheap.id });
  const lead = { key: "capo", name: "Capo", task: "", isLead: true, runsOn: "cloud" as const, tools: [], skills: [], localSkills: [] };
  const [team] = await db
    .insert(teamInstancesTable)
    .values({
      name: "Squadra WI",
      refAppId: app!.id,
      refType: "wi",
      refId: "1",
      refTitle: "WI 1",
      status: "active",
      roles: [
        { ...lead, aiModelId: mGone.id },
        { ...lead, key: "dev", name: "Sviluppatore", isLead: false, aiModelId: mPlain.id },
      ],
    })
    .returning();
  await db.update(usersTable).set({ defaultAiModelId: mSoon.id, alfredAiModelId: mSoon.id, luciusAiModelId: mFar.id }).where(eq(usersTable.id, owner!.id));
  const [cycle] = await db
    .insert(evolutionCyclesTable)
    .values({ appId: app!.id, analysisAiModelId: mGone.id, monthlyBudgetUsd: "10", activatedBy: other!.id })
    .returning();
  return { owner: owner!.id, other: other!.id, app: app!, agent: agent!, team: team!, cycle: cycle!, mSoon, mGone, mCheap, mOtherCheap };
}

beforeEach(async () => {
  await pool.query(CLEAN);
});
afterAll(async () => {
  await pool.query(CLEAN);
});

describe("findDeprecatingUses", () => {
  it("tutte le sedi: prima i ritirati senza data, poi per dismissione e per testo; sostituto tra i modelli del proprietario", async () => {
    const s = await seed();
    const soonDate = new Date(NOW.getTime() + 10 * DAY).toISOString().slice(0, 10);
    const theirs = { aiModelId: s.mOtherCheap.id, name: "other-cheap", accountName: "Altro", priceInput: 0.2, priceOutput: 0.2 };
    const mine = { aiModelId: s.mCheap.id, name: "cheap", accountName: "Mio", priceInput: 0.5, priceOutput: 0.5 };
    const gone = { aiModelId: s.mGone.id, modelName: "gone", ownerUserId: s.other, deprecationDate: null, retired: true, replacement: theirs };
    const soon = { aiModelId: s.mSoon.id, modelName: "soon", ownerUserId: s.owner, deprecationDate: soonDate, retired: false, replacement: mine };
    expect(await findDeprecatingUses({ now: NOW })).toEqual([
      {
        ...gone,
        kind: "evolution_cycle",
        label: "Evoluzione di The Hub Up",
        refName: "The Hub Up",
        link: `/apps/${s.app.id}?scheda=evoluzione`,
        userId: s.other,
        refId: s.cycle.id,
        roleKey: null,
        teamStatus: null,
      },
      {
        ...gone,
        kind: "team_role",
        label: "Squadra WI · Capo",
        refName: "Squadra WI",
        link: `/teams/${s.team.id}`,
        userId: null,
        refId: s.team.id,
        roleKey: "capo",
        teamStatus: "active",
      },
      // Il modello vocale di Alfred ha regole sue (Gemini Live): nessun sostituto proposto
      {
        ...soon,
        replacement: null,
        kind: "alfred_voice",
        label: "Alfred (voce)",
        refName: "Alfred (voce)",
        link: "/account/personaggi",
        userId: s.owner,
        refId: s.owner,
        roleKey: null,
        teamStatus: null,
      },
      {
        ...soon,
        kind: "default_model",
        label: "Modello predefinito",
        refName: "Modello predefinito",
        link: "/account/modelli",
        userId: s.owner,
        refId: s.owner,
        roleKey: null,
        teamStatus: null,
      },
      {
        ...soon,
        kind: "agent",
        label: "Smistatore",
        refName: "Smistatore",
        link: `/agents/${s.agent.id}`,
        userId: null,
        refId: s.agent.id,
        roleKey: null,
        teamStatus: null,
      },
    ]);
  });

  it("con candidatesFor il sostituto viene dai modelli di quell'utente", async () => {
    const s = await seed();
    const items = await findDeprecatingUses({ now: NOW, candidatesFor: s.owner });
    expect(items.map((i) => [i.kind, i.replacement?.aiModelId ?? null])).toEqual([
      ["evolution_cycle", s.mCheap.id],
      ["team_role", s.mCheap.id],
      ["alfred_voice", null],
      ["default_model", s.mCheap.id],
      ["agent", s.mCheap.id],
    ]);
  });

  it("una dismissione passata vale come ritirato", async () => {
    const s = await seed();
    const later = new Date(NOW.getTime() + 11 * DAY);
    const items = await findDeprecatingUses({ now: later });
    expect(items.filter((i) => i.aiModelId === s.mSoon.id).every((i) => i.retired)).toBe(true);
  });

  it("nessun uso con il modello in dismissione: lista vuota", async () => {
    expect(await findDeprecatingUses({ now: NOW })).toEqual([]);
  });
});
