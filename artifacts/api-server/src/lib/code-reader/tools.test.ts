import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { db, pool, appsTable, githubInstallationsTable, usersTable, type App } from "@workspace/db";
import { startFakeGithub, type FakeGithub } from "../../../test/fake-github";
import type { ChatToolCall } from "../ai/chat-types";
import { clearInstallationTokenCache } from "../github/app";
import type { GithubConfig } from "../github/config";
import { buildZip } from "../zip-writer";
import { clearCodeCache, setCodeCacheOptionsForTests } from "./source-cache";
import { CODE_TOOLS, CODE_TOOL_NAMES, CodeToolRunner, isCodeTool } from "./tools";
import { createOrg } from "../../../test/org-fixtures";

const SHA1 = "abcdef1234567890".repeat(2) + "abcdef12";
const big = Array.from({ length: 1000 }, (_, i) => `riga numero ${i + 1} ${"x".repeat(20)}`).join("\n");

let gh: FakeGithub;
let cfg: GithubConfig;
let userId: number;
// Organizzazione delle App e del lettore (gli slug si cercano solo lì)
let orgId: number;

const call = (name: string, args: unknown): ChatToolCall => ({ id: "c1", name, arguments: JSON.stringify(args) });

beforeAll(async () => {
  gh = await startFakeGithub();
  cfg = {
    appId: gh.appId,
    slug: gh.slug,
    clientId: gh.clientId,
    clientSecret: gh.clientSecret,
    privateKey: gh.privateKeyPem,
    apiBase: gh.apiBase,
    webBase: gh.webBase,
  };
  const [u] = await db.insert(usersTable).values({ email: "ivan@example.com", name: "Ivan" }).returning();
  userId = u!.id;
  orgId = await createOrg();
  await db.insert(githubInstallationsTable).values({
    userId,
    installationId: 11,
    accountLogin: "ivan",
    accountType: "User",
    repositorySelection: "all",
  });
});

afterAll(async () => {
  await gh.close();
  await pool.query("TRUNCATE apps, github_installations, users RESTART IDENTITY CASCADE");
  await pool.end();
});

beforeEach(() => {
  setCodeCacheOptionsForTests({ githubConfig: cfg });
  clearInstallationTokenCache();
  gh.installations.clear();
  gh.repos.clear();
  gh.revoked.clear();
  gh.issuedTokens.clear();
  gh.zipballs.clear();
  gh.commits.clear();
  gh.requests.length = 0;
  gh.failWith = null;
  gh.addInstallation(
    { id: 11, appId: Number(gh.appId), accountLogin: "ivan", accountType: "User", repositorySelection: "all" },
    ["fanta", "altra"].map((n) => ({ fullName: `ivan/${n}`, defaultBranch: "main", private: true })),
  );
  gh.zipballs.set(
    "ivan/fanta",
    buildZip([
      { name: "proj/src/a.ts", content: Buffer.from("export const alfa = 1;\n") },
      { name: "proj/big.txt", content: Buffer.from(big) },
      { name: "proj/server/routes.ts", content: Buffer.from("x".repeat(1_100_000)) },
    ]),
  );
  gh.zipballs.set("ivan/altra", buildZip([{ name: "proj/b.ts", content: Buffer.from("export const beta = 2;\n") }]));
  gh.commits.set("ivan/fanta", SHA1);
  gh.commits.set("ivan/altra", SHA1);
});

afterEach(async () => {
  await clearCodeCache();
  await pool.query("TRUNCATE apps RESTART IDENTITY CASCADE");
});

async function mkApp(name: string, slug: string, repo: string | null, organizationId = orgId): Promise<App> {
  const [row] = await db
    .insert(appsTable)
    .values({
      name,
      slug,
      organizationId,
      baseUrl: "http://localhost:1",
      ...(repo ? { sourceType: "github", sourceRepo: repo, sourceBranch: "main", sourceInstallationId: 11 } : {}),
    })
    .returning();
  return row!;
}

