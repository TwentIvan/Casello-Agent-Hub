import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { db, pool, appsTable, agentsTable, appToolsTable, agentToolsTable } from "@workspace/db";
import { loadAgentTools, loadAppConnection, maskSensitiveArgs, resolveCompositeTools, toFunctionTools } from "./catalog";
import type { CatalogTool } from "./types";

const HTTP_DEF = { method: "GET", path: "/items", paramLocations: {} };

async function seed() {
  const [app] = await db
    .insert(appsTable)
    .values({
      name: "Mister",
      slug: "mister",
      baseUrl: "http://mister.example",
      internalBaseUrl: "http://mister:3000/api",
      userAuth: { header: "authorization", scheme: "Bearer" },
    })
    .returning();
  const [general] = await db
    .insert(agentsTable)
    .values({ appId: app!.id, name: "Generale", role: "general" })
    .returning();
  const [area] = await db.insert(agentsTable).values({ appId: app!.id, name: "Rose", role: "area" }).returning();
  const tools = await db
    .insert(appToolsTable)
    .values([
      { appId: app!.id, name: "list_a", kind: "http", status: "active", definition: HTTP_DEF },
      { appId: app!.id, name: "list_b", kind: "http", status: "active", definition: HTTP_DEF },
      { appId: app!.id, name: "draft_c", kind: "http", status: "draft", definition: HTTP_DEF },
      // L0 alzato a L3 dall'utente: livello effettivo vietato, non va offerto
      { appId: app!.id, name: "blocked_e", kind: "http", status: "active", level: "L0", levelOverride: "L3", definition: HTTP_DEF },
      { appId: app!.id, name: "mcp_f", kind: "mcp", status: "active", level: "L1", definition: { mcpName: "cerca" } },
      // Definizione non più valida: va saltata
      { appId: app!.id, name: "broken_d", kind: "http", status: "active", definition: { method: "GET" } },
      // I tool ui li esegue il client: offerti solo con `includeUi` (run avviate con clientTools)
      { appId: app!.id, name: "open_page", kind: "ui", status: "active", definition: { action: "navigate" } },
      {
        appId: app!.id,
        name: "combo",
        kind: "composite",
        status: "active",
        definition: { steps: [{ tool: "list_a", args: {} }], output: {} },
      },
    ])
    .returning();
  const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
  await db.insert(agentToolsTable).values([
    { agentId: area!.id, toolId: byName["list_b"]!.id },
    { agentId: area!.id, toolId: byName["draft_c"]!.id },
    { agentId: area!.id, toolId: byName["open_page"]!.id },
    { agentId: area!.id, toolId: byName["combo"]!.id },
  ]);
  return { app: app!, general: general!, area: area! };
}

// Il DB di prova è condiviso tra i file: lo si lascia vuoto
afterAll(async () => {
  await pool.query("TRUNCATE apps RESTART IDENTITY CASCADE");
});

describe("catalogo dei tool", () => {
  beforeEach(async () => {
    await pool.query("TRUNCATE apps RESTART IDENTITY CASCADE");
  });

  it("l'agente general vede i tool http, mcp e composite active dell'app, non i draft, gli ui né i L3", async () => {
    const { general } = await seed();
    const tools = await loadAgentTools(general.id);
    expect(tools.map((t) => t.name).sort()).toEqual(["combo", "list_a", "list_b", "mcp_f"]);
    expect(tools[0]!.definition).toMatchObject({ method: "GET", path: "/items" });
  });

  it("con includeUi si aggiungono i tool ui active (general e area collegati)", async () => {
    const { general, area } = await seed();
    expect((await loadAgentTools(general.id, { includeUi: true })).map((t) => t.name).sort()).toEqual([
      "combo", "list_a", "list_b", "mcp_f", "open_page",
    ]);
    expect((await loadAgentTools(area.id, { includeUi: true })).map((t) => t.name)).toEqual(["list_b", "open_page", "combo"]);
  });

  it("l'agente area vede solo i tool collegati e active", async () => {
    const { area } = await seed();
    const tools = await loadAgentTools(area.id);
    expect(tools.map((t) => t.name)).toEqual(["list_b", "combo"]);
    // I passi del composto si collegano anche se non sono collegati all'agente
    expect(tools[1]!.compositeSteps?.map((t) => t.name)).toEqual(["list_a"]);
  });

  it("loadAppConnection restituisce i campi di esecuzione dell'app", async () => {
    const { app } = await seed();
    const conn = await loadAppConnection(app.id);
    expect(conn).toEqual({
      baseUrl: "http://mister.example",
      internalBaseUrl: "http://mister:3000/api",
      userAuth: { header: "authorization", scheme: "Bearer" },
      serviceAuth: null,
      serviceSecretEnc: null,
      mcpUrl: null,
      extraHeaders: [],
    });
  });

  it("esegue query concorrenti sul pool condiviso (PGlite con più connessioni)", async () => {
    const results = await Promise.all(
      Array.from({ length: 6 }, (_, i) => pool.query("select $1::int as n, pg_sleep(0.05)", [i])),
    );
    expect(results.map((r) => r.rows[0].n)).toEqual([0, 1, 2, 3, 4, 5]);
  });
});

