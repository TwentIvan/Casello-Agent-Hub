import http from "node:http";
import type { AddressInfo } from "node:net";
import express, { type RequestHandler } from "express";
import type { Session, SessionData } from "express-session";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { and, eq, inArray, sql } from "drizzle-orm";
import {
  agentToolsTable,
  agentsTable,
  appToolsTable,
  appsTable,
  db,
  organizationMembersTable,
  organizationsTable,
  pendingActionsTable,
  skillsTable,
  skillVersionsTable,
  teamTemplateVersionsTable,
  teamTemplatesTable,
  usersTable,
} from "@workspace/db";
import { ORG_MESSAGES } from "../lib/org/messages";
import { errorHandler } from "../middlewares/error-handler";
import { resetCatalogProposalLimit } from "../middlewares/rate-limit";

// Cataloghi per organizzazione (spec organizzazioni §6.2, Task 6): elenchi e oggetti filtrati per organizzazione, scritture
// solo dell'admin, proposte dei membri eseguite dal primo admin che approva. Sessioni finte per più utenti e il vero
// requireAuth; le route dei cataloghi, delle proposte e della coda sono quelle vere.

const ENV: Record<string, string> = {
  PUBLIC_APP_URL: "http://casello.test",
  GOOGLE_CLIENT_ID: "client-id",
  GOOGLE_CLIENT_SECRET: "client-secret",
  SESSION_SECRET: "segreto-sessione",
  ALLOWED_EMAILS: "",
  CASELLO_SECRET_KEY: "b".repeat(64),
};
const ENV_KEYS = [...Object.keys(ENV), "AUTH_DISABLED"];
const saved: Record<string, string | undefined> = {};

