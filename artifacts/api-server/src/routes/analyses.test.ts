import http from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq, inArray } from "drizzle-orm";
import { strToU8, zipSync } from "fflate";
import {
  db,
  pool,
  agentSkillsTable,
  agentsTable,
  aiAccountsTable,
  aiModelsTable,
  analysesTable,
  analysisItemsTable,
  appToolsTable,
  usersTable,
  type AnalysisItem,
} from "@workspace/db";
import { decryptSecret, encryptSecret } from "../lib/secrets";
import { allowTestLoopback } from "../../test/fake-provider";
import { nodeModelFor } from "../../test/node-turn-fixture";

// Route dell'architetto su un'app Express vera (porta 0), senza login (AUTH_DISABLED=true).
// Il finto provider (modello dell'utente di sviluppo) trattiene le richieste: le analisi avviate restano in corso finché il test non
// le chiude (afterEach risponde con un errore e attende che nessuna analisi resti attiva), così
// nulla gira in background oltre il test.

const GITHUB_TOKEN = "ghp_TOKENSEGRETISSIMO0123456789";

let base: string;
let server: http.Server;
let llm: http.Server;
let fakeApp: http.Server;
let fakeAppBase: string;
let llmMode: "hold" | "fail";
let held: http.ServerResponse[] = [];
let llmRequests: number;
// Modello di un account dell'utente di sviluppo verso il finto provider `llm`
let modelId: number;
let accountId: number;
let restoreLoopback: () => void;

const ENV_KEYS = ["AUTH_DISABLED", "CASELLO_SECRET_KEY"] as const;
const saved: Record<string, string | undefined> = {};

function listen(s: http.Server): Promise<number> {
  return new Promise((resolve) => s.listen(0, "127.0.0.1", () => resolve((s.address() as AddressInfo).port)));
}

function close(s: http.Server): Promise<void> {
  return new Promise((resolve) => {
    s.closeAllConnections?.();
    s.close(() => resolve());
  });
}

function failLlm(res: http.ServerResponse) {
  res.statusCode = 400;
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify({ error: { message: "rifiutato dal test" } }));
}

async function api(method: string, path: string, body?: unknown, root = base) {
  const res = await fetch(`${root}/api${path}`, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, text, json: text ? JSON.parse(text) : undefined };
}

async function postZip(path: string, body: Uint8Array, root = base) {
  const res = await fetch(`${root}/api${path}`, {
    method: "POST",
    headers: { "content-type": "application/zip" },
    body,
  });
  const text = await res.text();
  let json: unknown;
  try {
    json = text ? JSON.parse(text) : undefined;
  } catch {
    json = undefined;
  }
  return { status: res.status, text, json: json as { error?: string; [k: string]: unknown } | undefined };
}

async function createApp(extra: Record<string, unknown> = {}) {
  const res = await api("POST", "/apps", { name: "Mister", baseUrl: fakeAppBase, ...extra });
  expect(res.status, res.text).toBe(201);
  return res.json as { id: number; sourceTokenSet: boolean };
}

async function generalAgentOf(appId: number) {
  const [agent] = await db.select().from(agentsTable).where(eq(agentsTable.appId, appId));
  return agent!;
}

