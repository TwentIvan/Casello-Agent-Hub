import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Router, type RequestHandler } from "express";
import type { RegisteredRoute } from "../src/lib/org/route-guards";

// Copertura dei controlli per organizzazione (spec 2026-12-21 §7): ogni route con un parametro nel percorso sotto
// requireAuth monta il middleware `guarded(type, action, …)` (cercato nello stack della route, con il parametro
// controllato sul percorso) o ha un'eccezione motivata in ROUTE_GUARDS. Le route che non passano da requireAuth
// (pubbliche, nodi, collaudo, webhook, segnalazioni dal plugin) possono essere solo eccezioni.
// Finché le route non passano tutte dal filtro dell'organizzazione (Task 6–8) il test «ogni route…» fallisce con l'elenco.

const ENV_KEYS = ["AUTH_DISABLED", "ALLOWED_EMAILS", "CASELLO_SECRET_KEY", "PUBLIC_APP_URL"];
const saved: Record<string, string | undefined> = {};

let routes: RegisteredRoute[] = [];
let guards: typeof import("../src/lib/org/route-guards");
let requireAuth: RequestHandler;

beforeAll(async () => {
  // lib/auth legge la configurazione del login all'import: i moduli si caricano dopo l'ambiente
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  Object.assign(process.env, {
    AUTH_DISABLED: "true",
    ALLOWED_EMAILS: "dev@localhost",
    CASELLO_SECRET_KEY: "a".repeat(64),
    PUBLIC_APP_URL: "https://casello.example.test",
  });
  guards = await import("../src/lib/org/route-guards");
  ({ requireAuth } = await import("../src/lib/auth"));
  const { default: apiRouter } = await import("../src/routes");
  const { hooksRouter } = await import("../src/routes/hooks");
  routes = guards.listApiRoutes([
    { router: apiRouter, prefix: "" },
    // Montato in app.ts su /api/hooks, fuori dal router di /api: pubblico, segreto nel percorso
    { router: hooksRouter(), prefix: "/hooks" },
  ]);
});

afterAll(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

describe("copertura dei controlli per organizzazione", () => {
  it("elenca le route registrate (sanità dell'elenco)", () => {
    const key = (r: RegisteredRoute) => guards.routeKey(r);
    const keys = routes.map(key);
    expect(keys).toContain("GET /apps/:id");
    expect(keys).toContain("POST /node/claim");
    expect(keys).toContain("POST /hooks/:triggerId/:secret");
    expect(routes.find((r) => key(r) === "GET /apps/:id")?.authenticated).toBe(true);
    expect(routes.find((r) => key(r) === "POST /node/claim")?.authenticated).toBe(false);
    expect(routes.find((r) => key(r) === "GET /collaudo/setup")?.authenticated).toBe(true);
  });

  it("ogni route con un parametro d'oggetto monta guarded o ha un'eccezione motivata", () => {
    const { uncovered } = guards.checkRouteGuards(routes);
    const list = uncovered.map((k) => `  - ${k}`).join("\n");
    expect(uncovered, `Route senza controllo per organizzazione (né guarded né eccezione in ROUTE_GUARDS) (${uncovered.length}):\n${list}\n`).toEqual([]);
  });

  it("guarded legge un parametro che esiste nel percorso; fuori da requireAuth solo eccezioni; eccezioni valide", () => {
    const { wrongParam, unauthenticated, publicWithoutExempt, badExempt } = guards.checkRouteGuards(routes);
    expect({ wrongParam, unauthenticated, publicWithoutExempt, badExempt }).toEqual({
      wrongParam: [],
      unauthenticated: [],
      publicWithoutExempt: [],
      badExempt: [],
    });
  });

  it("il controllo rileva su un router di prova: route scoperta, parametro sbagliato, guarded fuori da requireAuth, eccezione orfana", () => {
    const ok: RequestHandler = (_req, res) => {
      res.end();
    };
    const router = Router();
    router.get("/pubblica/:id", guards.guarded("app", "view"), ok);
    router.get("/pubblica-senza-motivo/:id", ok);
    router.use(requireAuth);
    router.get("/giusta/:id", guards.guarded("app", "view"), ok);
    router.get("/sbagliata/:appId", guards.guarded("app", "view"), ok);
    router.get("/sbagliata-prefisso/:idApp", guards.guarded("app", "view"), ok);
    router.get("/altro-param/:appId", guards.guarded("app", "view", { param: "appId" }), ok);
    router.get("/convertita/:number", guards.guarded("pending_action", "view", { resolve: () => 1 }), ok);
    router.get("/scoperta/:id", ok);
    // guarded dopo il handler: il handler risponde prima del controllo, quindi non vale come copertura
    router.get("/tardiva/:id", ok, guards.guarded("app", "view"));
    router.get("/esente/:character", ok);
    router.get("/elenco", ok);
    const test = guards.listApiRoutes([{ router, prefix: "" }]);
    expect(test.find((r) => r.path === "/giusta/:id")?.guards).toEqual([{ type: "app", action: "view", param: "id", resolved: false }]);
    expect(test.find((r) => r.path === "/tardiva/:id")?.guards).toEqual([]);
    const check = guards.checkRouteGuards(test, {
      "GET /esente/:character": guards.exempt("parametro non d'oggetto: personaggio"),
      "GET /non-esiste/:id": guards.exempt("route che non esiste più nel router"),
      "GET /senza-motivo/:x": guards.exempt(""),
    });
    expect(check).toEqual({
      uncovered: ["GET /scoperta/:id", "GET /tardiva/:id"],
      wrongParam: ["GET /sbagliata/:appId (param «id»)", "GET /sbagliata-prefisso/:idApp (param «id»)"],
      unauthenticated: ["GET /pubblica/:id"],
      publicWithoutExempt: ["GET /pubblica-senza-motivo/:id"],
      badExempt: ["GET /non-esiste/:id", "GET /senza-motivo/:x"],
    });
  });
});
