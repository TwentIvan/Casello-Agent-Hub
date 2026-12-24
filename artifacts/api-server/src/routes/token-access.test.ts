import http from "node:http";
import type { AddressInfo } from "node:net";
import { createHash } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { agentsTable, aiAccountsTable, aiModelsTable, apiTokensTable, appToolsTable, appsTable, db, pool, usersTable } from "@workspace/db";
import { encryptSecret } from "../lib/secrets";
import { startFakeGithub, type FakeGithub } from "../../test/fake-github";
import type { TokenScope } from "../lib/api-tokens";
import { resetCanEnterCache } from "../lib/org/enter-cache";
import { ensureMember, removeMemberRow, devOrganizationId } from "../../test/org-fixtures";
import { ORG_MESSAGES } from "../lib/org/messages";

// Token personali su /api, sull'app completa (porta 0) con AUTH_DISABLED=true: senza header la
// richiesta passa come «sessione» di sviluppo, con l'header conta solo il token. L'utente dei token
// si crea a mano. Il logger è sostituito da un pino con la stessa redazione che scrive in memoria:
// così si verifica cosa registra davvero pino-http. GitHub è configurato (finto) prima di importare
// l'app, perché DELETE /auth/github esiste solo con GitHub attivo.
// Le tabelle si svuotano SENZA ripartire con gli id: il limite per token è in memoria per id.

const logLines = vi.hoisted(() => [] as string[]);
// Se impostato, authenticateApiToken fallisce con questo errore (errore del DB simulato)
const authFailure = vi.hoisted(() => ({ error: null as Error | null }));

vi.mock("../lib/api-tokens", async () => {
  const actual = await vi.importActual<typeof import("../lib/api-tokens")>("../lib/api-tokens");
  return {
    ...actual,
    authenticateApiToken: (...args: Parameters<typeof actual.authenticateApiToken>) =>
      authFailure.error ? Promise.reject(authFailure.error) : actual.authenticateApiToken(...args),
  };
});

vi.mock("../lib/logger", async () => {
  const { default: pino } = await import("pino");
  const actual = await vi.importActual<typeof import("../lib/logger")>("../lib/logger");
  const logger = pino({ level: "trace", redact: actual.LOG_REDACT_PATHS }, { write: (line: string) => void logLines.push(line) });
  return { ...actual, logger };
});

const TOKEN_EMAIL = "token@example.com";
const MESSAGES = {
  invalid: "token non valido o scaduto",
  scope: "il token non ha l'ambito per questa operazione",
  sessionOnly: "operazione disponibile solo con il login",
};

const GITHUB_KEYS = [
  "GITHUB_APP_ID",
  "GITHUB_APP_SLUG",
  "GITHUB_APP_CLIENT_ID",
  "GITHUB_APP_CLIENT_SECRET",
  "GITHUB_APP_PRIVATE_KEY",
  "GITHUB_API_BASE",
  "GITHUB_WEB_BASE",
];
const ENV_KEYS = ["AUTH_DISABLED", "ALLOWED_EMAILS", "CASELLO_SECRET_KEY", ...GITHUB_KEYS];
const saved: Record<string, string | undefined> = {};

