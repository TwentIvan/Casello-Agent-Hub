import { createHash } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import express, { type RequestHandler } from "express";
import type { Session, SessionData } from "express-session";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq, inArray } from "drizzle-orm";
import {
  agentsTable,
  aiAccountsTable,
  aiModelsTable,
  analysesTable,
  apiTokensTable,
  appsTable,
  characterConversationsTable,
  characterMessagesTable,
  characterNotesTable,
  characterProposalsTable,
  db,
  leadConversationsTable,
  organizationMembersTable,
  organizationsTable,
  pendingActionsTable,
  planConversationsTable,
  teamChatConversationsTable,
  teamInstancesTable,
  usersTable,
} from "@workspace/db";
import { encryptSecret } from "../lib/secrets";
import { errorHandler } from "../middlewares/error-handler";
import { createApiToken } from "../lib/api-tokens";
import { leadConversationAppId } from "../lib/lead-chat/service";
import { enqueueBugItem } from "../lib/actions/queue";
import { CHARACTER_MESSAGES } from "../lib/characters/types";

// Route personali e dei personaggi dentro l'organizzazione (spec organizzazioni §4.2, §6 e §7, Task 9b): conversazioni dei
// personaggi, chat del piano e di squadra, chat con il Responsabile, account AI, memorie e token. Sessioni finte per più
// utenti con il vero requireAuth; le route sono quelle vere.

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

