import { afterAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { db, pool, agentsTable, aiAccountsTable, aiModelsTable, appsTable, teamInstancesTable, usersTable } from "@workspace/db";
import { characterBudgetBlock, runBudgetBlock, userBudgetBlock } from "./budget";
import { teamBudgetBlock } from "./teams/team-budget";
import { encryptSecret } from "./secrets";
import { ensureProviderRegistry } from "./catalog/provider-registry";

// B9: con un tetto attivo un modello senza prezzo non si usa (la sua spesa non si potrebbe contare)

process.env["CASELLO_SECRET_KEY"] ??= "d".repeat(64);

const UNPRICED = (name: string) =>
  `Il modello "${name}" non ha un prezzo e c'è un tetto di spesa attivo: la sua spesa non si potrebbe contare. Inserisci il prezzo in Account → Modelli o scegli un altro modello.`;

async function setup(opts: { provider?: string; priced?: boolean } = {}) {
  const rnd = Math.random().toString(36).slice(2, 8);
  const [user] = await db.insert(usersTable).values({ email: `unpriced-${rnd}@example.com` }).returning();
  const [account] = await db
    .insert(aiAccountsTable)
    .values({ userId: user!.id, name: "Conto", provider: opts.provider ?? "custom", baseUrl: "https://api.example.com/v1", apiKeyEnc: encryptSecret("sk-test"), status: "ok" })
    .returning();
  const [model] = await db
    .insert(aiModelsTable)
    .values({ accountId: account!.id, modelId: `m-${rnd}`, displayName: "Nuovo", ...(opts.priced ? { priceInputPerMtok: "1", priceOutputPerMtok: "2" } : {}) })
    .returning();
  const [app] = await db.insert(appsTable).values({ name: rnd, slug: `app-${rnd}`, description: "x", baseUrl: "http://app.example" }).returning();
  return { userId: user!.id, accountId: account!.id, modelId: model!.id, appId: app!.id };
}

afterAll(async () => {
  await pool.query("DELETE FROM team_instances");
  await pool.query("DELETE FROM apps");
  await pool.query("TRUNCATE users, ai_accounts RESTART IDENTITY CASCADE");
});

describe("modello senza prezzo e tetti di spesa", () => {
  it("senza alcun tetto un modello senza prezzo si usa", async () => {
    const s = await setup();
    expect(await userBudgetBlock(s.modelId)).toBeNull();
    expect(await runBudgetBlock({ id: 1, aiModelId: s.modelId, monthlyBudgetUsd: null })).toBeNull();
    expect(await characterBudgetBlock(s.userId, "lucius", s.modelId)).toBeNull();
  });

  it("tetto dell'utente, dell'account o del modello: il modello senza prezzo è bloccato con il motivo", async () => {
    for (const cap of ["user", "account", "model"] as const) {
      const s = await setup();
      if (cap === "user") await db.update(usersTable).set({ monthlyBudgetUsd: "20" }).where(eq(usersTable.id, s.userId));
      if (cap === "account") await db.update(aiAccountsTable).set({ monthlyBudgetUsd: "20" }).where(eq(aiAccountsTable.id, s.accountId));
      if (cap === "model") await db.update(aiModelsTable).set({ monthlyBudgetUsd: "20" }).where(eq(aiModelsTable.id, s.modelId));
      expect(await userBudgetBlock(s.modelId), cap).toBe(UNPRICED("Nuovo"));
    }
  });

  it("tetto dell'agente, del personaggio o della squadra: valgono come tetto attivo", async () => {
    const s = await setup();
    expect(await runBudgetBlock({ id: 1, aiModelId: s.modelId, monthlyBudgetUsd: "5.00" })).toBe(UNPRICED("Nuovo"));

    await db.update(usersTable).set({ luciusMonthlyBudgetUsd: "5" }).where(eq(usersTable.id, s.userId));
    expect(await characterBudgetBlock(s.userId, "lucius", s.modelId)).toBe(UNPRICED("Nuovo"));
    // Il tetto di Lucius non riguarda Alfred
    expect(await characterBudgetBlock(s.userId, "alfred", s.modelId)).toBeNull();

    const [team] = await db
      .insert(teamInstancesTable)
      .values({ name: "Squadra", refAppId: s.appId, refType: "wi", refId: "1", refTitle: "wi · 1", monthlyBudgetUsd: "10" })
      .returning();
    expect(await teamBudgetBlock(team!.id, s.modelId)).toBe(UNPRICED("Nuovo"));
    const [free] = await db.insert(teamInstancesTable).values({ name: "Libera", refAppId: s.appId, refType: "wi", refId: "2", refTitle: "wi · 2" }).returning();
    await db.update(usersTable).set({ luciusMonthlyBudgetUsd: null }).where(eq(usersTable.id, s.userId));
    expect(await teamBudgetBlock(free!.id, s.modelId)).toBeNull();
  });

  it("con il prezzo, o con un solo prezzo mancante: passa solo il modello con entrambi i prezzi", async () => {
    const s = await setup({ priced: true });
    await db.update(usersTable).set({ monthlyBudgetUsd: "20" }).where(eq(usersTable.id, s.userId));
    expect(await userBudgetBlock(s.modelId)).toBeNull();
    await db.update(aiModelsTable).set({ priceOutputPerMtok: null }).where(eq(aiModelsTable.id, s.modelId));
    expect(await userBudgetBlock(s.modelId)).toBe(UNPRICED("Nuovo"));
  });

  it("i provider che riferiscono il costo della chiamata non hanno bisogno del prezzo: OpenRouter e Claude Code sul nodo", async () => {
    await ensureProviderRegistry();
    for (const provider of ["openrouter", "claude_code_node"]) {
      const s = await setup({ provider });
      await db.update(usersTable).set({ monthlyBudgetUsd: "20" }).where(eq(usersTable.id, s.userId));
      expect(await userBudgetBlock(s.modelId), provider).toBeNull();
    }
  });

  it("il tetto raggiunto si dice prima del prezzo mancante", async () => {
    const s = await setup();
    await db.update(usersTable).set({ monthlyBudgetUsd: "0" }).where(eq(usersTable.id, s.userId));
    expect(await userBudgetBlock(s.modelId)).toMatch(/^Tetto di spesa mensile raggiunto/);
  });

  it("agente senza modello: nessun blocco per il prezzo", async () => {
    expect(await runBudgetBlock({ id: 1, aiModelId: null, monthlyBudgetUsd: "5.00" })).toBeNull();
  });
});
