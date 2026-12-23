import http from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { appsTable, db, pool, usersTable } from "@workspace/db";
import { ensureMember } from "../../test/org-fixtures";

// Token personali su un'app Express vera (porta 0), senza login (AUTH_DISABLED=true: utente di
// sviluppo). Il secondo utente si inserisce a mano nel DB e i suoi token si creano dal modulo.

const realFetch = globalThis.fetch;
let base: string;
let server: http.Server;
let saved: string | undefined;
let createApiToken: typeof import("../lib/api-tokens").createApiToken;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function api(method: string, path: string, body?: unknown): Promise<{ status: number; text: string; json: any }> {
  const res = await realFetch(`${base}/api${path}`, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, text, json: text ? JSON.parse(text) : undefined };
}

beforeAll(async () => {
  saved = process.env["AUTH_DISABLED"];
  process.env["AUTH_DISABLED"] = "true";
  const { requireAuth } = await import("../lib/auth");
  const { createApiTokensRouter } = await import("./api-tokens");
  const { errorHandler } = await import("../middlewares/error-handler");
  ({ createApiToken } = await import("../lib/api-tokens"));
  const mini = express();
  mini.use(express.json());
  mini.use("/api", requireAuth, createApiTokensRouter());
  mini.use("/api", errorHandler);
  server = http.createServer(mini);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server.closeAllConnections?.();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.query("TRUNCATE users RESTART IDENTITY CASCADE");
  if (saved === undefined) delete process.env["AUTH_DISABLED"];
  else process.env["AUTH_DISABLED"] = saved;
});

beforeEach(async () => {
  await pool.query("TRUNCATE users RESTART IDENTITY CASCADE");
});

describe("token personali", () => {
  it("crea, elenca senza token né hash e revoca", async () => {
    const created = await api("POST", "/account/tokens", { name: "Portatile", expiresInDays: 30 });
    expect(created.status, created.text).toBe(201);
    expect(created.json.token).toMatch(/^cas_/);
    expect(created.json.info).toMatchObject({ name: "Portatile", lastUsedAt: null, revokedAt: null });

    const list = await api("GET", "/account/tokens");
    expect(list.status).toBe(200);
    expect(list.json).toHaveLength(1);
    expect(list.text).not.toContain(created.json.token);
    expect(list.text).not.toContain("tokenHash");
    expect(list.text).not.toContain("token_hash");
    expect(Object.keys(list.json[0]).sort()).toEqual(["appId", "createdAt", "expiresAt", "id", "lastUsedAt", "name", "organizationId", "revokedAt", "scopes"]);

    const del = await api("DELETE", `/account/tokens/${created.json.info.id}`);
    expect(del.status).toBe(204);
    const after = await api("GET", "/account/tokens");
    expect(after.json[0].revokedAt).not.toBeNull();
    // già revocato: 404
    expect((await api("DELETE", `/account/tokens/${created.json.info.id}`)).status).toBe(404);
  });

  it("POST con scopes, GET mostra scopes", async () => {
    const created = await api("POST", "/account/tokens", { name: "Script", expiresInDays: 30, scopes: ["api:write", "api:read"] });
    expect(created.status, created.text).toBe(201);
    expect(created.json.info.scopes).toEqual(["api:read", "api:write"]);
    const without = await api("POST", "/account/tokens", { name: "Agente", expiresInDays: 30 });
    expect(without.json.info.scopes).toEqual(["mcp"]);
    const list = await api("GET", "/account/tokens");
    expect(list.json.map((t: any) => t.scopes).sort()).toEqual([["api:read", "api:write"], ["mcp"]]);
  });

  it("scopes non validi → 400", async () => {
    for (const scopes of [[], ["mcp", "mcp"], ["admin"]]) {
      expect((await api("POST", "/account/tokens", { name: "x", expiresInDays: 30, scopes })).status).toBe(400);
    }
  });

  it("legato all'organizzazione attiva; ambito runs: senza appId 400, con un'App dell'organizzazione 201 con appId", async () => {
    const plain = await api("POST", "/account/tokens", { name: "Script", expiresInDays: 30 });
    expect(plain.status, plain.text).toBe(201);
    const organizationId = plain.json.info.organizationId as number;
    expect(organizationId).toEqual(expect.any(Number));
    expect(plain.json.info.appId).toBeNull();

    const missing = await api("POST", "/account/tokens", { name: "Hub", expiresInDays: 30, scopes: ["runs"] });
    expect(missing.status).toBe(400);
    expect(missing.json).toEqual({ error: "un token con l'ambito runs va legato a un'App: sceglila" });

    const [app] = await db.insert(appsTable).values({ name: "Hub", slug: "hub-token", baseUrl: "https://hub.example.test", organizationId }).returning();
    const ok = await api("POST", "/account/tokens", { name: "Hub", expiresInDays: 30, scopes: ["runs"], appId: app!.id });
    expect(ok.status, ok.text).toBe(201);
    expect(ok.json.info).toMatchObject({ scopes: ["runs"], appId: app!.id, organizationId });

    const notRuns = await api("POST", "/account/tokens", { name: "x", expiresInDays: 30, scopes: ["api:read"], appId: app!.id });
    expect(notRuns.status).toBe(400);
  });

  it("rifiuta con 400 giorni fuori intervallo e nome vuoto", async () => {
    expect((await api("POST", "/account/tokens", { name: "x", expiresInDays: 0 })).status).toBe(400);
    expect((await api("POST", "/account/tokens", { name: "x", expiresInDays: 91 })).status).toBe(400);
    expect((await api("POST", "/account/tokens", { name: "x", expiresInDays: 1.5 })).status).toBe(400);
    expect((await api("POST", "/account/tokens", { name: "   ", expiresInDays: 30 })).status).toBe(400);
  });

  it("un altro utente riceve 404 sulla revoca e non vede i token", async () => {
    const [other] = await db.insert(usersTable).values({ email: "altro@example.com" }).returning();
    await ensureMember(other!.id);
    const { row } = await createApiToken(other!.id, "Altrui", 30);
    expect((await api("DELETE", `/account/tokens/${row.id}`)).status).toBe(404);
    const list = await api("GET", "/account/tokens");
    expect(list.json).toEqual([]);
  });
});
