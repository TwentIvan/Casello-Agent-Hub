import { describe, expect, it } from "vitest";

// Ambito `agent` come elenco di permessi (revisione del 18 dicembre 2026, I1): funzione pura, nessun DB.
// lib/auth legge la configurazione del login all'import: senza variabili si importa con AUTH_DISABLED, come gli altri test
process.env.AUTH_DISABLED ??= "true";
const { AGENT_ALLOWED_WRITES, hasScopeFor } = await import("./auth");

const agent = ["agent"] as const;
const can = (method: string, path: string) => hasScopeFor(method, path, [...agent]);

describe("ambito agent: elenco di permessi", () => {
  it("legge tutto (GET e HEAD)", () => {
    for (const path of ["/apps", "/apps/4/bugs", "/team-instances/1/works", "/fleet", "/qualsiasi/cosa"]) {
      expect(can("GET", path), path).toBe(true);
      expect(can("HEAD", path), path).toBe(true);
    }
  });

  it("scrive solo sulle route degli strumenti del catalogo", () => {
    const allowed: [string, string][] = [
      ["POST", "/agents"],
      ["PATCH", "/agents/3"],
      ["PUT", "/agents/3/tools"],
      ["POST", "/agents/3/runs"],
      ["POST", "/runs/9/cancel"],
      ["POST", "/apps/4/tools"],
      ["PATCH", "/apps/4/tools/12"],
      ["POST", "/apps/4/mcp-tools/refresh"],
      ["POST", "/agents/3/triggers"],
      ["POST", "/triggers/5/pause"],
      ["POST", "/triggers/5/resume"],
      ["POST", "/triggers/5/test"],
      ["POST", "/apps/4/analyses"],
      ["POST", "/analyses/7/cancel"],
      ["POST", "/apps/4/plan/issues"],
      ["POST", "/skills"],
      ["PATCH", "/skills/mia-skill"],
      ["POST", "/skills/mia-skill/deprecate"],
      ["POST", "/team-templates"],
      ["PUT", "/team-templates/2"],
      ["POST", "/team-instances"],
      ["PUT", "/team-instances/2"],
      ["POST", "/team-instances/2/updates/apply"],
      ["POST", "/team-instances/2/activate"],
      ["POST", "/team-instances/2/close"],
      ["POST", "/team-instances/2/messages"],
      ["PUT", "/team-instances/2/budget"],
      ["POST", "/catalog/refresh"],
    ];
    for (const [method, path] of allowed) expect(can(method, path), `${method} ${path}`).toBe(true);
  });

  it("maiuscole e barra finale non cambiano l'esito (Express non le distingue)", () => {
    expect(can("PATCH", "/Apps/4/Tools/12/")).toBe(true);
    expect(can("POST", "/Team-Instances/2/Activate")).toBe(true);
    expect(can("PATCH", "/Triggers/5")).toBe(false);
    expect(can("PUT", "/Fleet/Policy/")).toBe(false);
  });

  it("le altre scritture sono negate", () => {
    const denied: [string, string][] = [
      // Fuori dal catalogo
      ["PATCH", "/triggers/5"],
      ["POST", "/agents/3/triggers/test"],
      ["PUT", "/fleet/policy"],
      ["POST", "/fleet/pause"],
      ["POST", "/fleet/resume"],
      ["POST", "/runs/9/messages"],
      ["POST", "/apps/4/architecture/refresh"],
      ["POST", "/plan-conversations/1/messages"],
      ["POST", "/team-instances/2/attachments"],
      ["POST", "/chat-attachments"],
      ["POST", "/lead-conversations"],
      ["PUT", "/apps/4/agent-models"],
      ["POST", "/team-events/read"],
      ["POST", "/apps/4/plan/issues/refresh"],
      // Segmenti in più non passano
      ["POST", "/agents/3/runs/extra"],
      ["PATCH", "/apps/4/tools/12/altro"],
      // Già negate (AGENT_DENIED_ROUTES prevale)
      ["POST", "/pending-actions/1/approve"],
      ["PATCH", "/analysis-items/1"],
      ["PUT", "/team-instances/2/plan"],
      ["POST", "/apps"],
      ["PATCH", "/apps/4"],
      ["DELETE", "/agents/3"],
      ["DELETE", "/apps/4/tools/12"],
    ];
    for (const [method, path] of denied) expect(can(method, path), `${method} ${path}`).toBe(false);
  });

  it("i permessi sono solo scritture con un nome di strumento, mai GET o DELETE", () => {
    for (const r of AGENT_ALLOWED_WRITES) {
      expect(["POST", "PUT", "PATCH"]).toContain(r.method);
      expect(r.tools.length).toBeGreaterThan(0);
      expect(r.path.flags).toContain("i");
    }
  });

  it("gli altri ambiti non cambiano", () => {
    expect(hasScopeFor("PUT", "/fleet/policy", ["api:write"])).toBe(true);
    expect(hasScopeFor("PUT", "/fleet/policy", ["api:read"])).toBe(false);
    expect(hasScopeFor("POST", "/agents/3/runs", ["runs"])).toBe(true);
    expect(hasScopeFor("POST", "/skills", ["runs"])).toBe(false);
  });
});
