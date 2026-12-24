import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { db, pool, appsTable, githubInstallationsTable, nodesTable, teamInstancesTable, usersTable } from "@workspace/db";
import { catalogSkill, ensureUser, nodeRole, seedNodeTeam } from "../../../test/team-node-fixture";
import { READINESS_MESSAGES, readinessText, teamReadiness } from "./readiness";

// Prontezza dei ruoli node (Postgres di prova)

let userId: number;

async function instance(id: number) {
  const [row] = await db.select().from(teamInstancesTable).where(eq(teamInstancesTable.id, id));
  return row!;
}
async function addNode(over: Partial<typeof nodesTable.$inferInsert> = {}) {
  const [n] = await db
    .insert(nodesTable)
    .values({ userId, name: `mac-${Math.random()}`, status: "active", version: "0.4.0", skills: ["sap:abap-developer"], lastSeenAt: new Date(), ...over })
    .returning();
  return n!;
}
async function linkApp(opts: { installation?: boolean; owned?: boolean; ci?: boolean } = {}) {
  const [app] = await db.select().from(appsTable);
  await db
    .update(appsTable)
    .set({ sourceType: "github", sourceRepo: "o/r", sourceInstallationId: opts.installation === false ? null : 77 })
    .where(eq(appsTable.id, app!.id));
  if (opts.owned !== false && opts.installation !== false) {
    await db.insert(githubInstallationsTable).values({ userId, installationId: 77, accountLogin: "o", accountType: "User", repositorySelection: "all" } as never);
  }
  // Una PR precedente del repository con la CI verde: niente avviso ci_missing nei test che non lo riguardano
  if (opts.ci !== false) {
    const { teamCodeTasksTable } = await import("@workspace/db");
    const [inst] = await db.select().from(teamInstancesTable).limit(1);
    if (inst) await db.insert(teamCodeTasksTable).values({ instanceId: inst.id, planTaskId: "t0", repo: "o/r", branch: "botcave/x-t0", baseBranch: "main", ciState: "success" });
  }
  return app!;
}
const codes = async (id: number, key = "operaio") => {
  const r = await teamReadiness(await instance(id), userId);
  return r.roles.find((x) => x.roleKey === key)?.problems.map((p) => p.code);
};

beforeEach(async () => {
  await pool.query("TRUNCATE users, apps, skills, team_instances, nodes, github_installations RESTART IDENTITY CASCADE");
  userId = await ensureUser("dev@localhost");
  await catalogSkill("sap-abap", "node", "sap:abap-developer");
});
afterAll(async () => {
  await pool.query("TRUNCATE users, apps, skills, team_instances, nodes, github_installations RESTART IDENTITY CASCADE");
});

const withSkill = (over = {}) => nodeRole({ skills: [{ code: "sap-abap", version: 1 }], ...over });

