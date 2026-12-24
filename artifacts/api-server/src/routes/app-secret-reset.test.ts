import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { auditEventsTable, db, pool, appsTable, usersTable } from "@workspace/db";
import { eq } from "drizzle-orm";
import { encryptSecret } from "../lib/secrets";
import { devOrganizationId } from "../../test/org-fixtures";
import { useTestLoopback } from "../../test/allow-loopback";

// Segreto di servizio e token GitHub manuale cancellati quando cambia ciò a cui erano legati (spec organizzazioni §6.4):
// origine di un indirizzo o header di servizio per il segreto, repository per il token. App completa con AUTH_DISABLED
// (utente di sviluppo amministratore, in sessione) e deroga del loopback per il finto server MCP.

useTestLoopback();

const DEV_EMAIL = "dev@localhost";
const ENV_KEYS = ["AUTH_DISABLED", "ALLOWED_EMAILS", "CASELLO_SECRET_KEY"] as const;
const saved: Record<string, string | undefined> = {};
let base: string;
let server: http.Server;
let appId: number;
// Importate dopo le variabili d'ambiente: `routes/apps.ts` legge la configurazione del login al caricamento
let serviceSecretResetNeeded: typeof import("./apps").serviceSecretResetNeeded;
let sourceTokenResetNeeded: typeof import("./apps").sourceTokenResetNeeded;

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

async function row() {
  const [r] = await db.select().from(appsTable).where(eq(appsTable.id, appId));
  return r!;
}

beforeAll(async () => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  Object.assign(process.env, { AUTH_DISABLED: "true", ALLOWED_EMAILS: DEV_EMAIL, CASELLO_SECRET_KEY: "a".repeat(64) });
  const { default: app } = await import("../app");
  ({ serviceSecretResetNeeded, sourceTokenResetNeeded } = await import("./apps"));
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
    .values({
      name: "Hub",
      slug: "hub",
      baseUrl: "https://hubup.example/api",
      mcpUrl: "https://hubup.example/mcp",
      serviceAuth: { header: "Authorization", scheme: "Bearer" },
      serviceSecretEnc: encryptSecret("thu_segreto_salvato"),
      sourceType: "github",
      sourceRepo: "ivan/hub",
      sourceTokenEnc: encryptSecret("ghp_tokensalvato"),
      organizationId: await devOrganizationId(),
    })
    .returning();
  appId = app!.id;
});

describe("PATCH /apps/:id: segreto di servizio cancellato al cambio d'indirizzo", () => {
  it("cambio d'origine del server MCP senza segreto nuovo: cancellato, e la lista degli strumenti non lo manda", async () => {
    const headers: http.IncomingHttpHeaders[] = [];
    const fake = http.createServer((req, res) => {
      headers.push(req.headers);
      req.resume();
      res.writeHead(500).end();
    });
    await new Promise<void>((r) => fake.listen(0, "127.0.0.1", r));
    try {
      const url = `http://127.0.0.1:${(fake.address() as AddressInfo).port}/mcp`;
      const res = await api("PATCH", `/apps/${appId}`, { mcpUrl: url });
      expect(res.status, res.text).toBe(200);
      expect(res.json.serviceSecretSet).toBe(false);
      expect((await row()).serviceSecretEnc).toBeNull();
      const refresh = await api("POST", `/apps/${appId}/mcp-tools/refresh`);
      expect(refresh.status, refresh.text).toBe(502);
      expect(headers.length).toBeGreaterThan(0);
      for (const h of headers) expect(h["authorization"]).toBeUndefined();
    } finally {
      fake.closeAllConnections();
      await new Promise<void>((r) => fake.close(() => r()));
    }
  });

  it("con un segreto nuovo nella stessa richiesta resta impostato (il nuovo)", async () => {
    const res = await api("PATCH", `/apps/${appId}`, { mcpUrl: "https://altro.example/mcp", serviceSecret: "nuovo" });
    expect(res.status, res.text).toBe(200);
    expect(res.json.serviceSecretSet).toBe(true);
    expect((await row()).serviceSecretEnc).not.toBeNull();
  });

  it("stessa origine con percorso diverso: resta; schema o porta diversi: cancellato", async () => {
    const same = await api("PATCH", `/apps/${appId}`, { baseUrl: "https://hubup.example/v2", mcpUrl: "https://HUBUP.example:443/mcp2" });
    expect(same.status, same.text).toBe(200);
    expect(same.json.serviceSecretSet).toBe(true);
    const scheme = await api("PATCH", `/apps/${appId}`, { baseUrl: "http://hubup.example/v2" });
    expect(scheme.status, scheme.text).toBe(200);
    expect(scheme.json.serviceSecretSet).toBe(false);
  });

  it("cambio di porta e indirizzo interno aggiunto: cancellato", async () => {
    const port = await api("PATCH", `/apps/${appId}`, { baseUrl: "https://hubup.example:8443/api" });
    expect(port.json.serviceSecretSet).toBe(false);
    await db.update(appsTable).set({ serviceSecretEnc: encryptSecret("x") }).where(eq(appsTable.id, appId));
    const internal = await api("PATCH", `/apps/${appId}`, { internalBaseUrl: "http://localhost:3000" });
    expect(internal.status, internal.text).toBe(200);
    expect(internal.json.serviceSecretSet).toBe(false);
  });

  it("header di servizio: stesso header con schema diverso resta, header diverso cancella", async () => {
    const scheme = await api("PATCH", `/apps/${appId}`, { serviceAuth: { header: "authorization", scheme: null } });
    expect(scheme.status, scheme.text).toBe(200);
    expect(scheme.json.serviceSecretSet).toBe(true);
    const header = await api("PATCH", `/apps/${appId}`, { serviceAuth: { header: "X-Api-Key", scheme: null } });
    expect(header.status, header.text).toBe(200);
    expect(header.json.serviceSecretSet).toBe(false);
  });

  it("una PATCH del solo nome non tocca segreto né token", async () => {
    const res = await api("PATCH", `/apps/${appId}`, { name: "Hub 2", baseUrl: "https://hubup.example/api" });
    expect(res.status, res.text).toBe(200);
    expect(res.json).toMatchObject({ serviceSecretSet: true, sourceTokenSet: true });
  });
});

