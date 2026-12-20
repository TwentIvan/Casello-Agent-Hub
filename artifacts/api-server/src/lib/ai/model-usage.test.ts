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
  teamInstancesTable,
  teamTemplateVersionsTable,
  teamTemplatesTable,
  usersTable,
  type InstanceRoleData,
} from "@workspace/db";
import { encryptSecret } from "../secrets";
import { listModelUses, type ModelUse } from "./model-usage";

// Usi di un modello su tutte le sedi (Postgres di prova)

process.env["CASELLO_SECRET_KEY"] ??= "d".repeat(64);

const CLEAN = "TRUNCATE users, apps, team_instances, team_templates, ai_accounts RESTART IDENTITY CASCADE";

const role = (over: Partial<InstanceRoleData>): InstanceRoleData => ({
  key: "dev",
  name: "Sviluppatore",
  task: "",
  isLead: false,
  runsOn: "cloud",
  aiModelId: null,
  tools: [],
  skills: [],
  localSkills: [],
  ...over,
});

async function seed() {
  const [u1] = await db.insert(usersTable).values({ email: "uno@example.com" }).returning();
  const [u2] = await db.insert(usersTable).values({ email: "due@example.com" }).returning();
  const account = async (userId: number, name: string) =>
    (
      await db
        .insert(aiAccountsTable)
        .values({ userId, name, provider: "custom", baseUrl: "https://api.example.com/v1", apiKeyEnc: encryptSecret("sk-test"), status: "ok" })
        .returning()
    )[0]!;
  const model = async (accountId: number, modelId: string) =>
    (await db.insert(aiModelsTable).values({ accountId, modelId, displayName: modelId }).returning())[0]!;
  const a1 = await account(u1!.id, "Primo");
  const a2 = await account(u2!.id, "Secondo");
  const m1 = await model(a1.id, "m1");
  const m2 = await model(a1.id, "m2");
  const m3 = await model(a2.id, "m3");
  // Account con il ripiego (la sede non guarda il provider)
  const [a3] = await db
    .insert(aiAccountsTable)
    .values({ userId: u1!.id, name: "Mac di casa", provider: "custom", baseUrl: "", status: "ok", fallbackAiModelId: m2.id })
    .returning();

  const [app] = await db.insert(appsTable).values({ name: "The Hub Up", slug: "hub-up", baseUrl: "http://hub.example" }).returning();
  const [agent] = await db.insert(agentsTable).values({ appId: app!.id, name: "Smistatore", aiModelId: m1.id }).returning();
  await db.insert(agentsTable).values({ appId: app!.id, name: "Senza modello", aiModelId: null });

  const team = async (name: string, status: "draft" | "active" | "closed", roles: InstanceRoleData[]) =>
    (
      await db
        .insert(teamInstancesTable)
        .values({ name, refAppId: app!.id, refType: "wi", refId: name, refTitle: name, status, roles })
        .returning()
    )[0]!;
  const active = await team("Squadra attiva", "active", [
    role({ key: "capo", name: "Capo", isLead: true, aiModelId: m1.id }),
    role({ aiModelId: m2.id }),
    role({ key: "operaio", name: "Operaio", runsOn: "node" }),
  ]);
  const draft = await team("Squadra in bozza", "draft", [role({ key: "capo", name: "Capo", isLead: true, aiModelId: m3.id })]);
  await team("Squadra chiusa", "closed", [role({ key: "capo", name: "Capo", isLead: true, aiModelId: m1.id })]);

  const template = async (name: string, archived: boolean, versions: Array<number | null>) => {
    const [t] = await db.insert(teamTemplatesTable).values({ name, archived, version: versions.length }).returning();
    for (const [i, aiModelId] of versions.entries()) {
      await db.insert(teamTemplateVersionsTable).values({
        templateId: t!.id,
        version: i + 1,
        manifest: [{ ...role({ key: "capo", name: "Capo", isLead: true, aiModelId }), skills: [], localSkills: undefined }],
      });
    }
    return t!;
  };
  // Conta solo la versione corrente (la 2, con m1); la 1 aveva m3
  const tpl = await template("Sviluppo", false, [m3.id, m1.id]);
  await template("Archiviato", true, [m1.id]);

  await db
    .update(usersTable)
    .set({
      defaultAiModelId: m1.id,
      centralinoAiModelId: m2.id,
      alfredAiModelId: m1.id,
      alfredChatAiModelId: m2.id,
      luciusAiModelId: m1.id,
      luciusSearchAiModelId: m2.id,
    })
    .where(eq(usersTable.id, u1!.id));
  await db.update(usersTable).set({ defaultAiModelId: m3.id }).where(eq(usersTable.id, u2!.id));

  const [cycle] = await db
    .insert(evolutionCyclesTable)
    .values({ appId: app!.id, analysisAiModelId: m1.id, monthlyBudgetUsd: "10", activatedBy: u1!.id })
    .returning();

  return { u1: u1!.id, u2: u2!.id, a1, a2, a3: a3!, m1, m2, m3, app: app!, agent: agent!, active, draft, tpl, cycle: cycle! };
}

const use = (over: Partial<ModelUse> & Pick<ModelUse, "kind" | "aiModelId" | "label" | "link" | "refId">): ModelUse => ({
  refName: over.label,
  userId: null,
  roleKey: null,
  teamStatus: null,
  ...over,
});

