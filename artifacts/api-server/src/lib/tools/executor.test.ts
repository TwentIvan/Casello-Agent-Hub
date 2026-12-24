import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { encryptSecret } from "../secrets";
import { logger } from "../logger";
import { APP_NETWORK_MESSAGES } from "./app-network";
import { useTestLoopback } from "../../../test/allow-loopback";
import { buildHttpRequest, executeTool, MAX_RESPONSE_BYTES, ToolError } from "./executor";
import type { AppConnection, CatalogTool, HttpDefinition } from "./types";

const VALID_KEY = "0123456789abcdef".repeat(4);

interface Recorded {
  method: string;
  url: string;
  headers: IncomingMessage["headers"];
  body: string;
}

// Server HTTP locale (127.0.0.1): registra le richieste e risponde secondo il percorso; la deroga del loopback vale per
// tutto il file, tranne i test del filtro di rete in fondo
useTestLoopback();
let server: Server;
let origin: string;
const requests: Recorded[] = [];

function handle(req: IncomingMessage, res: ServerResponse, body: string): void {
  requests.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers, body });
  const url = req.url ?? "";
  if (url.startsWith("/slow")) return; // non risponde mai
  if (url.startsWith("/stall")) {
    // header e parte del corpo, poi più nulla
    res.writeHead(200, { "content-type": "application/json" });
    res.write('{"parziale":');
    return;
  }
  if (url.startsWith("/big")) {
    res.writeHead(200, { "content-type": "application/octet-stream" });
    const chunk = Buffer.alloc(64 * 1024, 120);
    let sent = 0;
    const write = (): void => {
      while (sent < 2 * 1024 * 1024) {
        sent += chunk.length;
        if (!res.write(chunk)) {
          res.once("drain", write);
          return;
        }
      }
      res.end();
    };
    res.on("error", () => {});
    write();
    return;
  }
  if (url.startsWith("/redirect")) {
    res.writeHead(302, { location: "http://evil.example/" });
    res.end();
    return;
  }
  if (url.startsWith("/missing")) {
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "Squadra non trovata" }));
    return;
  }
  // L'app rimanda le credenziali ricevute (errore e successo)
  if (url.startsWith("/echo401")) {
    res.writeHead(401, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: `credenziali rifiutate: ${req.headers.authorization ?? req.headers["x-api-key"]}` }));
    return;
  }
  if (url.startsWith("/echo-text-401")) {
    res.writeHead(401, { "content-type": "text/plain" });
    res.end(`no: ${req.headers.authorization}`);
    return;
  }
  if (url.startsWith("/echo-escaped")) {
    // Il token rimandato con gli escape JSON "\/" e "\uXXXX": JSON valido, il testo non contiene il token in chiaro
    const tok = String(req.headers.authorization ?? "").replace(/^Bearer /, "");
    const slash = tok.replace(/\//g, "\\/");
    const unicode = [...tok].map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`).join("");
    res.writeHead(200, { "content-type": "application/json" });
    res.end(`{"a":"${slash}","b":"${unicode}"}`);
    return;
  }
  if (url.startsWith("/echo")) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ auth: req.headers.authorization ?? null, key: req.headers["x-api-key"] ?? null }));
    return;
  }
  if (url.startsWith("/composite/team")) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ id: 7, info: { code: "abc" }, token: req.headers.authorization ?? null }));
    return;
  }
  if (url.startsWith("/composite/members")) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ path: url, received: body ? (JSON.parse(body) as unknown) : null }));
    return;
  }
  if (url.startsWith("/players")) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify([{ id: 1, nome: "Rossi", extra: "x" }]));
    return;
  }
  if (url.startsWith("/jsonlarge")) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify([{ id: 1, nome: "Rossi", extra: "x".repeat(30_000), token: req.headers.authorization ?? null }]));
    return;
  }
  if (url.startsWith("/text")) {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("y".repeat(30_000));
    return;
  }
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ ok: true }));
}

beforeAll(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => handle(req, res, Buffer.concat(chunks).toString("utf8")));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  requests.length = 0;
});

function conn(overrides: Partial<AppConnection> = {}): AppConnection {
  return {
    baseUrl: "https://app.example.com",
    internalBaseUrl: origin,
    userAuth: { header: "Authorization", scheme: "Bearer" },
    serviceAuth: null,
    serviceSecretEnc: null,
    mcpUrl: null,
    ...overrides,
  };
}

function tool(
  definition: HttpDefinition,
  paramsSchema: Record<string, unknown> = { type: "object", properties: {} },
  overrides: Partial<CatalogTool> = {},
): CatalogTool {
  return {
    id: 1,
    appId: 1,
    name: "tool_di_prova",
    description: null,
    kind: "http",
    identity: "user",
    level: "L0",
    levelOverride: null,
    status: "active",
    paramsSchema,
    definition,
    evidence: null,
    needsVerification: false,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

const teamTool = tool(
  { method: "GET", path: "/api/teams/{teamId}", paramLocations: { teamId: "path" } },
  { type: "object", properties: { teamId: { type: "string" } }, required: ["teamId"] },
);

describe("buildHttpRequest", () => {
  it("sostituisce e codifica i parametri di percorso", () => {
    const { url } = buildHttpRequest(conn(), teamTool, { teamId: "../../admin?x=1#y" }, "tok");
    expect(url).toBe(`${origin}/api/teams/..%2F..%2Fadmin%3Fx%3D1%23y`);
  });

  it("rifiuta valori di percorso \".\", \"..\" e vuoti", () => {
    for (const teamId of [".", "..", ""]) {
      expect(() => buildHttpRequest(conn(), teamTool, { teamId }, "tok")).toThrow(ToolError);
    }
  });

  it("rifiuta GET con parametri body (definizione non valida)", () => {
    const t = tool({ method: "GET", path: "/x", paramLocations: { q: "body" } });
    expect(() => buildHttpRequest(conn(), t, { q: "a" }, "tok")).toThrow(/definizione/);
  });

  it("manda gli header fissi dell'app; autenticazione e accept non si sovrascrivono", () => {
    const c = conn({
      extraHeaders: [
        { name: "X-Organization-Id", value: "3f1c2b7a-9d4e-4c1a-8b2f-0a1b2c3d4e5f" },
        { name: "X-Organization-Scope", value: "all" },
        { name: "authorization", value: "Bearer intruso" },
        { name: "Accept", value: "text/html" },
      ],
    });
    const { init, secrets } = buildHttpRequest(c, teamTool, { teamId: "1" }, "tok");
    const headers = init.headers as Headers;
    expect(headers.get("x-organization-id")).toBe("3f1c2b7a-9d4e-4c1a-8b2f-0a1b2c3d4e5f");
    expect(headers.get("x-organization-scope")).toBe("all");
    expect(headers.get("authorization")).toBe("Bearer tok");
    expect(headers.get("accept")).toBe("application/json");
    expect(secrets).not.toContain("all");
  });

  it("header fissi anche con l'identità di servizio", () => {
    process.env["CASELLO_SECRET_KEY"] = VALID_KEY;
    const c = conn({
      serviceAuth: { header: "X-Api-Key", scheme: null },
      serviceSecretEnc: encryptSecret("segreto-servizio"),
      extraHeaders: [{ name: "X-Organization-Id", value: "42" }, { name: "x-api-key", value: "intruso" }],
    });
    const { init } = buildHttpRequest(c, tool(teamTool.definition as HttpDefinition, teamTool.paramsSchema, { identity: "service" }), { teamId: "1" });
    const headers = init.headers as Headers;
    expect(headers.get("x-organization-id")).toBe("42");
    expect(headers.get("x-api-key")).toBe("segreto-servizio");
  });

  it("non espone il token nei messaggi di errore", () => {
    try {
      buildHttpRequest(conn(), teamTool, { teamId: "1" }, "tok\r\nX-Evil: segreto-123");
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(ToolError);
      expect((err as Error).message).not.toContain("segreto-123");
    }
  });
});

describe("executeTool", () => {
  describe("raw", () => {
    const bigTool = tool(
      { method: "GET", path: "/jsonlarge", paramLocations: {}, responseFields: ["id"] },
      { type: "object", properties: {} },
    );

    it("senza raw la risposta è proiettata e troncata", async () => {
      const res = await executeTool({ conn: conn(), tool: bigTool, args: {}, userToken: "tok-segreto-1" });
      expect(res.content).toBe('[{"id":1}]');
    });

    it("con raw: corpo completo, senza proiezione né troncamento, credenziali oscurate", async () => {
      const res = await executeTool({ conn: conn(), tool: bigTool, args: {}, userToken: "tok-segreto-1", raw: true });
      expect(res.ok).toBe(true);
      expect(res.content.length).toBeGreaterThan(20_000);
      expect(res.content).toContain("Rossi");
      expect(res.content).not.toContain("tok-segreto-1");
      expect(res.content).not.toContain("troncata");
    });

    it("con raw: il token rimandato con escape JSON (\\/ e \\u) è oscurato", async () => {
      const escTool = tool({ method: "GET", path: "/echo-escaped", paramLocations: {} }, { type: "object", properties: {} });
      const token = "tok/segreto/12345";
      const res = await executeTool({ conn: conn(), tool: escTool, args: {}, userToken: token, raw: true });
      expect(res.ok).toBe(true);
      const parsed = JSON.parse(res.content) as { a: string; b: string };
      expect(parsed.a).not.toContain(token);
      expect(parsed.b).not.toContain(token);
      expect(res.content).not.toContain(token);
    });
  });

  let previousKey: string | undefined;
  beforeEach(() => {
    previousKey = process.env["CASELLO_SECRET_KEY"];
    process.env["CASELLO_SECRET_KEY"] = VALID_KEY;
  });
  afterEach(() => {
    if (previousKey === undefined) delete process.env["CASELLO_SECRET_KEY"];
    else process.env["CASELLO_SECRET_KEY"] = previousKey;
  });

  it("sostituisce e codifica i parametri di percorso", async () => {
    const r = await executeTool({
      conn: conn(),
      tool: teamTool,
      args: { teamId: "../../admin?x=1#y" },
      userToken: "tok",
    });
    expect(r.ok).toBe(true);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url).toBe("/api/teams/..%2F..%2Fadmin%3Fx%3D1%23y");
    expect(requests[0]!.headers.host).toBe(new URL(origin).host);
  });

  it("un URL completo nel parametro non cambia host", async () => {
    const r = await executeTool({
      conn: conn(),
      tool: teamTool,
      args: { teamId: "http://evil.example/" },
      userToken: "tok",
    });
    expect(r.ok).toBe(true);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url).toBe("/api/teams/http%3A%2F%2Fevil.example%2F");
    expect(requests[0]!.headers.host).toBe(new URL(origin).host);
  });

  it("unisce base con prefisso e slash", async () => {
    const t = tool(
      { method: "GET", path: "/teams/{id}", paramLocations: { id: "path" } },
      { type: "object", properties: { id: { type: "integer" } }, required: ["id"] },
    );
    const r = await executeTool({
      conn: conn({ internalBaseUrl: `${origin}/api/` }),
      tool: t,
      args: { id: 7 },
      userToken: "tok",
    });
    expect(r.ok).toBe(true);
    expect(requests[0]!.url).toBe("/api/teams/7");
  });

  it("usa baseUrl quando internalBaseUrl manca", async () => {
    const r = await executeTool({
      conn: conn({ baseUrl: `${origin}/`, internalBaseUrl: null }),
      tool: teamTool,
      args: { teamId: "3" },
      userToken: "tok",
    });
    expect(r.ok).toBe(true);
    expect(requests[0]!.url).toBe("/api/teams/3");
  });

  it("query e body", async () => {
    const t = tool(
      {
        method: "POST",
        path: "/api/teams/{teamId}/players",
        paramLocations: { teamId: "path", ruolo: "query", tag: "query", nome: "body", eta: "body" },
      },
      {
        type: "object",
        properties: {
          teamId: { type: "string" },
          ruolo: { type: "string" },
          tag: { type: "array", items: { type: "string" } },
          nome: { type: "string" },
          eta: { type: "integer" },
        },
        required: ["teamId"],
      },
      { level: "L1" },
    );
    const r = await executeTool({
      conn: conn(),
      tool: t,
      args: { teamId: "5", ruolo: "P&C", tag: ["a", "b"], nome: "Rossi", eta: 30 },
      userToken: "tok",
    });
    expect(r.ok).toBe(true);
    const req = requests[0]!;
    expect(req.method).toBe("POST");
    const url = new URL(req.url, origin);
    expect(url.pathname).toBe("/api/teams/5/players");
    expect(url.searchParams.get("ruolo")).toBe("P&C");
    expect(url.searchParams.getAll("tag")).toEqual(["a", "b"]);
    expect(req.headers["content-type"]).toContain("application/json");
    expect(JSON.parse(req.body)).toEqual({ nome: "Rossi", eta: 30 });
  });

  it("GET non invia body", async () => {
    await executeTool({ conn: conn(), tool: teamTool, args: { teamId: "1" }, userToken: "tok" });
    expect(requests[0]!.body).toBe("");
    expect(requests[0]!.headers["content-type"]).toBeUndefined();
  });

  it("identità utente", async () => {
    const r = await executeTool({
      conn: conn(),
      tool: teamTool,
      args: { teamId: "1" },
      userToken: "tok-utente",
    });
    expect(r.ok).toBe(true);
    expect(requests[0]!.headers.authorization).toBe("Bearer tok-utente");
  });

  it("identità utente senza token: errore e nessuna richiesta", async () => {
    const r = await executeTool({ conn: conn(), tool: teamTool, args: { teamId: "1" } });
    expect(r.ok).toBe(false);
    expect(r.content).toContain("token utente mancante");
    expect(requests).toHaveLength(0);
  });

  it("identità utente senza configurazione di autenticazione", async () => {
    const r = await executeTool({
      conn: conn({ userAuth: null }),
      tool: teamTool,
      args: { teamId: "1" },
      userToken: "tok",
    });
    expect(r.ok).toBe(false);
    expect(r.content).toContain("autenticazione utente non configurata");
    expect(requests).toHaveLength(0);
  });

  it("identità servizio", async () => {
    const t = { ...teamTool, identity: "service" as const };
    const r = await executeTool({
      conn: conn({
        userAuth: null,
        serviceAuth: { header: "X-Api-Key", scheme: null },
        serviceSecretEnc: encryptSecret("segreto-di-servizio"),
      }),
      tool: t,
      args: { teamId: "1" },
      userToken: "tok-utente",
    });
    expect(r.ok).toBe(true);
    expect(requests[0]!.headers["x-api-key"]).toBe("segreto-di-servizio");
    expect(requests[0]!.headers.authorization).toBeUndefined();
  });

  it("identità servizio senza segreto: errore e nessuna richiesta", async () => {
    const t = { ...teamTool, identity: "service" as const };
    const r = await executeTool({
      conn: conn({ serviceAuth: { header: "X-Api-Key", scheme: null }, serviceSecretEnc: null }),
      tool: t,
      args: { teamId: "1" },
    });
    expect(r.ok).toBe(false);
    expect(r.content).toContain("segreto di servizio");
    expect(requests).toHaveLength(0);
  });

  it("argomenti non validi: errore e nessuna richiesta", async () => {
    const r = await executeTool({ conn: conn(), tool: teamTool, args: { teamId: 5 }, userToken: "tok" });
    expect(r.ok).toBe(false);
    expect(r.content).toContain("teamId");
    expect(requests).toHaveLength(0);
    const r2 = await executeTool({ conn: conn(), tool: teamTool, args: {}, userToken: "tok" });
    expect(r2.ok).toBe(false);
    expect(requests).toHaveLength(0);
  });

  it("timeout", async () => {
    const t = tool({ method: "GET", path: "/slow", paramLocations: {} });
    const r = await executeTool({ conn: conn(), tool: t, args: {}, userToken: "tok", timeoutMs: 200 });
    expect(r.ok).toBe(false);
    expect(r.content).toContain("timeout");
  });

  it("risposta troppo grande", async () => {
    const t = tool({ method: "GET", path: "/big", paramLocations: {} });
    const r = await executeTool({ conn: conn(), tool: t, args: {}, userToken: "tok" });
    expect(r.ok).toBe(false);
    expect(r.content).toContain(String(MAX_RESPONSE_BYTES));
  });

  it("redirect", async () => {
    const t = tool({ method: "GET", path: "/redirect", paramLocations: {} });
    const r = await executeTool({ conn: conn(), tool: t, args: {}, userToken: "tok" });
    expect(r.ok).toBe(false);
    expect(r.status).toBe(302);
    expect(requests).toHaveLength(1);
  });

  it("responseFields", async () => {
    const t = tool({ method: "GET", path: "/players", paramLocations: {}, responseFields: ["nome"] });
    const r = await executeTool({ conn: conn(), tool: t, args: {}, userToken: "tok" });
    expect(r).toEqual({ ok: true, status: 200, content: '[{"nome":"Rossi"}]' });
  });

  it("risposta testuale troncata", async () => {
    const t = tool({ method: "GET", path: "/text", paramLocations: {} });
    const r = await executeTool({ conn: conn(), tool: t, args: {}, userToken: "tok" });
    expect(r.ok).toBe(true);
    expect(r.content.length).toBeLessThan(20_100);
    expect(r.content).toContain("troncat");
  });

  it("errore HTTP", async () => {
    const t = tool({ method: "GET", path: "/missing", paramLocations: {} });
    const r = await executeTool({ conn: conn(), tool: t, args: {}, userToken: "tok" });
    expect(r.ok).toBe(false);
    expect(r.status).toBe(404);
    expect(r.content).toBe("HTTP 404: Squadra non trovata");
  });

  it("tool ui e composite non eseguiti dal server", async () => {
    const ui = await executeTool({
      conn: conn(),
      tool: { ...teamTool, kind: "ui", definition: { action: "apri" } },
      args: {},
    });
    expect(ui.ok).toBe(false);
    expect(ui.content).toContain("eseguito dal client");
    // Un composto senza passi collegati (`resolveCompositeTools`) non si esegue
    const comp = await executeTool({
      conn: conn(),
      tool: { ...teamTool, kind: "composite", definition: { steps: [{ tool: "a", args: {} }], output: {} } },
      args: { teamId: "1" },
    });
    expect(comp.ok).toBe(false);
    expect(comp.content).toBe("passi del tool composto non disponibili");
    expect(requests).toHaveLength(0);
  });

  describe("tool composite", () => {
    const readTeam = tool(
      { method: "GET", path: "/composite/team/{teamId}", paramLocations: { teamId: "path" } },
      { type: "object", properties: { teamId: { type: "string" } }, required: ["teamId"] },
      { name: "leggi_squadra" },
    );
    const addMember = tool(
      { method: "POST", path: "/composite/members/{teamId}", paramLocations: { teamId: "path" } },
      {
        type: "object",
        properties: { teamId: { type: "integer" }, nome: { type: "string" }, codice: { type: "string" }, ruolo: { type: "string" } },
        required: ["teamId", "nome"],
      },
      { name: "aggiungi_membro", level: "L1" },
    );
    function composite(definition: unknown, steps: CatalogTool[] = [readTeam, addMember]): CatalogTool {
      return tool(definition as HttpDefinition, {
        type: "object",
        properties: { squadra: { type: "string" }, nome: { type: "string" } },
        required: ["squadra", "nome"],
      }, { name: "aggiungi_alla_squadra", kind: "composite", compositeSteps: steps });
    }
    const definition = {
      steps: [
        { tool: "leggi_squadra", args: { teamId: "$input.squadra" } },
        { tool: "aggiungi_membro", args: { teamId: "$steps.0.id", nome: "$input.nome", codice: "$steps.0.info.code", ruolo: "$$membro", assente: "$steps.0.manca" } },
      ],
      output: { squadra: "$steps.0.id", esito: "$steps.1.received", fonte: "app" },
    };

    it("esegue due passi http in ordine, con i riferimenti tipizzati, e combina l'output", async () => {
      const r = await executeTool({ conn: conn(), tool: composite(definition), args: { squadra: "12", nome: "Rossi" }, userToken: "tok-segreto" });
      expect(r).toMatchObject({ ok: true, status: 200 });
      expect(requests.map((q) => `${q.method} ${q.url}`)).toEqual(["GET /composite/team/12", "POST /composite/members/7"]);
      expect(requests[1]!.headers.authorization).toBe("Bearer tok-segreto");
      expect(JSON.parse(r.content)).toEqual({
        squadra: 7,
        esito: { nome: "Rossi", codice: "abc", ruolo: "$membro" },
        fonte: "app",
      });
    });

    it("output vuoto: risultato dell'ultimo passo, con le credenziali oscurate", async () => {
      const def = { steps: [{ tool: "leggi_squadra", args: { teamId: "$input.squadra" } }], output: {} };
      const r = await executeTool({ conn: conn(), tool: composite(def, [readTeam]), args: { squadra: "1", nome: "x" }, userToken: "tok-segreto" });
      expect(r.ok).toBe(true);
      expect(r.content).not.toContain("tok-segreto");
      expect(JSON.parse(r.content)).toMatchObject({ id: 7, token: "***" });
    });

    it("si ferma al primo passo fallito e dice quale", async () => {
      const missing = tool({ method: "GET", path: "/missing", paramLocations: {} }, undefined, { name: "manca" });
      const def = { steps: [{ tool: "manca", args: {} }, { tool: "leggi_squadra", args: { teamId: "1" } }], output: {} };
      const r = await executeTool({ conn: conn(), tool: composite(def, [missing, readTeam]), args: { squadra: "1", nome: "x" }, userToken: "t" });
      expect(r).toEqual({ ok: false, status: 404, content: "passo 0 (manca): HTTP 404: Squadra non trovata" });
      expect(requests).toHaveLength(1);
    });

    it("valida gli argomenti del composto e quelli di ogni passo", async () => {
      const bad = await executeTool({ conn: conn(), tool: composite(definition), args: { squadra: "1" }, userToken: "t" });
      expect(bad.content).toBe('argomenti non validi: parametro "nome" obbligatorio mancante');
      // Il passo 1 riceve teamId come stringa: lo schema del passo vuole un intero
      const def = { steps: [{ tool: "aggiungi_membro", args: { teamId: "$input.squadra", nome: "$input.nome" } }], output: {} };
      const r = await executeTool({ conn: conn(), tool: composite(def, [addMember]), args: { squadra: "1", nome: "x" }, userToken: "t" });
      expect(r.ok).toBe(false);
      expect(r.content).toMatch(/^passo 0 \(aggiungi_membro\): argomenti non validi/);
      expect(requests).toHaveLength(0);
    });

    it("rifiuta passi non http/mcp o vietati e definizioni non valide", async () => {
      const ui = { ...readTeam, kind: "ui" as const, definition: { action: "apri" } };
      const def = { steps: [{ tool: "leggi_squadra", args: {} }], output: {} };
      const r1 = await executeTool({ conn: conn(), tool: composite(def, [ui]), args: { squadra: "1", nome: "x" } });
      expect(r1.content).toBe("passo 0 (leggi_squadra): tool non utilizzabile in un tool composto");
      const l3 = { ...readTeam, levelOverride: "L3" as const };
      const r2 = await executeTool({ conn: conn(), tool: composite(def, [l3]), args: { squadra: "1", nome: "x" } });
      expect(r2.ok).toBe(false);
      const r3 = await executeTool({
        conn: conn(),
        tool: composite({ steps: [{ tool: "leggi_squadra", args: { teamId: "$steps.0.id" } }], output: {} }, [readTeam]),
        args: { squadra: "1", nome: "x" },
      });
      expect(r3.content).toMatch(/^definizione del tool non valida: definition\.steps\.0\.args\.teamId: /);
      expect(requests).toHaveLength(0);
    });

    it("tempo massimo complessivo e annullamento", async () => {
      const slow = tool({ method: "GET", path: "/slow", paramLocations: {} }, undefined, { name: "lento" });
      const def = { steps: [{ tool: "lento", args: {} }, { tool: "leggi_squadra", args: { teamId: "1" } }], output: {} };
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 50);
      const r = await executeTool({ conn: conn(), tool: composite(def, [slow, readTeam]), args: { squadra: "1", nome: "x" }, userToken: "t", signal: controller.signal });
      expect(r.ok).toBe(false);
      expect(r.content).toMatch(/^passo 0 \(lento\): /);
      expect(requests.map((q) => q.url)).toEqual(["/slow"]);
    });
  });

  it("errore di rete non lancia e non espone il token", async () => {
    const r = await executeTool({
      conn: conn({ internalBaseUrl: "http://127.0.0.1:1" }),
      tool: teamTool,
      args: { teamId: "1" },
      userToken: "tok-riservato",
    });
    expect(r.ok).toBe(false);
    expect(r.content).not.toContain("tok-riservato");
  });

  it("parametri non previsti dallo schema: errore e nessuna richiesta", async () => {
    const t = tool(
      { method: "POST", path: "/api/teams", paramLocations: { nome: "body" } },
      { type: "object", properties: { nome: { type: "string" } }, required: ["nome"] },
      { level: "L1" },
    );
    const r = await executeTool({
      conn: conn(),
      tool: t,
      args: { nome: "Rossi", role: "admin", ownerId: 1 },
      userToken: "tok",
    });
    expect(r.ok).toBe(false);
    expect(r.content).toContain("parametri non previsti: role, ownerId");
    expect(requests).toHaveLength(0);
    const ok = await executeTool({ conn: conn(), tool: t, args: { nome: "Rossi" }, userToken: "tok" });
    expect(ok.ok).toBe(true);
    expect(JSON.parse(requests[0]!.body)).toEqual({ nome: "Rossi" });
  });

  it("nomi come constructor non risolvono membri di Object.prototype", async () => {
    const t = tool(
      { method: "GET", path: "/api/x", paramLocations: JSON.parse('{"constructor":"query"}') as HttpDefinition["paramLocations"] },
      { type: "object", properties: { constructor: { type: "string" } } },
    );
    const r = await executeTool({ conn: conn(), tool: t, args: { constructor: "abc" }, userToken: "tok" });
    expect(r.ok).toBe(true);
    expect(new URL(requests[0]!.url, origin).searchParams.get("constructor")).toBe("abc");
    // Dichiarato ma assente: nessun valore ereditato finisce nella query
    const r2 = await executeTool({ conn: conn(), tool: t, args: {}, userToken: "tok" });
    expect(r2.ok).toBe(true);
    expect(requests[1]!.url).toBe("/api/x");
  });

  it("body con chiave __proto__ dichiarata", async () => {
    const t = tool(
      { method: "POST", path: "/api/x", paramLocations: JSON.parse('{"__proto__":"body"}') as HttpDefinition["paramLocations"] },
      JSON.parse('{"type":"object","properties":{"__proto__":{"type":"string"}}}') as Record<string, unknown>,
      { level: "L1" },
    );
    const args = JSON.parse('{"__proto__":"v"}') as Record<string, unknown>;
    const r = await executeTool({ conn: conn(), tool: t, args, userToken: "tok" });
    expect(r.ok).toBe(true);
    expect(requests[0]!.body).toBe('{"__proto__":"v"}');
  });

  it("valore di percorso non codificabile (surrogato isolato)", async () => {
    const r = await executeTool({ conn: conn(), tool: teamTool, args: { teamId: "a\uD800b" }, userToken: "tok" });
    expect(r).toEqual({ ok: false, content: 'parametro "teamId": valore non codificabile' });
    expect(requests).toHaveLength(0);
  });

  it("timeout durante la lettura del corpo", async () => {
    const t = tool({ method: "GET", path: "/stall", paramLocations: {} });
    const start = Date.now();
    const r = await executeTool({ conn: conn(), tool: t, args: {}, userToken: "tok", timeoutMs: 300 });
    expect(r.ok).toBe(false);
    expect(r.content).toContain("timeout");
    expect(Date.now() - start).toBeLessThan(1_000);
  });

  it("fetchImpl personalizzato riceve redirect manual", async () => {
    let seen: RequestInit | undefined;
    const fake = (async (_url: string | URL | Request, init?: RequestInit) => {
      seen = init;
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    const r = await executeTool({
      conn: conn(),
      tool: teamTool,
      args: { teamId: "1" },
      userToken: "tok",
      fetchImpl: fake,
    });
    expect(r.ok).toBe(true);
    expect(seen?.redirect).toBe("manual");
  });

  describe("credenziali rimandate dall'app", () => {
    const TOKEN = "tok-utente-segretissimo";
    const echo = (path: string) => tool({ method: "GET", path, paramLocations: {} });

    it("401 che contiene l'header: il contenuto non ha né il token né l'header", async () => {
      const r = await executeTool({ conn: conn(), tool: echo("/echo401"), args: {}, userToken: TOKEN });
      expect(r.ok).toBe(false);
      expect(r.status).toBe(401);
      expect(r.content).not.toContain(TOKEN);
      expect(r.content).toContain("***");
    });

    it("401 in testo semplice: token oscurato", async () => {
      const r = await executeTool({ conn: conn(), tool: echo("/echo-text-401"), args: {}, userToken: TOKEN });
      expect(r.ok).toBe(false);
      expect(r.content).not.toContain(TOKEN);
    });

    it("200 che rimanda il token: oscurato nel contenuto", async () => {
      const r = await executeTool({ conn: conn(), tool: echo("/echo"), args: {}, userToken: TOKEN });
      expect(r.ok).toBe(true);
      expect(r.content).not.toContain(TOKEN);
      expect(JSON.parse(r.content)).toEqual({ auth: "***", key: null });
    });

    it("segreto di servizio rimandato: oscurato", async () => {
      const r = await executeTool({
        conn: conn({
          userAuth: null,
          serviceAuth: { header: "X-Api-Key", scheme: null },
          serviceSecretEnc: encryptSecret("segreto-di-servizio"),
        }),
        tool: { ...echo("/echo401"), identity: "service" },
        args: {},
      });
      expect(r.ok).toBe(false);
      expect(r.content).not.toContain("segreto-di-servizio");
      expect(r.content).toContain("***");
    });

    it("valori di meno di 4 caratteri non vengono oscurati", async () => {
      const r = await executeTool({
        conn: conn({ userAuth: { header: "Authorization", scheme: null } }),
        tool: echo("/echo"),
        args: {},
        userToken: "abc",
      });
      expect(r.ok).toBe(true);
      expect(JSON.parse(r.content)).toEqual({ auth: "abc", key: null });
    });
  });
});

describe("filtro di rete delle App", () => {
  let previous: string | undefined;
  beforeEach(() => {
    previous = process.env["CASELLO_TEST_ALLOW_LOOPBACK"];
    delete process.env["CASELLO_TEST_ALLOW_LOOPBACK"];
  });
  afterEach(() => {
    if (previous === undefined) delete process.env["CASELLO_TEST_ALLOW_LOOPBACK"];
    else process.env["CASELLO_TEST_ALLOW_LOOPBACK"] = previous;
    vi.restoreAllMocks();
  });

  it("indirizzo interno su loopback senza deroga: messaggio fisso, nessuna richiesta, log con app, host e motivo", async () => {
    // Server dedicato: le connessioni già aperte verso il server del file (con la deroga) verrebbero riusate
    let hits = 0;
    const blocked = createServer((_req, res) => {
      hits += 1;
      res.end("{}");
    });
    await new Promise<void>((resolve) => blocked.listen(0, "127.0.0.1", resolve));
    const warn = vi.spyOn(logger, "warn");
    try {
      const internalBaseUrl = `http://127.0.0.1:${(blocked.address() as AddressInfo).port}`;
      const r = await executeTool({ conn: conn({ internalBaseUrl }), tool: teamTool, args: { teamId: "1" }, userToken: "tok" });
      expect(r).toEqual({ ok: false, content: APP_NETWORK_MESSAGES.notAllowed });
      expect(hits).toBe(0);
    } finally {
      blocked.closeAllConnections();
      await new Promise<void>((resolve) => blocked.close(() => resolve()));
    }
    expect(warn).toHaveBeenCalledWith(
      { appId: 1, host: "127.0.0.1", reason: "ip_not_allowed" },
      "Chiamata a un'App bloccata dal filtro di rete",
    );
  });

  it("errore di rete: solo il codice di sistema, mai il testo con l'indirizzo risolto", async () => {
    const failing = (cause: unknown) =>
      (async () => {
        throw new TypeError("fetch failed", { cause });
      }) as unknown as typeof fetch;
    const refused = await executeTool({
      conn: conn(),
      tool: teamTool,
      args: { teamId: "1" },
      userToken: "tok",
      fetchImpl: failing(Object.assign(new Error("connect ECONNREFUSED 10.1.2.3:80"), { code: "ECONNREFUSED" })),
    });
    expect(refused).toEqual({ ok: false, content: "errore di rete verso l'app (ECONNREFUSED)" });
    const weird = await executeTool({
      conn: conn(),
      tool: teamTool,
      args: { teamId: "1" },
      userToken: "tok",
      fetchImpl: failing({ code: "connect 10.1.2.3" }),
    });
    expect(weird).toEqual({ ok: false, content: "errore di rete verso l'app" });
  });
});