function tool(paramsSchema: Record<string, unknown>): CatalogTool {
  return {
    id: 1,
    appId: 1,
    name: "login",
    description: "Accede",
    kind: "http",
    identity: "user",
    level: "L2",
    levelOverride: null,
    status: "active",
    paramsSchema,
    definition: { method: "POST", path: "/login", paramLocations: {} },
    evidence: null,
    needsVerification: false,
    createdAt: new Date(),
    updatedAt: new Date(),
  };
}

describe("maskSensitiveArgs", () => {
  const schema = {
    type: "object",
    properties: {
      user: { type: "string" },
      password: { type: "string", "x-sensitive": true },
    },
  };

  it("oscura le proprietà marcate x-sensitive", () => {
    expect(maskSensitiveArgs(tool(schema), { user: "ivan", password: "segreta" })).toEqual({
      user: "ivan",
      password: "***",
    });
  });

  it("non modifica gli argomenti ricevuti", () => {
    const args = { user: "ivan", password: "segreta" };
    maskSensitiveArgs(tool(schema), args);
    expect(args.password).toBe("segreta");
  });

  it("argomenti non oggetto con proprietà sensibili nello schema: oscurati per intero", () => {
    expect(maskSensitiveArgs(tool(schema), '{"password":"segr')).toBe("***");
  });
});

describe("toFunctionTools", () => {
  it("converte in function tool senza le estensioni x-*", () => {
    const t = {
      ...tool({ type: "object", properties: { password: { type: "string", "x-sensitive": true } } }),
      level: "L1" as const,
    };
    expect(toFunctionTools([t])).toEqual([
      {
        type: "function",
        function: {
          name: "login",
          description: "Accede",
          parameters: { type: "object", properties: { password: { type: "string" } } },
        },
      },
    ]);
  });

  it("presenta i tool ui e composite ricevuti (li filtra chi carica i tool), mai i L3", () => {
    const http = tool({ type: "object", properties: {} });
    const ui = { ...http, name: "apri", kind: "ui" as const, definition: { action: "navigate" } };
    const composite = { ...http, name: "combo", kind: "composite" as const, definition: { steps: [], output: {} } };
    const blocked = { ...http, name: "vietato", levelOverride: "L3" as const };
    expect(
      toFunctionTools([http, ui, composite, blocked]).map((t) => (t.type === "function" ? t.function.name : t.type)),
    ).toEqual(["login", "apri", "combo"]);
  });

  it("strumento L2: aggiunge destinatario e sintesi obbligatori, senza toccare lo schema salvato", () => {
    const schema = { type: "object", properties: { id: { type: "string" } }, required: ["id"] };
    const [fn] = toFunctionTools([tool(schema)]);
    const params = (fn as { function: { parameters: Record<string, any> } }).function.parameters;
    expect(Object.keys(params.properties)).toEqual(["id", "destinatario", "sintesi"]);
    expect(params.properties.destinatario).toMatchObject({ type: "string" });
    expect(params.properties.destinatario.description).toMatch(/\S/);
    expect(params.properties.sintesi).toMatchObject({ type: "string", maxLength: 500 });
    expect(params.properties.sintesi.description).toMatch(/\S/);
    expect(params.required).toEqual(["id", "destinatario", "sintesi"]);
    expect(schema).toEqual({ type: "object", properties: { id: { type: "string" } }, required: ["id"] });
  });

  it("strumento L2 senza properties né required, o con override a L2", () => {
    const [bare] = toFunctionTools([tool({ type: "object" })]);
    expect((bare as any).function.parameters.required).toEqual(["destinatario", "sintesi"]);
    const overridden = { ...tool({ type: "object", properties: {} }), level: "L1" as const, levelOverride: "L2" as const };
    const [fn] = toFunctionTools([overridden]);
    expect(Object.keys((fn as any).function.parameters.properties)).toEqual(["destinatario", "sintesi"]);
  });

  it("strumento L1: nessun parametro aggiunto", () => {
    const t = { ...tool({ type: "object", properties: {} }), level: "L1" as const };
    expect((toFunctionTools([t])[0] as any).function.parameters).toEqual({ type: "object", properties: {} });
  });
});