const tag = `c${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
const orgIds: number[] = [];
const userIds: number[] = [];

let server: http.Server;
let base: string;
let auth: typeof import("../lib/auth");
let createApiToken: typeof import("../lib/api-tokens").createApiToken;
const sessions = new Map<string, Partial<SessionData>>();

function sessionFor(userId: number): Partial<SessionData> {
  const key = String(userId);
  let s = sessions.get(key);
  if (!s) {
    s = { userId, loginAt: Date.now() };
    Object.assign(s, { destroy: (cb: (err?: unknown) => void) => cb() });
    sessions.set(key, s);
  }
  return s;
}

/** Richiesta con la sessione dell'utente (numero) o con un token personale (stringa). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function call(who: number | string, method: string, path: string, body?: unknown): Promise<{ status: number; json: any }> {
  const headers: Record<string, string> = body !== undefined ? { "content-type": "application/json" } : {};
  if (typeof who === "number") headers["x-test-user"] = String(who);
  else headers["authorization"] = `Bearer ${who}`;
  const res = await fetch(`${base}/api${path}`, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : undefined };
}

async function makeOrg(name: string): Promise<number> {
  const [org] = await db.insert(organizationsTable).values({ name, slug: `${name.toLowerCase()}-${tag}`.slice(0, 40) }).returning();
  orgIds.push(org!.id);
  return org!.id;
}

async function makeUser(name: string, organizationId: number, role: "admin" | "member"): Promise<number> {
  const [u] = await db.insert(usersTable).values({ email: `${name}.${tag}@example.test`, name }).returning();
  userIds.push(u!.id);
  await db.insert(organizationMembersTable).values({ organizationId, userId: u!.id, role });
  return u!.id;
}

async function makeApp(organizationId: number, name: string) {
  const [app] = await db
    .insert(appsTable)
    .values({ name, slug: `${name.toLowerCase()}-${tag}`, baseUrl: "https://app.example.test", organizationId })
    .returning();
  const [agent] = await db.insert(agentsTable).values({ appId: app!.id, name: `${name} – area`, role: "area" }).returning();
  const [tool] = await db
    .insert(appToolsTable)
    .values({ appId: app!.id, name: "leggi", kind: "http", identity: "service", level: "L0", status: "active", definition: { method: "GET", path: "/x" } })
    .returning();
  return { app: app!, agent: agent!, tool: tool! };
}

async function makeSkill(organizationId: number, code: string) {
  const [skill] = await db.insert(skillsTable).values({ code, name: `Skill ${code}`, kind: "casello", organizationId }).returning();
  await db.insert(skillVersionsTable).values({ skillId: skill!.id, version: 1, content: "Istruzioni", toolHints: [] });
  return skill!;
}

async function makeTemplate(organizationId: number, name: string) {
  const [t] = await db.insert(teamTemplatesTable).values({ name, organizationId }).returning();
  await db.insert(teamTemplateVersionsTable).values({ templateId: t!.id, version: 1, manifest: [], links: [] });
  return t!;
}

beforeAll(async () => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  delete process.env.AUTH_DISABLED;
  Object.assign(process.env, ENV);
  auth = await import("../lib/auth");
  ({ createApiToken } = await import("../lib/api-tokens"));
  const { default: appsRouter } = await import("./apps");
  const { default: appToolsRouter } = await import("./app-tools");
  const { default: agentsRouter } = await import("./agents");
  const { default: skillsRouter } = await import("./skills");
  const { default: teamTemplatesRouter } = await import("./team-templates");
  const { createCatalogProposalsRouter } = await import("./catalog-proposals");
  const { createPendingActionsRouter } = await import("./pending-actions");
  const app = express();
  app.use(express.json());
  const inject: RequestHandler = (req, _res, next) => {
    const id = req.headers["x-test-user"];
    req.session = (typeof id === "string" ? sessionFor(Number(id)) : {}) as Session & Partial<SessionData>;
    next();
  };
  app.use(
    "/api",
    inject,
    auth.requireAuth,
    appsRouter,
    appToolsRouter,
    agentsRouter,
    skillsRouter,
    teamTemplatesRouter,
    createCatalogProposalsRouter(),
    createPendingActionsRouter(),
  );
  app.use(errorHandler);
  server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

// Due organizzazioni: nella prima due admin e un membro, nella seconda un admin
let orgA: number;
let orgB: number;
let admin1: number;
let admin2: number;
let member: number;
let adminB: number;
let a: Awaited<ReturnType<typeof makeApp>>;
let b: Awaited<ReturnType<typeof makeApp>>;

beforeEach(async () => {
  resetCatalogProposalLimit();
  orgA = await makeOrg("Alfa");
  orgB = await makeOrg("Beta");
  admin1 = await makeUser("admin1", orgA, "admin");
  admin2 = await makeUser("admin2", orgA, "admin");
  member = await makeUser("membro", orgA, "member");
  adminB = await makeUser("adminb", orgB, "admin");
  a = await makeApp(orgA, "Alfa");
  b = await makeApp(orgB, "Beta");
});

afterEach(async () => {
  sessions.clear();
  auth.resetSessionAllowedCache();
  if (orgIds.length > 0) {
    await db.delete(pendingActionsTable).where(inArray(pendingActionsTable.organizationId, orgIds));
    await db.delete(appsTable).where(inArray(appsTable.organizationId, orgIds));
    await db.delete(skillsTable).where(inArray(skillsTable.organizationId, orgIds));
    await db.delete(teamTemplatesTable).where(inArray(teamTemplatesTable.organizationId, orgIds));
    await db.update(usersTable).set({ lastOrganizationId: null }).where(inArray(usersTable.id, userIds));
    await db.delete(organizationsTable).where(inArray(organizationsTable.id, orgIds));
    orgIds.length = 0;
  }
  if (userIds.length > 0) {
    await db.delete(usersTable).where(inArray(usersTable.id, userIds));
    userIds.length = 0;
  }
});

describe("cataloghi per organizzazione: elenchi e oggetti", () => {
  it("un membro vede solo App, agenti, skill e modelli di squadra della sua organizzazione", async () => {
    await makeSkill(orgA, `sa-${tag}`);
    await makeSkill(orgB, `sb-${tag}`);
    await makeTemplate(orgA, `Modello A ${tag}`);
    await makeTemplate(orgB, `Modello B ${tag}`);

    const apps = await call(member, "GET", "/apps");
    expect(apps.status).toBe(200);
    expect(apps.json.map((x: { id: number }) => x.id)).toEqual([a.app.id]);
    const agents = await call(member, "GET", "/agents");
    expect(agents.json.map((x: { id: number }) => x.id)).toEqual([a.agent.id]);
    // Il filtro per App non apre l'App di un'altra organizzazione
    expect((await call(member, "GET", `/agents?appId=${b.app.id}`)).json).toEqual([]);
    const skills = await call(member, "GET", "/skills");
    expect(skills.json.map((x: { code: string }) => x.code)).toEqual([`sa-${tag}`]);
    const templates = await call(member, "GET", "/team-templates");
    expect(templates.json.map((x: { name: string }) => x.name)).toEqual([`Modello A ${tag}`]);
  });

  it("un oggetto di un'altra organizzazione risponde 404 ovunque, anche all'admin", async () => {
    const skillB = await makeSkill(orgB, `solo-b-${tag}`);
    const templateB = await makeTemplate(orgB, `Solo B ${tag}`);
    for (const who of [member, admin1]) {
      expect((await call(who, "GET", `/apps/${b.app.id}`)).json).toEqual({ error: ORG_MESSAGES.notFound.app });
      expect((await call(who, "GET", `/apps/${b.app.id}/tools`)).status).toBe(404);
      expect((await call(who, "GET", `/agents/${b.agent.id}`)).json).toEqual({ error: ORG_MESSAGES.notFound.agent });
      expect((await call(who, "GET", `/skills/${skillB.code}`)).status).toBe(404);
      expect((await call(who, "GET", `/team-templates/${templateB.id}`)).status).toBe(404);
    }
    expect((await call(admin1, "PATCH", `/agents/${b.agent.id}`, { name: "x" })).status).toBe(404);
    expect((await call(admin1, "PATCH", `/apps/${b.app.id}/tools/${b.tool.id}`, { description: "x" })).status).toBe(404);
    // Figlio di un'altra App: lo strumento dell'App B dentro il percorso dell'App A
    expect((await call(admin1, "PATCH", `/apps/${a.app.id}/tools/${b.tool.id}`, { description: "x" })).status).toBe(404);
    expect((await call(admin1, "DELETE", `/team-templates/${templateB.id}`)).status).toBe(404);
  });

  it("le scritture sui cataloghi sono dell'admin: il membro riceve 403 con il messaggio delle proposte", async () => {
    const res = await call(member, "PATCH", `/agents/${a.agent.id}`, { name: "Nuovo nome" });
    expect(res).toEqual({ status: 403, json: { error: ORG_MESSAGES.catalogAdminOnly } });
    expect((await call(member, "POST", "/skills", { code: `m-${tag}`, name: "M", kind: "casello", content: "x" })).status).toBe(403);
    expect((await call(member, "POST", `/apps/${a.app.id}/tools`, { name: "n", kind: "http", definition: { method: "GET", path: "/n" } })).status).toBe(403);
    const ok = await call(admin1, "PATCH", `/agents/${a.agent.id}`, { name: "Nuovo nome" });
    expect(ok.status).toBe(200);
    expect(ok.json.name).toBe("Nuovo nome");
  });

  it("gli id nel corpo di un'altra organizzazione valgono come inesistenti", async () => {
    // Strumento di un'altra organizzazione collegato a un agente: 400 come uno strumento inesistente
    const tools = await call(admin1, "PUT", `/agents/${a.agent.id}/tools`, { toolIds: [b.tool.id] });
    expect(tools.status).toBe(400);
    expect(await db.select().from(agentToolsTable).where(eq(agentToolsTable.agentId, a.agent.id))).toEqual([]);
    // Agente nuovo su un'App di un'altra organizzazione: 404
    const agent = await call(admin1, "POST", "/agents", { appId: b.app.id, name: "Intruso" });
    expect(agent).toEqual({ status: 404, json: { error: ORG_MESSAGES.notFound.app } });
  });

  it("POST /apps crea l'App nell'organizzazione attiva; lo slug resta unico in tutto Botcave", async () => {
    const created = await call(admin1, "POST", "/apps", { name: `Gamma ${tag}`, baseUrl: "https://gamma.example.test" });
    expect(created.status).toBe(201);
    const [row] = await db.select().from(appsTable).where(eq(appsTable.id, created.json.id));
    expect(row!.organizationId).toBe(orgA);
    // Stesso nome in un'altra organizzazione: lo slug non si ripete
    const other = await call(adminB, "POST", "/apps", { name: `Gamma ${tag}`, baseUrl: "https://gamma.example.test" });
    expect(other.status).toBe(201);
    expect(other.json.slug).not.toBe(created.json.slug);
    // Lo stesso slug scritto in un'altra organizzazione viola l'unicità globale
    await expect(
      db.insert(appsTable).values({ name: "Doppione", slug: created.json.slug, baseUrl: "https://x.example.test", organizationId: orgB }),
    ).rejects.toThrow();
    // Il membro non crea App (indirizzi e segreti: solo l'admin dalla console)
    expect((await call(member, "POST", "/apps", { name: `Delta ${tag}`, baseUrl: "https://delta.example.test" })).status).toBe(403);
  });

  it("lo stesso codice di skill è ammesso in un'altra organizzazione, non nella stessa", async () => {
    const code = `comune-${tag}`;
    const body = { code, name: "Comune", kind: "casello", content: "Istruzioni" };
    expect((await call(admin1, "POST", "/skills", body)).status).toBe(201);
    expect((await call(adminB, "POST", "/skills", body)).status).toBe(201);
    expect((await call(admin1, "POST", "/skills", body)).status).toBe(409);
    const rows = await db.select().from(skillsTable).where(eq(skillsTable.code, code));
    expect(rows.map((r) => r.organizationId).sort()).toEqual([orgA, orgB].sort());
    // Ognuno vede e modifica la sua
    const patched = await call(adminB, "PATCH", `/skills/${code}`, { name: "Comune di Beta" });
    expect(patched.json.name).toBe("Comune di Beta");
    expect((await call(admin1, "GET", `/skills/${code}`)).json.name).toBe("Comune");
  });
});

describe("proposte dei membri", () => {
  it("una proposta crea una voce per ciascun admin; il primo che approva la esegue e l'altra voce si chiude", async () => {
    const proposed = await call(member, "POST", "/catalog-proposals", {
      method: "PATCH",
      path: `/agents/${a.agent.id}`,
      body: { name: "Proposto" },
      summary: "Rinomina l'agente",
    });
    expect(proposed.status).toBe(201);
    expect(proposed.json.numbers).toHaveLength(2);
    const items = await db.select().from(pendingActionsTable).where(eq(pendingActionsTable.organizationId, orgA));
    expect(items.map((i) => i.userId).sort()).toEqual([admin1, admin2].sort());
    expect(items.every((i) => i.kind === "catalog_change" && i.appId === a.app.id)).toBe(true);

    const first = items.find((i) => i.userId === admin1)!;
    const list = await call(admin1, "GET", "/pending-actions");
    expect(list.json.actions.find((x: { number: number }) => x.number === first.number)?.kind).toBe("catalog_change");
    const approved = await call(admin1, "POST", `/pending-actions/${first.number}/approve`, {});
    expect(approved.status).toBe(200);
    expect(approved.json.status).toBe("done");
    const [agent] = await db.select().from(agentsTable).where(eq(agentsTable.id, a.agent.id));
    expect(agent!.name).toBe("Proposto");
    const [other] = await db.select().from(pendingActionsTable).where(eq(pendingActionsTable.id, items.find((i) => i.userId === admin2)!.id));
    expect(other!.status).toBe("rejected");
    expect(other!.decisionNote).toBe(ORG_MESSAGES.proposalDecidedElsewhere);
  });

  it("la proposta si valida come la route e non tocca indirizzi né segreti", async () => {
    // Oggetto di un'altra organizzazione: 404 come la route
    const foreign = await call(member, "POST", "/catalog-proposals", { method: "PATCH", path: `/agents/${b.agent.id}`, body: { name: "x" }, summary: "x" });
    expect(foreign).toEqual({ status: 404, json: { error: ORG_MESSAGES.notFound.agent } });
    // Corpo non valido per la route: 400
    const invalid = await call(member, "POST", "/catalog-proposals", { method: "PATCH", path: `/agents/${a.agent.id}`, body: { name: "" }, summary: "x" });
    expect(invalid.status).toBe(400);
    // Indirizzo dell'App: segreto, non si propone; il nome sì
    const secret = await call(member, "POST", "/catalog-proposals", {
      method: "PATCH",
      path: `/apps/${a.app.id}`,
      body: { baseUrl: "https://altro.example.test" },
      summary: "Cambia indirizzo",
    });
    expect(secret).toEqual({ status: 400, json: { error: ORG_MESSAGES.proposalSecrets } });
    const same = await call(member, "POST", "/catalog-proposals", {
      method: "PATCH",
      path: `/apps/${a.app.id}`,
      body: { name: "Alfa nuova", baseUrl: "https://app.example.test" },
      summary: "Rinomina l'App",
    });
    expect(same.status).toBe(201);
    // Route di catalogo non proponibile e percorso fuori dai cataloghi
    const evolution = await call(member, "POST", "/catalog-proposals", { method: "POST", path: `/apps/${a.app.id}/evolution/stop`, summary: "x" });
    expect(evolution.status).toBe(400);
    expect(evolution.json.error).toMatch(/^modifica non proponibile/);
    const outside = await call(member, "POST", "/catalog-proposals", { method: "POST", path: "/team-instances", summary: "x" });
    expect(outside).toEqual({ status: 400, json: { error: ORG_MESSAGES.proposalPathNotAllowed } });
    // L'admin modifica direttamente
    const byAdmin = await call(admin1, "POST", "/catalog-proposals", { method: "PATCH", path: `/agents/${a.agent.id}`, body: { name: "x" }, summary: "x" });
    expect(byAdmin).toEqual({ status: 400, json: { error: ORG_MESSAGES.proposalAdmin } });
  });

  it("una creazione proposta nasce nell'organizzazione dell'admin che approva", async () => {
    const code = `proposta-${tag}`;
    const proposed = await call(member, "POST", "/catalog-proposals", {
      method: "POST",
      path: "/skills",
      body: { code, name: "Proposta", kind: "casello", content: "Istruzioni" },
      summary: "Nuova skill",
    });
    expect(proposed.status).toBe(201);
    const [item] = await db.select().from(pendingActionsTable).where(and(eq(pendingActionsTable.userId, admin2), eq(pendingActionsTable.kind, "catalog_change")));
    const approved = await call(admin2, "POST", `/pending-actions/${item!.number}/approve`, {});
    expect(approved.json.status).toBe("done");
    const [skill] = await db.select().from(skillsTable).where(eq(skillsTable.code, code));
    expect(skill!.organizationId).toBe(orgA);
  });

  it("se l'oggetto non esiste più la voce si chiude failed con il messaggio fisso", async () => {
    await call(member, "POST", "/catalog-proposals", { method: "PATCH", path: `/agents/${a.agent.id}`, body: { name: "Tardi" }, summary: "x" });
    await db.delete(agentsTable).where(eq(agentsTable.id, a.agent.id));
    const [item] = await db.select().from(pendingActionsTable).where(and(eq(pendingActionsTable.userId, admin1), eq(pendingActionsTable.kind, "catalog_change")));
    const res = await call(admin1, "POST", `/pending-actions/${item!.number}/approve`, {});
    expect(res.json.status).toBe("failed");
    expect(res.json.errorMessage).toBe(ORG_MESSAGES.proposalTargetGone);
    // Il gruppo si è chiuso alla prenotazione: la voce dell'altro admin è decisa (il membro ripropone)
    const [other] = await db.select().from(pendingActionsTable).where(and(eq(pendingActionsTable.userId, admin2), eq(pendingActionsTable.kind, "catalog_change")));
    expect(other!.status).toBe("rejected");
  });

  it("un admin che non lo è più non esegue la voce", async () => {
    await call(member, "POST", "/catalog-proposals", { method: "PATCH", path: `/agents/${a.agent.id}`, body: { name: "x" }, summary: "x" });
    const [item] = await db.select().from(pendingActionsTable).where(and(eq(pendingActionsTable.userId, admin2), eq(pendingActionsTable.kind, "catalog_change")));
    await db
      .update(organizationMembersTable)
      .set({ role: "member" })
      .where(and(eq(organizationMembersTable.organizationId, orgA), eq(organizationMembersTable.userId, admin2)));
    auth.resetSessionAllowedCache();
    const res = await call(admin2, "POST", `/pending-actions/${item!.number}/approve`, {});
    expect(res).toEqual({ status: 409, json: { error: ORG_MESSAGES.catalogAdminOnly } });
    const [agent] = await db.select().from(agentsTable).where(eq(agentsTable.id, a.agent.id));
    expect(agent!.name).not.toBe("x");
  });

  it("due admin che approvano insieme: una sola esecuzione, un solo oggetto creato", async () => {
    const proposed = await call(member, "POST", "/catalog-proposals", {
      method: "POST",
      path: "/agents",
      body: { appId: a.app.id, name: `Gemello ${tag}` },
      summary: "Nuovo agente",
    });
    expect(proposed.status).toBe(201);
    const items = await db.select().from(pendingActionsTable).where(and(eq(pendingActionsTable.organizationId, orgA), eq(pendingActionsTable.kind, "catalog_change")));
    const byAdmin = (u: number) => items.find((i) => i.userId === u)!.number;
    const [r1, r2] = await Promise.all([
      call(admin1, "POST", `/pending-actions/${byAdmin(admin1)}/approve`, {}),
      call(admin2, "POST", `/pending-actions/${byAdmin(admin2)}/approve`, {}),
    ]);
    expect([r1.status, r2.status].sort()).toEqual([200, 409]);
    const created = await db.select().from(agentsTable).where(eq(agentsTable.name, `Gemello ${tag}`));
    expect(created).toHaveLength(1);
    const after = await db.select().from(pendingActionsTable).where(inArray(pendingActionsTable.id, items.map((i) => i.id)));
    expect(after.map((i) => i.status).sort()).toEqual(["done", "rejected"]);
  });

  it("limiti: 10 proposte al minuto per utente, al più 10 proposte aperte per autore", async () => {
    resetCatalogProposalLimit();
    const propose = (n: number) =>
      call(member, "POST", "/catalog-proposals", { method: "PATCH", path: `/agents/${a.agent.id}`, body: { name: `N${n}` }, summary: `Proposta ${n}` });
    for (let i = 0; i < 10; i++) expect((await propose(i)).status).toBe(201);
    // Undicesima nel minuto: limite di frequenza
    const tooFast = await propose(10);
    expect(tooFast).toEqual({ status: 429, json: { error: "Troppe richieste: riprova tra poco" } });
    // Nuovo minuto: dieci proposte ancora in attesa → 409
    resetCatalogProposalLimit();
    expect(await propose(11)).toEqual({ status: 409, json: { error: ORG_MESSAGES.proposalTooManyOpen(10) } });
    // Un admin ne decide una (rifiuto: l'altra voce del gruppo resta aperta), l'altro anche: il gruppo si chiude e si ripropone
    const [first] = await db
      .select()
      .from(pendingActionsTable)
      .where(and(eq(pendingActionsTable.userId, admin1), eq(pendingActionsTable.kind, "catalog_change")))
      .orderBy(pendingActionsTable.id)
      .limit(1);
    const group = (first!.argsPublic as { proposalGroup: string }).proposalGroup;
    for (const item of await db.select().from(pendingActionsTable).where(sql`${pendingActionsTable.argsPublic} ->> 'proposalGroup' = ${group}`)) {
      expect((await call(item.userId, "POST", `/pending-actions/${item.number}/reject`, {})).status).toBe(200);
    }
    expect((await propose(12)).status).toBe(201);
    resetCatalogProposalLimit();
  });

  it("il token agent (Barbara) di un admin non scrive nei cataloghi: propone", async () => {
    const { token } = await createApiToken(admin1, "Barbara", 30, ["agent"], { organizationId: orgA });
    const direct = await call(token, "PATCH", `/agents/${a.agent.id}`, { name: "Da Barbara" });
    expect(direct).toEqual({ status: 403, json: { error: ORG_MESSAGES.catalogAdminOnly } });
    const proposed = await call(token, "POST", "/catalog-proposals", {
      method: "PATCH",
      path: `/agents/${a.agent.id}`,
      body: { name: "Da Barbara" },
      summary: "Rinomina proposta da Barbara",
    });
    expect(proposed.status).toBe(201);
    expect(proposed.json.numbers).toHaveLength(2);
    // Le route negate al suo token restano negate anche come proposta (configurazione delle App, eliminazioni)
    const denied = await call(token, "POST", "/catalog-proposals", { method: "PUT", path: `/apps/${a.app.id}/page-actions`, body: { actions: [] }, summary: "x" });
    expect(denied.status).toBe(403);
    const del = await call(token, "POST", "/catalog-proposals", { method: "DELETE", path: `/agents/${a.agent.id}`, summary: "x" });
    expect(del.status).toBe(403);
    await db.execute(sql`delete from api_tokens where user_id = ${admin1}`);
  });
});