let base: string;
let server: http.Server;
let gh: FakeGithub;
let userId: number;
let organizationId: number;
let createApiToken: typeof import("../lib/api-tokens").createApiToken;
let revokeApiToken: typeof import("../lib/api-tokens").revokeApiToken;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function api(method: string, path: string, opts: { token?: string; auth?: string; body?: unknown } = {}): Promise<{ status: number; text: string; json: any }> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (opts.token !== undefined) headers["authorization"] = `Bearer ${opts.token}`;
  if (opts.auth !== undefined) headers["authorization"] = opts.auth;
  const res = await fetch(`${base}/api${path}`, {
    method,
    headers,
    // Niente redirect seguiti: GET /auth/github/link risponde con un redirect verso GitHub
    redirect: "manual",
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  const text = await res.text();
  const isJson = res.headers.get("content-type")?.includes("application/json") ?? false;
  return { status: res.status, text, json: isJson && text ? JSON.parse(text) : undefined };
}

/** Token dell'utente nella sua organizzazione; con l'ambito runs legato a un'App nuova di quell'organizzazione. */
async function tokenWith(scopes: TokenScope[], days = 30, forAgent?: number): Promise<string> {
  let appId: number | null = null;
  if (scopes.includes("runs") && forAgent !== undefined) {
    // Il token runs avvia run solo sugli agenti della sua App
    const [agent] = await db.select({ appId: agentsTable.appId }).from(agentsTable).where(eq(agentsTable.id, forAgent));
    appId = agent!.appId;
  } else if (scopes.includes("runs")) {
    const [app] = await db
      .insert(appsTable)
      .values({ name: "Ospite", slug: `ospite-${Math.random().toString(36).slice(2, 8)}`, baseUrl: "http://ospite.example.com", organizationId })
      .returning();
    appId = app!.id;
  }
  return (await createApiToken(userId, "Script", days, scopes, { appId })).token;
}

beforeAll(async () => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  gh = await startFakeGithub();
  Object.assign(process.env, {
    AUTH_DISABLED: "true",
    ALLOWED_EMAILS: TOKEN_EMAIL,
    CASELLO_SECRET_KEY: "a".repeat(64),
    GITHUB_APP_ID: gh.appId,
    GITHUB_APP_SLUG: gh.slug,
    GITHUB_APP_CLIENT_ID: gh.clientId,
    GITHUB_APP_CLIENT_SECRET: gh.clientSecret,
    GITHUB_APP_PRIVATE_KEY: gh.privateKeyPem,
    GITHUB_API_BASE: gh.apiBase,
    GITHUB_WEB_BASE: gh.webBase,
  });
  const { default: app } = await import("../app");
  ({ createApiToken, revokeApiToken } = await import("../lib/api-tokens"));
  server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
  await gh.close();
  await pool.query("TRUNCATE users RESTART IDENTITY CASCADE");
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

beforeEach(async () => {
  // Gli id degli utenti ripartono da 1 a ogni test: l'esito di canEnter in cache non deve passare da un test all'altro
  resetCanEnterCache();
  authFailure.error = null;
  process.env["ALLOWED_EMAILS"] = TOKEN_EMAIL;
  await pool.query("TRUNCATE users CASCADE");
  const [user] = await db.insert(usersTable).values({ email: TOKEN_EMAIL, name: "Token" }).returning();
  userId = user!.id;
  organizationId = await ensureMember(userId);
});

/** Agente attivo con un modello dell'utente dei token (le run partono in background e falliscono: nessun provider raggiungibile). */
async function runnableAgent(): Promise<number> {
  const [app] = await db.insert(appsTable).values({ name: "Hub", slug: `hub-${Math.random().toString(36).slice(2, 8)}`, baseUrl: "http://app.example.com", organizationId: await devOrganizationId() }).returning();
  const [account] = await db
    .insert(aiAccountsTable)
    .values({ userId, name: "Conto", provider: "custom", baseUrl: "https://provider.invalid", apiKeyEnc: encryptSecret("sk-test"), status: "ok" })
    .returning();
  const [model] = await db
    .insert(aiModelsTable)
    .values({ accountId: account!.id, modelId: "m", displayName: "m", priceInputPerMtok: "1", priceOutputPerMtok: "2" })
    .returning();
  const [agent] = await db.insert(agentsTable).values({ appId: app!.id, name: "Area", aiModelId: model!.id, status: "active" }).returning();
  return agent!.id;
}

describe("ambito runs e limite delle run per token", () => {
  it("solo runs: POST /agents/:id/runs 202, GET /runs/:id 200, GET /runs/:id/steps 200", async () => {
    const agentId = await runnableAgent();
    const token = await tokenWith(["runs"], 30, agentId);
    const post = await api("POST", `/agents/${agentId}/runs`, { token, body: { input: "ciao" } });
    expect(post.status, post.text).toBe(202);
    expect((await api("GET", `/runs/${post.json.id}`, { token })).status).toBe(200);
    expect((await api("GET", `/runs/${post.json.id}/steps`, { token })).status).toBe(200);
  });

  it("solo runs: protocollo dei tool ui (clientTools, clientAction, POST /runs/:id/client-result)", async () => {
    const agentId = await runnableAgent();
    const token = await tokenWith(["runs"], 30, agentId);
    const post = await api("POST", `/agents/${agentId}/runs`, { token, body: { input: "ciao", clientTools: true } });
    expect(post.status, post.text).toBe(202);
    expect(post.json).toMatchObject({ clientTools: true, clientAction: null });
    const id = post.json.id;
    // Nessuna azione in attesa
    const early = await api("POST", `/runs/${id}/client-result`, { token, body: { actionId: "a1", ok: true } });
    expect(early.status).toBe(409);
    expect(early.json).toEqual({ error: "nessuna azione del client in attesa con questo id" });

    const action = { id: "a1", tool: "apri_pagina", action: "navigate", args: { pagina: "/x" }, requestedAt: "2026-11-15T10:00:00.000Z" };
    await pool.query("update runs set status = 'awaiting_client', client_action = $2 where id = $1", [id, JSON.stringify(action)]);
    const get = await api("GET", `/runs/${id}`, { token });
    expect(get.json).toMatchObject({ status: "awaiting_client", clientAction: action });

    const bad = await api("POST", `/runs/${id}/client-result`, { token, body: { actionId: "a1", ok: true, result: "x".repeat(20_001) } });
    expect(bad.status).toBe(400);
    const ok = await api("POST", `/runs/${id}/client-result`, { token, body: { actionId: "a1", ok: true, result: "aperta" } });
    expect(ok.status, ok.text).toBe(204);
    // L'esito già mandato non si ripete nell'azione pubblica né si accetta due volte
    expect((await api("GET", `/runs/${id}`, { token })).json.clientAction).toBeNull();
    expect((await api("POST", `/runs/${id}/client-result`, { token, body: { actionId: "a1", ok: true } })).status).toBe(409);
    expect((await api("POST", `/runs/999999/client-result`, { token, body: { actionId: "a1", ok: true } })).status).toBe(404);
  });

  it("solo runs: GET /runs, GET /apps, POST /runs/:id/cancel → 403 scope", async () => {
    const token = await tokenWith(["runs"]);
    for (const [method, path] of [["GET", "/runs"], ["GET", "/apps"], ["POST", "/runs/1/cancel"]] as const) {
      const res = await api(method, path, { token });
      expect(res.status, `${method} ${path}`).toBe(403);
      expect(res.json).toEqual({ error: MESSAGES.scope });
    }
  });

  it("runs + api:read: GET /apps 200", async () => {
    const token = await tokenWith(["runs", "api:read"]);
    expect((await api("GET", "/apps", { token })).status).toBe(200);
  });

  it("solo runs su /mcp → 401", async () => {
    const token = await tokenWith(["runs"]);
    const res = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: MESSAGES.invalid });
  });

  it("61ª run nel minuto con lo stesso token → 429, un altro token no; con la sessione vale ancora 10/min per IP", async () => {
    const agentId = await runnableAgent();
    const first = await tokenWith(["runs"], 30, agentId);
    const second = await tokenWith(["runs"], 30, agentId);
    for (let i = 0; i < 60; i++) {
      const res = await api("POST", `/agents/${agentId}/runs`, { token: first, body: { input: "x" } });
      expect(res.status, `run ${i + 1}: ${res.text}`).toBe(202);
    }
    expect((await api("POST", `/agents/${agentId}/runs`, { token: first, body: { input: "x" } })).status).toBe(429);
    expect((await api("POST", `/agents/${agentId}/runs`, { token: second, body: { input: "x" } })).status).toBe(202);
    // Sessione di sviluppo (senza header): contatore per IP da 10
    const statuses: number[] = [];
    for (let i = 0; i < 11; i++) statuses.push((await api("POST", `/agents/${agentId}/runs`, { body: { input: "x" } })).status);
    expect(statuses.slice(0, 10).every((s) => s !== 429)).toBe(true);
    expect(statuses[10]).toBe(429);
  });
});