describe("tool composti nel catalogo", () => {
  beforeEach(async () => {
    await pool.query("TRUNCATE apps RESTART IDENTITY CASCADE");
  });

  async function seedComposite(
    steps: { name: string; level?: "L0" | "L1" | "L2" | "L3"; status?: "active" | "draft"; sensitive?: boolean; nestedSensitive?: boolean }[],
  ) {
    const [app] = await db.insert(appsTable).values({ name: "Mister", slug: "mister", baseUrl: "http://mister.example" }).returning();
    const [general] = await db.insert(agentsTable).values({ appId: app!.id, name: "Generale", role: "general" }).returning();
    await db.insert(appToolsTable).values([
      ...steps.map((s) => ({
        appId: app!.id,
        name: s.name,
        kind: "http" as const,
        status: s.status ?? ("active" as const),
        level: s.level ?? ("L0" as const),
        definition: { method: "POST", path: `/${s.name}`, paramLocations: {} },
        paramsSchema: {
          type: "object",
          properties: {
            codice: s.nestedSensitive
              ? { type: "array", items: { type: "object", properties: { token: { type: "string", "x-sensitive": true } } } }
              : { type: "string", ...(s.sensitive ? { "x-sensitive": true } : {}) },
          },
        },
      })),
      {
        appId: app!.id,
        name: "combo",
        kind: "composite" as const,
        status: "active" as const,
        level: "L0" as const,
        definition: { steps: steps.map((s) => ({ tool: s.name, args: { codice: "$input.codice" } })), output: {} },
        paramsSchema: { type: "object", properties: { codice: { type: "string" }, altro: { type: "string" } } },
      },
    ]);
    return general!;
  }

  it("il livello del composto è il più alto dei passi e i passi sono collegati in ordine", async () => {
    const general = await seedComposite([{ name: "leggi" }, { name: "scrivi", level: "L2" }]);
    const combo = (await loadAgentTools(general.id)).find((t) => t.name === "combo")!;
    expect(combo.level).toBe("L0");
    expect(combo.levelOverride).toBe("L2");
    expect(combo.compositeSteps?.map((t) => t.name)).toEqual(["leggi", "scrivi"]);
    // Offerto come L2: destinatario e sintesi obbligatori
    const [fn] = toFunctionTools([combo]);
    expect((fn as any).function.parameters.required).toEqual(["destinatario", "sintesi"]);
  });

  it("un passo L3, non attivo o inesistente esclude il composto", async () => {
    for (const steps of [[{ name: "leggi" }, { name: "vietato", level: "L3" as const }], [{ name: "bozza", status: "draft" as const }]]) {
      await pool.query("TRUNCATE apps RESTART IDENTITY CASCADE");
      const general = await seedComposite(steps);
      expect((await loadAgentTools(general.id)).map((t) => t.name)).not.toContain("combo");
    }
    await pool.query("TRUNCATE apps RESTART IDENTITY CASCADE");
    const general = await seedComposite([{ name: "leggi" }]);
    await pool.query("DELETE FROM app_tools WHERE name = 'leggi'");
    expect((await loadAgentTools(general.id)).map((t) => t.name)).toEqual([]);
  });

  it("un argomento che finisce in un parametro sensibile di un passo diventa sensibile nel composto", async () => {
    const general = await seedComposite([{ name: "accedi", sensitive: true }]);
    const combo = (await loadAgentTools(general.id)).find((t) => t.name === "combo")!;
    expect(maskSensitiveArgs(combo, { codice: "segreto", altro: "x" })).toEqual({ codice: "***", altro: "x" });
  });

  it("I7: un argomento che finisce in un parametro con parti sensibili (array di oggetti) diventa sensibile nel composto", async () => {
    const general = await seedComposite([{ name: "invia", nestedSensitive: true }]);
    const combo = (await loadAgentTools(general.id)).find((t) => t.name === "combo")!;
    expect(maskSensitiveArgs(combo, { codice: [{ token: "t" }], altro: "x" })).toEqual({ codice: "***", altro: "x" });
  });

  it("resolveCompositeTools lascia com'erano gli altri tool", async () => {
    const general = await seedComposite([{ name: "leggi" }]);
    const tools = await loadAgentTools(general.id);
    const again = await resolveCompositeTools(tools.filter((t) => t.kind !== "composite"));
    expect(again.map((t) => t.name)).toEqual(["leggi"]);
  });
});
