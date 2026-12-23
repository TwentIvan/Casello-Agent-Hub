import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { RegisteredRoute } from "./route-guards";

// Proposte dei membri sui cataloghi: il dispatcher esegue solo le route di catalogo con azione `edit`, e l'elenco delle
// route proponibili (con le loro funzioni di servizio) più quello delle non proponibili coincide con le route che montano
// `guarded`/`guardedOrg` di un catalogo con azione `edit`. Una route di catalogo nuova va messa in uno dei due elenchi.

const ENV_KEYS = ["AUTH_DISABLED", "ALLOWED_EMAILS", "CASELLO_SECRET_KEY", "PUBLIC_APP_URL"];
const saved: Record<string, string | undefined> = {};
const CATALOG = new Set(["app", "agent", "tool", "skill", "team_template"]);

let routes: RegisteredRoute[] = [];
let mod: typeof import("./catalog-proposals");
let guards: typeof import("./route-guards");

beforeAll(async () => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  Object.assign(process.env, {
    AUTH_DISABLED: "true",
    ALLOWED_EMAILS: "dev@localhost",
    CASELLO_SECRET_KEY: "a".repeat(64),
    PUBLIC_APP_URL: "https://casello.example.test",
  });
  guards = await import("./route-guards");
  mod = await import("./catalog-proposals");
  const { default: apiRouter } = await import("../../routes");
  routes = guards.listApiRoutes([{ router: apiRouter, prefix: "" }]);
});

afterAll(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

describe("route proponibili", () => {
  it("proponibili e non proponibili sono esattamente le route di catalogo con azione edit", async () => {
    const editRoutes = routes
      .filter((r) => r.guards.some((g) => CATALOG.has(g.type) && g.action === "edit"))
      .map((r) => guards.routeKey(r))
      .sort();
    const proposable = (await mod.catalogProposalRoutes()).map((r) => `${r.method} ${r.path}`);
    const notProposable = Object.keys(mod.NOT_PROPOSABLE);
    expect(proposable.filter((k) => notProposable.includes(k))).toEqual([]);
    expect([...proposable, ...notProposable].sort()).toEqual(editRoutes);
    for (const reason of Object.values(mod.NOT_PROPOSABLE)) expect(reason.length).toBeGreaterThan(10);
  });

  it("ogni route proponibile controlla lo stesso tipo d'oggetto (e parametro) della sua guardia", async () => {
    for (const entry of await mod.catalogProposalRoutes()) {
      const route = routes.find((r) => r.method === entry.method && r.path === entry.path)!;
      const guard = route.guards.find((g) => CATALOG.has(g.type) && g.action === "edit")!;
      const target = entry.target;
      if ("param" in target) {
        expect([entry.path, guard.type, guard.param]).toEqual([entry.path, target.type, target.param]);
      } else if ("create" in target) {
        // guardedOrg: permesso sull'organizzazione dell'attore per quel tipo
        expect([entry.path, guard.type, guard.resolved]).toEqual([entry.path, target.type, true]);
      } else {
        // POST /agents: l'App del corpo, controllata dal servizio; la guardia chiede il permesso sugli agenti
        expect([entry.path, guard.type]).toEqual(["/agents", "agent"]);
      }
    }
  });
});

describe("percorsi delle proposte", () => {
  it("normalizza il percorso rispetto a /api e rifiuta quelli non validi", () => {
    expect(mod.normalizeProposalPath("/api/agents/12")).toBe("/agents/12");
    expect(mod.normalizeProposalPath("/agents/12/")).toBe("/agents/12");
    expect(mod.normalizeProposalPath("agents/12")).toBeNull();
    expect(mod.normalizeProposalPath("/agents/12?x=1")).toBeNull();
    expect(mod.normalizeProposalPath("/agents/../apps/1")).toBeNull();
    expect(mod.normalizeProposalPath("/agents//1")).toBeNull();
  });

  it("riconosce i parametri del percorso", () => {
    expect(mod.matchPath("/apps/:id/tools/:toolId", "/apps/3/tools/9")).toEqual({ id: "3", toolId: "9" });
    expect(mod.matchPath("/skills/:code", "/skills/revisore%2Ecodice")).toEqual({ code: "revisore.codice" });
    expect(mod.matchPath("/agents/:id", "/agents/3/tools")).toBeNull();
    expect(mod.matchPath("/agents/:id", "/apps/3")).toBeNull();
  });
});