describe("PATCH /apps/:id: token GitHub manuale cancellato al cambio di repository", () => {
  it("repository cambiato senza token: cancellato; con un token nuovo: resta impostato", async () => {
    const without = await api("PATCH", `/apps/${appId}`, { sourceRepo: "ivan/altro" });
    expect(without.status, without.text).toBe(200);
    expect(without.json.sourceTokenSet).toBe(false);
    const withToken = await api("PATCH", `/apps/${appId}`, { sourceRepo: "ivan/terzo", sourceToken: "ghp_nuovo" });
    expect(withToken.status, withToken.text).toBe(200);
    expect(withToken.json.sourceTokenSet).toBe(true);
    // Stesso repository (anche con spazi): resta
    const same = await api("PATCH", `/apps/${appId}`, { sourceRepo: " ivan/terzo " });
    expect(same.json.sourceTokenSet).toBe(true);
  });
});

describe("registro delle azioni", () => {
  async function lastUpdate() {
    for (let i = 0; i < 50; i++) {
      const events = await db.select().from(auditEventsTable).where(eq(auditEventsTable.action, "app.update"));
      if (events.length > 0) return events[events.length - 1]!;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error("evento app.update non scritto");
  }

  it("app.update dice quali segreti si sono cancellati, solo booleani", async () => {
    await pool.query("DELETE FROM audit_events");
    const res = await api("PATCH", `/apps/${appId}`, { mcpUrl: "https://altro.example/mcp", sourceRepo: "ivan/altro" });
    expect(res.status, res.text).toBe(200);
    const event = await lastUpdate();
    expect(event.detail).toMatchObject({ serviceSecretCleared: true, sourceTokenCleared: true, serviceSecretChanged: false });
    expect(JSON.stringify(event.detail)).not.toContain("altro");
  });

  it("senza nulla da cancellare (segreto già assente) non segna la cancellazione", async () => {
    await db.update(appsTable).set({ serviceSecretEnc: null, sourceTokenEnc: null }).where(eq(appsTable.id, appId));
    await pool.query("DELETE FROM audit_events");
    const res = await api("PATCH", `/apps/${appId}`, { mcpUrl: "https://altro.example/mcp", sourceRepo: "ivan/altro" });
    expect(res.status, res.text).toBe(200);
    const event = await lastUpdate();
    expect(event.detail).not.toHaveProperty("serviceSecretCleared");
    expect(event.detail).not.toHaveProperty("sourceTokenCleared");
  });
});

describe("serviceSecretResetNeeded e sourceTokenResetNeeded (pure)", () => {
  const current = {
    baseUrl: "https://hubup.example/api",
    internalBaseUrl: null,
    mcpUrl: "https://hubup.example/mcp",
    serviceAuth: { header: "Authorization", scheme: "Bearer" },
    sourceRepo: "ivan/hub",
  } as unknown as Parameters<typeof serviceSecretResetNeeded>[1];

  it("origine: schema, host minuscolo e porta effettiva; null contro valore", () => {
    expect(serviceSecretResetNeeded({ baseUrl: "https://HUBUP.example:443/x" }, current)).toBe(false);
    expect(serviceSecretResetNeeded({ baseUrl: "http://hubup.example/api" }, current)).toBe(true);
    expect(serviceSecretResetNeeded({ baseUrl: "https://hubup.example:8443/api" }, current)).toBe(true);
    expect(serviceSecretResetNeeded({ internalBaseUrl: "http://localhost:3000" }, current)).toBe(true);
    expect(serviceSecretResetNeeded({ internalBaseUrl: null }, current)).toBe(false);
    expect(serviceSecretResetNeeded({ mcpUrl: null }, current)).toBe(true);
    expect(serviceSecretResetNeeded({ mcpUrl: "https://altro.example/mcp", serviceSecret: "n" }, current)).toBe(false);
    expect(serviceSecretResetNeeded({ mcpUrl: "https://altro.example/mcp", serviceSecret: null }, current)).toBe(false);
    expect(serviceSecretResetNeeded({ name: "x" }, current)).toBe(false);
  });

  it("header di servizio senza maiuscole; togliere l'autenticazione conta come cambio", () => {
    expect(serviceSecretResetNeeded({ serviceAuth: { header: "AUTHORIZATION", scheme: null } }, current)).toBe(false);
    expect(serviceSecretResetNeeded({ serviceAuth: { header: "X-Key", scheme: "Bearer" } }, current)).toBe(true);
    expect(serviceSecretResetNeeded({ serviceAuth: null }, current)).toBe(true);
  });

  it("repository: cambiato senza token non vuoto", () => {
    expect(sourceTokenResetNeeded({ sourceRepo: "ivan/altro" }, current)).toBe(true);
    expect(sourceTokenResetNeeded({ sourceRepo: "ivan/altro", sourceToken: "  " }, current)).toBe(true);
    expect(sourceTokenResetNeeded({ sourceRepo: "ivan/altro", sourceToken: "ghp_x" }, current)).toBe(false);
    expect(sourceTokenResetNeeded({ sourceRepo: " ivan/hub " }, current)).toBe(false);
    expect(sourceTokenResetNeeded({ sourceRepo: null }, current)).toBe(true);
    expect(sourceTokenResetNeeded({}, current)).toBe(false);
  });
});
