import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { db, pool, appsTable, usersTable } from "@workspace/db";
import { APP_NETWORK_MESSAGES } from "../lib/tools/app-network";
import { devOrganizationId } from "../../test/org-fixtures";

// Filtro di rete degli indirizzi delle App al salvataggio (POST e PATCH /apps), sull'app completa con AUTH_DISABLED=true
// (utente di sviluppo amministratore, in sessione). Nessuna deroga del loopback: vale la politica di produzione.

const DEV_EMAIL = "dev@localhost";
const ENV_KEYS = ["AUTH_DISABLED", "ALLOWED_EMAILS", "CASELLO_SECRET_KEY", "APP_INTERNAL_HOSTS", "CASELLO_TEST_ALLOW_LOOPBACK"] as const;
const saved: Record<string, string | undefined> = {};
const NOT_ALLOWED = APP_NETWORK_MESSAGES.notAllowed;
let base: string;
let server: http.Server;
let appId: number;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function api(method: string, path: string, body?: unknown): Promise<{ status: number; text: string; json: any }> {
  const res = await fetch(`${base}/api${path}`, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, text, json: text ? JSON.parse(text) : undefined };
}

beforeAll(async () => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  Object.assign(process.env, { AUTH_DISABLED: "true", ALLOWED_EMAILS: DEV_EMAIL, CASELLO_SECRET_KEY: "a".repeat(64) });
  delete process.env["APP_INTERNAL_HOSTS"];
  delete process.env["CASELLO_TEST_ALLOW_LOOPBACK"];
  const { default: app } = await import("../app");
  server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
  await pool.query("TRUNCATE apps, users CASCADE");
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

beforeEach(async () => {
  await pool.query("TRUNCATE apps, users CASCADE");
  await db.insert(usersTable).values({ email: DEV_EMAIL, name: "Dev" });
  const [app] = await db
    .insert(appsTable)
    .values({ name: "Hub", slug: "hub", baseUrl: "https://hub.example", organizationId: await devOrganizationId() })
    .returning();
  appId = app!.id;
});

describe("PATCH /apps/:id con indirizzi non ammessi dal filtro di rete", () => {
  it("rifiuta metadati, loopback e reti private su ogni campo indirizzo", async () => {
    const cases: [string, string][] = [
      ["internalBaseUrl", "http://169.254.169.254"],
      ["mcpUrl", "http://10.0.0.1/mcp"],
      ["baseUrl", "http://127.0.0.1:8080"],
      ["openapiUrl", "http://192.168.1.10/openapi.json?v=1"],
    ];
    for (const [field, value] of cases) {
      const res = await api("PATCH", `/apps/${appId}`, { [field]: value });
      expect(res.status, `${field} ${res.text}`).toBe(400);
      expect(res.json).toEqual({ error: `${field}: ${NOT_ALLOWED}` });
    }
    const [row] = await db.select().from(appsTable);
    expect(row).toMatchObject({ baseUrl: "https://hub.example", internalBaseUrl: null, mcpUrl: null, openapiUrl: null });
  });

  it("ammette l'host interno predefinito (localhost:3000) e gli indirizzi pubblici", async () => {
    const ok = await api("PATCH", `/apps/${appId}`, { internalBaseUrl: "http://localhost:3000" });
    expect(ok.status, ok.text).toBe(200);
    expect(ok.json.internalBaseUrl).toBe("http://localhost:3000");
    const pub = await api("PATCH", `/apps/${appId}`, { openapiUrl: "https://hub.example/openapi.json?v=2" });
    expect(pub.status, pub.text).toBe(200);
  });
});

describe("POST /apps con indirizzi non ammessi dal filtro di rete", () => {
  it("rifiuta ogni campo indirizzo con il messaggio fisso", async () => {
    const cases: [string, Record<string, string>][] = [
      ["baseUrl", { baseUrl: "http://169.254.169.254" }],
      ["internalBaseUrl", { baseUrl: "https://nuova.example", internalBaseUrl: "http://169.254.169.254" }],
      ["mcpUrl", { baseUrl: "https://nuova.example", mcpUrl: "http://[::1]:9000/mcp" }],
      ["openapiUrl", { baseUrl: "https://nuova.example", openapiUrl: "http://metadata.google.internal/openapi.json" }],
    ];
    for (const [field, body] of cases) {
      const res = await api("POST", "/apps", { name: "Nuova", ...body });
      expect(res.status, `${field} ${res.text}`).toBe(400);
      expect(res.json).toEqual({ error: `${field}: ${NOT_ALLOWED}` });
    }
    expect(await db.select({ id: appsTable.id }).from(appsTable)).toHaveLength(1);
  });
});