/** Attende che nessuna analisi resti queued/running, dopo aver fatto fallire le chiamate al modello. */
async function settleAnalyses() {
  llmMode = "fail";
  for (const res of held.splice(0)) failLlm(res);
  for (let i = 0; i < 500; i++) {
    const active = await db
      .select({ id: analysesTable.id })
      .from(analysesTable)
      .where(inArray(analysesTable.status, ["queued", "running"]));
    if (!active.length) return;
    for (const res of held.splice(0)) failLlm(res);
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("analisi ancora attive dopo il test");
}

async function waitForLlmRequest() {
  for (let i = 0; i < 500; i++) {
    if (llmRequests > 0) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("nessuna chiamata al modello");
}

// --- Elementi di prova ---

const evidence = [{ source: "code", location: "src/a.ts:1" }];

const toolPayload = (over: Record<string, unknown> = {}) => ({
  name: "list_teams",
  description: "Elenco squadre",
  kind: "http",
  identity: "user",
  level: "L0",
  paramsSchema: { type: "object", properties: { q: { type: "string" } } },
  definition: { method: "GET", path: "/teams", paramLocations: { q: "query" } },
  area: "Squadre",
  evidence,
  needsVerification: false,
  ...over,
});

const completionPayload = (key: string, title: string, phase: number, dependsOn: string[] = []) => ({
  key,
  phase,
  area: "Squadre",
  title,
  missing: "Manca",
  evidence,
  goal: "Obiettivo",
  dependsOn,
  files: ["src/a.ts"],
  effort: "S",
  doneWhen: "Funziona",
  implementation: "Implementare",
});

const skillPayload = {
  agentRole: "general",
  agentArea: null,
  name: "consulta_squadre",
  description: "Consulta le squadre",
  instructions: "Usa list_teams",
  toolNames: ["list_teams"],
  paramsSchema: null,
};

let seq = 0;

async function newAnalysis(appId: number, status: "completed" | "running" = "completed") {
  const [row] = await db
    .insert(analysesTable)
    .values({ appId, model: "openrouter/auto", status, sources: { code: "none", openapi: false, description: true }, maxTokens: 400_000 })
    .returning();
  return row!.id;
}

async function addItem(
  analysisId: number,
  chapter: AnalysisItem["chapter"],
  payload: unknown,
  over: Partial<{ diff: AnalysisItem["diff"]; position: number; ref: string }> = {},
): Promise<AnalysisItem> {
  seq += 1;
  const [row] = await db
    .insert(analysisItemsTable)
    .values({
      analysisId,
      chapter,
      ref: over.ref ?? `${chapter}:${seq}`,
      position: over.position ?? seq,
      payload,
      diff: over.diff ?? "new",
      evidence,
    })
    .returning();
  return row!;
}

async function itemRow(id: number) {
  const [row] = await db.select().from(analysisItemsTable).where(eq(analysisItemsTable.id, id));
  return row!;
}

let createAnalysesRouter: (opts?: { zipLimitBytes?: number }) => express.Router;
let errorHandler: express.ErrorRequestHandler;
let requireAuth: express.RequestHandler;

beforeAll(async () => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  process.env["AUTH_DISABLED"] = "true";
  process.env["CASELLO_SECRET_KEY"] = "c".repeat(64);

  llm = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      llmRequests++;
      if (llmMode === "hold") held.push(res);
      else failLlm(res);
    });
  });
  // Finta app: nessuna OpenAPI (404 a ogni richiesta)
  fakeApp = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.statusCode = 404;
      res.end();
    });
  });
  const llmBase = `http://127.0.0.1:${await listen(llm)}/v1`;
  fakeAppBase = `http://127.0.0.1:${await listen(fakeApp)}`;

  const { default: app } = await import("../app");
  ({ createAnalysesRouter } = await import("./analyses"));
  ({ errorHandler } = await import("../middlewares/error-handler"));
  ({ requireAuth } = await import("../lib/auth"));
  server = http.createServer(app);
  base = `http://127.0.0.1:${await listen(server)}`;

  restoreLoopback = allowTestLoopback();
  await api("GET", "/auth/me");
  const [dev] = await db.select().from(usersTable).where(eq(usersTable.email, "dev@localhost"));
  const [account] = await db
    .insert(aiAccountsTable)
    .values({
      userId: dev!.id,
      name: "Account di prova",
      provider: "custom",
      baseUrl: llmBase,
      allowPrivateNetwork: true,
      apiKeyEnc: encryptSecret("sk-test"),
      status: "ok",
    })
    .returning();
  accountId = account!.id;
  const [model] = await db
    .insert(aiModelsTable)
    .values({ accountId, modelId: "openrouter/deepseek-chat", displayName: "DeepSeek" })
    .returning();
  modelId = model!.id;
});