beforeEach(async () => {
  await pool.query(CLEAN);
});
afterAll(async () => {
  await pool.query(CLEAN);
});

describe("listModelUses", () => {
  it("per modello: tutte le sedi, nell'ordine dei tipi", async () => {
    const s = await seed();
    expect(await listModelUses({ aiModelIds: [s.m1.id] })).toEqual([
      use({ kind: "agent", aiModelId: s.m1.id, label: "Smistatore", link: `/agents/${s.agent.id}`, refId: s.agent.id }),
      use({
        kind: "team_role",
        aiModelId: s.m1.id,
        label: "Squadra attiva · Capo",
        refName: "Squadra attiva",
        link: `/teams/${s.active.id}`,
        refId: s.active.id,
        roleKey: "capo",
        teamStatus: "active",
      }),
      use({
        kind: "template_role",
        aiModelId: s.m1.id,
        label: "Sviluppo · Capo",
        refName: "Sviluppo",
        link: `/team-templates/${s.tpl.id}`,
        refId: s.tpl.id,
        roleKey: "capo",
      }),
      use({ kind: "default_model", aiModelId: s.m1.id, label: "Modello predefinito", link: "/account/modelli", refId: s.u1, userId: s.u1 }),
      use({ kind: "alfred_voice", aiModelId: s.m1.id, label: "Alfred (voce)", link: "/account/personaggi", refId: s.u1, userId: s.u1 }),
      use({ kind: "lucius", aiModelId: s.m1.id, label: "Lucius", link: "/account/personaggi", refId: s.u1, userId: s.u1 }),
      use({
        kind: "evolution_cycle",
        aiModelId: s.m1.id,
        label: "Evoluzione di The Hub Up",
        refName: "The Hub Up",
        link: `/apps/${s.app.id}?scheda=evoluzione`,
        refId: s.cycle.id,
        userId: s.u1,
      }),
    ]);
  });

  it("le altre sedi per utente e il ripiego di un account", async () => {
    const s = await seed();
    expect(await listModelUses({ aiModelIds: [s.m2.id] })).toEqual([
      use({
        kind: "team_role",
        aiModelId: s.m2.id,
        label: "Squadra attiva · Sviluppatore",
        refName: "Squadra attiva",
        link: `/teams/${s.active.id}`,
        refId: s.active.id,
        roleKey: "dev",
        teamStatus: "active",
      }),
      use({ kind: "centralino", aiModelId: s.m2.id, label: "Modello del centralino", link: "/account/modelli", refId: s.u1, userId: s.u1 }),
      use({ kind: "alfred_chat", aiModelId: s.m2.id, label: "Alfred (scritto)", link: "/account/personaggi", refId: s.u1, userId: s.u1 }),
      use({
        kind: "lucius_search",
        aiModelId: s.m2.id,
        label: "Lucius (ricerca delle best practice)",
        link: "/account/personaggi",
        refId: s.u1,
        userId: s.u1,
      }),
      use({
        kind: "account_fallback",
        aiModelId: s.m2.id,
        label: "Ripiego di Mac di casa",
        refName: "Mac di casa",
        link: "/account/modelli",
        refId: s.a3.id,
        userId: s.u1,
      }),
    ]);
  });

  it("per account: i modelli di quell'account; squadre in bozza comprese, chiuse e versioni vecchie dei modelli no", async () => {
    const s = await seed();
    expect(await listModelUses({ accountId: s.a2.id })).toEqual([
      use({
        kind: "team_role",
        aiModelId: s.m3.id,
        label: "Squadra in bozza · Capo",
        refName: "Squadra in bozza",
        link: `/teams/${s.draft.id}`,
        refId: s.draft.id,
        roleKey: "capo",
        teamStatus: "draft",
      }),
      use({ kind: "default_model", aiModelId: s.m3.id, label: "Modello predefinito", link: "/account/modelli", refId: s.u2, userId: s.u2 }),
    ]);
    // Entrambi i filtri: i modelli chiesti che sono di quell'account
    expect(await listModelUses({ accountId: s.a2.id, aiModelIds: [s.m1.id] })).toEqual([]);
    expect((await listModelUses({ accountId: s.a1.id, aiModelIds: [s.m1.id, s.m3.id] })).every((u) => u.aiModelId === s.m1.id)).toBe(true);
  });

  it("senza filtri tutti gli usi; filtro vuoto o account senza modelli: nessuno", async () => {
    const s = await seed();
    const all = await listModelUses({});
    expect(all).toHaveLength(14);
    expect(all.filter((u) => u.kind === "team_role").map((u) => u.label)).toEqual([
      "Squadra attiva · Capo",
      "Squadra attiva · Sviluppatore",
      "Squadra in bozza · Capo",
    ]);
    expect(await listModelUses({ aiModelIds: [] })).toEqual([]);
    expect(await listModelUses({ accountId: s.a3.id })).toEqual([]);
  });

  it("legge anche dentro una transazione", async () => {
    const s = await seed();
    const uses = await db.transaction((tx) => listModelUses({ aiModelIds: [s.m3.id] }, tx));
    expect(uses.map((u) => u.kind)).toEqual(["team_role", "default_model"]);
  });
});
