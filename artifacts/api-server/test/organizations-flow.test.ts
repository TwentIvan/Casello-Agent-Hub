import http from "node:http";
import type { AddressInfo } from "node:net";
import { randomBytes } from "node:crypto";
import express, { type RequestHandler } from "express";
import type { Session, SessionData } from "express-session";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { and, eq, inArray, or } from "drizzle-orm";
import {
  agentsTable,
  aiAccountsTable,
  aiModelsTable,
  apiTokensTable,
  appsTable,
  auditEventsTable,
  characterConversationsTable,
  db,
  nodesTable,
  organizationInvitesTable,
  organizationMembersTable,
  organizationsTable,
  pendingActionsTable,
  runsTable,
  teamInstancesTable,
  teamTasksTable,
  usersTable,
} from "@workspace/db";
import { encryptSecret } from "../src/lib/secrets";
import { ORG_MESSAGES } from "../src/lib/org/messages";
import type { RegisteredRoute } from "../src/lib/org/route-guards";
import { APP_NETWORK_MESSAGES } from "../src/lib/tools/app-network";
import type { LoginIdentity } from "../src/lib/users";
import { allowTestLoopback, startFakeProvider, type FakeProvider } from "./fake-provider";

// Prova di flusso delle organizzazioni (spec 2026-12-21-botcave-organizzazioni-design.md §11, tappe 1 e 2), con il router vero
// di /api (routes/index.ts: requireAuth, registro delle azioni e tutte le route) e sessioni finte per più utenti. Due
// organizzazioni create dalla piattaforma: Alfa con un admin e due membri (Anna e Bruno), Beta con un admin. Il login passa
// da `admitLogin`, la stessa funzione delle callback di Google e GitHub (il giro OAuth con il finto GitHub è in
// lib/github/oauth-routes.test.ts). I modelli sono quelli di un finto provider: i turni del capo rispondono senza strumenti.
// L'ultimo passo è quello di indirizzi e rete delle App (§6.4, tappa 2). Fuori: modelli personali (tappa 4).
// I passi dipendono l'uno dall'altro e girano in ordine; le righe si tolgono alla fine (Postgres condiviso tra i file).

const ENV: Record<string, string> = {
  PUBLIC_APP_URL: "http://casello.test",
  GOOGLE_CLIENT_ID: "client-id",
  GOOGLE_CLIENT_SECRET: "client-secret",
  SESSION_SECRET: "segreto-sessione",
  ALLOWED_EMAILS: "",
  CASELLO_SECRET_KEY: "c".repeat(64),
};
const ENV_KEYS = [...Object.keys(ENV), "AUTH_DISABLED"];
const saved: Record<string, string | undefined> = {};

// Contrassegni nei nomi, negli slug e nelle email di ciascuna organizzazione: una risposta che li contiene ha dati di quella
const run = randomBytes(4).toString("hex");
const ALFA = `alfa${run}`;
const BETA = `beta${run}`;
const emailOf = (name: string, tag: string) => `${name}.${tag}@example.test`;

let server: http.Server;
let base: string;
let fake: FakeProvider;
let restoreLoopback: () => void;
let auth: typeof import("../src/lib/auth");
let membership: typeof import("../src/lib/org/membership");
let routes: RegisteredRoute[] = [];
const sessions = new Map<number, Partial<SessionData>>();

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Reply = { status: number; json: any; text: string };