afterAll(async () => {
  await settleAnalyses();
  await close(server);
  await close(llm);
  await close(fakeApp);
  await pool.query("TRUNCATE apps RESTART IDENTITY CASCADE");
  await db.delete(aiAccountsTable).where(eq(aiAccountsTable.id, accountId));
  restoreLoopback();
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

beforeEach(async () => {
  llmMode = "hold";
  held = [];
  llmRequests = 0;
  vi.spyOn(console, "log").mockImplementation(() => {});
  await pool.query("TRUNCATE apps RESTART IDENTITY CASCADE");
});

afterEach(async () => {
  await settleAnalyses();
});

describe("sorgenti dell'app", () => {
  it("GET /apps/:id espone sourceTokenSet e mai il token; '' lo lascia, null lo cancella", async () => {
    const created = await createApp({ sourceType: "github", sourceRepo: "ivan/mister", sourceToken: GITHUB_TOKEN });
    expect(created.sourceTokenSet).toBe(true);

    let res = await api("GET", `/apps/${created.id}`);
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ sourceType: "github", sourceRepo: "ivan/mister", sourceTokenSet: true });
    expect(res.json).not.toHaveProperty("sourceToken");
    expect(res.json).not.toHaveProperty("sourceTokenEnc");
    expect(res.text).not.toContain(GITHUB_TOKEN);
    expect((await api("GET", "/apps")).text).not.toContain(GITHUB_TOKEN);

    const { rows } = await pool.query("select source_token_enc from apps where id = $1", [created.id]);
    expect(rows[0].source_token_enc).toMatch(/^v1:/);
    expect(rows[0].source_token_enc).not.toContain(GITHUB_TOKEN);

    res = await api("PATCH", `/apps/${created.id}`, { sourceToken: "" });
    expect(res.json.sourceTokenSet).toBe(true);
    res = await api("PATCH", `/apps/${created.id}`, { sourceToken: null });
    expect(res.json.sourceTokenSet).toBe(false);
    res = await api("PATCH", `/apps/${created.id}`, { sourceToken: "nuovo" });
    expect(res.json.sourceTokenSet).toBe(true);

    const empty = await createApp({ sourceToken: "" });
    expect(empty.sourceTokenSet).toBe(false);
  });

  it("il token GitHub si salva senza spazi ai bordi; solo spazi lo lascia invariato", async () => {
    const storedToken = async (id: number) => {
      const { rows } = await pool.query("select source_token_enc from apps where id = $1", [id]);
      return rows[0].source_token_enc === null ? null : decryptSecret(rows[0].source_token_enc as string);
    };
    const created = await createApp({ sourceType: "github", sourceRepo: "ivan/mister", sourceToken: `${GITHUB_TOKEN}\n` });
    expect(await storedToken(created.id)).toBe(GITHUB_TOKEN);

    let res = await api("PATCH", `/apps/${created.id}`, { sourceToken: "  nuovo-token \r\n" });
    expect(res.status).toBe(200);
    expect(await storedToken(created.id)).toBe("nuovo-token");

    res = await api("PATCH", `/apps/${created.id}`, { sourceToken: " \n " });
    expect(res.json.sourceTokenSet).toBe(true);
    expect(await storedToken(created.id)).toBe("nuovo-token");

    const blank = await createApp({ sourceToken: "\n" });
    expect(blank.sourceTokenSet).toBe(false);
  });

  it("repo, tipo di sorgente, openapiUrl e descrizione validati → 400 in italiano", async () => {
    for (const repo of ["mister", "../mister", "ivan/..", "./x", "ivan/mi ster", "a/b/c"]) {
      const res = await api("POST", "/apps", { name: "Mister", baseUrl: fakeAppBase, sourceType: "github", sourceRepo: repo });
      expect(res.status, repo).toBe(400);
      expect(res.json.error, repo).toMatch(/^sourceRepo: /);
    }
    const noRepo = await api("POST", "/apps", { name: "Mister", baseUrl: fakeAppBase, sourceType: "github" });
    expect(noRepo.status).toBe(400);
    expect(noRepo.json.error).toMatch(/^sourceRepo: /);

    for (const url of ["ftp://x.example/openapi.json", "javascript:alert(1)", "non un url"]) {
      const res = await api("POST", "/apps", { name: "Mister", baseUrl: fakeAppBase, openapiUrl: url });
      expect(res.status, url).toBe(400);
      expect(res.json.error, url).toMatch(/^openapiUrl: /);
    }
    const long = await api("POST", "/apps", { name: "Mister", baseUrl: fakeAppBase, functionalDescription: "x".repeat(20_001) });
    expect(long.status).toBe(400);
    expect(long.json.error).toMatch(/^functionalDescription: /);
    expect((await api("GET", "/apps")).json).toEqual([]);

    // PATCH: la coerenza si valuta sullo stato risultante
    const app = await createApp({ openapiUrl: "https://mister.example/openapi.json", functionalDescription: "x".repeat(20_000) });
    let res = await api("PATCH", `/apps/${app.id}`, { sourceType: "github" });
    expect(res.status).toBe(400);
    expect(res.json.error).toMatch(/^sourceRepo: /);
    res = await api("PATCH", `/apps/${app.id}`, { sourceType: "github", sourceRepo: "ivan/mister" });
    expect(res.status).toBe(200);
    res = await api("PATCH", `/apps/${app.id}`, { sourceRepo: null });
    expect(res.status).toBe(400);
    res = await api("PATCH", `/apps/${app.id}`, { sourceType: "zip", sourceRepo: null });
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ sourceType: "zip", sourceRepo: null });
  });
});