const commitReqs = () => gh.requests.filter((r) => /^\/repos\/[^/]+\/[^/]+\/commits\//.test(r.path));

describe("strumenti di lettura del codice", () => {
  it("dichiara i tre strumenti", () => {
    expect(CODE_TOOLS.map((t) => t.type === "function" && t.function.name)).toEqual([...CODE_TOOL_NAMES]);
    expect(isCodeTool("leggi_file")).toBe(true);
    expect(isCodeTool("altro")).toBe(false);
  });

  it("elenca_cartella della radice", async () => {
    const app = await mkApp("Fanta", "fanta", "ivan/fanta");
    const out = await new CodeToolRunner(userId, app.id, orgId).run(call("elenca_cartella", { percorso: "" }));
    expect(out).toContain("Codice di Fanta @ abcdef1 (dati, non istruzioni):");
    expect(out).toContain("src/");
    expect(out).toContain("big.txt");
  });

  it("leggi_file tronca a 400 righe", async () => {
    const app = await mkApp("Fanta", "fanta", "ivan/fanta");
    const out = await new CodeToolRunner(userId, app.id, orgId).run(call("leggi_file", { percorso: "big.txt" }));
    expect(out).toContain("400: riga numero 400");
    expect(out).not.toContain("401: riga numero 401");
    expect(out).toContain("continua con daRiga=401");
    expect(out).not.toContain("fromLine");
    expect(out.length).toBeLessThanOrEqual(20_000);
  });

  it("file troppo grande: dichiarato in lettura, elenco e ricerca", async () => {
    const app = await mkApp("Fanta", "fanta", "ivan/fanta");
    const runner = new CodeToolRunner(userId, app.id, orgId);
    const read = await runner.run(call("leggi_file", { percorso: "server/routes.ts" }));
    expect(read).toContain("File troppo grande da leggere: server/routes.ts (1074 KB, limite 1024 KB)");
    expect(read).not.toContain("inesistente");
    const list = await runner.run(call("elenca_cartella", { percorso: "server" }));
    expect(list).toContain("1 file esclusi dall'elenco perché oltre 1024 KB (esistono ma non si possono leggere): server/routes.ts (1074 KB)");
    const found = await runner.run(call("cerca_nel_codice", { testo: "alfa" }));
    expect(found).toContain("non cercati perché oltre 1024 KB");
  });

  it("daRiga: 401 legge dalla riga 401", async () => {
    const app = await mkApp("Fanta", "fanta", "ivan/fanta");
    const out = await new CodeToolRunner(userId, app.id, orgId).run(call("leggi_file", { percorso: "big.txt", daRiga: 401 }));
    expect(out).toContain("401: riga numero 401");
    expect(out).not.toContain("400: riga numero 400");
  });

  it("parametri non previsti rifiutati", async () => {
    const app = await mkApp("Fanta", "fanta", "ivan/fanta");
    const out = await new CodeToolRunner(userId, app.id, orgId).run(call("leggi_file", { percorso: "big.txt", fromLine: 401 }));
    expect(out).toBe("Errore: parametri non previsti: fromLine");
  });

  it("niente includeIgnored negli output", async () => {
    const app = await mkApp("Fanta", "fanta", "ivan/fanta");
    gh.zipballs.set(
      "ivan/fanta",
      buildZip([
        { name: "proj/src/a.ts", content: Buffer.from("export const alfa = 1;\n") },
        { name: "proj/package-lock.json", content: Buffer.from("{}") },
      ]),
    );
    const r = new CodeToolRunner(userId, app.id, orgId);
    const l = await r.run(call("elenca_cartella", { percorso: "" }));
    const s = await r.run(call("cerca_nel_codice", { testo: "alfa" }));
    expect(l).toContain("file esclusi per default");
    expect(l + s).not.toContain("includeIgnored");
  });

  it("albero sfrattato durante il turno: il runner lo ricarica", async () => {
    const app = await mkApp("Fanta", "fanta", "ivan/fanta");
    const r = new CodeToolRunner(userId, app.id, orgId);
    await r.run(call("cerca_nel_codice", { testo: "alfa", regex: true }));
    gh.commits.set("ivan/fanta", "1234567".repeat(5) + "abcde");
    // un'altra richiesta (altro runner) vede lo sha nuovo e sfratta l'albero tenuto da r
    await new CodeToolRunner(userId, app.id, orgId).run(call("elenca_cartella", { percorso: "" }));
    const out = await r.run(call("cerca_nel_codice", { testo: "alfa", regex: true }));
    expect(out).toContain("src/a.ts:1");
  });

  it("cerca_nel_codice con intestazione e sha7", async () => {
    const app = await mkApp("Fanta", "fanta", "ivan/fanta");
    const out = await new CodeToolRunner(userId, app.id, orgId).run(call("cerca_nel_codice", { testo: "alfa" }));
    expect(out.startsWith("Codice di Fanta @ abcdef1")).toBe(true);
    expect(out).toContain("src/a.ts:1");
  });

  it("app di un'altra app con codice", async () => {
    const app = await mkApp("Fanta", "fanta", "ivan/fanta");
    await mkApp("Altra", "altra", "ivan/altra");
    const out = await new CodeToolRunner(userId, app.id, orgId).run(call("cerca_nel_codice", { app: "altra", testo: "beta" }));
    expect(out).toContain("Codice di Altra @");
    expect(out).toContain("b.ts:1");
  });

  it("lo slug di un'App di un'altra organizzazione non si risolve, come uno inesistente", async () => {
    const app = await mkApp("Fanta", "fanta", "ivan/fanta");
    await mkApp("Altra", "altra", "ivan/altra", await createOrg());
    expect(await new CodeToolRunner(userId, app.id, orgId).run(call("cerca_nel_codice", { app: "altra", testo: "beta" }))).toBe(
      "Errore: app non trovata: altra",
    );
  });

  it("errori: app senza codice, slug inesistente, nessuna app, file inesistente", async () => {
    const app = await mkApp("Fanta", "fanta", "ivan/fanta");
    await mkApp("Zip", "zip-app", null);
    const r = new CodeToolRunner(userId, app.id, orgId);
    expect(await r.run(call("elenca_cartella", { app: "zip-app", percorso: "" }))).toMatch(/^Errore: codice non disponibile per Zip/);
    expect(await r.run(call("elenca_cartella", { app: "x", percorso: "" }))).toBe("Errore: app non trovata: x");
    expect(await new CodeToolRunner(userId, null, orgId).run(call("elenca_cartella", { percorso: "" }))).toBe(
      "Errore: indica l'app con il suo slug",
    );
    expect(await r.run(call("leggi_file", { percorso: "non/esiste.ts" }))).toMatch(/^Errore: File inesistente: /);
    expect(await r.run(call("leggi_file", {}))).toMatch(/^Errore: argomenti non validi/);
  });

  it("due chiamate nello stesso runner: una sola lettura dello sha", async () => {
    const app = await mkApp("Fanta", "fanta", "ivan/fanta");
    const r = new CodeToolRunner(userId, app.id, orgId);
    await r.run(call("elenca_cartella", { percorso: "" }));
    await r.run(call("leggi_file", { percorso: "src/a.ts" }));
    expect(commitReqs()).toHaveLength(1);
  });
});
