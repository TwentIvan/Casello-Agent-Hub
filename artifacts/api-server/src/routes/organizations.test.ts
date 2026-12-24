import http from "node:http";
import type { AddressInfo } from "node:net";
import express, { type RequestHandler } from "express";
import type { Session, SessionData } from "express-session";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { and, eq, inArray, sql } from "drizzle-orm";
import {
  auditEventsTable,
  db,
  organizationInvitesTable,
  organizationMembersTable,
  organizationsTable,
  usersTable,
} from "@workspace/db";
import { ORG_MESSAGES } from "../lib/org/messages";
import { errorHandler } from "../middlewares/error-handler";

// Route delle organizzazioni dell'account, dei membri e degli inviti, con sessioni finte per più utenti e il vero requireAuth.
// auth.ts legge la configurazione all'import: le variabili si impostano prima dell'import dinamico.

const ENV: Record<string, string> = {
  PUBLIC_APP_URL: "http://casello.test",
  GOOGLE_CLIENT_ID: "client-id",
  GOOGLE_CLIENT_SECRET: "client-secret",
  SESSION_SECRET: "segreto-sessione",
  ALLOWED_EMAILS: "",
};
const ENV_KEYS = [...Object.keys(ENV), "AUTH_DISABLED"];
const saved: Record<string, string | undefined> = {};