describe("avvio dell'analisi", () => {
  it("senza aiModelId (anche con il solo model, non più accettato) → 400 'scegli un modello' e nessuna analisi", async () => {
    const app = await createApp();
    const res = await api("POST", `/apps/${app.id}/analyses`, { model: "openrouter/auto" });
    expect(res.status).toBe(400);
    expect(res.json).toEqual({ error: "scegli un modello" });
    expect(await db.select().from(analysesTable)).toHaveLength(0);
  });

  it("modello Claude Code (nodo) → 400 con il messaggio fisso e nessuna analisi", async () => {
    const [dev] = await db.select().from(usersTable).where(eq(usersTable.email, "dev@localhost"));
    const nodeModel = await nodeModelFor(dev!.id);
    const app = await createApp();
    const res = await api("POST", `/apps/${app.id}/analyses`, { aiModelId: nodeModel });
    expect(res.status).toBe(400);
    expect(res.json).toEqual({ error: "Claude Code (nodo) non è disponibile qui: scegli un modello cloud" });
    expect(await db.select().from(analysesTable)).toHaveLength(0);
  });

  it("app inesistente → 404; sorgente zip → 400; github senza token → 400", async () => {
    expect((await api("POST", "/apps/999/analyses", { aiModelId: modelId })).status).toBe(404);

    const zipApp = await createApp({ sourceType: "zip" });
    const zip = await api("POST", `/apps/${zipApp.id}/analyses`, { aiModelId: modelId });
    expect(zip.status).toBe(400);
    expect(zip.json.error).toMatch(/usa il caricamento dello zip/);

    const gh = await createApp({ sourceType: "github", sourceRepo: "ivan/mister" });
    const res = await api("POST", `/apps/${gh.id}/analyses`, { aiModelId: modelId });
    expect(res.status).toBe(400);
    expect(res.json.error).toMatch(/token GitHub/);
    expect(await db.select().from(analysesTable)).toHaveLength(0);
  });

  it("avvio → 202 queued con il tetto di default; secondo avvio mentre è in corso → 409", async () => {
    const app = await createApp({ functionalDescription: "Gestione squadre" });
    const first = await api("POST", `/apps/${app.id}/analyses`, { aiModelId: modelId });
    expect(first.status, first.text).toBe(202);
    expect(first.json).toMatchObject({
      appId: app.id,
      model: "openrouter/deepseek-chat",
      status: "queued",
      maxTokens: 1_000_000,
      tokensUsed: 0,
      sources: { code: "none", description: true },
    });
    await waitForLlmRequest(); // l'analisi è partita davvero ed è ferma sulla chiamata al modello

    const second = await api("POST", `/apps/${app.id}/analyses`, { aiModelId: modelId, maxTokens: 50_000 });
    expect(second.status).toBe(409);
    expect(second.json.error).toMatch(/in corso/);

    const list = await api("GET", `/apps/${app.id}/analyses`);
    expect(list.status).toBe(200);
    expect(list.json).toHaveLength(1);
    expect(list.json[0]).toMatchObject({ id: first.json.id, status: "running" });
    expect(list.json[0]).not.toHaveProperty("log");

    await settleAnalyses();
    const [row] = await db.select().from(analysesTable).where(eq(analysesTable.id, first.json.id));
    expect(row!.status).toBe("failed");
    expect((await api("GET", "/apps/999/analyses")).status).toBe(404);
  });

  it("zip vuoto → 400; zip valido → 202 con sorgente zip", async () => {
    const app = await createApp();
    const empty = await postZip(`/apps/${app.id}/analyses/zip?aiModelId=${modelId}`, new Uint8Array());
    expect(empty.status).toBe(400);
    expect(empty.json?.error).toMatch(/zip/);

    const zip = zipSync({ "src/a.ts": strToU8("export const a = 1;\n") });
    const ok = await postZip(`/apps/${app.id}/analyses/zip?aiModelId=${modelId}&maxTokens=60000`, zip);
    expect(ok.status, ok.text).toBe(202);
    expect(ok.json).toMatchObject({ status: "queued", maxTokens: 60_000, sources: { code: "zip" } });
  });

  it("zip oltre il limite (ridotto) → 413 JSON", async () => {
    const mini = express();
    mini.use(express.json());
    // Come in app.ts: le route passano da requireAuth (organizzazione e ruolo per il controllo dell'App)
    mini.use("/api", requireAuth, createAnalysesRouter({ zipLimitBytes: 1024 }));
    mini.use("/api", errorHandler);
    const miniServer = http.createServer(mini);
    const miniBase = `http://127.0.0.1:${await listen(miniServer)}`;
    try {
      const app = await createApp();
      const res = await postZip(`/apps/${app.id}/analyses/zip?aiModelId=${modelId}`, new Uint8Array(4096), miniBase);
      expect(res.status).toBe(413);
      expect(res.json).toEqual({ error: "archivio troppo grande" });
      expect(await db.select().from(analysesTable)).toHaveLength(0);
    } finally {
      await close(miniServer);
    }
  });
});

