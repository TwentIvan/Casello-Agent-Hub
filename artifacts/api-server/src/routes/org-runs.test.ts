import http from "node:http";
import type { AddressInfo } from "node:net";
import express, { type RequestHandler } from "express";
import type { Session, SessionData } from "express-session";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq, inArray, or } from "drizzle-orm";
import {
  agentTriggersTable,
  agentsTable,
  aiAccountsTable,
  aiModelsTable,
  apiTokensTable,
  appsTable,
  auditEventsTable,
  bugReportsTable,
  db,
  leadConversationsTable,
  organizationMembersTable,
  organizationsTable,
  pendingActionsTable,
  runsTable,
  teamInstancesTable,
  usersTable,
} from "@workspace/db";
import { ORG_MESSAGES } from "../lib/org/messages";
import { encryptSecret } from "../lib/secrets";
import { errorHandler } from "../middlewares/error-handler";
import { enqueueBugItem, enqueuePlanItem } from "../lib/actions/queue";
import { publishRunChange } from "../lib/live/events";
import { createApiToken } from "../lib/api-tokens";
import { handleEscalation } from "../lib/escalation";

// Run, coda «Da confermare», inneschi, token `runs`, aggiornamenti in tempo reale, Oggi, flotta, registro delle azioni,
// chat con il Responsabile e segnalazioni dei bug per organizzazione (spec organizzazioni §6.2 e §6.5, Task 8). Sessioni
// finte per più utenti con il vero requireAuth; le route sono quelle vere.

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