const tag = `r${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
const email = (name: string) => `${name}.${tag}@example.test`;
const orgIds: number[] = [];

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
async function call(userId: number, method: string, path: string, body?: unknown): Promise<{ status: number; json: any }> {
  const res = await fetch(`${base}/api${path}`, {
    method,
    headers: { "x-test-user": String(userId), ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : undefined };
}

async function makeOrg(name: string): Promise<number> {
  const [org] = await db.insert(organizationsTable).values({ name, slug: `${name.toLowerCase()}-${tag}`.slice(0, 40) }).returning();
  orgIds.push(org!.id);
  return org!.id;
}

async function makeUser(name: string): Promise<number> {
  const [u] = await db.insert(usersTable).values({ email: email(name), name: name }).returning();
  return u!.id;
}

async function addMember(organizationId: number, userId: number, role: "admin" | "member" = "member") {
  await db.insert(organizationMembersTable).values({ organizationId, userId, role });
}

beforeAll(async () => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  delete process.env.AUTH_DISABLED;
  Object.assign(process.env, ENV);
  auth = await import("../lib/auth");
  const { createOrganizationsRouter } = await import("./organizations");
  const app = express();
  app.use(express.json());
  const inject: RequestHandler = (req, _res, next) => {
    const id = req.headers["x-test-user"];
    req.session = (typeof id === "string" ? sessionFor(Number(id)) : {}) as Session & Partial<SessionData>;
    next();
  };
  app.use("/api", inject, auth.requireAuth, createOrganizationsRouter());
  app.use(errorHandler);
  server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  sessions.clear();
  auth.resetSessionAllowedCache();
  const like = `%.${tag}@example.test`;
  const users = await db.select({ id: usersTable.id }).from(usersTable).where(sql`${usersTable.email} like ${like}`);
  const ids = users.map((u) => u.id);
  if (ids.length > 0) await db.delete(auditEventsTable).where(inArray(auditEventsTable.userId, ids));
  if (orgIds.length > 0) {
    await db.delete(auditEventsTable).where(inArray(auditEventsTable.organizationId, orgIds));
    if (ids.length > 0) await db.update(usersTable).set({ lastOrganizationId: null }).where(inArray(usersTable.id, ids));
    await db.delete(organizationsTable).where(inArray(organizationsTable.id, orgIds));
    orgIds.length = 0;
  }
  if (ids.length > 0) await db.delete(usersTable).where(inArray(usersTable.id, ids));
  await db.delete(organizationInvitesTable).where(sql`${organizationInvitesTable.email} like ${like}`);
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

/** Organizzazione con un admin e un membro. */
async function team() {
  const org = await makeOrg("Squadra");
  const admin = await makeUser("admin");
  const member = await makeUser("membro");
  await addMember(org, admin, "admin");
  await addMember(org, member, "member");
  return { org, admin, member };
}

describe("GET /api/account/organizations", () => {
  it("elenca le organizzazioni dell'utente con il ruolo e quella attiva", async () => {
    const a = await makeOrg("Alfa");
    const b = await makeOrg("Beta");
    const u = await makeUser("anna");
    await addMember(a, u, "admin");
    await addMember(b, u, "member");
    const res = await call(u, "GET", "/account/organizations");
    expect(res.status).toBe(200);
    expect(res.json).toEqual([
      { id: a, name: "Alfa", slug: expect.any(String), role: "admin", current: true },
      { id: b, name: "Beta", slug: expect.any(String), role: "member", current: false },
    ]);
    expect(sessionFor(u).currentOrganizationId).toBe(a);
  });

  it("accetta prima gli inviti aperti per l'email dell'utente", async () => {
    const a = await makeOrg("Casa");
    const b = await makeOrg("Ospite");
    const u = await makeUser("gino");
    await addMember(a, u);
    await db.insert(organizationInvitesTable).values({
      kind: "member",
      organizationId: b,
      email: email("gino"),
      role: "member",
      expiresAt: new Date(Date.now() + 60_000),
    });
    const res = await call(u, "GET", "/account/organizations");
    expect(res.json.map((o: { id: number }) => o.id)).toEqual([a, b]);
  });
});

describe("organizzazione attiva e inviti accettati dopo", () => {
  it("un invito accettato rileggendo le organizzazioni non cambia l'organizzazione su cui si lavora", async () => {
    const newer = await makeOrg("Prima-creata");
    const mine = await makeOrg("Mia-casa");
    const u = await makeUser("stabile");
    await addMember(mine, u);
    await db.insert(organizationInvitesTable).values({
      kind: "member",
      organizationId: newer,
      email: email("stabile"),
      role: "member",
      expiresAt: new Date(Date.now() + 60_000),
    });
    const res = await call(u, "GET", "/account/organizations");
    expect(res.json).toEqual([
      expect.objectContaining({ id: newer, current: false }),
      expect.objectContaining({ id: mine, current: true }),
    ]);
    const [row] = await db.select().from(usersTable).where(eq(usersTable.id, u));
    expect(row!.lastOrganizationId).toBe(mine);
  });
});

describe("POST /api/account/organizations/:id/activate", () => {
  it("membro: diventa l'organizzazione attiva e l'ultima usata, con l'evento nel registro", async () => {
    const a = await makeOrg("Uno");
    const b = await makeOrg("Due");
    const u = await makeUser("ugo");
    await addMember(a, u);
    await addMember(b, u, "admin");
    const res = await call(u, "POST", `/account/organizations/${b}/activate`);
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ id: b, role: "admin", current: true });
    expect(sessionFor(u).currentOrganizationId).toBe(b);
    const [row] = await db.select().from(usersTable).where(eq(usersTable.id, u));
    expect(row!.lastOrganizationId).toBe(b);
    const events = await db
      .select()
      .from(auditEventsTable)
      .where(and(eq(auditEventsTable.userId, u), eq(auditEventsTable.action, "org.activate")));
    expect(events).toHaveLength(1);
    expect(events[0]!.organizationId).toBe(b);
  });

  it("non membro: 404 «non fai parte di questa organizzazione»", async () => {
    const a = await makeOrg("Mia");
    const other = await makeOrg("Altrui");
    const u = await makeUser("pia");
    await addMember(a, u);
    const res = await call(u, "POST", `/account/organizations/${other}/activate`);
    expect(res).toEqual({ status: 404, json: { error: ORG_MESSAGES.notMember } });
    expect(sessionFor(u).currentOrganizationId).not.toBe(other);
  });
});

describe("membri dell'organizzazione attiva", () => {
  it("un membro legge l'elenco dei membri", async () => {
    const { admin, member } = await team();
    const res = await call(member, "GET", "/organizations/current/members");
    expect(res.status).toBe(200);
    expect(res.json.map((m: { userId: number; role: string }) => [m.userId, m.role])).toEqual([
      [admin, "admin"],
      [member, "member"],
    ]);
    expect(res.json[0]).toMatchObject({ email: email("admin"), name: "admin" });
  });

  it("un membro non scrive: 403 su aggiunta, cambio di ruolo, rimozione e inviti", async () => {
    const { admin, member } = await team();
    expect((await call(member, "POST", "/organizations/current/members", { email: email("x"), role: "member" })).status).toBe(403);
    expect((await call(member, "PATCH", `/organizations/current/members/${admin}`, { role: "member" })).status).toBe(403);
    expect((await call(member, "DELETE", `/organizations/current/members/${admin}`)).status).toBe(403);
    expect((await call(member, "GET", "/organizations/current/invites")).status).toBe(403);
    expect((await call(member, "POST", "/organizations/current/invites", { email: email("x"), role: "member" })).status).toBe(403);
  });

  it("l'admin invita sempre: anche un utente esistente riceve un invito (nessun dato dell'utente nella risposta), poi lo accetta", async () => {
    const { org, admin } = await team();
    const existing = await makeUser("esiste");
    const forExisting = await call(admin, "POST", "/organizations/current/members", { email: email("ESISTE"), role: "member" });
    expect(forExisting.status).toBe(201);
    expect(forExisting.json.member).toBeNull();
    expect(forExisting.json.invite).toMatchObject({ email: email("esiste"), role: "member", expired: false });
    expect(await db.select().from(organizationMembersTable).where(eq(organizationMembersTable.userId, existing))).toHaveLength(0);

    const forNew = await call(admin, "POST", "/organizations/current/members", { email: email("nuovo"), role: "admin" });
    expect(forNew.status).toBe(201);
    // Stessa forma per chi ha un account e per chi no
    expect(Object.keys(forNew.json).sort()).toEqual(Object.keys(forExisting.json).sort());
    expect(Object.keys(forNew.json.invite).sort()).toEqual(Object.keys(forExisting.json.invite).sort());
    expect(forNew.json.member).toBeNull();

    // L'utente esistente (già membro di un'altra organizzazione, così entra) accetta rileggendo le sue organizzazioni,
    // e quella su cui lavora non cambia
    const home = await makeOrg("Casa-esiste");
    await addMember(home, existing);
    const mine = await call(existing, "GET", "/account/organizations");
    expect(mine.status).toBe(200);
    expect(mine.json).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: org, role: "member", current: false }),
        expect.objectContaining({ id: home, current: true }),
      ]),
    );

    const events = await db.select().from(auditEventsTable).where(eq(auditEventsTable.organizationId, org));
    expect(events.map((e) => e.action).sort()).toEqual(["org.invite.accept", "org.invite.create", "org.invite.create"]);
  });

  it("email non valida: 400", async () => {
    const { admin } = await team();
    const res = await call(admin, "POST", "/organizations/current/members", { email: "senza-chiocciola", role: "member" });
    expect(res.status).toBe(400);
  });

  it("cambio di ruolo: togliere l'ultimo admin → 409 lastAdmin; promuovere un membro → 200", async () => {
    const { admin, member } = await team();
    const last = await call(admin, "PATCH", `/organizations/current/members/${admin}`, { role: "member" });
    expect(last).toEqual({ status: 409, json: { error: ORG_MESSAGES.lastAdmin } });
    const promoted = await call(admin, "PATCH", `/organizations/current/members/${member}`, { role: "admin" });
    expect(promoted.status).toBe(200);
    expect(promoted.json).toMatchObject({ userId: member, role: "admin" });
    // Ora ci sono due admin: il primo può tornare membro
    expect((await call(admin, "PATCH", `/organizations/current/members/${admin}`, { role: "member" })).status).toBe(200);
  });

  it("rimozione: l'ultimo admin → 409; un membro → 204; chi non è membro → 404", async () => {
    const { admin, member } = await team();
    expect(await call(admin, "DELETE", `/organizations/current/members/${admin}`)).toEqual({
      status: 409,
      json: { error: ORG_MESSAGES.lastAdmin },
    });
    expect((await call(admin, "DELETE", `/organizations/current/members/${member}`)).status).toBe(204);
    expect((await call(admin, "DELETE", `/organizations/current/members/${member}`)).status).toBe(404);
    const stranger = await makeUser("estraneo");
    expect((await call(admin, "PATCH", `/organizations/current/members/${stranger}`, { role: "admin" })).status).toBe(404);
  });

  it("un membro di un'altra organizzazione non si tocca da qui: 404", async () => {
    const { admin } = await team();
    const other = await makeOrg("Altra");
    const foreign = await makeUser("straniero");
    await addMember(other, foreign, "admin");
    expect((await call(admin, "DELETE", `/organizations/current/members/${foreign}`)).status).toBe(404);
    expect(await db.select().from(organizationMembersTable).where(eq(organizationMembersTable.userId, foreign))).toHaveLength(1);
  });

  it("utente senza organizzazioni (amministratore della piattaforma): 403 «non fai parte di nessuna organizzazione» da requireAuth", async () => {
    const u = await makeUser("solo");
    await db.update(usersTable).set({ platformAdmin: true }).where(eq(usersTable.id, u));
    expect(await call(u, "GET", "/organizations/current/members")).toEqual({ status: 403, json: { error: ORG_MESSAGES.noOrganization } });
    // L'elenco delle sue organizzazioni resta aperto (lì si accettano gli inviti arrivati)
    expect((await call(u, "GET", "/account/organizations")).status).toBe(200);
  });

  it("organizzazione attiva in sessione non più sua: si usa un'altra sua organizzazione", async () => {
    const { org, member } = await team();
    const other = await makeOrg("Seconda");
    await addMember(other, member, "admin");
    sessionFor(member).currentOrganizationId = org;
    await db.delete(organizationMembersTable).where(and(eq(organizationMembersTable.organizationId, org), eq(organizationMembersTable.userId, member)));
    const res = await call(member, "GET", "/organizations/current/members");
    expect(res.status).toBe(200);
    expect(res.json.map((m: { userId: number }) => m.userId)).toEqual([member]);
    expect(sessionFor(member).currentOrganizationId).toBe(other);
  });
});

describe("inviti dell'organizzazione attiva", () => {
  it("l'admin crea, elenca e revoca; reinvitare rinnova lo stesso invito", async () => {
    const { org, admin } = await team();
    const first = await call(admin, "POST", "/organizations/current/invites", { email: email("Ospite"), role: "member" });
    expect(first.status).toBe(201);
    expect(first.json).toMatchObject({ email: email("ospite"), role: "member", expired: false });
    const again = await call(admin, "POST", "/organizations/current/invites", { email: email("ospite"), role: "admin" });
    expect(again.json.id).toBe(first.json.id);
    expect(again.json.role).toBe("admin");

    const list = await call(admin, "GET", "/organizations/current/invites");
    expect(list.status).toBe(200);
    expect(list.json).toHaveLength(1);

    expect((await call(admin, "DELETE", `/organizations/current/invites/${first.json.id}`)).status).toBe(204);
    expect((await call(admin, "DELETE", `/organizations/current/invites/${first.json.id}`)).status).toBe(404);
    expect((await call(admin, "GET", "/organizations/current/invites")).json).toHaveLength(0);

    const actions = (await db.select().from(auditEventsTable).where(eq(auditEventsTable.organizationId, org))).map((e) => e.action).sort();
    expect(actions).toEqual(["org.invite.create", "org.invite.create", "org.invite.revoke"]);
  });

  it("l'invito di un'altra organizzazione non si revoca da qui: 404", async () => {
    const { admin } = await team();
    const other = await makeOrg("Lontana");
    const [inv] = await db
      .insert(organizationInvitesTable)
      .values({ kind: "member", organizationId: other, email: email("lontano"), role: "member", expiresAt: new Date(Date.now() + 60_000) })
      .returning();
    expect((await call(admin, "DELETE", `/organizations/current/invites/${inv!.id}`)).status).toBe(404);
  });
});