describe("analisi con l'agente locale", () => {
  // Il limite degli avvii (10 al minuto per IP) è condiviso da tutto il file: qui l'orologio del
  // rate limit va avanti di oltre un minuto a ogni test
  let clockOffset = 0;
  beforeEach(() => {
    clockOffset += 61_000;
    const realNow = Date.now.bind(Date);
    vi.spyOn(Date, "now").mockImplementation(() => realNow() + clockOffset);
  });
  afterEach(() => {
    vi.mocked(Date.now).mockRestore();
  });

  it("avvio con executor local → 202 senza modello né chiamate; con aiModelId → 400; zip → 400", async () => {
    // Nessun controllo sulle sorgenti GitHub: il codice lo legge l'agente sul suo clone
    const app = await createApp({ sourceType: "github", sourceRepo: "ivan/mister" });
    const withModel = await api("POST", `/apps/${app.id}/analyses`, { executor: "local", aiModelId: 1 });
    expect(withModel.status).toBe(400);
    expect(withModel.json).toEqual({ error: "con l'agente locale non si sceglie il modello: togli aiModelId" });
    const zip = zipSync({ "src/a.ts": strToU8("export const a = 1;\n") });
    const zipRes = await postZip(`/apps/${app.id}/analyses/zip?executor=local`, zip);
    expect(zipRes.status).toBe(400);
    expect(zipRes.json?.error).toBe("con l'agente locale lo zip non serve");

    const res = await api("POST", `/apps/${app.id}/analyses`, { executor: "local" });
    expect(res.status, res.text).toBe(202);
    expect(res.json).toMatchObject({
      status: "queued",
      executor: "local",
      aiModelId: null,
      model: "agente-locale",
      leaseLabel: null,
      leaseUntil: null,
      tokensUsed: 0,
      costUsd: null,
    });
    expect(res.json).not.toHaveProperty("leaseTokenHash");
    await new Promise((r) => setTimeout(r, 50));
    expect(llmRequests).toBe(0);
    const [row] = await db.select().from(analysesTable).where(eq(analysesTable.id, res.json.id));
    expect(row!.status).toBe("queued");

    const detail = await api("GET", `/analyses/${res.json.id}`);
    expect(detail.json).toMatchObject({ executor: "local", deliveredPhases: [] });

    // Un'analisi alla volta anche per le locali
    expect((await api("POST", `/apps/${app.id}/analyses`, { executor: "local" })).status).toBe(409);

    // Rilascio: torna in coda; annullamento: fallita
    await db
      .update(analysesTable)
      .set({ status: "running", leaseTokenHash: "a".repeat(64), leaseUntil: new Date(Date.now() + 60_000), leaseLabel: "Mac" })
      .where(eq(analysesTable.id, res.json.id));
    const released = await api("POST", `/analyses/${res.json.id}/release`);
    expect(released.status, released.text).toBe(200);
    expect(released.json).toMatchObject({ status: "queued", leaseLabel: null, leaseUntil: null });
    const cancelled = await api("POST", `/analyses/${res.json.id}/cancel`);
    expect(cancelled.status, cancelled.text).toBe(200);
    expect(cancelled.json).toMatchObject({ status: "failed", error: "annullata dalla console" });
    expect((await api("POST", `/analyses/${res.json.id}/cancel`)).status).toBe(409);
    expect((await api("POST", `/analyses/${res.json.id}/release`)).status).toBe(409);
    expect((await api("POST", "/analyses/9999/release")).status).toBe(404);
  });

  it("bestPractice: senza valore vale il default di Lucius dell'utente; il valore esplicito vince", async () => {
    const [dev] = await db.select().from(usersTable).where(eq(usersTable.email, "dev@localhost"));
    const start = async (body: Record<string, unknown>) => {
      const app = await createApp();
      const res = await api("POST", `/apps/${app.id}/analyses`, { executor: "local", ...body });
      expect(res.status, res.text).toBe(202);
      // Le analisi locali restano in coda: si chiudono subito
      await db.update(analysesTable).set({ status: "failed" }).where(eq(analysesTable.id, res.json.id));
      return res.json as { bestPractice: boolean; bestPracticeNotes: string | null };
    };
    try {
      expect(await start({})).toMatchObject({ bestPractice: false, bestPracticeNotes: null });
      await db.update(usersTable).set({ luciusBestPractice: "always" }).where(eq(usersTable.id, dev!.id));
      expect((await start({})).bestPractice).toBe(true);
      expect((await start({ bestPractice: false })).bestPractice).toBe(false);
      await db.update(usersTable).set({ luciusBestPractice: "on_request" }).where(eq(usersTable.id, dev!.id));
      expect((await start({ bestPractice: true })).bestPractice).toBe(true);

      const app = await createApp();
      const zip = zipSync({ "src/a.ts": strToU8("export const a = 1;\n") });
      const res = await postZip(`/apps/${app.id}/analyses/zip?aiModelId=${modelId}&bestPractice=true`, zip);
      expect(res.status, res.text).toBe(202);
      expect(res.json).toMatchObject({ bestPractice: true });
    } finally {
      await db.update(usersTable).set({ luciusBestPractice: "on_request" }).where(eq(usersTable.id, dev!.id));
    }
  });

  it("release e cancel su un'analisi cloud → 409; executor non valido → 400", async () => {
    const app = await createApp();
    const cloud = await newAnalysis(app.id, "running");
    expect((await api("POST", `/analyses/${cloud}/release`)).status).toBe(409);
    expect((await api("POST", `/analyses/${cloud}/cancel`)).status).toBe(409);
    await db.update(analysesTable).set({ status: "failed" }).where(eq(analysesTable.id, cloud));
    expect((await api("POST", `/apps/${app.id}/analyses`, { executor: "altro" })).status).toBe(400);
    const res = await api("POST", `/apps/${app.id}/analyses`, { aiModelId: modelId });
    expect(res.status, res.text).toBe(202);
    expect(res.json.executor).toBe("cloud");
    const detail = await api("GET", `/analyses/${res.json.id}`);
    expect(detail.json.deliveredPhases).toEqual([]);
  });
});

