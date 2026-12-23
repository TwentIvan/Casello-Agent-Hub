import http from "node:http";
import type { AddressInfo } from "node:net";
import express, { type RequestHandler } from "express";
import type { Session, SessionData } from "express-session";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { and, eq, inArray, not, sql } from "drizzle-orm";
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

// Route della piattaforma: esistono solo per gli amministratori della piattaforma (per tutti gli altri 404).

const ENV: Record<string, string> = {
  PUBLIC_APP_URL: "http://casello.test",
  GOOGLE_CLIENT_ID: "client-id",
  GOOGLE_CLIENT_SECRET: "client-secret",
  SESSION_SECRET: "segreto-sessione",
  ALLOWED_EMAILS: "",
};
const ENV_KEYS = [...Object.keys(ENV), "AUTH_DISABLED"];
const saved: Record<string, string | undefined> = {};

const tag = `p${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
const email = (name: string) => `${name}.${tag}@example.test`;
const slug = (name: string) => `${name}-${tag}`.slice(0, 40);

let server: http.Server;
let base: string;
let auth: typeof import("../lib/auth");
const sessions = new Map<string, Partial<SessionData>>();
/** Amministratori della piattaforma di altri file (se ne restano): sospesi durante i test e poi ripristinati. */
let suspendedAdmins: number[] = [];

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
  // Il 404 di una route inesistente è la pagina di Express, non JSON
  const isJson = (res.headers.get("content-type") ?? "").includes("application/json");
  return { status: res.status, json: text && isJson ? JSON.parse(text) : undefined };
}

async function makeUser(name: string, platformAdmin = false): Promise<number> {
  const [u] = await db.insert(usersTable).values({ email: email(name), name, platformAdmin }).returning();
  return u!.id;
}

async function makeOrg(name: string): Promise<number> {
  const [org] = await db.insert(organizationsTable).values({ name, slug: slug(name.toLowerCase()) }).returning();
  return org!.id;
}

async function myOrgIds(): Promise<number[]> {
  const rows = await db.select({ id: organizationsTable.id }).from(organizationsTable).where(sql`${organizationsTable.slug} like ${`%-${tag}`}`);
  return rows.map((r) => r.id);
}

beforeAll(async () => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  delete process.env.AUTH_DISABLED;
  Object.assign(process.env, ENV);
  auth = await import("../lib/auth");
  const { createPlatformRouter } = await import("./platform");
  const app = express();
  app.use(express.json());
  const inject: RequestHandler = (req, _res, next) => {
    const id = req.headers["x-test-user"];
    req.session = (typeof id === "string" ? sessionFor(Number(id)) : {}) as Session & Partial<SessionData>;
    next();
  };
  app.use("/api", inject, auth.requireAuth, createPlatformRouter());
  app.use(errorHandler);
  server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

beforeEach(async () => {
  const like = `%.${tag}@example.test`;
  const others = await db
    .update(usersTable)
    .set({ platformAdmin: false })
    .where(and(eq(usersTable.platformAdmin, true), not(sql`${usersTable.email} like ${like}`)))
    .returning({ id: usersTable.id });
  suspendedAdmins = others.map((o) => o.id);
});

afterEach(async () => {
  sessions.clear();
  auth.resetSessionAllowedCache();
  if (suspendedAdmins.length > 0) {
    await db.update(usersTable).set({ platformAdmin: true }).where(inArray(usersTable.id, suspendedAdmins));
  }
  const like = `%.${tag}@example.test`;
  const users = await db.select({ id: usersTable.id }).from(usersTable).where(sql`${usersTable.email} like ${like}`);
  const ids = users.map((u) => u.id);
  if (ids.length > 0) await db.delete(auditEventsTable).where(inArray(auditEventsTable.userId, ids));
  const orgs = await myOrgIds();
  if (orgs.length > 0) {
    await db.delete(auditEventsTable).where(inArray(auditEventsTable.organizationId, orgs));
    await db.delete(organizationsTable).where(inArray(organizationsTable.id, orgs));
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

describe("non amministratori della piattaforma", () => {
  it("un admin di un'organizzazione riceve 404 su ogni route della piattaforma", async () => {
    const org = await makeOrg("Normale");
    const u = await makeUser("admin");
    await db.insert(organizationMembersTable).values({ organizationId: org, userId: u, role: "admin" });
    expect((await call(u, "GET", "/platform/organizations")).status).toBe(404);
    expect((await call(u, "POST", "/platform/organizations", { name: "X", slug: slug("x"), adminEmail: email("x") })).status).toBe(404);
    expect((await call(u, "GET", "/platform/admins")).status).toBe(404);
    expect((await call(u, "POST", "/platform/admins", { email: email("x") })).status).toBe(404);
    expect((await call(u, "DELETE", `/platform/admins/${u}`)).status).toBe(404);
    expect((await call(u, "DELETE", "/platform/admins/invites/1")).status).toBe(404);
    expect(await myOrgIds()).toEqual([org]);
  });
});

describe("organizzazioni della piattaforma", () => {
  it("crea un'organizzazione: il primo admin riceve sempre un invito admin, anche se ha un account; la elenca", async () => {
    const pa = await makeUser("piattaforma", true);
    const boss = await makeUser("capo");
    const res = await call(pa, "POST", "/platform/organizations", { name: "  Cliente  ", slug: slug("cliente"), adminEmail: email("CAPO") });
    expect(res.status).toBe(201);
    expect(res.json).toMatchObject({ organization: { name: "Cliente", slug: slug("cliente"), memberCount: 0 }, inviteId: expect.any(Number) });
    const orgId = res.json.organization.id as number;
    expect(await db.select().from(organizationMembersTable).where(eq(organizationMembersTable.userId, boss))).toHaveLength(0);
    const [inv] = await db.select().from(organizationInvitesTable).where(eq(organizationInvitesTable.id, res.json.inviteId));
    expect(inv).toMatchObject({ kind: "member", role: "admin", organizationId: orgId, email: email("capo") });

    const list = await call(pa, "GET", "/platform/organizations");
    expect(list.status).toBe(200);
    expect(list.json.find((o: { id: number }) => o.id === orgId)).toMatchObject({ slug: slug("cliente"), memberCount: 0 });

    const events = await db.select().from(auditEventsTable).where(eq(auditEventsTable.organizationId, orgId));
    expect(events.find((e) => e.action === "platform.org.create")).toBeDefined();
    expect(events.find((e) => e.action === "org.invite.create")!.objectId).toBe(String(res.json.inviteId));
  });

  it("nome di soli spazi: 400 e nessuna organizzazione", async () => {
    const pa = await makeUser("piattaforma", true);
    const res = await call(pa, "POST", "/platform/organizations", { name: "   ", slug: slug("vuota"), adminEmail: email("a") });
    expect(res).toEqual({ status: 400, json: { error: ORG_MESSAGES.invalidName } });
    expect(await myOrgIds()).toEqual([]);
  });

  it("slug già usato: 409; slug non valido: 400", async () => {
    const pa = await makeUser("piattaforma", true);
    await makeOrg("presa");
    expect(await call(pa, "POST", "/platform/organizations", { name: "Doppia", slug: slug("presa"), adminEmail: email("a") })).toEqual({
      status: 409,
      json: { error: ORG_MESSAGES.slugTaken },
    });
    expect((await call(pa, "POST", "/platform/organizations", { name: "Rotta", slug: "-NO", adminEmail: email("a") })).status).toBe(400);
  });
});

describe("amministratori della piattaforma", () => {
  it("elenca, aggiunge un utente esistente o invita un'email nuova", async () => {
    const pa = await makeUser("piattaforma", true);
    const other = await makeUser("collega");
    const added = await call(pa, "POST", "/platform/admins", { email: email("collega") });
    expect(added.status).toBe(201);
    expect(added.json.admins.map((a: { userId: number }) => a.userId).sort()).toEqual([pa, other].sort());

    const invited = await call(pa, "POST", "/platform/admins", { email: email("futuro") });
    expect(invited.status).toBe(201);
    expect(invited.json.invites).toContainEqual(expect.objectContaining({ email: email("futuro") }));

    const list = await call(pa, "GET", "/platform/admins");
    expect(list.status).toBe(200);
    expect(list.json.admins).toHaveLength(2);
    const actions = (await db.select().from(auditEventsTable).where(eq(auditEventsTable.userId, pa))).map((e) => e.action);
    expect(actions.filter((a) => a === "platform.admin.add")).toHaveLength(2);
  });

  it("revoca un invito ad amministratore: 204 e registro; di nuovo: 404", async () => {
    const pa = await makeUser("piattaforma", true);
    const invited = await call(pa, "POST", "/platform/admins", { email: email("invitato") });
    const inviteId = invited.json.invites.find((i: { email: string }) => i.email === email("invitato")).id as number;
    expect((await call(pa, "DELETE", `/platform/admins/invites/${inviteId}`)).status).toBe(204);
    expect((await call(pa, "DELETE", `/platform/admins/invites/${inviteId}`)).status).toBe(404);
    expect((await call(pa, "GET", "/platform/admins")).json.invites.map((i: { id: number }) => i.id)).not.toContain(inviteId);
    const events = await db.select().from(auditEventsTable).where(and(eq(auditEventsTable.userId, pa), eq(auditEventsTable.action, "platform.invite.revoke")));
    expect(events).toHaveLength(1);
  });

  it("togliere l'ultimo amministratore della piattaforma: 409 lastPlatformAdmin; con un altro: 204", async () => {
    const pa = await makeUser("piattaforma", true);
    expect(await call(pa, "DELETE", `/platform/admins/${pa}`)).toEqual({ status: 409, json: { error: ORG_MESSAGES.lastPlatformAdmin } });
    const other = await makeUser("secondo", true);
    expect((await call(pa, "DELETE", `/platform/admins/${other}`)).status).toBe(204);
    const [row] = await db.select().from(usersTable).where(eq(usersTable.id, other));
    expect(row!.platformAdmin).toBe(false);
    // Non più amministratore: 404
    expect((await call(pa, "DELETE", `/platform/admins/${other}`)).status).toBe(404);
  });
});