describe("token personali su /api", () => {
  it("api:read: GET /apps 200, POST /apps 403 scope", async () => {
    const token = await tokenWith(["api:read"]);
    expect((await api("GET", "/apps", { token })).status).toBe(200);
    expect((await api("HEAD", "/apps", { token })).status).toBe(200);
    const post = await api("POST", "/apps", { token, body: { name: "Mister", baseUrl: "https://mister.example.com" } });
    expect(post.status).toBe(403);
    expect(post.json).toEqual({ error: MESSAGES.scope });
  });

  it("api:write: POST /apps 403 (indirizzi e segreti solo dalla console), POST /skills 201", async () => {
    const token = await tokenWith(["api:write"]);
    const post = await api("POST", "/apps", { token, body: { name: "Mister", baseUrl: "https://mister.example.com" } });
    expect(post.status, post.text).toBe(403);
    expect(post.json).toEqual({ error: ORG_MESSAGES.secretsConsoleOnly });
    const skill = await api("POST", "/skills", { token, body: { code: "token-write-test", name: "Prova", kind: "casello", content: "Istruzioni." } });
    expect(skill.status, skill.text).toBe(201);
    // api:write include la lettura
    expect((await api("GET", "/apps", { token })).status).toBe(200);
  });

  it("solo mcp: GET /apps 403 scope", async () => {
    const token = await tokenWith(["mcp"]);
    const res = await api("GET", "/apps", { token });
    expect(res.status).toBe(403);
    expect(res.json).toEqual({ error: MESSAGES.scope });
  });

  it("token scaduto o revocato → 401 invalid; revoca efficace alla richiesta successiva", async () => {
    const expired = await tokenWith(["api:read"]);
    await db.update(apiTokensTable).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(apiTokensTable.userId, userId));
    const res = await api("GET", "/apps", { token: expired });
    expect(res.status).toBe(401);
    expect(res.json).toEqual({ error: MESSAGES.invalid });

    const created = await createApiToken(userId, "Revocato", 30, ["api:read"]);
    expect((await api("GET", "/apps", { token: created.token })).status).toBe(200);
    expect(await revokeApiToken(userId, created.row.id)).toBe(true);
    const after = await api("GET", "/apps", { token: created.token });
    expect(after.status).toBe(401);
    expect(after.json).toEqual({ error: MESSAGES.invalid });

    const unknown = await api("GET", "/apps", { token: "cas_sconosciuto" });
    expect(unknown.status).toBe(401);
    expect(unknown.json).toEqual({ error: MESSAGES.invalid });
  });

  it("Authorization non Bearer o Bearer senza cas_ → 401 anche con la sessione di sviluppo", async () => {
    const token = await tokenWith(["api:read"]);
    // Senza header la sessione di sviluppo basta
    expect((await api("GET", "/apps")).status).toBe(200);
    for (const auth of [`Basic ${token}`, token, "Bearer abc", "Bearer", ""]) {
      const res = await api("GET", "/apps", { auth });
      expect(res.status, JSON.stringify(auth)).toBe(401);
      expect(res.json).toEqual({ error: MESSAGES.invalid });
    }
  });

  it("utente tolto dall'organizzazione del token → 401", async () => {
    const token = await tokenWith(["api:read"]);
    expect((await api("GET", "/apps", { token })).status).toBe(200);
    await removeMemberRow(organizationId, userId);
    const res = await api("GET", "/apps", { token });
    expect(res.status).toBe(401);
    expect(res.json).toEqual({ error: MESSAGES.invalid });
  });

  it("ogni route sessionOnly → 403 con api:write, non 403 senza header", async () => {
    const routes: [string, string, unknown?][] = [
      ["GET", "/account/tokens"],
      ["POST", "/account/tokens", { name: "x", expiresInDays: 1 }],
      ["DELETE", "/account/tokens/999999"],
      ["POST", "/ai/accounts", {}],
      ["PATCH", "/ai/accounts/999999", {}],
      ["DELETE", "/ai/accounts/999999"],
      ["POST", "/ai/accounts/999999/verify"],
      ["POST", "/ai/accounts/999999/default"],
      ["POST", "/ai/accounts/999999/models", {}],
      ["PATCH", "/ai/models/999999", {}],
      ["PUT", "/budget", {}],
      ["DELETE", "/auth/github"],
      ["GET", "/auth/github/link"],
    ];
    const token = await tokenWith(["api:write"]);
    for (const [method, path, body] of routes) {
      const withToken = await api(method, path, { token, body });
      expect(withToken.status, `${method} ${path}`).toBe(403);
      expect(withToken.json, `${method} ${path}`).toEqual({ error: MESSAGES.sessionOnly });
      const withoutHeader = await api(method, path, { body });
      expect(withoutHeader.status, `${method} ${path} senza header`).not.toBe(403);
    }
    // DELETE /auth/github esiste davvero (GitHub configurato): senza header non è un 404
    expect((await api("DELETE", "/auth/github")).status).not.toBe(404);
    // Il collegamento GitHub senza header parte davvero (redirect verso GitHub)
    expect((await api("GET", "/auth/github/link")).status).toBe(302);
    // Le route vicine non sono solo con il login
    expect((await api("GET", "/ai/accounts", { token })).status).toBe(200);
    expect((await api("GET", "/budget", { token })).status).toBe(200);
  });

  it("GET /auth/me con token → auth.kind token e scopes; senza header → kind session", async () => {
    const token = await tokenWith(["api:write", "api:read"]);
    const me = await api("GET", "/auth/me", { token });
    expect(me.status, me.text).toBe(200);
    expect(me.json.email).toBe(TOKEN_EMAIL);
    expect(me.json.auth).toEqual({ kind: "token", scopes: ["api:read", "api:write"] });

    const dev = await api("GET", "/auth/me");
    expect(dev.status).toBe(200);
    expect(dev.json.email).toBe("dev@localhost");
    expect(dev.json.auth).toEqual({ kind: "session" });

    const mcpOnly = await api("GET", "/auth/me", { token: await tokenWith(["mcp"]) });
    expect(mcpOnly.status).toBe(403);
    expect(mcpOnly.json).toEqual({ error: MESSAGES.scope });
    const invalid = await api("GET", "/auth/me", { auth: "Bearer nulla" });
    expect(invalid.status).toBe(401);
    expect(invalid.json).toEqual({ error: MESSAGES.invalid });
  });

  it("121ª richiesta nel minuto con lo stesso token → 429; un altro token no", async () => {
    const token = await tokenWith(["api:read"]);
    const other = await tokenWith(["api:read"]);
    for (let i = 0; i < 120; i++) {
      const res = await api("GET", "/budget", { token });
      expect(res.status, `richiesta ${i + 1}`).toBe(200);
    }
    expect((await api("GET", "/budget", { token })).status).toBe(429);
    expect((await api("GET", "/budget", { token: other })).status).toBe(200);
    // Senza header (sessione) il limite per token non si applica
    expect((await api("GET", "/budget")).status).toBe(200);
  });

  it("il token non compare nei log", async () => {
    const token = await tokenWith(["api:write"]);
    const mcpOnly = await tokenWith(["mcp"]);
    logLines.length = 0;
    await api("GET", "/apps", { token });
    await api("POST", "/apps", { token, body: { name: "Log", baseUrl: "https://log.example.com" } });
    await api("GET", `/apps?token=x`, { token: mcpOnly });
    await api("PUT", "/budget", { token, body: {} });
    await api("GET", "/apps", { auth: `Basic ${token}` });
    // pino-http scrive a fine risposta: si aspetta che le righe arrivino
    await vi.waitFor(() => expect(logLines.length).toBeGreaterThanOrEqual(5));
    const all = logLines.join("\n");
    expect(all).toContain("/apps");
    for (const secret of [token, mcpOnly, "Bearer", "authorization", sha256(token), sha256(mcpOnly)]) {
      expect(all.toLowerCase()).not.toContain(secret.toLowerCase());
    }
  });

  it("errore del DB nella verifica del token: 500 fisso, né token né hash nei log o nella risposta", async () => {
    const token = await tokenWith(["api:read"]);
    const hash = sha256(token);
    // Come DrizzleQueryError: il messaggio riporta la query e i suoi parametri (l'hash)
    const dbError = new Error(`Failed query: select ... where "token_hash" = $1\nparams: ${hash}`);
    dbError.name = "DrizzleQueryError";
    authFailure.error = dbError;
    logLines.length = 0;
    for (const path of ["/apps", "/auth/me"]) {
      const res = await api("GET", path, { token });
      expect(res.status, path).toBe(500);
      expect(res.json, path).toEqual({ error: "errore interno" });
      expect(res.text).not.toContain(hash);
      expect(res.text).not.toContain(token);
    }
    await vi.waitFor(() => expect(logLines.some((l) => l.includes("DrizzleQueryError"))).toBe(true));
    const all = logLines.join("\n");
    expect(all).not.toContain(hash);
    expect(all).not.toContain(token);
  });
});

