import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Request, Response } from "express";
import { inArray } from "drizzle-orm";
import { appsTable, db, organizationMembersTable, organizationsTable, usersTable } from "@workspace/db";
import { ORG_GUARD, guarded, guardedOrg } from "./route-guards";
import { ORG_MESSAGES } from "./messages";

// Middleware `guarded`: 404 per un oggetto di un'altra organizzazione, 403 per un'azione non permessa, `next` con
// `res.locals.orgObject` se permessa; id dal parametro o da `resolve`.

// lib/auth (orgActor) legge la configurazione del login all'import: l'ambiente va impostato prima degli import
const savedEnv = vi.hoisted(() => {
  const keys = ["AUTH_DISABLED", "ALLOWED_EMAILS", "PUBLIC_APP_URL"] as const;
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  Object.assign(process.env, { AUTH_DISABLED: "true", ALLOWED_EMAILS: "dev@localhost", PUBLIC_APP_URL: "https://casello.example.test" });
  return saved;
});

const tag = `g${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
const ids = { orgA: 0, orgB: 0, member: 0, appA: 0, appB: 0 };

beforeAll(async () => {
  const [a] = await db.insert(organizationsTable).values({ name: "A", slug: `a-${tag}` }).returning();
  const [b] = await db.insert(organizationsTable).values({ name: "B", slug: `b-${tag}` }).returning();
  ids.orgA = a!.id;
  ids.orgB = b!.id;
  const [u] = await db.insert(usersTable).values({ email: `member.${tag}@example.test` }).returning();
  ids.member = u!.id;
  await db.insert(organizationMembersTable).values({ organizationId: ids.orgA, userId: ids.member, role: "member" });
  const [appA] = await db.insert(appsTable).values({ name: "A", slug: `a-${tag}`, baseUrl: "https://example.test", organizationId: ids.orgA }).returning();
  const [appB] = await db.insert(appsTable).values({ name: "B", slug: `b-${tag}`, baseUrl: "https://example.test", organizationId: ids.orgB }).returning();
  ids.appA = appA!.id;
  ids.appB = appB!.id;
});

afterAll(async () => {
  await db.delete(appsTable).where(inArray(appsTable.id, [ids.appA, ids.appB]));
  await db.delete(organizationMembersTable).where(inArray(organizationMembersTable.organizationId, [ids.orgA, ids.orgB]));
  await db.delete(organizationsTable).where(inArray(organizationsTable.id, [ids.orgA, ids.orgB]));
  await db.delete(usersTable).where(inArray(usersTable.id, [ids.member]));
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

function memberReq(params: Record<string, string>): Request {
  return { userId: ids.member, auth: { kind: "session", organizationId: ids.orgA, role: "member" }, params } as unknown as Request;
}

async function call(mw: ReturnType<typeof guarded>, req: Request) {
  const r = { statusCode: 200, body: undefined as unknown, next: false, nextErr: undefined as unknown };
  const res = {
    locals: {} as Record<string, unknown>,
    status(code: number) {
      r.statusCode = code;
      return res;
    },
    json(body: unknown) {
      r.body = body;
      return res;
    },
  };
  await mw(req, res as unknown as Response, (err?: unknown) => {
    r.next = true;
    r.nextErr = err;
  });
  return { ...r, locals: res.locals };
}

describe("guarded", () => {
  it("è marcato con tipo, azione e parametro", () => {
    expect(guarded("app", "edit")[ORG_GUARD]).toEqual({ type: "app", action: "edit", param: "id", resolved: false });
    expect(guarded("pending_action", "decide", { param: "number", resolve: () => 1 })[ORG_GUARD]).toEqual({
      type: "pending_action",
      action: "decide",
      param: "number",
      resolved: true,
    });
  });

  it("oggetto di un'altra organizzazione → 404, senza next", async () => {
    const out = await call(guarded("app", "view"), memberReq({ id: String(ids.appB) }));
    expect(out).toMatchObject({ statusCode: 404, body: { error: ORG_MESSAGES.notFound.app }, next: false });
    expect(out.locals.orgObject).toBeUndefined();
  });

  it("visibile ma non permesso → 403, senza next", async () => {
    const out = await call(guarded("app", "edit"), memberReq({ id: String(ids.appA) }));
    expect(out).toMatchObject({ statusCode: 403, body: { error: ORG_MESSAGES.catalogAdminOnly }, next: false });
  });

  it("permesso → next senza errore e res.locals.orgObject", async () => {
    const out = await call(guarded("app", "view"), memberReq({ id: String(ids.appA) }));
    expect(out).toMatchObject({ statusCode: 200, next: true, nextErr: undefined });
    expect(out.locals.orgObject).toEqual({ type: "app", id: ids.appA, organizationId: ids.orgA });
  });

  it("parametro scelto, resolve e parametro mancante", async () => {
    const byParam = await call(guarded("app", "view", { param: "appId" }), memberReq({ appId: String(ids.appA) }));
    expect(byParam).toMatchObject({ next: true });
    const resolved = await call(guarded("app", "view", { resolve: async () => ids.appA }), memberReq({ number: "7" }));
    expect(resolved).toMatchObject({ next: true });
    expect(resolved.locals.orgObject).toMatchObject({ id: ids.appA });
    const notFound = await call(guarded("app", "view", { resolve: () => null }), memberReq({ number: "7" }));
    expect(notFound).toMatchObject({ statusCode: 404, body: { error: ORG_MESSAGES.notFound.app }, next: false });
    const missing = await call(guarded("app", "view"), memberReq({}));
    expect(missing).toMatchObject({ statusCode: 404, next: false });
  });

  it("errore di resolve → next(err)", async () => {
    const boom = new Error("boom");
    const out = await call(
      guarded("app", "view", {
        resolve: () => {
          throw boom;
        },
      }),
      memberReq({}),
    );
    expect(out).toMatchObject({ next: true, nextErr: boom });
  });
});

describe("guardedOrg e token agent", () => {
  const adminReq = (agent: boolean): Request =>
    ({
      userId: ids.member,
      auth: agent
        ? { kind: "token", tokenId: 1, scopes: ["agent"], organizationId: ids.orgA, role: "admin" }
        : { kind: "session", organizationId: ids.orgA, role: "admin" },
      params: { id: String(ids.appA) },
    }) as unknown as Request;

  it("creazione: marcato senza parametro; membro 403, admin next", async () => {
    expect(guardedOrg("skill", "edit")[ORG_GUARD]).toEqual({ type: "skill", action: "edit", param: "", resolved: true });
    const member = await call(guardedOrg("skill", "edit"), memberReq({}));
    expect(member).toMatchObject({ statusCode: 403, body: { error: ORG_MESSAGES.catalogAdminOnly }, next: false });
    expect(await call(guardedOrg("skill", "edit"), adminReq(false))).toMatchObject({ next: true, nextErr: undefined });
  });

  it("il token agent di un admin scrive sui cataloghi come un membro (proposta), legge come sempre", async () => {
    expect(await call(guarded("app", "edit"), adminReq(true))).toMatchObject({ statusCode: 403, body: { error: ORG_MESSAGES.catalogAdminOnly } });
    expect(await call(guardedOrg("agent", "edit"), adminReq(true))).toMatchObject({ statusCode: 403, next: false });
    expect(await call(guarded("app", "view"), adminReq(true))).toMatchObject({ next: true });
    // La sessione dello stesso admin scrive
    expect(await call(guarded("app", "edit"), adminReq(false))).toMatchObject({ next: true });
  });
});