describe("teamReadiness", () => {
  it("solo i ruoli node; ruolo cloud assente dall'elenco", async () => {
    const id = await seedNodeTeam({ userId, roles: [withSkill()] });
    const r = await teamReadiness(await instance(id), userId);
    expect(r.roles.map((x) => x.roleKey)).toEqual(["operaio"]);
  });

  it("no_node: nessun nodo con le skill", async () => {
    const id = await seedNodeTeam({ userId, roles: [withSkill()] });
    await addNode({ skills: [] });
    const r = await teamReadiness(await instance(id), userId);
    expect(r.roles[0]!.problems[0]).toEqual({
      code: "no_node",
      level: "error",
      message: "Nessun Mac collegato con le skill del ruolo (sap:abap-developer): collega Botcave Nodo da Account → Nodi",
      link: "/account",
    });
  });

  it("node_offline: nodo visto 3 minuti fa", async () => {
    const id = await seedNodeTeam({ userId, roles: [withSkill()], nodeWorkspace: "A/B" });
    await addNode({ lastSeenAt: new Date(Date.now() - 3 * 60_000) });
    const r = await teamReadiness(await instance(id), userId);
    expect(r.roles[0]!.problems).toEqual([
      { code: "node_offline", level: "warning", message: "Nessun Mac acceso ora: i compiti aspetteranno che si accenda", link: null },
    ]);
  });

  it("workspace_missing", async () => {
    const id = await seedNodeTeam({ userId, roles: [withSkill()], nodeWorkspace: null });
    await addNode();
    expect(await codes(id)).toEqual(["workspace_missing"]);
  });

  it("workspace_unknown solo se un nodo ha mandato cartelle senza il percorso", async () => {
    const id = await seedNodeTeam({ userId, roles: [withSkill()], nodeWorkspace: "A/B" });
    const n = await addNode({ workspaceFolders: null });
    expect(await codes(id)).toEqual([]);
    await db.update(nodesTable).set({ workspaceFolders: ["X"] }).where(eq(nodesTable.id, n.id));
    const r = await teamReadiness(await instance(id), userId);
    expect(r.roles[0]!.problems).toEqual([
      { code: "workspace_unknown", level: "warning", message: "Lo spazio di lavoro A/B non è tra le cartelle viste dal Mac", link: null },
    ]);
    await db.update(nodesTable).set({ workspaceFolders: ["A/B"] }).where(eq(nodesTable.id, n.id));
    expect(await codes(id)).toEqual([]);
  });

  it("ruolo con codice: repo_not_linked", async () => {
    const id = await seedNodeTeam({ userId, roles: [withSkill({ code: "write" })] });
    await addNode();
    const r = await teamReadiness(await instance(id), userId);
    const [app] = await db.select().from(appsTable);
    expect(r.roles[0]!.problems).toEqual([
      { code: "repo_not_linked", level: "error", message: "L'App The Hub Up non ha il codice collegato tramite l'App GitHub", link: `/apps/${app!.id}` },
    ]);
  });

  it("ruolo con codice: repo_not_owned", async () => {
    const id = await seedNodeTeam({ userId, roles: [withSkill({ code: "write" })] });
    await addNode();
    const app = await linkApp({ owned: false });
    const r = await teamReadiness(await instance(id), userId);
    expect(r.roles[0]!.problems).toEqual([
      { code: "repo_not_owned", level: "error", message: "Il repository di The Hub Up è collegato con un'installazione GitHub che non è tua", link: `/apps/${app.id}` },
    ]);
  });

  it("node_outdated con la versione di oggi", async () => {
    const id = await seedNodeTeam({ userId, roles: [withSkill({ code: "write" })] });
    await addNode({ version: "0.3.0" });
    await linkApp();
    const r = await teamReadiness(await instance(id), userId);
    expect(r.roles[0]!.problems).toEqual([
      { code: "node_outdated", level: "error", message: "Aggiorna Botcave Nodo alla versione 0.4.0 o successiva (oggi: 0.3.0)", link: "/account" },
    ]);
  });

  it("git_missing solo con found: false, non con stato assente", async () => {
    const id = await seedNodeTeam({ userId, roles: [withSkill({ code: "write" })] });
    const n = await addNode({ name: "Mac di Ivan", gitStatus: null });
    await linkApp();
    expect(await codes(id)).toEqual([]);
    await db.update(nodesTable).set({ gitStatus: { found: false, version: null } }).where(eq(nodesTable.id, n.id));
    const r = await teamReadiness(await instance(id), userId);
    expect(r.roles[0]!.problems).toEqual([
      { code: "git_missing", level: "error", message: "Git non è installato sul Mac Mac di Ivan: apri Botcave Nodo e scegli Installa Git", link: null },
    ]);
    await db.update(nodesTable).set({ gitStatus: { found: true, version: "2.4" } }).where(eq(nodesTable.id, n.id));
    expect(await codes(id)).toEqual([]);
  });

  it("utente di riferimento = chi guida: activated_by se attivata, created_by in bozza, altrimenti chi chiede", async () => {
    const other = await ensureUser("altro@localhost");
    const id = await seedNodeTeam({ userId, roles: [withSkill()], nodeWorkspace: "A" });
    await addNode();
    const row = await instance(id);
    expect((await teamReadiness(row, other)).roles[0]!.problems).toEqual([]);
    await db.update(teamInstancesTable).set({ activatedBy: null, status: "draft" }).where(eq(teamInstancesTable.id, id));
    expect((await teamReadiness(await instance(id), other)).roles[0]!.problems).toEqual([]);
    await db.update(teamInstancesTable).set({ createdBy: null }).where(eq(teamInstancesTable.id, id));
    expect((await teamReadiness(await instance(id), other)).roles[0]!.problems.map((p) => p.code)).toEqual(["no_node"]);
    void usersTable;
  });
});