async function send(headers: Record<string, string>, method: string, path: string, body?: unknown): Promise<Reply> {
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(`${base}/api${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    redirect: "manual",
    signal: AbortSignal.timeout(10_000),
  });
  const text = await res.text();
  let json: unknown;
  try {
    json = text ? JSON.parse(text) : undefined;
  } catch {
    json = undefined;
  }
  return { status: res.status, json, text };
}

/** Richiesta con la sessione dell'utente (console). */
const as = (who: number, method: string, path: string, body?: unknown) => send({ "x-test-user": String(who) }, method, path, body);
/** Richiesta con un token (Authorization): conta solo il token. */
const withToken = (token: string, method: string, path: string, body?: unknown) =>
  send({ authorization: `Bearer ${token}` }, method, path, body);

function identity(email: string, name: string): LoginIdentity {
  return { provider: "google", providerUserId: `google-${email}`, emails: [email], primaryEmail: email, username: null, name, picture: null };
}

/** Primo login dell'utente (come la callback di Google): restituisce l'id dell'utente. */
async function login(name: string, tag: string): Promise<number> {
  const user = await membership.admitLogin(identity(emailOf(name, tag), name));
  return user.id;
}

/** Modello sul finto provider in un account personale dell'utente (gli account dell'organizzazione sono della tappa 4). */
async function modelOf(userId: number): Promise<number> {
  const [account] = await db
    .insert(aiAccountsTable)
    .values({ userId, name: `Account ${userId}`, provider: "custom", baseUrl: fake.baseUrl, allowPrivateNetwork: true, apiKeyEnc: encryptSecret("sk-test"), status: "ok" })
    .returning();
  const [model] = await db
    .insert(aiModelsTable)
    .values({ accountId: account!.id, modelId: "fake-model", displayName: "Fake", priceInputPerMtok: "1", priceOutputPerMtok: "2", supportsTools: true })
    .returning();
  return model!.id;
}

async function generalAgentOf(appId: number): Promise<number> {
  const [agent] = await db.select({ id: agentsTable.id }).from(agentsTable).where(and(eq(agentsTable.appId, appId), eq(agentsTable.role, "general")));
  return agent!.id;
}

async function settleBackground(): Promise<void> {
  const { settleTurnExecutions } = await import("../src/lib/teams/turn-runner");
  const { settleTaskExecutions } = await import("../src/lib/teams/task-runner");
  await settleTurnExecutions();
  await settleTaskExecutions();
}

// Stato del flusso, scritto dai passi in ordine
let platformAdmin: number;
let orgA: number;
let orgB: number;
let adminA: number;
let adminB: number;
let anna: number;
let bruno: number;
let modelAdminA: number;
let modelAnna: number;
let appX: number;
let appY: number;
let appZ: number;
let agentX: number;
let agentY: number;
let agentZ: number;
let teamId: number;
let annaRunId: number;
let brunoRunId: number;
let tokenRunId: number;

beforeAll(async () => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  delete process.env.AUTH_DISABLED;
  Object.assign(process.env, ENV);
  restoreLoopback = allowTestLoopback();
  fake = await startFakeProvider({ chatReply: { content: "Ricevuto.", toolCalls: [], usage: { prompt_tokens: 10, completion_tokens: 5 } } });
  auth = await import("../src/lib/auth");
  membership = await import("../src/lib/org/membership");
  const guards = await import("../src/lib/org/route-guards");
  const { default: apiRouter } = await import("../src/routes");
  const { errorHandler } = await import("../src/middlewares/error-handler");
  routes = guards.listApiRoutes([{ router: apiRouter, prefix: "" }]);

  const app = express();
  app.use(express.json({ limit: "256kb" }));
  const inject: RequestHandler = (req, _res, next) => {
    const id = req.headers["x-test-user"];
    if (typeof id === "string") {
      const userId = Number(id);
      let s = sessions.get(userId);
      if (!s) {
        s = { userId, loginAt: Date.now() };
        Object.assign(s, { destroy: (cb: (err?: unknown) => void) => cb(), save: (cb?: (err?: unknown) => void) => cb?.() });
        sessions.set(userId, s);
      }
      req.session = s as Session & Partial<SessionData>;
    } else {
      req.session = {} as Session & Partial<SessionData>;
    }
    next();
  };
  app.use("/api", inject, apiRouter);
  app.use("/api", errorHandler);
  server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const [admin] = await db.insert(usersTable).values({ email: emailOf("piattaforma", `p${run}`), name: "Piattaforma", platformAdmin: true }).returning();
  platformAdmin = admin!.id;
});

afterAll(async () => {
  await settleBackground();
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
  await fake.close();
  restoreLoopback();

  const users = [platformAdmin, adminA, adminB, anna, bruno].filter((x): x is number => typeof x === "number");
  const orgs = [orgA, orgB].filter((x): x is number => typeof x === "number");
  if (orgs.length > 0) {
    const apps = await db.select({ id: appsTable.id }).from(appsTable).where(inArray(appsTable.organizationId, orgs));
    const appIds = apps.map((a) => a.id);
    await db.delete(pendingActionsTable).where(or(inArray(pendingActionsTable.organizationId, orgs), users.length > 0 ? inArray(pendingActionsTable.userId, users) : undefined));
    await db.delete(teamInstancesTable).where(inArray(teamInstancesTable.organizationId, orgs));
    if (appIds.length > 0) {
      const agents = await db.select({ id: agentsTable.id }).from(agentsTable).where(inArray(agentsTable.appId, appIds));
      if (agents.length > 0) await db.delete(runsTable).where(inArray(runsTable.agentId, agents.map((a) => a.id)));
      await db.delete(appsTable).where(inArray(appsTable.id, appIds));
    }
    await db.delete(auditEventsTable).where(inArray(auditEventsTable.organizationId, orgs));
    await db.delete(organizationInvitesTable).where(inArray(organizationInvitesTable.organizationId, orgs));
  }
  if (users.length > 0) {
    await db.delete(auditEventsTable).where(inArray(auditEventsTable.userId, users));
    await db.delete(apiTokensTable).where(inArray(apiTokensTable.userId, users));
    await db.delete(nodesTable).where(inArray(nodesTable.userId, users));
    await db.update(usersTable).set({ lastOrganizationId: null }).where(inArray(usersTable.id, users));
  }
  if (orgs.length > 0) await db.delete(organizationsTable).where(inArray(organizationsTable.id, orgs));
  if (users.length > 0) {
    await db.delete(aiAccountsTable).where(inArray(aiAccountsTable.userId, users));
    // Il filo di Alfred lo crea la sua GET (giro delle letture)
    await db.delete(characterConversationsTable).where(inArray(characterConversationsTable.userId, users));
    await db.delete(usersTable).where(inArray(usersTable.id, users));
  }
  sessions.clear();
  auth.resetSessionAllowedCache();
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

describe("organizzazioni: prova di flusso", () => {
  it("la piattaforma crea due organizzazioni; il primo admin entra con l'invito al primo login, un estraneo no", async () => {
    const alfa = await as(platformAdmin, "POST", "/platform/organizations", { name: `Alfa ${ALFA}`, slug: ALFA, adminEmail: emailOf("admin", ALFA) });
    expect(alfa.status).toBe(201);
    expect(alfa.json.organization.memberCount).toBe(0);
    orgA = alfa.json.organization.id;
    const beta = await as(platformAdmin, "POST", "/platform/organizations", { name: `Beta ${BETA}`, slug: BETA, adminEmail: emailOf("admin", BETA) });
    expect(beta.status).toBe(201);
    orgB = beta.json.organization.id;

    // L'amministratore della piattaforma non è membro: non vede i dati delle organizzazioni
    const apps = await as(platformAdmin, "GET", "/apps");
    expect(apps.status).toBe(403);
    expect(apps.json.error).toBe(ORG_MESSAGES.noOrganization);

    // Senza invito né appartenenza non si entra (ALLOWED_EMAILS è vuota)
    await expect(membership.admitLogin(identity(emailOf("estraneo", ALFA), "Estraneo"))).rejects.toBeInstanceOf(membership.LoginDeniedError);
    expect(await db.select().from(usersTable).where(eq(usersTable.email, emailOf("estraneo", ALFA)))).toEqual([]);

    adminA = await login("admin", ALFA);
    adminB = await login("admin", BETA);
    const mine = await as(adminA, "GET", "/account/organizations");
    expect(mine.status).toBe(200);
    expect(mine.json).toEqual([expect.objectContaining({ id: orgA, role: "admin", current: true })]);
    const [invite] = await db.select().from(organizationInvitesTable).where(eq(organizationInvitesTable.organizationId, orgA));
    expect(invite!.acceptedAt).not.toBeNull();
    expect((await as(adminB, "GET", "/account/organizations")).json).toEqual([expect.objectContaining({ id: orgB, role: "admin" })]);
  });

  it("l'admin invita due membri, che entrano al primo login; un membro non gestisce gli inviti", async () => {
    for (const name of ["anna", "bruno"]) {
      const res = await as(adminA, "POST", "/organizations/current/invites", { email: emailOf(name, ALFA), role: "member" });
      expect(res.status).toBe(201);
    }
    anna = await login("anna", ALFA);
    bruno = await login("bruno", ALFA);

    const denied = await as(anna, "POST", "/organizations/current/invites", { email: emailOf("carla", ALFA), role: "member" });
    expect(denied.status).toBe(403);
    expect(denied.json.error).toBe(ORG_MESSAGES.membersAdminOnly);

    const members = await as(anna, "GET", "/organizations/current/members");
    expect(members.status).toBe(200);
    const roles = Object.fromEntries(members.json.map((m: { userId: number; role: string }) => [m.userId, m.role]));
    expect(roles).toEqual({ [adminA]: "admin", [anna]: "member", [bruno]: "member" });
    // Beta non vede i membri di Alfa
    expect((await as(adminB, "GET", "/organizations/current/members")).json.map((m: { userId: number }) => m.userId)).toEqual([adminB]);
  });

  it("l'ultimo admin dell'organizzazione non si toglie né si declassa", async () => {
    const removed = await as(adminA, "DELETE", `/organizations/current/members/${adminA}`);
    expect(removed.status).toBe(409);
    expect(removed.json.error).toBe(ORG_MESSAGES.lastAdmin);
    const demoted = await as(adminA, "PATCH", `/organizations/current/members/${adminA}`, { role: "member" });
    expect(demoted.status).toBe(409);
    expect(demoted.json.error).toBe(ORG_MESSAGES.lastAdmin);
    const [row] = await db
      .select({ role: organizationMembersTable.role })
      .from(organizationMembersTable)
      .where(and(eq(organizationMembersTable.organizationId, orgA), eq(organizationMembersTable.userId, adminA)));
    expect(row!.role).toBe("admin");
  });

  it("l'admin crea le App; il membro le vede e le usa, ma una modifica a un agente diventa una proposta per l'admin", async () => {
    modelAdminA = await modelOf(adminA);
    modelAnna = await modelOf(anna);
    await modelOf(bruno);
    const modelAdminB = await modelOf(adminB);
    const x = await as(adminA, "POST", "/apps", { name: `X ${ALFA}`, baseUrl: "https://x.example.test", generalAgentAiModelId: modelAdminA });
    expect(x.status).toBe(201);
    appX = x.json.id;
    const y = await as(adminA, "POST", "/apps", { name: `Y ${ALFA}`, baseUrl: "https://y.example.test", generalAgentAiModelId: modelAdminA });
    expect(y.status).toBe(201);
    appY = y.json.id;
    const z = await as(adminB, "POST", "/apps", { name: `Z ${BETA}`, baseUrl: "https://z.example.test", generalAgentAiModelId: modelAdminB });
    expect(z.status).toBe(201);
    appZ = z.json.id;
    agentX = await generalAgentOf(appX);
    agentY = await generalAgentOf(appY);
    agentZ = await generalAgentOf(appZ);

    // Il membro vede solo le App della sua organizzazione; un oggetto di Beta per lui non esiste
    expect((await as(anna, "GET", "/apps")).json.map((a: { id: number }) => a.id).sort()).toEqual([appX, appY].sort());
    expect((await as(anna, "GET", `/apps/${appZ}`)).status).toBe(404);
    expect((await as(anna, "GET", `/agents/${agentZ}`)).status).toBe(404);

    const edit = await as(anna, "PATCH", `/agents/${agentX}`, { name: "Nome di Anna" });
    expect(edit.status).toBe(403);
    expect(edit.json.error).toBe(ORG_MESSAGES.catalogAdminOnly);
    // Per l'admin di un'altra organizzazione l'agente non esiste
    expect((await as(adminB, "PATCH", `/agents/${agentX}`, { name: "x" })).status).toBe(404);

    const proposed = await as(anna, "POST", "/catalog-proposals", { method: "PATCH", path: `/agents/${agentX}`, body: { name: "Nome di Anna" }, summary: "Rinomina l'agente" });
    expect(proposed.status).toBe(201);
    expect(proposed.json.numbers).toHaveLength(1);
    // La voce è dell'admin: il membro non la vede, l'admin sì e la decide
    expect((await as(anna, "GET", "/pending-actions")).json.actions).toEqual([]);
    const queue = await as(adminA, "GET", "/pending-actions");
    const item = queue.json.actions.find((a: { number: number }) => a.number === proposed.json.numbers[0]);
    expect(item.kind).toBe("catalog_change");
    expect((await as(adminB, "GET", "/pending-actions?all=true")).json.actions).toEqual([]);
    const approved = await as(adminA, "POST", `/pending-actions/${item.number}/approve`, {});
    expect(approved.status).toBe(200);
    expect(approved.json.status).toBe("done");
    expect((await as(anna, "GET", `/agents/${agentX}`)).json.name).toBe("Nome di Anna");
  });

  it("la squadra di un membro: il collega non la vede (404) e non la guida", async () => {
    const created = await as(anna, "POST", "/team-instances", {
      name: `Squadra di Anna ${ALFA}`,
      ref: { appId: appX, type: "wi", id: "1", title: "WI 1" },
      roles: [
        { key: "capo", name: "Capo", task: "Coordina.", isLead: true, runsOn: "cloud", aiModelId: modelAnna, code: "none", tools: [], skills: [], localSkills: [] },
        { key: "operaio", name: "Operaio", task: "Lavora sul Mac.", isLead: false, runsOn: "node", aiModelId: null, code: "none", tools: [], skills: [], localSkills: [] },
      ],
    });
    expect(created.status).toBe(201);
    teamId = created.json.id;
    // Bozza: la vede solo chi l'ha creata (e l'admin)
    expect((await as(bruno, "GET", `/team-instances/${teamId}`)).status).toBe(404);
    expect((await as(adminA, "GET", `/team-instances/${teamId}`)).status).toBe(200);

    expect((await as(anna, "POST", `/team-instances/${teamId}/activate`)).status).toBe(200);
    await settleBackground();
    const plan = await as(anna, "PUT", `/team-instances/${teamId}/plan`, {
      objective: "Chiudere il WI 1",
      constraints: [],
      openPoints: [],
      tasks: [{ id: "t1", title: "Compito sul Mac", roleKey: "operaio", instructions: "Fai", status: "planned", outcome: null }],
      manualActions: [],
    });
    expect(plan.status).toBe(200);
    await settleBackground();
    // Il capo assegnerebbe il compito con `assegna_compito` (il finto provider non chiama strumenti): l'esecuzione in
    // attesa del nodo si scrive qui, come la scrive startTask
    await db
      .insert(teamTasksTable)
      .values({ instanceId: teamId, planTaskId: "t1", roleKey: "operaio", instructions: "Fai", status: "waiting_node", waitingSince: new Date() });

    expect((await as(bruno, "GET", "/team-instances")).json.map((t: { id: number }) => t.id)).not.toContain(teamId);
    expect((await as(anna, "GET", "/team-instances")).json.map((t: { id: number }) => t.id)).toContain(teamId);
    for (const [method, path, body] of [
      ["GET", `/team-instances/${teamId}`, undefined],
      ["GET", `/team-instances/${teamId}/plan`, undefined],
      ["GET", `/team-instances/${teamId}/tasks`, undefined],
      ["PUT", `/team-instances/${teamId}/plan`, { objective: "Mio", constraints: [], openPoints: [], tasks: [], manualActions: [] }],
      ["POST", `/team-instances/${teamId}/messages`, { text: "Fai a modo mio" }],
      ["POST", `/team-instances/${teamId}/close`, undefined],
    ] as const) {
      const res = await as(bruno, method, path, body);
      expect(res.status, `${method} ${path}`).toBe(404);
      expect(res.json.error).toBe(ORG_MESSAGES.notFound.team);
    }
  });

  it("il Mac di un membro non prende i compiti della squadra del collega; quello di chi la guida sì", async () => {
    const caps = { version: "0.5.1", executor: "claude-code", skills: [], workspaceRoot: "/tmp", maxConcurrent: 1 };
    const nodeBruno = await as(bruno, "POST", "/account/nodes", { name: `Mac di Bruno ${ALFA}` });
    expect(nodeBruno.status).toBe(201);
    const beat = await withToken(nodeBruno.json.token, "POST", "/node/heartbeat", caps);
    expect(beat.status).toBe(200);
    expect(beat.json.pending).toBe(0);
    expect((await withToken(nodeBruno.json.token, "POST", "/node/claim")).status).toBe(204);

    const nodeAnna = await as(anna, "POST", "/account/nodes", { name: `Mac di Anna ${ALFA}` });
    expect(nodeAnna.status).toBe(201);
    expect((await withToken(nodeAnna.json.token, "POST", "/node/heartbeat", caps)).json.pending).toBe(1);
    const claimed = await withToken(nodeAnna.json.token, "POST", "/node/claim");
    expect(claimed.status).toBe(200);
    expect(claimed.json.team.id).toBe(teamId);
  });

  it("l'admin vede la squadra del membro, non scrive nel PLAN né al capo, e la chiude", async () => {
    expect((await as(adminA, "GET", "/team-instances")).json.map((t: { id: number }) => t.id)).toContain(teamId);
    expect((await as(adminA, "GET", `/team-instances/${teamId}/plan`)).status).toBe(200);
    const plan = await as(adminA, "PUT", `/team-instances/${teamId}/plan`, { objective: "Dell'admin", constraints: [], openPoints: [], tasks: [], manualActions: [] });
    expect(plan.status).toBe(403);
    expect(plan.json.error).toBe(ORG_MESSAGES.teamGuide("anna"));
    expect((await as(adminA, "POST", `/team-instances/${teamId}/messages`, { text: "Ciao" })).status).toBe(403);
    // Un'altra organizzazione non la vede, nemmeno il suo admin
    expect((await as(adminB, "GET", `/team-instances/${teamId}`)).status).toBe(404);
    expect((await as(adminB, "POST", `/team-instances/${teamId}/close`)).status).toBe(404);

    const closed = await as(adminA, "POST", `/team-instances/${teamId}/close`);
    expect(closed.status).toBe(200);
    expect(closed.json.status).toBe("closed");
    await settleBackground();
  });

  it("un token runs legato a un'App avvia solo i suoi agenti e legge solo le run che ha avviato", async () => {
    const noApp = await as(anna, "POST", "/account/tokens", { name: "Senza App", expiresInDays: 30, scopes: ["runs"] });
    expect(noApp).toMatchObject({ status: 400, json: { error: ORG_MESSAGES.runsTokenApp } });
    // L'App di un'altra organizzazione non si trova
    const foreignApp = await as(anna, "POST", "/account/tokens", { name: "App di Beta", expiresInDays: 30, scopes: ["runs"], appId: appZ });
    expect(foreignApp).toMatchObject({ status: 400, json: { error: ORG_MESSAGES.tokenAppNotFound } });
    const created = await as(anna, "POST", "/account/tokens", { name: "Ospite X", expiresInDays: 30, scopes: ["runs"], appId: appX });
    expect(created.status).toBe(201);
    const token: string = created.json.token;

    annaRunId = (await as(anna, "POST", `/agents/${agentX}/runs`, { input: `Run di Anna ${ALFA}` })).json.id;
    brunoRunId = (await as(bruno, "POST", `/agents/${agentX}/runs`, { input: `Run di Bruno ${ALFA}` })).json.id;
    expect(annaRunId).toBeTypeOf("number");
    expect(brunoRunId).toBeTypeOf("number");

    const otherApp = await withToken(token, "POST", `/agents/${agentY}/runs`, { input: "ciao" });
    expect(otherApp.status).toBe(403);
    expect(otherApp.json.error).toBe(ORG_MESSAGES.runsTokenOtherApp);
    expect((await withToken(token, "POST", `/agents/${agentZ}/runs`, { input: "ciao" })).status).toBe(404);
    const started = await withToken(token, "POST", `/agents/${agentX}/runs`, { input: `Run del token ${ALFA}` });
    expect(started.status).toBe(202);
    tokenRunId = started.json.id;
    expect((await withToken(token, "GET", `/runs/${tokenRunId}`)).status).toBe(200);
    // Run dello stesso utente avviata dalla console, run del collega: per il token non esistono
    expect((await withToken(token, "GET", `/runs/${annaRunId}`)).status).toBe(404);
    expect((await withToken(token, "GET", `/runs/${brunoRunId}`)).status).toBe(404);
    // Il collega non vede le run di Anna; l'admin sì; Beta no
    expect((await as(bruno, "GET", `/runs/${annaRunId}`)).status).toBe(404);
    expect((await as(bruno, "GET", `/runs/${tokenRunId}`)).status).toBe(404);
    expect((await as(adminA, "GET", `/runs/${tokenRunId}`)).status).toBe(200);
    expect((await as(adminB, "GET", `/runs/${annaRunId}`)).status).toBe(404);
    // Run di sessione e del token portano l'organizzazione dell'App e chi le ha avviate
    const rows = await db.select().from(runsTable).where(inArray(runsTable.id, [annaRunId, tokenRunId]));
    expect(rows.every((r) => r.organizationId === orgA && r.startedByUserId === anna)).toBe(true);
    expect(rows.find((r) => r.id === tokenRunId)!.startedByTokenId).toBe(created.json.info.id);
  });

  it("nessuna route di lettura restituisce righe dell'altra organizzazione", async () => {
    // Tutte le GET senza parametri nel percorso, più gli elenchi filtrati con gli id dell'altra organizzazione. `/live` è un
    // flusso SSE che non finisce: lo coprono i test di routes/org-runs.test.ts.
    const SKIP = new Set(["GET /live"]);
    const lists = routes.filter((r) => r.authenticated && r.method === "GET" && !r.path.includes(":") && !r.pattern && !SKIP.has(`GET ${r.path}`));
    expect(lists.length).toBeGreaterThan(40);
    const filtered = (app: number, agent: number) => [
      `/team-instances?appId=${app}`,
      `/release-tests?appId=${app}`,
      `/pending-actions?all=true`,
      `/runs?agentId=${agent}`,
      `/agents?appId=${app}`,
      "/character-conversations?character=alfred",
      "/character-conversations?character=lucius",
      "/memories/notes?character=alfred",
    ];
    const sweep = async (who: number, foreignTag: string, foreignApp: number, foreignAgent: number) => {
      const leaks: string[] = [];
      for (const path of [...lists.map((r) => r.path), ...filtered(foreignApp, foreignAgent)]) {
        const res = await as(who, "GET", path);
        expect(res.status, `GET ${path}`).toBeLessThan(500);
        if (res.text.includes(foreignTag)) leaks.push(`GET ${path}`);
      }
      return leaks;
    };
    expect(await sweep(adminB, ALFA, appX, agentX)).toEqual([]);
    expect(await sweep(adminA, BETA, appZ, agentZ)).toEqual([]);
    // Prova che il contrassegno si vede quando i dati sono dell'organizzazione attiva
    expect((await as(adminA, "GET", "/apps")).text).toContain(ALFA);

    // Oggetti singoli di Alfa: per l'admin di Beta non esistono
    for (const path of [
      `/apps/${appX}`,
      `/agents/${agentX}`,
      `/team-instances/${teamId}`,
      `/team-instances/${teamId}/events`,
      `/runs/${annaRunId}`,
      `/runs/${tokenRunId}/steps`,
    ]) {
      expect((await as(adminB, "GET", path)).status, `GET ${path}`).toBe(404);
    }
  });

  it("l'admin cambia l'indirizzo di un'App senza un segreto nuovo: il segreto si cancella; i metadati non si salvano", async () => {
    const saved = await as(adminA, "PATCH", `/apps/${appY}`, {
      serviceAuth: { header: "Authorization", scheme: "Bearer" },
      serviceSecret: "segreto-di-prova",
    });
    expect(saved.status).toBe(200);
    expect(saved.json.serviceSecretSet).toBe(true);
    const appRow = async () => (await db.select().from(appsTable).where(eq(appsTable.id, appY)))[0]!;

    // Il membro non tocca gli indirizzi: il segreto resta
    expect((await as(anna, "PATCH", `/apps/${appY}`, { baseUrl: "https://altro.example.test" })).status).toBe(403);
    // Stessa origine (cambia solo il percorso): il segreto resta
    const samePlace = await as(adminA, "PATCH", `/apps/${appY}`, { baseUrl: "https://y.example.test/v2" });
    expect(samePlace.status).toBe(200);
    expect(samePlace.json.serviceSecretSet).toBe(true);

    const moved = await as(adminA, "PATCH", `/apps/${appY}`, { baseUrl: "https://altro.example.test" });
    expect(moved.status).toBe(200);
    expect(moved.json.serviceSecretSet).toBe(false);
    expect((await appRow()).serviceSecretEnc).toBeNull();
    // La cancellazione resta nel registro delle azioni (scritto dopo la risposta)
    await vi.waitFor(async () => {
      const events = await db
        .select()
        .from(auditEventsTable)
        .where(and(eq(auditEventsTable.organizationId, orgA), eq(auditEventsTable.action, "app.update")));
      expect(events.some((e) => (e.detail as Record<string, unknown> | null)?.["serviceSecretCleared"] === true)).toBe(true);
    });

    // Filtro di rete: l'indirizzo dei metadati del cloud non si salva, nemmeno da un admin
    for (const field of ["baseUrl", "internalBaseUrl", "mcpUrl"] as const) {
      const blocked = await as(adminA, "PATCH", `/apps/${appY}`, { [field]: "http://169.254.169.254" });
      expect(blocked.status, field).toBe(400);
      expect(blocked.json.error).toBe(`${field}: ${APP_NETWORK_MESSAGES.notAllowed}`);
    }
    const created = await as(adminA, "POST", "/apps", { name: `Metadati ${ALFA}`, baseUrl: "http://169.254.169.254" });
    expect(created.status).toBe(400);
    const after = await appRow();
    expect([after.baseUrl, after.internalBaseUrl, after.mcpUrl]).toEqual(["https://altro.example.test", null, null]);
  });
});