describe("dettaglio ed esportazione", () => {
  it("GET /analyses/:id: elementi per capitolo (ordine delle fasi) e posizione; 404", async () => {
    const app = await createApp();
    const analysisId = await newAnalysis(app.id);
    await addItem(analysisId, "evolution", { title: "e" }, { position: 1 });
    await addItem(analysisId, "skill", skillPayload, { position: 2 });
    await addItem(analysisId, "tool", toolPayload({ name: "b" }), { position: 4 });
    await addItem(analysisId, "endpoint", { title: "x" }, { position: 3 });
    await addItem(analysisId, "tool", toolPayload({ name: "a" }), { position: 3 });
    // prova senza nota: in uscita diventa una stringa vuota
    const res = await api("GET", `/analyses/${analysisId}`);
    expect(res.status, res.text).toBe(200);
    expect(res.json.items.map((i: { chapter: string; position: number }) => `${i.chapter}:${i.position}`)).toEqual([
      "tool:3",
      "tool:4",
      "endpoint:3",
      "skill:2",
      "evolution:1",
    ]);
    expect(res.json.items[0].evidence).toEqual([{ source: "code", location: "src/a.ts:1", note: "" }]);
    expect(res.json).toMatchObject({ log: [], architectureMap: null, status: "completed" });
    // una voce appena creata non ha issue
    expect(res.json.items.every((i: { issue: unknown }) => i.issue === null)).toBe(true);
    expect(res.json.items[0]).not.toHaveProperty("issueNumber");
    expect((await api("GET", "/analyses/999")).status).toBe(404);
  });

  it("export completion → markdown con i titoli in ordine (fase, poi dipendenze)", async () => {
    const app = await createApp();
    const analysisId = await newAnalysis(app.id);
    const items = [
      await addItem(analysisId, "completion", completionPayload("c", "Terzo passo", 2)),
      await addItem(analysisId, "completion", completionPayload("b", "Secondo passo", 1, ["a"])),
      await addItem(analysisId, "completion", completionPayload("a", "Primo passo", 1)),
      await addItem(analysisId, "completion", completionPayload("d", "Non approvato", 1)),
    ];
    await db
      .update(analysisItemsTable)
      .set({ status: "approved" })
      .where(inArray(analysisItemsTable.id, items.slice(0, 3).map((i) => i.id)));

    const res = await api("GET", `/analyses/${analysisId}/issues?chapter=completion`);
    expect(res.status, res.text).toBe(200);
    expect(res.json.count).toBe(3);
    const md: string = res.json.markdown;
    const order = ["## Fase 1", "### Primo passo", "### Secondo passo", "## Fase 2", "### Terzo passo"].map((t) => md.indexOf(t));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(md).not.toContain("Non approvato");

    const pending = await api("GET", `/analyses/${analysisId}/issues?chapter=completion&status=pending`);
    expect(pending.json.count).toBe(1);
    expect(pending.json.markdown).toContain("Non approvato");

    expect((await api("GET", `/analyses/${analysisId}/issues?chapter=bogus`)).status).toBe(400);
    expect((await api("GET", `/analyses/999/issues?chapter=completion`)).status).toBe(404);
  });

  it("export tool/agent/skill → documentazione compatta (200)", async () => {
    const app = await createApp();
    const analysisId = await newAnalysis(app.id);
    const tool = await addItem(analysisId, "tool", toolPayload({ name: "list_teams" }));
    const gone = await addItem(analysisId, "tool", toolPayload({ name: "old_tool" }), { diff: "removed" });
    await db.update(analysisItemsTable).set({ status: "approved" }).where(inArray(analysisItemsTable.id, [tool.id, gone.id]));

    const res = await api("GET", `/analyses/${analysisId}/issues?chapter=tool`);
    expect(res.status, res.text).toBe(200);
    expect(res.json.count).toBe(2);
    expect(res.json.markdown).toContain("## list_teams");
    expect(res.json.markdown).toContain("- Chiamata: GET /teams");
    expect(res.json.markdown).toContain("- Livello: L0");
    expect(res.json.markdown).toContain("## old_tool (da rimuovere)");

    expect((await api("GET", `/analyses/${analysisId}/issues?chapter=skill`)).status).toBe(200);
    expect((await api("GET", `/analyses/${analysisId}/issues?chapter=agent`)).json).toEqual({ markdown: "", count: 0 });
  });

  it("export senza capitolo → tutti i capitoli in ordine, vuoti omessi, filtro di stato rispettato", async () => {
    const app = await createApp();
    const analysisId = await newAnalysis(app.id);
    const all = [
      await addItem(analysisId, "evolution", { title: "e" }),
      await addItem(analysisId, "skill", skillPayload),
      await addItem(analysisId, "tool", toolPayload()),
      await addItem(analysisId, "completion", completionPayload("a", "Primo passo", 1)),
    ];
    await db.update(analysisItemsTable).set({ status: "approved" }).where(inArray(analysisItemsTable.id, all.slice(1).map((i) => i.id)));

    const res = await api("GET", `/analyses/${analysisId}/issues`);
    expect(res.status, res.text).toBe(200);
    expect(res.json.count).toBe(3);
    const md: string = res.json.markdown;
    const heads = [...md.matchAll(/^# (.+)$/gm)].map((m) => m[1]);
    expect(heads).toEqual(["Tool", "Skill", "Completamento"]);
    expect(md).toContain("### Primo passo");
    expect(md).not.toContain("# Agenti");
    expect(md).not.toContain("# Endpoint");

    const pending = await api("GET", `/analyses/${analysisId}/issues?status=pending`);
    expect(pending.json.count).toBe(1);
    expect(pending.json.markdown.startsWith("# Evoluzione")).toBe(true);
  });
});

describe("revisione degli elementi", () => {
  it("approvazione di un tool valido → 200 e tool active nel catalogo", async () => {
    const app = await createApp();
    const analysisId = await newAnalysis(app.id);
    const item = await addItem(analysisId, "tool", toolPayload());

    const res = await api("PATCH", `/analysis-items/${item.id}`, { status: "approved", reviewNote: "ok" });
    expect(res.status, res.text).toBe(200);
    expect(res.json).toMatchObject({ id: item.id, status: "approved", reviewNote: "ok" });
    expect(res.json.appliedAt).not.toBeNull();

    const catalog = await api("GET", `/apps/${app.id}/tools`);
    expect(catalog.json).toHaveLength(1);
    expect(catalog.json[0]).toMatchObject({ name: "list_teams", status: "active" });

    // Un elemento approvato non cambia più
    const again = await api("PATCH", `/analysis-items/${item.id}`, { status: "discarded" });
    expect(again.status).toBe(409);
    expect((await api("PATCH", `/analysis-items/${item.id}`, { status: "approved" })).status).toBe(409);
    expect((await api("PATCH", "/analysis-items/999", { status: "approved" })).status).toBe(404);
  });

  it("approvazione non applicabile → 400 in italiano, elemento pending e nulla scritto", async () => {
    const app = await createApp();
    await db.insert(appToolsTable).values({
      appId: app.id,
      name: "list_teams",
      kind: "http",
      definition: { method: "GET", path: "/teams" },
      paramsSchema: { type: "object", properties: {} },
    });
    const analysisId = await newAnalysis(app.id);
    const item = await addItem(analysisId, "tool", toolPayload());
    const area = await addItem(analysisId, "agent", {
      role: "area",
      area: "Squadre",
      name: "Agente squadre",
      systemPrompt: "p",
      defaultIdentity: "user",
      toolNames: ["inesistente"],
    });

    const res = await api("PATCH", `/analysis-items/${item.id}`, { status: "approved", reviewNote: "provo" });
    expect(res.status).toBe(400);
    expect(res.json.error).toMatch(/Esiste già uno strumento "list_teams"/);
    expect(await itemRow(item.id)).toMatchObject({ status: "pending", appliedAt: null, reviewNote: null });

    const agentRes = await api("PATCH", `/analysis-items/${area.id}`, { status: "approved" });
    expect(agentRes.status).toBe(400);
    expect(agentRes.json.error).toMatch(/inesistente/);
    expect((await itemRow(area.id)).status).toBe("pending");
    expect(await db.select().from(agentsTable).where(eq(agentsTable.appId, app.id))).toHaveLength(1);
  });

  it("doppia approvazione contemporanea → una 200, l'altra 409, un solo tool", async () => {
    const app = await createApp();
    const analysisId = await newAnalysis(app.id);
    const item = await addItem(analysisId, "tool", toolPayload());
    const results = await Promise.all([
      api("PATCH", `/analysis-items/${item.id}`, { status: "approved" }),
      api("PATCH", `/analysis-items/${item.id}`, { status: "approved" }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await db.select().from(appToolsTable).where(eq(appToolsTable.appId, app.id))).toHaveLength(1);
  });

  it("postponed su un tool → 400; su completion → 200 e poi di nuovo pending o discarded", async () => {
    const app = await createApp();
    const analysisId = await newAnalysis(app.id);
    const tool = await addItem(analysisId, "tool", toolPayload());
    const res = await api("PATCH", `/analysis-items/${tool.id}`, { status: "postponed" });
    expect(res.status).toBe(400);
    expect(res.json.error).toMatch(/rimand/);
    expect((await itemRow(tool.id)).status).toBe("pending");

    const comp = await addItem(analysisId, "completion", completionPayload("a", "Primo", 1));
    expect((await api("PATCH", `/analysis-items/${comp.id}`, { status: "postponed" })).json.status).toBe("postponed");
    // Un elemento rimandato si approva solo dopo averlo rimesso in attesa
    expect((await api("PATCH", `/analysis-items/${comp.id}`, { status: "approved" })).status).toBe(409);
    expect((await api("PATCH", `/analysis-items/${comp.id}`, { status: "pending" })).json.status).toBe("pending");
    expect((await api("PATCH", `/analysis-items/${comp.id}`, { status: "discarded" })).json.status).toBe("discarded");
    expect((await api("PATCH", `/analysis-items/${comp.id}`, { status: "pending" })).json.status).toBe("pending");

    // Scartare un tool non scrive nulla
    expect((await api("PATCH", `/analysis-items/${tool.id}`, { status: "discarded" })).json.status).toBe("discarded");
    expect(await db.select().from(appToolsTable)).toHaveLength(0);
  });

  it("voce tool di un'analisi precedente ai livelli (readOnly/requiresConfirmation): letta con level e approvabile", async () => {
    const app = await createApp();
    const analysisId = await newAnalysis(app.id);
    const { level: _level, ...legacy } = toolPayload();
    const item = await addItem(analysisId, "tool", { ...legacy, requiresConfirmation: true, readOnly: false });

    const detail = await api("GET", `/analyses/${analysisId}`);
    const shown = detail.json.items.find((i: { id: number }) => i.id === item.id);
    expect(shown.payload).toMatchObject({ kind: "http", level: "L2" });
    expect(shown.payload).not.toHaveProperty("requiresConfirmation");

    const res = await api("PATCH", `/analysis-items/${item.id}`, { status: "approved" });
    expect(res.status, res.text).toBe(200);
    const [tool] = await db.select().from(appToolsTable).where(eq(appToolsTable.appId, app.id));
    expect(tool).toMatchObject({ name: "list_teams", level: "L2", levelOverride: null, status: "active" });
  });

  it("voce MCP modificata in revisione: il livello dichiarato resta quello salvato, tipo e strumento non cambiano", async () => {
    const app = await createApp();
    const analysisId = await newAnalysis(app.id);
    const mcp: Record<string, unknown> = toolPayload({
      name: "send_mail",
      kind: "mcp",
      identity: "service",
      level: "L2",
      declaredLevel: "L2",
      definition: { mcpName: "send_mail" },
    });
    const item = await addItem(analysisId, "tool", mcp);

    // Un declaredLevel inviato dal client si ignora: L0 resta sotto il dichiarato L2
    const lower = await api("PATCH", `/analysis-items/${item.id}`, { payload: { ...mcp, level: "L0", declaredLevel: "L0" }, status: "approved" });
    expect(lower.status).toBe(400);
    expect(lower.json.error).toBe('payload.level: livello sotto quello dichiarato dal servizio per "send_mail"');
    // Senza declaredLevel nel payload inviato resta comunque quello salvato
    const { declaredLevel: _d, ...noDeclared } = mcp;
    expect((await api("PATCH", `/analysis-items/${item.id}`, { payload: { ...noDeclared, level: "L1" } })).status).toBe(400);

    const kind = await api("PATCH", `/analysis-items/${item.id}`, {
      payload: { ...mcp, kind: "http", definition: { method: "GET", path: "/teams", paramLocations: { q: "query" } } },
    });
    expect(kind.status).toBe(400);
    expect(kind.json.error).toBe("payload.kind: il tipo di uno strumento MCP non si può cambiare");
    const other = await api("PATCH", `/analysis-items/${item.id}`, { payload: { ...mcp, name: "altro", definition: { mcpName: "altro" } } });
    expect(other.status).toBe(400);
    expect(other.json.error).toBe("payload.definition.mcpName: lo strumento MCP non si può cambiare");

    const ok = await api("PATCH", `/analysis-items/${item.id}`, { payload: { ...mcp, level: "L3", declaredLevel: "L0" }, status: "approved" });
    expect(ok.status, ok.text).toBe(200);
    expect(ok.json.payload.declaredLevel).toBe("L2");
    const [tool] = await db.select().from(appToolsTable).where(eq(appToolsTable.appId, app.id));
    expect(tool).toMatchObject({ kind: "mcp", level: "L2", levelOverride: "L3", status: "active" });
  });

  it("modifica del payload: validata col capitolo, solo se pending, e approvabile nella stessa richiesta", async () => {
    const app = await createApp();
    const analysisId = await newAnalysis(app.id);
    const item = await addItem(analysisId, "tool", toolPayload());

    const bad = await api("PATCH", `/analysis-items/${item.id}`, { payload: toolPayload({ name: "no no" }) });
    expect(bad.status).toBe(400);
    expect(bad.json.error).toMatch(/^payload\.name: nome non valido/);

    const edited = await api("PATCH", `/analysis-items/${item.id}`, { payload: toolPayload({ description: "Nuova" }) });
    expect(edited.status, edited.text).toBe(200);
    expect(edited.json.payload.description).toBe("Nuova");
    expect(edited.json.status).toBe("pending");

    const both = await api("PATCH", `/analysis-items/${item.id}`, {
      payload: toolPayload({ description: "Finale" }),
      status: "approved",
    });
    expect(both.status, both.text).toBe(200);
    const [tool] = await db.select().from(appToolsTable).where(eq(appToolsTable.appId, app.id));
    expect(tool!.description).toBe("Finale");

    const comp = await addItem(analysisId, "completion", completionPayload("a", "Primo", 1));
    await api("PATCH", `/analysis-items/${comp.id}`, { status: "postponed" });
    const notPending = await api("PATCH", `/analysis-items/${comp.id}`, { payload: completionPayload("a", "Altro", 1) });
    expect(notPending.status).toBe(409);
  });

  it("modifica e approvazione insieme non applicabili: rollback anche del payload", async () => {
    const app = await createApp();
    const analysisId = await newAnalysis(app.id);
    const item = await addItem(analysisId, "skill", skillPayload);
    const res = await api("PATCH", `/analysis-items/${item.id}`, {
      payload: { ...skillPayload, description: "Cambiata" },
      status: "approved",
    });
    expect(res.status).toBe(400); // list_teams non esiste
    const row = await itemRow(item.id);
    expect(row.status).toBe("pending");
    expect((row.payload as { description: string }).description).toBe("Consulta le squadre");
  });
});

describe("skill degli agenti", () => {
  it("skill approvata visibile in GET /agents/:id/skills; DELETE solo sull'agente giusto", async () => {
    const app = await createApp();
    const general = await generalAgentOf(app.id);
    const analysisId = await newAnalysis(app.id);
    const tool = await addItem(analysisId, "tool", toolPayload());
    const skill = await addItem(analysisId, "skill", skillPayload);
    expect((await api("PATCH", `/analysis-items/${tool.id}`, { status: "approved" })).status).toBe(200);
    expect((await api("PATCH", `/analysis-items/${skill.id}`, { status: "approved" })).status).toBe(200);

    const res = await api("GET", `/agents/${general.id}/skills`);
    expect(res.status, res.text).toBe(200);
    expect(res.json).toHaveLength(1);
    expect(res.json[0]).toMatchObject({
      agentId: general.id,
      name: "consulta_squadre",
      toolNames: ["list_teams"],
      paramsSchema: null,
      status: "active",
    });
    const skillId = res.json[0].id as number;

    const other = await api("POST", "/agents", { appId: app.id, name: "Altro" });
    expect((await api("DELETE", `/agents/${other.json.id}/skills/${skillId}`)).status).toBe(404);
    expect((await api("GET", `/agents/${other.json.id}/skills`)).json).toEqual([]);
    expect((await api("GET", "/agents/999/skills")).status).toBe(404);
    expect((await api("DELETE", `/agents/999/skills/${skillId}`)).status).toBe(404);

    expect((await api("DELETE", `/agents/${general.id}/skills/${skillId}`)).status).toBe(204);
    expect(await db.select().from(agentSkillsTable)).toHaveLength(0);
  });
});