const tag = `r${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
const orgIds: number[] = [];
const userIds: number[] = [];

let server: http.Server;
let base: string;
let auth: typeof import("../lib/auth");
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

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Reply = { status: number; json: any };

async function send(headers: Record<string, string>, method: string, path: string, body?: unknown): Promise<Reply> {
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(`${base}/api${path}`, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : undefined };
}

const call = (who: number, method: string, path: string, body?: unknown) => send({ "x-test-user": String(who) }, method, path, body);
const withToken = (token: string, method: string, path: string, body?: unknown) =>
  send({ authorization: `Bearer ${token}` }, method, path, body);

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
  return app!;
}

async function modelOf(userId: number): Promise<number> {
  const [account] = await db
    .insert(aiAccountsTable)
    .values({ userId, name: `Account ${userId}`, provider: "custom", baseUrl: "https://llm.example.com/v1", apiKeyEnc: encryptSecret("sk-test"), status: "ok" })
    .returning();
  const [model] = await db.insert(aiModelsTable).values({ accountId: account!.id, modelId: "m1", displayName: "M1" }).returning();
  return model!.id;
}

async function makeAgent(appId: number, name: string, aiModelId: number | null, role: "general" | "area" = "area") {
  const [agent] = await db.insert(agentsTable).values({ appId, name, role, status: "active", aiModelId }).returning();
  return agent!;
}

async function makeRun(agentId: number, organizationId: number, startedByUserId: number | null, triggerId: number | null = null) {
  const [run] = await db
    .insert(runsTable)
    .values({ agentId, status: "pending", input: "ciao", organizationId, startedByUserId, triggerId })
    .returning();
  return run!;
}

async function makeTrigger(agentId: number, organizationId: number, createdBy: number) {
  const [t] = await db
    .insert(agentTriggersTable)
    .values({ agentId, kind: "schedule", name: `Innesco ${createdBy}-${Math.random()}`, instructions: "Fai", cron: "0 9 * * *", nextPollAt: new Date(Date.now() + 3_600_000), createdBy, organizationId })
    .returning();
  return t!;
}

async function bugItem(userId: number, appId: number): Promise<number> {
  const queued = await enqueueBugItem({ userId, appId, recipient: "App", summary: "Bug", detail: {} });
  if (!queued.ok) throw new Error(queued.message);
  return queued.number;
}

beforeAll(async () => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  delete process.env.AUTH_DISABLED;
  Object.assign(process.env, ENV);
  auth = await import("../lib/auth");
  const { default: runsRouter } = await import("./runs");
  const { default: agentsRouter } = await import("./agents");
  const { default: dashboardRouter } = await import("./dashboard");
  const { default: appBugsRouter } = await import("./app-bugs");
  const { createPendingActionsRouter } = await import("./pending-actions");
  const { createTriggersRouter } = await import("./triggers");
  const { createLiveRouter } = await import("./live");
  const { createFleetRouter } = await import("./fleet");
  const { createAuditEventsRouter } = await import("./audit-events");
  const { createLeadChatRouter } = await import("./lead-chat");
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
    appBugsRouter,
    agentsRouter,
    runsRouter,
    createLiveRouter(),
    dashboardRouter,
    createLeadChatRouter(),
    createPendingActionsRouter(),
    createAuditEventsRouter(),
    createTriggersRouter(),
    createFleetRouter(),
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

// Organizzazione A: un admin e due membri; organizzazione B: un admin. App X e Y in A, App Z in B.
let orgA: number;
let orgB: number;
let admin: number;
let anna: number;
let bruno: number;
let adminB: number;
let appX: Awaited<ReturnType<typeof makeApp>>;
let appY: Awaited<ReturnType<typeof makeApp>>;
let appZ: Awaited<ReturnType<typeof makeApp>>;
let agentX: Awaited<ReturnType<typeof makeAgent>>;
let agentY: Awaited<ReturnType<typeof makeAgent>>;
let agentZ: Awaited<ReturnType<typeof makeAgent>>;

beforeEach(async () => {
  orgA = await makeOrg("Alfa");
  orgB = await makeOrg("Beta");
  admin = await makeUser("admin", orgA, "admin");
  anna = await makeUser("anna", orgA, "member");
  bruno = await makeUser("bruno", orgA, "member");
  adminB = await makeUser("adminb", orgB, "admin");
  appX = await makeApp(orgA, "Xapp");
  appY = await makeApp(orgA, "Yapp");
  appZ = await makeApp(orgB, "Zapp");
  const model = await modelOf(anna);
  agentX = await makeAgent(appX.id, "Agente X", model);
  agentY = await makeAgent(appY.id, "Agente Y", model);
  agentZ = await makeAgent(appZ.id, "Agente Z", await modelOf(adminB));
});

afterEach(async () => {
  sessions.clear();
  auth.resetSessionAllowedCache();
  const apps = await db.select({ id: appsTable.id }).from(appsTable).where(inArray(appsTable.organizationId, orgIds));
  const appIds = apps.map((a) => a.id);
  await db.delete(pendingActionsTable).where(or(inArray(pendingActionsTable.organizationId, orgIds), inArray(pendingActionsTable.userId, userIds)));
  await db.delete(teamInstancesTable).where(inArray(teamInstancesTable.organizationId, orgIds));
  if (appIds.length > 0) {
    const agents = await db.select({ id: agentsTable.id }).from(agentsTable).where(inArray(agentsTable.appId, appIds));
    const agentIds = agents.map((a) => a.id);
    if (agentIds.length > 0) {
      await db.delete(leadConversationsTable).where(inArray(leadConversationsTable.agentId, agentIds));
      await db.delete(runsTable).where(inArray(runsTable.agentId, agentIds));
      await db.delete(agentTriggersTable).where(inArray(agentTriggersTable.agentId, agentIds));
    }
    await db.delete(bugReportsTable).where(inArray(bugReportsTable.appId, appIds));
    await db.delete(appsTable).where(inArray(appsTable.id, appIds));
  }
  await db.delete(auditEventsTable).where(inArray(auditEventsTable.userId, userIds));
  await db.delete(apiTokensTable).where(inArray(apiTokensTable.userId, userIds));
  await db.update(usersTable).set({ lastOrganizationId: null }).where(inArray(usersTable.id, userIds));
  await db.delete(organizationsTable).where(inArray(organizationsTable.id, orgIds));
  orgIds.length = 0;
  await db.delete(aiAccountsTable).where(inArray(aiAccountsTable.userId, userIds));
  await db.delete(usersTable).where(inArray(usersTable.id, userIds));
  userIds.length = 0;
});

const ids = (list: Array<{ id: number }>) => list.map((x) => x.id).sort((a, b) => a - b);

describe("run per organizzazione", () => {
  it("un membro vede solo le sue run; l'admin tutte quelle dell'organizzazione", async () => {
    const runA = await makeRun(agentX.id, orgA, anna);
    const runB = await makeRun(agentX.id, orgA, bruno);
    const runZ = await makeRun(agentZ.id, orgB, adminB);

    expect((await call(bruno, "GET", `/runs/${runA.id}`)).status).toBe(404);
    expect((await call(bruno, "GET", `/runs/${runA.id}/steps`)).status).toBe(404);
    expect((await call(bruno, "GET", `/runs/${runA.id}/messages`)).status).toBe(404);
    expect((await call(bruno, "GET", `/runs/${runB.id}`)).status).toBe(200);
    expect(ids((await call(bruno, "GET", "/runs")).json)).toEqual([runB.id]);

    expect((await call(admin, "GET", `/runs/${runA.id}`)).status).toBe(200);
    expect(ids((await call(admin, "GET", "/runs")).json)).toEqual([runA.id, runB.id]);
    expect((await call(admin, "GET", `/runs/${runZ.id}`)).status).toBe(404);
  });

  it("l'admin annulla una run altrui ma non le manda istruzioni; un altro membro né l'una né l'altra cosa", async () => {
    const runA = await makeRun(agentX.id, orgA, anna);
    const runA2 = await makeRun(agentX.id, orgA, anna);

    const msg = await call(admin, "POST", `/runs/${runA.id}/messages`, { content: "fai così" });
    expect(msg.status).toBe(403);
    expect(msg.json.error).toBe(ORG_MESSAGES.forbidden);
    expect((await call(bruno, "POST", `/runs/${runA.id}/messages`, { content: "fai così" })).status).toBe(404);
    expect((await call(bruno, "POST", `/runs/${runA.id}/client-result`, { actionId: "x", ok: true })).status).toBe(404);
    expect((await call(bruno, "POST", `/runs/${runA.id}/cancel`)).status).toBe(404);

    const cancelled = await call(admin, "POST", `/runs/${runA.id}/cancel`);
    expect(cancelled.status).toBe(200);
    expect(cancelled.json.status).toBe("cancelled");
    // Chi l'ha avviata la annulla
    expect((await call(anna, "POST", `/runs/${runA2.id}/cancel`)).status).toBe(200);
  });

  it("la run di un innesco la vedono chi ha creato l'innesco e l'admin", async () => {
    const trigger = await makeTrigger(agentX.id, orgA, anna);
    const runT = await makeRun(agentX.id, orgA, null, trigger.id);

    expect((await call(anna, "GET", `/runs/${runT.id}`)).status).toBe(200);
    expect((await call(admin, "GET", `/runs/${runT.id}`)).status).toBe(200);
    expect((await call(bruno, "GET", `/runs/${runT.id}`)).status).toBe(404);
    expect(ids((await call(anna, "GET", `/triggers/${trigger.id}/runs`)).json)).toEqual([runT.id]);
    expect((await call(bruno, "GET", `/triggers/${trigger.id}/runs`)).status).toBe(404);
  });

  it("una run avviata da un membro porta organizzazione e chi l'ha avviata", async () => {
    const res = await call(bruno, "POST", `/agents/${agentX.id}/runs`, { input: "ciao" });
    expect(res.status).toBe(202);
    const [row] = await db.select().from(runsTable).where(eq(runsTable.id, res.json.id));
    expect(row).toMatchObject({ organizationId: orgA, startedByUserId: bruno, startedByTokenId: null });
    expect((await call(anna, "GET", `/runs/${res.json.id}`)).status).toBe(404);
    // Un agente di un'altra organizzazione non esiste
    expect((await call(bruno, "POST", `/agents/${agentZ.id}/runs`, { input: "ciao" })).status).toBe(404);
  });
});

describe("token runs legato a un'App", () => {
  it("la run figlia della segnalazione al Responsabile la vede il token che ha avviato la madre, non un altro token", async () => {
    await makeAgent(appX.id, "Responsabile X", agentX.aiModelId, "general");
    const { token } = await createApiToken(anna, "Ospite", 30, ["runs"], { organizationId: orgA, appId: appX.id });
    const { token: otherToken } = await createApiToken(anna, "Altro", 30, ["runs"], { organizationId: orgA, appId: appX.id });
    const started = await withToken(token, "POST", `/agents/${agentX.id}/runs`, { input: "ciao" });
    expect(started.status).toBe(202);
    const [parent] = await db.select().from(runsTable).where(eq(runsTable.id, started.json.id));
    const escalated = await handleEscalation(parent!, agentX, { richiesta: "Serve il Responsabile" });
    expect(escalated.ok).toBe(true);
    const childId = JSON.parse(escalated.content).runId as number;
    const [child] = await db.select().from(runsTable).where(eq(runsTable.id, childId));
    expect(child).toMatchObject({ startedByUserId: anna, startedByTokenId: parent!.startedByTokenId, organizationId: orgA });

    const detail = await withToken(token, "GET", `/runs/${parent!.id}`);
    expect(detail.status).toBe(200);
    expect(detail.json.childRunIds).toEqual([childId]);
    expect((await withToken(token, "GET", `/runs/${childId}`)).status).toBe(200);
    // Un altro token della stessa organizzazione (e dello stesso utente) non apre né la madre né la figlia
    expect((await withToken(otherToken, "GET", `/runs/${childId}`)).status).toBe(404);
    expect((await withToken(otherToken, "GET", `/runs/${parent!.id}`)).status).toBe(404);
    // La sessione dell'utente vede la madre con la figlia
    expect((await call(anna, "GET", `/runs/${parent!.id}`)).json.childRunIds).toEqual([childId]);
  });

  it("avvia run solo sugli agenti della sua App e legge solo le run che ha avviato", async () => {
    const { token } = await createApiToken(anna, "Ospite", 30, ["runs"], { organizationId: orgA, appId: appX.id });
    const other = await makeRun(agentX.id, orgA, anna);

    const denied = await withToken(token, "POST", `/agents/${agentY.id}/runs`, { input: "ciao" });
    expect(denied.status).toBe(403);
    expect(denied.json.error).toBe(ORG_MESSAGES.runsTokenOtherApp);

    const started = await withToken(token, "POST", `/agents/${agentX.id}/runs`, { input: "ciao" });
    expect(started.status).toBe(202);
    const [row] = await db.select().from(runsTable).where(eq(runsTable.id, started.json.id));
    expect(row!.startedByTokenId).not.toBeNull();
    expect(row).toMatchObject({ organizationId: orgA, startedByUserId: anna });

    expect((await withToken(token, "GET", `/runs/${started.json.id}`)).status).toBe(200);
    expect((await withToken(token, "GET", `/runs/${started.json.id}/steps`)).status).toBe(200);
    // Run dell'utente del token avviata altrove: per il token non esiste
    expect((await withToken(token, "GET", `/runs/${other.id}`)).status).toBe(404);
    expect((await withToken(token, "GET", `/runs/${other.id}/steps`)).status).toBe(404);
    expect((await withToken(token, "POST", `/runs/${other.id}/client-result`, { actionId: "x", ok: true })).status).toBe(404);
  });

  it("un vecchio token runs senza App vale nella sua organizzazione, solo sulle run che ha avviato", async () => {
    const { token, row: tokenRow } = await createApiToken(anna, "Vecchio", 30, ["runs"], { organizationId: orgA, appId: appX.id });
    await db.update(apiTokensTable).set({ appId: null }).where(eq(apiTokensTable.id, tokenRow.id));
    const other = await makeRun(agentX.id, orgA, anna);

    const started = await withToken(token, "POST", `/agents/${agentY.id}/runs`, { input: "ciao" });
    expect(started.status).toBe(202);
    expect((await withToken(token, "GET", `/runs/${started.json.id}`)).status).toBe(200);
    expect((await withToken(token, "GET", `/runs/${other.id}`)).status).toBe(404);
    expect((await withToken(token, "POST", `/agents/${agentZ.id}/runs`, { input: "ciao" })).status).toBe(404);
  });
});

describe("coda «Da confermare»", () => {
  it("ogni voce nuova porta l'organizzazione dell'App o della squadra", async () => {
    await bugItem(anna, appX.id);
    const [row] = await db.select().from(pendingActionsTable).where(eq(pendingActionsTable.userId, anna));
    expect(row!.organizationId).toBe(orgA);

    const [team] = await db
      .insert(teamInstancesTable)
      .values({ name: "Squadra", refAppId: appZ.id, refType: "wi", refId: "1", refTitle: "WI", roles: [], createdBy: adminB, organizationId: orgB })
      .returning();
    const plan = await enqueuePlanItem({ userId: adminB, instanceId: team!.id, kind: "plan", planVersion: 1, recipient: "Squadra", summary: "Piano", detail: {} });
    expect(plan.ok).toBe(true);
    const [planRow] = await db.select().from(pendingActionsTable).where(eq(pendingActionsTable.userId, adminB));
    expect(planRow!.organizationId).toBe(orgB);
  });

  it("un membro vede solo le sue voci; l'admin tutte con all=true ma decide solo le sue", async () => {
    const nAnna = await bugItem(anna, appX.id);
    const nBruno = await bugItem(bruno, appX.id);
    const nAdmin = await bugItem(admin, appY.id);
    await bugItem(adminB, appZ.id);

    const brunoList = (await call(bruno, "GET", "/pending-actions")).json.actions;
    expect(brunoList.map((a: { ownerUserId: number }) => a.ownerUserId)).toEqual([bruno]);
    // Per un membro all=true non cambia nulla
    expect((await call(bruno, "GET", "/pending-actions?all=true")).json.actions).toHaveLength(1);

    expect((await call(admin, "GET", "/pending-actions")).json.actions.map((a: { ownerUserId: number }) => a.ownerUserId)).toEqual([admin]);
    const all = (await call(admin, "GET", "/pending-actions?all=true")).json.actions;
    expect(all.map((a: { ownerUserId: number }) => a.ownerUserId).sort((a: number, b: number) => a - b)).toEqual([admin, anna, bruno].sort((a, b) => a - b));

    // Dettaglio di una voce altrui: l'admin la legge, un membro no
    expect((await call(admin, "GET", `/pending-actions/${nAnna}?user=${anna}`)).status).toBe(200);
    expect((await call(bruno, "GET", `/pending-actions/${nAnna}?user=${anna}`)).status).toBe(404);
    expect((await call(adminB, "GET", `/pending-actions/${nAnna}?user=${anna}`)).status).toBe(404);

    const approve = await call(admin, "POST", `/pending-actions/${nAnna}/approve?user=${anna}`, {});
    expect(approve.status).toBe(403);
    expect(approve.json.error).toBe(ORG_MESSAGES.decideOwnOnly);
    const reject = await call(admin, "POST", `/pending-actions/${nBruno}/reject?user=${bruno}`, {});
    expect(reject.status).toBe(403);
    expect((await call(bruno, "POST", `/pending-actions/${nAnna}/reject?user=${anna}`, {})).status).toBe(404);

    // La propria voce, senza `user`, la decide come sempre
    const own = await call(admin, "POST", `/pending-actions/${nAdmin}/reject`, { note: "no" });
    expect(own.status).toBe(200);
    expect(own.json.status).toBe("rejected");
  });

  it("una voce senza organizzazione non la vede nessuno", async () => {
    const n = await bugItem(anna, appX.id);
    await db.update(pendingActionsTable).set({ organizationId: null }).where(eq(pendingActionsTable.userId, anna));
    expect((await call(anna, "GET", "/pending-actions")).json.actions).toEqual([]);
    expect((await call(anna, "GET", `/pending-actions/${n}`)).status).toBe(404);
  });
});

describe("inneschi per organizzazione", () => {
  it("un membro vede e modifica solo i suoi inneschi; l'admin tutti; un innesco nuovo porta l'organizzazione", async () => {
    const trigger = await makeTrigger(agentX.id, orgA, anna);

    expect((await call(bruno, "GET", `/triggers/${trigger.id}`)).status).toBe(404);
    expect((await call(bruno, "POST", `/triggers/${trigger.id}/pause`)).status).toBe(404);
    expect((await call(bruno, "DELETE", `/triggers/${trigger.id}`)).status).toBe(404);
    expect((await call(bruno, "GET", `/agents/${agentX.id}/triggers`)).json).toEqual([]);
    expect((await call(anna, "GET", `/triggers/${trigger.id}`)).status).toBe(200);
    expect(ids((await call(admin, "GET", `/agents/${agentX.id}/triggers`)).json)).toEqual([trigger.id]);
    expect((await call(adminB, "GET", `/triggers/${trigger.id}`)).status).toBe(404);
    expect((await call(adminB, "GET", `/agents/${agentX.id}/triggers`)).status).toBe(404);

    const created = await call(bruno, "POST", `/agents/${agentX.id}/triggers`, {
      kind: "schedule",
      name: "Ogni mattina",
      instructions: "Controlla",
      cron: "0 9 * * *",
    });
    expect(created.status).toBe(201);
    const [row] = await db.select().from(agentTriggersTable).where(eq(agentTriggersTable.id, created.json.id));
    expect(row).toMatchObject({ organizationId: orgA, createdBy: bruno });
  });
});

describe("aggiornamenti in tempo reale", () => {
  it("il flusso manda a un membro solo gli avvisi delle sue run", async () => {
    const runA = await makeRun(agentX.id, orgA, anna);
    const runB = await makeRun(agentX.id, orgA, bruno);
    const controller = new AbortController();
    const res = await fetch(`${base}/api/live`, { headers: { "x-test-user": String(bruno) }, signal: controller.signal });
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let text = "";
    while (!text.includes("event: ready")) text += decoder.decode((await reader.read()).value);
    publishRunChange(runA.id, agentX.id);
    publishRunChange(runB.id, agentX.id);
    while (!text.includes("event: runs")) text += decoder.decode((await reader.read()).value);
    // Il messaggio si chiude con una riga vuota
    while (!/event: runs\ndata: .*\n\n/.test(text)) text += decoder.decode((await reader.read()).value);
    controller.abort();
    const data = JSON.parse(/event: runs\ndata: (.*)\n/.exec(text)![1]!);
    expect(data.runs.map((r: { runId: number }) => r.runId)).toEqual([runB.id]);
  });

  it("lo stato degli agenti conta solo le run che l'attore vede", async () => {
    await makeRun(agentX.id, orgA, anna);
    await makeRun(agentZ.id, orgB, adminB);
    const own = await call(bruno, "GET", "/agent-activity");
    expect(own.json.find((a: { agentId: number }) => a.agentId === agentX.id)).toBeUndefined();
    const adm = await call(admin, "GET", "/agent-activity");
    expect(adm.json.find((a: { agentId: number }) => a.agentId === agentX.id)).toMatchObject({ pendingRuns: 1 });
    expect(adm.json.find((a: { agentId: number }) => a.agentId === agentZ.id)).toBeUndefined();
  });
});

describe("Oggi e flotta", () => {
  it("i numeri di Oggi contano solo ciò che l'attore vede", async () => {
    await makeRun(agentX.id, orgA, anna);
    await makeRun(agentX.id, orgA, bruno);
    await makeRun(agentZ.id, orgB, adminB);
    await makeTrigger(agentX.id, orgA, anna).then((t) => db.update(agentTriggersTable).set({ status: "error" }).where(eq(agentTriggersTable.id, t.id)));
    await bugItem(bruno, appX.id);

    const b = (await call(bruno, "GET", "/dashboard/stats")).json;
    expect(b).toMatchObject({ totalApps: 2, totalAgents: 2, totalRuns: 1, pendingActions: 1, triggersInError: 0 });
    const a = (await call(admin, "GET", "/dashboard/stats")).json;
    expect(a).toMatchObject({ totalApps: 2, totalAgents: 2, totalRuns: 2, pendingActions: 0, triggersInError: 1 });
  });

  it("la flotta mostra gli agenti dell'organizzazione con le sole run visibili; pausa e limiti solo per l'amministratore della piattaforma", async () => {
    await makeRun(agentX.id, orgA, anna);
    await makeRun(agentX.id, orgA, bruno);
    await makeRun(agentZ.id, orgB, adminB);

    const b = (await call(bruno, "GET", "/fleet")).json;
    expect(b.agents.map((a: { agentId: number }) => a.agentId).sort((x: number, y: number) => x - y)).toEqual([agentX.id, agentY.id].sort((x, y) => x - y));
    expect(b.summary.pendingRuns).toBe(1);
    const a = (await call(admin, "GET", "/fleet")).json;
    expect(a.summary.pendingRuns).toBe(2);

    const pause = await call(bruno, "POST", "/fleet/pause", {});
    expect(pause.status).toBe(403);
    expect((await call(bruno, "PUT", "/fleet/policy", { maxRunningRuns: 6, maxRunningPerAgent: 2 })).status).toBe(403);
    // L'admin di un'organizzazione (A o B) non governa la flotta di tutto Botcave
    expect((await call(admin, "POST", "/fleet/pause", {})).status).toBe(403);
    expect((await call(adminB, "POST", "/fleet/pause", {})).status).toBe(403);
    expect((await call(adminB, "PUT", "/fleet/policy", { maxRunningRuns: 1, maxRunningPerAgent: 1 })).status).toBe(403);
    await db.update(usersTable).set({ platformAdmin: true }).where(eq(usersTable.id, admin));
    expect((await call(admin, "POST", "/fleet/pause", {})).status).toBe(200);
    expect((await call(admin, "POST", "/fleet/resume")).status).toBe(200);
  });
});

describe("registro delle azioni", () => {
  it("ognuno vede i propri eventi dell'organizzazione attiva e quelli senza organizzazione", async () => {
    await db.insert(auditEventsTable).values([
      { userId: anna, action: "auth.login", via: "session", organizationId: null },
      { userId: anna, action: "api_token.create", via: "session", organizationId: orgA },
      { userId: anna, action: "api_token.create", via: "session", organizationId: orgB },
      { userId: bruno, action: "api_token.create", via: "session", organizationId: orgA },
    ]);
    const events = (await call(anna, "GET", "/account/audit-events")).json.events;
    expect(events.map((e: { action: string }) => e.action).sort()).toEqual(["api_token.create", "auth.login"]);
    // L'admin non vede gli eventi degli altri
    expect((await call(admin, "GET", "/account/audit-events")).json.events).toEqual([]);
  });
});

describe("segnalazioni dei bug", () => {
  it("la vede l'admin e chi guida la squadra designata per i bug, non un altro membro", async () => {
    await db.insert(teamInstancesTable).values({
      name: "Squadra bug",
      refAppId: appX.id,
      refType: "bug",
      refId: "1",
      refTitle: "Bug",
      roles: [],
      status: "active",
      bugTeam: true,
      createdBy: bruno,
      activatedBy: bruno,
      organizationId: orgA,
    });
    await db.insert(bugReportsTable).values({
      appId: appX.id,
      number: 1,
      reporterKind: "browser",
      title: "Rotto",
      description: "Non va",
      organizationId: orgA,
    });
    expect((await call(admin, "GET", `/apps/${appX.id}/bugs/1`)).status).toBe(200);
    expect((await call(bruno, "GET", `/apps/${appX.id}/bugs/1`)).status).toBe(200);
    expect((await call(anna, "GET", `/apps/${appX.id}/bugs/1`)).status).toBe(404);
    expect((await call(anna, "GET", `/apps/${appX.id}/bugs`)).json).toEqual([]);
    expect((await call(adminB, "GET", `/apps/${appX.id}/bugs/1`)).status).toBe(404);
  });
});

describe("chat con il Responsabile", () => {
  it("l'App del Responsabile deve essere dell'organizzazione dell'utente", async () => {
    expect((await call(anna, "GET", `/lead-chat?app=${appZ.slug}`)).status).toBe(404);
    expect((await call(anna, "GET", `/lead-conversations?app=${appZ.slug}`)).status).toBe(404);
    const general = await makeAgent(appZ.id, "Responsabile Z", null, "general");
    // Conversazione di anna su un'App di un'altra organizzazione (es. rimasta da prima): non esiste
    const [conv] = await db.insert(leadConversationsTable).values({ userId: anna, agentId: general.id, appId: appZ.id }).returning();
    expect((await call(anna, "GET", `/lead-conversations/${conv!.id}?app=${appZ.slug}`)).status).toBe(404);
    expect((await call(anna, "DELETE", `/lead-conversations/${conv!.id}?app=${appZ.slug}`)).status).toBe(404);
    expect((await call(anna, "POST", `/lead-conversations/${conv!.id}/messages?app=${appZ.slug}`, { content: "ciao" })).status).toBe(404);
    expect((await call(anna, "GET", `/lead-chat?app=${appX.slug}`)).status).toBe(200);
  });
});
