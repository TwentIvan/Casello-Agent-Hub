import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { RegisteredRoute, RouteGuardEntry } from "../src/lib/org/route-guards";

// Copertura dei controlli per organizzazione (spec 2026-12-21 §7): ogni route con un parametro nel percorso dichiara in
// ROUTE_GUARDS il suo controllo ({type, action}) o un'eccezione motivata ({exempt}). Le route che non passano da
// requireAuth (pubbliche, nodi, collaudo, webhook, segnalazioni dal plugin) possono essere solo eccezioni.
// Finché le route non passano tutte dal filtro dell'organizzazione (Task 6–8) il secondo test fallisce con l'elenco.

const ENV_KEYS = ["AUTH_DISABLED", "ALLOWED_EMAILS", "CASELLO_SECRET_KEY", "PUBLIC_APP_URL"];
const saved: Record<string, string | undefined> = {};

let routes: RegisteredRoute[] = [];
let ROUTE_GUARDS: Readonly<Record<string, RouteGuardEntry>> = {};
let routeKey: (r: { method: string; path: string }) => string;
let routeHasParams: (path: string) => boolean;

beforeAll(async () => {
  // lib/auth legge la configurazione del login all'import: i moduli si caricano dopo l'ambiente
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  Object.assign(process.env, {
    AUTH_DISABLED: "true",
    ALLOWED_EMAILS: "dev@localhost",
    CASELLO_SECRET_KEY: "a".repeat(64),
    PUBLIC_APP_URL: "https://casello.example.test",
  });
  const guards = await import("../src/lib/org/route-guards");
  const { default: apiRouter } = await import("../src/routes");
  const { hooksRouter } = await import("../src/routes/hooks");
  ROUTE_GUARDS = guards.ROUTE_GUARDS;
  routeKey = guards.routeKey;
  routeHasParams = guards.routeHasParams;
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
    const keys = routes.map(routeKey);
    expect(keys).toContain("GET /apps/:id");
    expect(keys).toContain("POST /node/claim");
    expect(keys).toContain("POST /hooks/:triggerId/:secret");
    expect(routes.find((r) => routeKey(r) === "GET /apps/:id")?.authenticated).toBe(true);
    expect(routes.find((r) => routeKey(r) === "POST /node/claim")?.authenticated).toBe(false);
    expect(routes.find((r) => routeKey(r) === "GET /collaudo/setup")?.authenticated).toBe(true);
  });

  it("ogni route con un parametro d'oggetto ha il suo controllo o un'eccezione motivata", () => {
    const missing = routes.filter((r) => routeHasParams(r.path) && !(routeKey(r) in ROUTE_GUARDS)).map(routeKey);
    const list = missing.map((k) => `  - ${k}`).join("\n");
    expect(missing, `Route senza controllo per organizzazione in ROUTE_GUARDS (${missing.length}):\n${list}\n`).toEqual([]);
  });

  it("le route fuori da requireAuth sono solo eccezioni (non hanno un attore per can())", () => {
    const wrong = routes
      .filter((r) => !r.authenticated)
      .map(routeKey)
      .filter((k) => {
        const g = ROUTE_GUARDS[k];
        return g !== undefined && !("exempt" in g);
      });
    expect(wrong).toEqual([]);
  });

  it("il registro non ha voci per route che non esistono più e ogni eccezione ha un motivo", () => {
    const existing = new Set(routes.map(routeKey));
    expect(Object.keys(ROUTE_GUARDS).filter((k) => !existing.has(k))).toEqual([]);
    for (const [k, g] of Object.entries(ROUTE_GUARDS)) {
      if ("exempt" in g) expect(g.exempt.trim().length, k).toBeGreaterThan(10);
    }
  });
});