describe("readinessText", () => {
  it("null senza problemi, tronca a 2 000", () => {
    expect(readinessText({ roles: [{ roleKey: "a", roleName: "A", problems: [] }] })).toBeNull();
    const long = { roles: [{ roleKey: "a", roleName: "A", problems: [{ code: "x", level: "error" as const, message: "m".repeat(3000), link: null }] }] };
    const t = readinessText(long)!;
    expect(t.length).toBeLessThanOrEqual(2000);
    expect(t).toContain("A");
    expect(READINESS_MESSAGES.noNode("x")).toContain("x");
  });
});

describe("ci_missing (ruoli con codice, anche cloud)", () => {
  const cloudCoder = () => nodeRole({ key: "dev", name: "Dev", runsOn: "cloud", code: "write" } as never);

  it("ruolo cloud con codice e nessuna PR finora: avviso", async () => {
    const id = await seedNodeTeam({ userId, roles: [cloudCoder()] });
    await linkApp({ ci: false });
    const r = await teamReadiness(await instance(id), userId);
    expect(r.roles.find((x) => x.roleKey === "dev")!.problems).toEqual([
      { code: "ci_missing", level: "warning", message: READINESS_MESSAGES.ciUnknown, link: null },
    ]);
  });

  it("ultima PR del repository senza CI: errore", async () => {
    const id = await seedNodeTeam({ userId, roles: [cloudCoder()] });
    await linkApp();
    const { teamCodeTasksTable } = await import("@workspace/db");
    await db.insert(teamCodeTasksTable).values({ instanceId: id, planTaskId: "t1", repo: "o/r", branch: "botcave/1-t1", baseBranch: "main", ciState: "none" });
    expect(await codes(id, "dev")).toEqual(["ci_missing"]);
    const r = await teamReadiness(await instance(id), userId);
    expect(r.roles.find((x) => x.roleKey === "dev")!.problems[0]!.level).toBe("error");
    expect(readinessText(r)).toContain(READINESS_MESSAGES.ciNone);
  });

  it("ultima PR con la CI verde: nessun problema", async () => {
    const id = await seedNodeTeam({ userId, roles: [cloudCoder()] });
    await linkApp();
    expect(await codes(id, "dev")).toEqual([]);
  });
});