const tag = `p${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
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

/** Rende attiva l'organizzazione nella sessione finta dell'utente. */
function activate(userId: number, organizationId: number): void {
  sessionFor(userId).currentOrganizationId = organizationId;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Reply = { status: number; json: any };

async function call(who: number, method: string, path: string, body?: unknown): Promise<Reply> {
  const headers: Record<string, string> = { "x-test-user": String(who) };
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(`${base}/api${path}`, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : undefined };
}

async function makeOrg(name: string): Promise<number> {
  const [org] = await db.insert(organizationsTable).values({ name, slug: `${name.toLowerCase()}-${tag}`.slice(0, 40) }).returning();
  orgIds.push(org!.id);
  return org!.id;
}

async function makeUser(name: string): Promise<number> {
  const [u] = await db.insert(usersTable).values({ email: `${name}.${tag}@example.test`, name }).returning();
  userIds.push(u!.id);
  return u!.id;
}

async function join(organizationId: number, userId: number, role: "admin" | "member" = "member"): Promise<void> {
  await db.insert(organizationMembersTable).values({ organizationId, userId, role });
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

async function planConversation(userId: number, appId: number, organizationId: number, aiModelId: number): Promise<number> {
  const [analysis] = await db
    .insert(analysesTable)
    .values({ appId, aiModelId, model: "m", sources: {}, maxTokens: 1000, organizationId } as never)
    .returning();
  const [conv] = await db.insert(planConversationsTable).values({ appId, analysisId: analysis!.id, userId, aiModelId, title: "piano" }).returning();
  return conv!.id;
}

async function teamOf(guide: number, organizationId: number, appId: number): Promise<number> {
  const [row] = await db
    .insert(teamInstancesTable)
    .values({ name: `Squadra ${guide}`, refAppId: appId, refType: "wi", refId: "1", refTitle: "WI 1", status: "draft", roles: [], createdBy: guide, organizationId })
    .returning();
  return row!.id;
}

async function characterConversation(userId: number, organizationId: number, subjectType = "area_agents") {
  const [conv] = await db
    .insert(characterConversationsTable)
    .values({
      userId,
      character: subjectType === "alfred_thread" ? "alfred" : "lucius",
      subjectType,
      subjectId: null,
      subjectTitle: subjectType === "alfred_thread" ? "Alfred" : "Agenti",
      title: "",
      organizationId,
    })
    .returning();
  return conv!;
}

async function handoffProposal(conversationId: number): Promise<number> {
  const [msg] = await db.insert(characterMessagesTable).values({ conversationId, role: "assistant", content: "passo" }).returning();
  const [p] = await db
    .insert(characterProposalsTable)
    .values({ conversationId, messageId: msg!.id, kind: "handoff", payload: { argomento: "agent", domanda: "?" }, rationale: "r" })
    .returning();
  return p!.id;
}

/** Scheda `decision` di Alfred nel filo: rifiuta la voce della coda col numero dato (come `proponi_decisione`). */
async function threadDecision(conversationId: number, number: number, summary: string): Promise<number> {
  const [msg] = await db.insert(characterMessagesTable).values({ conversationId, role: "assistant", content: "decido" }).returning();
  const payload = { number, decision: "rifiuta", note: null, kind: "bug", teamName: null, summary, needsUserToken: false, exclude: null };
  const targetHash = createHash("sha256").update(`pending\n${summary}`).digest("hex");
  const [p] = await db
    .insert(characterProposalsTable)
    .values({ conversationId, messageId: msg!.id, kind: "decision", payload, rationale: "r", targetHash })
    .returning();
  return p!.id;
}

beforeAll(async () => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  delete process.env.AUTH_DISABLED;
  Object.assign(process.env, ENV);
  auth = await import("../lib/auth");
  const { createCharactersRouter } = await import("./characters");
  const { createPlanChatRouter } = await import("./plan-chat");
  const { createTeamChatRouter } = await import("./team-chat");
  const { createLeadChatRouter } = await import("./lead-chat");
  const { createAiRouter } = await import("./ai");
  const { createMemoriesRouter } = await import("./memories");
  const { createApiTokensRouter } = await import("./api-tokens");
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
    createCharactersRouter(),
    createPlanChatRouter(),
    createTeamChatRouter(),
    createLeadChatRouter(),
    createAiRouter(),
    createMemoriesRouter(),
    createApiTokensRouter(),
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

// Ugo è membro di A e di B; Vera solo di A. App X in A, App Z in B.
let orgA: number;
let orgB: number;
let ugo: number;
let vera: number;
let appX: Awaited<ReturnType<typeof makeApp>>;
let appZ: Awaited<ReturnType<typeof makeApp>>;
let ugoModel: number;

beforeEach(async () => {
  orgA = await makeOrg("Alfa");
  orgB = await makeOrg("Beta");
  ugo = await makeUser("ugo");
  vera = await makeUser("vera");
  await join(orgA, ugo, "admin");
  await join(orgB, ugo, "admin");
  await join(orgA, vera, "member");
  appX = await makeApp(orgA, "Xapp");
  appZ = await makeApp(orgB, "Zapp");
  ugoModel = await modelOf(ugo);
});

afterEach(async () => {
  sessions.clear();
  auth.resetSessionAllowedCache();
  await db.delete(characterConversationsTable).where(inArray(characterConversationsTable.userId, userIds));
  await db.delete(pendingActionsTable).where(inArray(pendingActionsTable.userId, userIds));
  await db.delete(characterNotesTable).where(inArray(characterNotesTable.userId, userIds));
  await db.delete(planConversationsTable).where(inArray(planConversationsTable.userId, userIds));
  await db.delete(teamChatConversationsTable).where(inArray(teamChatConversationsTable.userId, userIds));
  await db.delete(leadConversationsTable).where(inArray(leadConversationsTable.userId, userIds));
  await db.delete(teamInstancesTable).where(inArray(teamInstancesTable.organizationId, orgIds));
  const apps = await db.select({ id: appsTable.id }).from(appsTable).where(inArray(appsTable.organizationId, orgIds));
  if (apps.length > 0) {
    const appIds = apps.map((a) => a.id);
    await db.delete(analysesTable).where(inArray(analysesTable.appId, appIds));
    await db.delete(agentsTable).where(inArray(agentsTable.appId, appIds));
    await db.delete(appsTable).where(inArray(appsTable.id, appIds));
  }
  await db.delete(apiTokensTable).where(inArray(apiTokensTable.userId, userIds));
  await db.update(usersTable).set({ lastOrganizationId: null }).where(inArray(usersTable.id, userIds));
  await db.delete(organizationsTable).where(inArray(organizationsTable.id, orgIds));
  orgIds.length = 0;
  await db.delete(aiAccountsTable).where(inArray(aiAccountsTable.userId, userIds));
  await db.delete(usersTable).where(inArray(usersTable.id, userIds));
  userIds.length = 0;
});

describe("conversazioni dei personaggi", () => {
  it("una conversazione di un'altra organizzazione non esiste (404) su tutte le route per id", async () => {
    const conv = await characterConversation(ugo, orgB);
    const proposal = await handoffProposal(conv.id);
    activate(ugo, orgA);
    const paths: Array<[string, string, unknown?]> = [
      ["GET", `/character-conversations/${conv.id}`],
      ["PATCH", `/character-conversations/${conv.id}`, { title: "nuovo" }],
      ["POST", `/character-conversations/${conv.id}/messages`, { content: "ciao" }],
      ["POST", `/character-conversations/${conv.id}/stop`],
      ["DELETE", `/character-conversations/${conv.id}/queued`],
      ["POST", `/character-proposals/${proposal}/decision`, { action: "reject" }],
      ["DELETE", `/character-conversations/${conv.id}`],
    ];
    for (const [method, path, body] of paths) {
      const r = await call(ugo, method, path, body);
      expect(r.status, `${method} ${path}`).toBe(404);
    }
    // Nulla è cambiato
    const [after] = await db.select().from(characterConversationsTable).where(eq(characterConversationsTable.id, conv.id));
    expect(after?.title).toBe("");
    const [p] = await db.select().from(characterProposalsTable).where(eq(characterProposalsTable.id, proposal));
    expect(p?.status).toBe("pending");

    // Dalla sua organizzazione si legge
    activate(ugo, orgB);
    expect((await call(ugo, "GET", `/character-conversations/${conv.id}`)).status).toBe(200);
  });

  it("un'altra persona della stessa organizzazione non vede la conversazione (anche l'admin)", async () => {
    const conv = await characterConversation(vera, orgA);
    activate(ugo, orgA);
    expect((await call(ugo, "GET", `/character-conversations/${conv.id}`)).status).toBe(404);
    expect((await call(vera, "GET", `/character-conversations/${conv.id}`)).status).toBe(200);
  });

  it("il filo di Alfred si legge da un'altra organizzazione senza cambiarne l'organizzazione", async () => {
    const thread = await characterConversation(ugo, orgB, "alfred_thread");
    activate(ugo, orgA);
    const r = await call(ugo, "GET", `/character-conversations/${thread.id}`);
    expect(r.status).toBe(200);
    const [after] = await db.select().from(characterConversationsTable).where(eq(characterConversationsTable.id, thread.id));
    expect(after?.organizationId).toBe(orgB);
  });
});

describe("filo di Alfred da un'altra organizzazione dell'utente", () => {
  it("le schede del filo si accettano solo dall'organizzazione timbrata (404 «conversazione non trovata»); il rifiuto vale da ogni sua organizzazione", async () => {
    const thread = await characterConversation(ugo, orgA, "alfred_thread");
    const summary = "Segnalazione da chiudere";
    const queued = await enqueueBugItem({ userId: ugo, appId: appX.id, recipient: "Xapp", summary, detail: {} });
    if (!queued.ok) throw new Error(queued.message);
    const toAccept = await threadDecision(thread.id, queued.number, summary);
    const toReject = await threadDecision(thread.id, queued.number, summary);
    const statusOf = async (id: number) =>
      (await db.select({ status: characterProposalsTable.status }).from(characterProposalsTable).where(eq(characterProposalsTable.id, id)))[0]?.status;
    const itemStatus = async () =>
      (await db.select({ status: pendingActionsTable.status }).from(pendingActionsTable).where(eq(pendingActionsTable.userId, ugo)))[0]?.status;

    activate(ugo, orgB);
    const refused = await call(ugo, "POST", `/character-proposals/${toAccept}/decision`, { action: "accept" });
    expect(refused).toEqual({ status: 404, json: { error: CHARACTER_MESSAGES.notFound } });
    expect(await statusOf(toAccept)).toBe("pending");
    expect(await itemStatus()).toBe("pending");
    const rejected = await call(ugo, "POST", `/character-proposals/${toReject}/decision`, { action: "reject" });
    expect(rejected.status).toBe(200);
    expect(await statusOf(toReject)).toBe("rejected");
    expect(await itemStatus()).toBe("pending");

    // Controprova: dall'organizzazione timbrata la stessa scheda si accetta e decide la voce
    activate(ugo, orgA);
    const accepted = await call(ugo, "POST", `/character-proposals/${toAccept}/decision`, { action: "accept" });
    expect(accepted.status).toBe(200);
    expect(await statusOf(toAccept)).toBe("accepted");
    expect(await itemStatus()).toBe("rejected");
  });

  it("PATCH, stop, messaggio in coda ed eliminazione del filo archiviato riescono da un'altra sua organizzazione", async () => {
    const thread = await characterConversation(ugo, orgA, "alfred_thread");
    activate(ugo, orgB);
    const patched = await call(ugo, "PATCH", `/character-conversations/${thread.id}`, { title: "Rinominato" });
    expect(patched.status).toBe(200);
    expect(patched.json.title).toBe("Rinominato");
    expect((await call(ugo, "POST", `/character-conversations/${thread.id}/stop`)).status).toBe(200);
    expect((await call(ugo, "DELETE", `/character-conversations/${thread.id}/queued`)).status).toBe(204);
    // Nessuna di queste timbra il filo
    const [after] = await db.select().from(characterConversationsTable).where(eq(characterConversationsTable.id, thread.id));
    expect(after?.organizationId).toBe(orgA);
    // Il filo aperto non si elimina; archiviato sì, anche da qui
    expect((await call(ugo, "DELETE", `/character-conversations/${thread.id}`)).status).toBe(409);
    await db.update(characterConversationsTable).set({ archivedAt: new Date() }).where(eq(characterConversationsTable.id, thread.id));
    expect((await call(ugo, "DELETE", `/character-conversations/${thread.id}`)).status).toBe(204);
    expect(await db.select().from(characterConversationsTable).where(eq(characterConversationsTable.id, thread.id))).toEqual([]);
  });
});

describe("chat del piano e di squadra", () => {
  it("chat del piano di un'App di un'altra organizzazione → 404", async () => {
    const conv = await planConversation(ugo, appZ.id, orgB, ugoModel);
    activate(ugo, orgA);
    expect((await call(ugo, "GET", `/plan-conversations/${conv}`)).status).toBe(404);
    expect((await call(ugo, "DELETE", `/plan-conversations/${conv}`)).status).toBe(404);
    activate(ugo, orgB);
    expect((await call(ugo, "GET", `/plan-conversations/${conv}`)).status).toBe(200);
  });

  it("un ex membro riceve 404 sulle sue vecchie conversazioni del piano e di squadra", async () => {
    const plan = await planConversation(vera, appX.id, orgA, await modelOf(vera));
    const team = await teamOf(vera, orgA, appX.id);
    const [chat] = await db.insert(teamChatConversationsTable).values({ teamInstanceId: team, userId: vera, title: "squadra" }).returning();
    expect((await call(vera, "GET", `/plan-conversations/${plan}`)).status).toBe(200);
    expect((await call(vera, "GET", `/team-chat-conversations/${chat!.id}`)).status).toBe(200);
    // Vera esce da A ed entra in B
    await db.delete(organizationMembersTable).where(eq(organizationMembersTable.userId, vera));
    await join(orgB, vera, "member");
    auth.resetSessionAllowedCache();
    expect((await call(vera, "GET", `/plan-conversations/${plan}`)).status).toBe(404);
    expect((await call(vera, "GET", `/team-chat-conversations/${chat!.id}`)).status).toBe(404);
  });
});

describe("chat con il Responsabile", () => {
  it("lo slug di un'App di un'altra organizzazione → 404", async () => {
    activate(ugo, orgA);
    expect((await call(ugo, "GET", `/lead-chat?app=${appZ.slug}`)).status).toBe(404);
    expect((await call(ugo, "GET", `/lead-conversations?app=${appZ.slug}`)).status).toBe(404);
    expect((await call(ugo, "POST", `/lead-conversations?app=${appZ.slug}`)).status).toBe(404);
  });

  it("una conversazione senza App si lega all'App del suo agente, mai allo slug cercato in tutto Botcave", async () => {
    const [agent] = await db.insert(agentsTable).values({ appId: appX.id, name: "Responsabile", role: "general", status: "active" }).returning();
    const [conv] = await db.insert(leadConversationsTable).values({ userId: ugo, agentId: agent!.id, appId: null }).returning();
    expect(await leadConversationAppId(ugo, conv!.id)).toBe(appX.id);
  });
});

describe("dati personali dell'utente", () => {
  it("account AI, memorie e token di un altro utente → 404", async () => {
    const [account] = await db.select({ id: aiAccountsTable.id }).from(aiAccountsTable).where(eq(aiAccountsTable.userId, ugo));
    activate(ugo, orgA);
    expect((await call(vera, "GET", `/ai/accounts/${account!.id}/models`)).status).toBe(404);
    expect((await call(vera, "PATCH", `/ai/models/${ugoModel}`, { displayName: "x" })).status).toBe(404);
    expect((await call(vera, "DELETE", `/ai/accounts/${account!.id}`)).status).toBe(404);
    expect((await call(ugo, "GET", `/ai/accounts/${account!.id}/models`)).status).toBe(200);

    const [note] = await db.insert(characterNotesTable).values({ userId: ugo, character: "alfred", content: "appunto" }).returning();
    expect((await call(vera, "PATCH", `/memories/notes/${note!.id}?character=alfred`, { content: "x" })).status).toBe(404);
    expect((await call(vera, "DELETE", `/memories/notes/${note!.id}?character=alfred`)).status).toBe(404);

    const { row } = await createApiToken(ugo, "mio", 30, ["mcp"], { organizationId: orgA, appId: null });
    expect((await call(vera, "DELETE", `/account/tokens/${row.id}`)).status).toBe(404);
    expect((await call(ugo, "DELETE", `/account/tokens/${row.id}`)).status).toBe(204);
  });
});