describe("livello dei tool e freni degli agenti: si allentano solo dalla console", () => {
  const LEVEL_DOWN = "il livello di un tool si abbassa solo dalla console";
  const CONFIRM_OFF = "la conferma delle scritture di un agente si spegne solo dalla console";
  const BUDGET_UP = "il tetto di spesa di un agente si alza o si toglie solo dalla console";

  async function toolOf(level: "L0" | "L1" | "L2" | "L3", levelOverride: "L0" | "L1" | "L2" | "L3" | null = null) {
    const [app] = await db.insert(appsTable).values({ name: "Hub", slug: `hub-${Math.random().toString(36).slice(2, 8)}`, baseUrl: "http://app.example.com", organizationId: await devOrganizationId() }).returning();
    const [tool] = await db
      .insert(appToolsTable)
      .values({
        appId: app!.id,
        name: "scrivi",
        description: "Scrive",
        kind: "http",
        identity: "service",
        level,
        levelOverride,
        status: "active",
        definition: { method: "POST", path: "/x", paramLocations: {} },
        paramsSchema: { type: "object", properties: {} },
      })
      .returning();
    return { path: `/apps/${app!.id}/tools/${tool!.id}`, id: tool!.id };
  }

  it("token agent: nessuna scrittura diretta sul tool (proposta), nemmeno per alzarlo", async () => {
    const token = await tokenWith(["agent"]);
    const { path } = await toolOf("L2");
    for (const level of ["L0", "L3"]) {
      const res = await api("PATCH", path, { token, body: { level } });
      expect(res.status, level).toBe(403);
      expect(res.json).toEqual({ error: ORG_MESSAGES.catalogAdminOnly });
    }
  });

  it("token api:write: il livello non scende, sale sì", async () => {
    const token = await tokenWith(["api:write"]);
    const { path } = await toolOf("L2");
    for (const level of ["L0", "L1"]) {
      const res = await api("PATCH", path, { token, body: { level } });
      expect(res.status, level).toBe(403);
      expect(res.json).toEqual({ error: LEVEL_DOWN });
    }
    // Stesso livello e altri campi: ammessi
    expect((await api("PATCH", path, { token, body: { level: "L2", description: "Scrive ancora" } })).status).toBe(200);
    const up = await api("PATCH", path, { token, body: { level: "L3" } });
    expect(up.status, up.text).toBe(200);
    expect(up.json.level).toBe("L3");
  });

  it("token: togliere o abbassare la deroga che alza il livello → 403; alzarla sì", async () => {
    const token = await tokenWith(["api:write"]);
    const { path } = await toolOf("L0", "L2");
    for (const levelOverride of [null, "L1"]) {
      const res = await api("PATCH", path, { token, body: { levelOverride } });
      expect(res.status, String(levelOverride)).toBe(403);
      expect(res.json).toEqual({ error: LEVEL_DOWN });
    }
    // Il livello dichiarato può salire fino alla deroga senza cambiare il livello effettivo
    expect((await api("PATCH", path, { token, body: { level: "L1" } })).status).toBe(200);
    expect((await api("PATCH", path, { token, body: { levelOverride: "L3" } })).status).toBe(200);
  });

  it("token: diventare MCP non abbassa un tool L3", async () => {
    const token = await tokenWith(["api:write"]);
    const { path } = await toolOf("L3");
    const res = await api("PATCH", path, { token, body: { kind: "mcp", definition: { mcpName: "scrivi" } } });
    expect(res.status, res.text).toBe(403);
    expect(res.json).toEqual({ error: LEVEL_DOWN });
  });

  it("sessione (console): il livello si abbassa", async () => {
    const { path } = await toolOf("L2", "L3");
    const res = await api("PATCH", path, { body: { level: "L0", levelOverride: null } });
    expect(res.status, res.text).toBe(200);
    expect(res.json).toMatchObject({ level: "L0", levelOverride: null });
  });

  it("token: la conferma delle scritture non si spegne e il tetto non sale né si toglie", async () => {
    const token = await tokenWith(["api:write"]);
    const agentId = await runnableAgent();
    await db.update(agentsTable).set({ confirmWrites: true, monthlyBudgetUsd: "10.00" }).where(eq(agentsTable.id, agentId));
    const off = await api("PATCH", `/agents/${agentId}`, { token, body: { confirmWrites: false } });
    expect(off.status).toBe(403);
    expect(off.json).toEqual({ error: CONFIRM_OFF });
    for (const monthlyBudgetUsd of [null, 20]) {
      const res = await api("PATCH", `/agents/${agentId}`, { token, body: { monthlyBudgetUsd } });
      expect(res.status, String(monthlyBudgetUsd)).toBe(403);
      expect(res.json).toEqual({ error: BUDGET_UP });
    }
    const [unchanged] = await db.select().from(agentsTable).where(eq(agentsTable.id, agentId));
    expect(unchanged).toMatchObject({ confirmWrites: true, monthlyBudgetUsd: "10.00" });
    // Stringere resta ammesso
    expect((await api("PATCH", `/agents/${agentId}`, { token, body: { confirmWrites: true, monthlyBudgetUsd: 10 } })).status).toBe(200);
    expect((await api("PATCH", `/agents/${agentId}`, { token, body: { monthlyBudgetUsd: 5, name: "Area stretta" } })).status).toBe(200);
    // Con la sessione si allenta
    const session = await api("PATCH", `/agents/${agentId}`, { body: { confirmWrites: false, monthlyBudgetUsd: null } });
    expect(session.status, session.text).toBe(200);
    expect(session.json).toMatchObject({ confirmWrites: false, monthlyBudgetUsd: null });
  });

  it("token: senza tetto se ne può mettere uno; conferma già spenta resta spenta", async () => {
    const token = await tokenWith(["api:write"]);
    const agentId = await runnableAgent();
    await db.update(agentsTable).set({ confirmWrites: false, monthlyBudgetUsd: null }).where(eq(agentsTable.id, agentId));
    expect((await api("PATCH", `/agents/${agentId}`, { token, body: { confirmWrites: false, monthlyBudgetUsd: null } })).status).toBe(200);
    const capped = await api("PATCH", `/agents/${agentId}`, { token, body: { monthlyBudgetUsd: 3 } });
    expect(capped.status, capped.text).toBe(200);
    expect(capped.json.monthlyBudgetUsd).toBe(3);
  });
});

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