describe("modello dei ruoli (ogni ruolo con un modello, anche cloud e capo)", () => {
  const NOW = new Date("2026-11-24T10:00:00Z");
  const DAY = 24 * 60 * 60 * 1000;

  // DELETE e non TRUNCATE … CASCADE: quello arriverebbe fino a `users` (users → ai_models → model_offers)
  const cleanCatalog = async () => {
    await pool.query("DELETE FROM model_offers");
    await pool.query("DELETE FROM models");
  };
  beforeEach(cleanCatalog);
  afterAll(cleanCatalog);

  /** Modello di un account dell'utente, con o senza offerta del catalogo. */
  async function model(
    name: string,
    over: { availability?: "available" | "unavailable" | "unknown"; offer?: { status?: "available" | "deprecated" | "retired"; deprecationDate?: Date } } = {},
  ): Promise<number> {
    const { aiAccountsTable, aiModelsTable, modelOffersTable, modelsTable } = await import("@workspace/db");
    const [account] = await db
      .insert(aiAccountsTable)
      .values({ userId, name: `Conto ${name}`, provider: "custom", baseUrl: "https://llm.example.com/v1", status: "ok" })
      .returning();
    let offerId: number | null = null;
    if (over.offer) {
      const [catalog] = await db.insert(modelsTable).values({ canonicalKey: `k-${name}`, author: "A", family: "F", version: "1" }).returning();
      const [offer] = await db
        .insert(modelOffersTable)
        .values({ modelId: catalog!.id, provider: "custom", providerModelId: name, supportsTools: true, ...over.offer })
        .returning();
      offerId = offer!.id;
    }
    const [row] = await db
      .insert(aiModelsTable)
      .values({ accountId: account!.id, modelId: name, displayName: name, offerId, availability: over.availability ?? "unknown" })
      .returning();
    return row!.id;
  }
  const cloudRole = (aiModelId: number | null, over = {}) => nodeRole({ key: "analista", name: "Analista", runsOn: "cloud", aiModelId, ...over });
  const withLeadModel = async (id: number, aiModelId: number) => {
    const row = await instance(id);
    await db
      .update(teamInstancesTable)
      .set({ roles: row.roles.map((r) => (r.isLead ? { ...r, aiModelId } : r)) })
      .where(eq(teamInstancesTable.id, id));
  };

  it("modelli sani: una squadra di soli ruoli cloud senza codice resta senza ruoli in elenco", async () => {
    const id = await seedNodeTeam({ userId, roles: [cloudRole(await model("sano", { offer: {} })), cloudRole(null, { key: "senza", name: "Senza" })] });
    await withLeadModel(id, await model("capo", { availability: "available" }));
    expect(await teamReadiness(await instance(id), userId, NOW)).toEqual({ roles: [] });
  });

  it("model_missing: il modello non esiste più (anche per il capo)", async () => {
    const id = await seedNodeTeam({ userId, roles: [cloudRole(987654)] });
    await withLeadModel(id, 987655);
    const missing = {
      code: "model_missing",
      level: "error",
      message: "Il modello del ruolo non esiste più: scegline un altro nelle impostazioni della squadra",
      link: null,
    };
    expect(await teamReadiness(await instance(id), userId, NOW)).toEqual({
      roles: [
        { roleKey: "capo", roleName: "Capo", problems: [missing] },
        { roleKey: "analista", roleName: "Analista", problems: [missing] },
      ],
    });
  });

  it("model_retired: offerta ritirata o dismissione passata", async () => {
    const retired = await model("vecchio", { offer: { status: "retired" } });
    const past = await model("scaduto", { offer: { status: "deprecated", deprecationDate: new Date(NOW.getTime() - DAY) } });
    const id = await seedNodeTeam({ userId, roles: [cloudRole(retired), cloudRole(past, { key: "altro", name: "Altro" })] });
    const r = await teamReadiness(await instance(id), userId, NOW);
    expect(r.roles).toEqual([
      {
        roleKey: "analista",
        roleName: "Analista",
        problems: [{ code: "model_retired", level: "error", message: "Il modello vecchio è stato ritirato dal provider: scegline un altro", link: null }],
      },
      {
        roleKey: "altro",
        roleName: "Altro",
        problems: [{ code: "model_retired", level: "error", message: "Il modello scaduto è stato ritirato dal provider: scegline un altro", link: null }],
      },
    ]);
  });

  it("model_unavailable: il provider non lo dà più, con il link ad Account → Modelli", async () => {
    const id = await seedNodeTeam({ userId, roles: [cloudRole(await model("sparito", { availability: "unavailable" }))] });
    const r = await teamReadiness(await instance(id), userId, NOW);
    expect(r.roles).toEqual([
      {
        roleKey: "analista",
        roleName: "Analista",
        problems: [
          {
            code: "model_unavailable",
            level: "error",
            message: "Il modello sparito risulta non disponibile presso il provider: provalo da Account → Modelli o scegline un altro",
            link: "/account/modelli",
          },
        ],
      },
    ]);
  });

  it("model_deprecating: avviso entro 30 giorni, nulla oltre", async () => {
    const soon = await model("presto", { offer: { status: "deprecated", deprecationDate: new Date("2026-12-04T00:00:00Z") } });
    const far = await model("lontano", { offer: { status: "deprecated", deprecationDate: new Date(NOW.getTime() + 90 * DAY) } });
    const id = await seedNodeTeam({ userId, roles: [cloudRole(soon), cloudRole(far, { key: "altro", name: "Altro" })] });
    const r = await teamReadiness(await instance(id), userId, NOW);
    expect(r.roles).toEqual([
      {
        roleKey: "analista",
        roleName: "Analista",
        problems: [{ code: "model_deprecating", level: "warning", message: "Il modello presto sarà dismesso il 04/12/2026: scegline un altro", link: null }],
      },
    ]);
    expect(readinessText(r)).toContain("Analista (analista) [avviso]: Il modello presto sarà dismesso il 04/12/2026");
  });

  it("su un ruolo già in elenco il problema del modello si aggiunge agli altri", async () => {
    const id = await seedNodeTeam({ userId, roles: [withSkill({ aiModelId: 987654 })], nodeWorkspace: null });
    await addNode();
    expect(await codes(id)).toEqual(["model_missing", "workspace_missing"]);
  });
});