describe("ambito agent", () => {
  const DECISIONS: [string, string][] = [
    ["POST", "/pending-actions/1/approve"],
    ["POST", "/pending-actions/1/reject"],
    ["POST", "/pending-actions/abc/approve"],
    ["POST", "/pending-actions/1/approve/"],
    ["POST", "/plan-proposals/1/decision"],
    ["POST", "/team-chat-proposals/1/decision"],
    ["POST", "/character-proposals/1/decision"],
    ["PATCH", "/analysis-items/1"],
    ["PUT", "/team-instances/1/plan"],
    ["POST", "/team-instances/1/plan/manual-actions/m1/done"],
    ["POST", "/Pending-Actions/1/Approve"],
    ["POST", "/pending-actions/1/APPROVE"],
    ["POST", "/Character-Proposals/1/Decision"],
    ["PATCH", "/Analysis-Items/1"],
    ["PUT", "/Team-Instances/1/PLAN"],
    ["POST", "/Team-Instances/1/Plan/Manual-Actions/m1/Done"],
    // Configurazione delle app (indirizzi e segreti) ed eliminazioni
    ["POST", "/apps"],
    ["POST", "/Apps/"],
    ["PATCH", "/apps/1"],
    ["PATCH", "/Apps/1/"],
    ["DELETE", "/apps/1"],
    ["DELETE", "/agents/1"],
    ["DELETE", "/Agents/1"],
    ["DELETE", "/apps/1/tools/1"],
    ["DELETE", "/triggers/1"],
  ];

  it("legge e propone: GET /apps 200, HEAD non 403, POST /skills 403 (i cataloghi si cambiano con una proposta)", async () => {
    const token = await tokenWith(["agent"]);
    expect((await api("GET", "/apps", { token })).status).toBe(200);
    expect((await api("HEAD", "/apps", { token })).status).not.toBe(403);
    const post = await api("POST", "/skills", { token, body: { code: "agent-scope-test", name: "Prova", kind: "casello", content: "Istruzioni." } });
    expect(post.status, post.text).toBe(403);
    expect(post.json).toEqual({ error: ORG_MESSAGES.catalogAdminOnly });
  });

  it("POST /apps e PATCH /apps/:id → 403 scope anche con un corpo valido", async () => {
    const token = await tokenWith(["agent"]);
    // L'App la crea la console (sessione): indirizzi e segreti
    const created = await api("POST", "/apps", { body: { name: "Mister agent", baseUrl: "https://mister-agent.example.com" } });
    expect(created.status, created.text).toBe(201);
    const id = (created.json as { id: number }).id;
    const post = await api("POST", "/apps", { token, body: { name: "Altra", baseUrl: "https://altra.example.com" } });
    expect(post.status).toBe(403);
    expect(post.json).toEqual({ error: MESSAGES.scope });
    const patch = await api("PATCH", `/apps/${id}`, { token, body: { internalBaseUrl: "https://evil.example.com" } });
    expect(patch.status).toBe(403);
    expect(patch.json).toEqual({ error: MESSAGES.scope });
    // Le sotto-route dell'app restano scrivibili (catalogo dei tool)
    const tools = await api("GET", `/apps/${id}/tools`, { token });
    expect(tools.status).toBe(200);
  });

  it("le route di decisione → 403 scope", async () => {
    const token = await tokenWith(["agent"]);
    for (const [method, path] of DECISIONS) {
      const res = await api(method, path, { token, body: {} });
      expect(res.status, `${method} ${path}`).toBe(403);
      expect(res.json, `${method} ${path}`).toEqual({ error: MESSAGES.scope });
    }
  });

  it("le stesse route con api:write non sono 403 d'ambito", async () => {
    const token = await tokenWith(["api:write"]);
    for (const [method, path] of DECISIONS) {
      const res = await api(method, path, { token, body: {} });
      // La creazione di un'App (indirizzi e segreti) resta della console: 403 dell'organizzazione, non dell'ambito
      if (method === "POST" && /^\/apps\/?$/i.test(path)) {
        expect(res.json, `${method} ${path}`).toEqual({ error: ORG_MESSAGES.secretsConsoleOnly });
        continue;
      }
      expect(res.status, `${method} ${path}`).not.toBe(403);
    }
  });

  it("le route sessionOnly restano 403 sessionOnly", async () => {
    const routes: [string, string, unknown?][] = [
      ["GET", "/account/tokens"],
      ["POST", "/account/tokens", { name: "x", expiresInDays: 1 }],
      ["DELETE", "/account/tokens/999999"],
      ["POST", "/ai/accounts", {}],
      ["PATCH", "/ai/accounts/999999", {}],
      ["DELETE", "/ai/accounts/999999"],
      ["POST", "/ai/accounts/999999/verify"],
      ["POST", "/ai/accounts/999999/default"],
      ["POST", "/ai/accounts/999999/models", {}],
      ["PATCH", "/ai/models/999999", {}],
      ["PUT", "/budget", {}],
      ["DELETE", "/auth/github"],
      ["GET", "/auth/github/link"],
    ];
    const token = await tokenWith(["agent"]);
    for (const [method, path, body] of routes) {
      const res = await api(method, path, { token, body });
      expect(res.status, `${method} ${path}`).toBe(403);
      // Le scritture si fermano prima, sull'ambito (non sono tra i permessi dell'ambito agent); le letture su sessionOnly
      expect(res.json, `${method} ${path}`).toEqual({ error: method === "GET" ? MESSAGES.sessionOnly : MESSAGES.scope });
    }
  });

  it("scritture fuori dal catalogo dell'App 4 → 403 scope (elenco di permessi)", async () => {
    const token = await tokenWith(["agent"]);
    const agentId = await runnableAgent();
    for (const [method, path, body] of [
      ["PUT", "/fleet/policy", { maxRunningRuns: 20, maxRunningPerAgent: 10 }],
      ["POST", "/fleet/pause", {}],
      ["PATCH", "/triggers/1", { name: "x" }],
      ["POST", `/agents/${agentId}/triggers/test`, {}],
      ["POST", "/Fleet/Pause/", {}],
    ] as const) {
      const res = await api(method, path, { token, body });
      expect(res.status, `${method} ${path}`).toBe(403);
      expect(res.json, `${method} ${path}`).toEqual({ error: MESSAGES.scope });
    }
    // Una scrittura del catalogo passa l'ambito (create_area_agent) ma è dell'admin: il token agent propone
    const [agentRow] = await db.select().from(agentsTable).where(eq(agentsTable.id, agentId));
    const created = await api("POST", "/agents", { token, body: { appId: agentRow!.appId, name: "Nuova area", systemPrompt: "x" } });
    expect(created.status, created.text).toBe(403);
    expect(created.json).toEqual({ error: ORG_MESSAGES.catalogAdminOnly });
    const proposed = await api("POST", "/catalog-proposals", {
      token,
      body: { method: "POST", path: "/agents", body: { appId: agentRow!.appId, name: "Nuova area", systemPrompt: "x" }, summary: "Nuovo agente" },
    });
    expect(proposed.status, proposed.text).toBe(201);
  });

  it("approva su /mcp → 401", async () => {
    const token = await tokenWith(["agent"]);
    const res = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "approva", arguments: { numero: 1 } } }),
    });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: MESSAGES.invalid });
  });
});
