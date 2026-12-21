import { describe, expect, it, vi } from "vitest";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions";
import type { ChatResult } from "./ai/chat-types";
import {
  DEFAULT_LIMITS,
  instructionMessage,
  instructionNote,
  runAgentLoop,
  SHARED_RESULT_NOTE,
  TRUNCATED_REPLY_ERROR,
  type LoopActivity,
  type LoopDeps,
  type LoopState,
  type QueueActionResult,
  type StepRecord,
} from "./agent-loop";
import type { CatalogTool, ToolResult } from "./tools/types";

function makeTool(overrides: Partial<CatalogTool> & { name: string }): CatalogTool {
  const now = new Date(0);
  return {
    id: 1,
    appId: 1,
    description: `Descrizione di ${overrides.name}`,
    kind: "http",
    identity: "user",
    level: "L1",
    levelOverride: null,
    status: "active",
    paramsSchema: { type: "object", properties: {} },
    definition: { method: "GET", path: "/x", paramLocations: {} },
    evidence: null,
    needsVerification: false,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  } as CatalogTool;
}

const leggiRosa = makeTool({ name: "leggi_rosa", description: "Legge la rosa", level: "L0" });
const leggiCalendario = makeTool({ name: "leggi_calendario", level: "L0" });
const scambia = makeTool({
  name: "proponi_scambio",
  description: "Propone uno scambio",
  level: "L2",
  paramsSchema: {
    type: "object",
    properties: { da: { type: "string" }, a: { type: "string" } },
    required: ["da", "a"],
  },
  definition: { method: "POST", path: "/scambi", paramLocations: {} },
});
const scrivi = makeTool({ name: "scrivi", level: "L1" });
const apriPagina = makeTool({ name: "apri_pagina", kind: "ui", definition: { action: "navigate" } });
const tools = [leggiRosa, leggiCalendario, scambia, scrivi, apriPagina];

const SCAMBIO = '{"da":"Totti","a":"Del Piero","destinatario":"Lazio","sintesi":"Totti per Del Piero"}';

function reply(content: string, tokens = 10): ChatResult {
  return { content, toolCalls: [], promptTokens: tokens, completionTokens: 0, cachedPromptTokens: 0 };
}

function callTools(calls: { id: string; name: string; args: string }[], promptTokens = 10): ChatResult {
  return {
    content: null,
    toolCalls: calls.map((c) => ({ id: c.id, name: c.name, arguments: c.args })),
    promptTokens,
    completionTokens: 5,
    cachedPromptTokens: 0,
  };
}

function initialState(): LoopState {
  return {
    messages: [{ role: "user", content: "ciao" }],
    queue: [],
    rounds: 0,
    tokens: 0,
    activeMs: 0,
  };
}

// Dipendenze finte: il modello risponde secondo la sequenza data
function makeDeps(responses: ChatResult[], extra: Partial<LoopDeps> = {}) {
  const steps: StepRecord[] = [];
  const seen: ChatCompletionMessageParam[][] = [];
  const chat = vi.fn(async (messages: ChatCompletionMessageParam[]) => {
    seen.push(JSON.parse(JSON.stringify(messages)));
    const next = responses.shift();
    if (!next) throw new Error("nessuna risposta prevista");
    return next;
  });
  const executeTool = vi.fn(
    async (tool: CatalogTool, args: Record<string, unknown>): Promise<ToolResult> => ({
      ok: true,
      status: 200,
      content: `${tool.name}:${JSON.stringify(args)}`,
    }),
  );
  const queueAction = vi.fn(
    async (
      _tool: CatalogTool,
      _args: Record<string, unknown>,
      _recipient: string,
      _summary: string,
    ): Promise<QueueActionResult> => ({ ok: true, number: 7 }),
  );
  const deps: LoopDeps = {
    chat,
    tools,
    executeTool,
    queueAction,
    onStep: async (s) => {
      steps.push(s);
    },
    ...extra,
  };
  return { deps, steps, chat, executeTool, queueAction, seen };
}

// Ogni tool_call di un messaggio assistente ha esattamente un messaggio tool
function expectValidHistory(messages: ChatCompletionMessageParam[]): void {
  const callIds: string[] = [];
  const answered: string[] = [];
  for (const m of messages) {
    if (m.role === "assistant" && m.tool_calls) {
      for (const tc of m.tool_calls) {
        expect(tc.type).toBe("function");
        callIds.push(tc.id);
      }
    }
    if (m.role === "tool") answered.push(m.tool_call_id);
  }
  expect([...answered].sort()).toEqual([...callIds].sort());
}

describe("runAgentLoop", () => {
  it("risposta diretta", async () => {
    const { deps, steps } = makeDeps([reply("Ecco la risposta")]);
    const out = await runAgentLoop(initialState(), deps);
    expect(out.type).toBe("finished");
    if (out.type !== "finished") return;
    expect(out.content).toBe("Ecco la risposta");
    expect(steps.map((s) => s.type)).toEqual(["model"]);
    expect(out.state.rounds).toBe(0);
    expect(out.state.tokens).toBe(10);
  });

  it("contenuto finale nullo → stringa vuota", async () => {
    const { deps } = makeDeps([{ content: null, toolCalls: [], promptTokens: 1, completionTokens: 1, cachedPromptTokens: 0 }]);
    const out = await runAgentLoop(initialState(), deps);
    expect(out).toMatchObject({ type: "finished", content: "" });
  });

  it("risposta troncata dal limite di token senza tool call → run fallita, non un esito", async () => {
    const { deps, steps } = makeDeps([{ ...reply("a metà frase senza chiamata"), truncated: true }]);
    const out = await runAgentLoop(initialState(), deps);
    expect(out).toMatchObject({ type: "failed", error: TRUNCATED_REPLY_ERROR });
    expect(steps.map((s) => s.type)).toEqual(["model"]);
  });

  it("risposta troncata ma con tool call complete → le chiamate si eseguono", async () => {
    const { deps, executeTool } = makeDeps([
      { ...callTools([{ id: "c1", name: "leggi_rosa", args: "{}" }]), truncated: true },
      reply("fatto"),
    ]);
    const out = await runAgentLoop(initialState(), deps);
    expect(out).toMatchObject({ type: "finished", content: "fatto" });
    expect(executeTool).toHaveBeenCalledTimes(1);
  });

  it("risposta troncata con una tool call spezzata → il modello riceve che gli argomenti sono stati troncati, nessuna esecuzione", async () => {
    const { deps, steps, executeTool, seen } = makeDeps([
      { ...callTools([{ id: "c1", name: "leggi_rosa", args: '{"squadra": "Ro' }]), truncated: true },
      reply("Riprovo in parti"),
    ]);
    const out = await runAgentLoop(initialState(), deps);
    expect(out).toMatchObject({ type: "finished", content: "Riprovo in parti" });
    expect(executeTool).not.toHaveBeenCalled();
    expect(String(seen[1][2].content)).toMatch(/troncati dal limite di risposta/);
    expect(String(seen[1][2].content)).toMatch(/più corti/);
    expect(steps[1]).toMatchObject({ type: "tool", ok: false });
    expectValidHistory(out.state.messages);
  });

  it("argomenti JSON non validi in una risposta non troncata: resta il messaggio sul JSON", async () => {
    const { deps, seen } = makeDeps([callTools([{ id: "c1", name: "leggi_rosa", args: '{"squadra": "Ro' }]), reply("ok")]);
    await runAgentLoop(initialState(), deps);
    expect(String(seen[1][2].content)).toMatch(/non sono JSON valido/);
    expect(String(seen[1][2].content)).not.toMatch(/troncati/);
  });

  it("un giro di tool", async () => {
    const { deps, steps, executeTool, seen } = makeDeps([
      callTools([{ id: "c1", name: "leggi_rosa", args: '{"squadra":"Roma"}' }]),
      reply("La rosa è pronta"),
    ]);
    const out = await runAgentLoop(initialState(), deps);
    expect(out).toMatchObject({ type: "finished", content: "La rosa è pronta" });
    expect(executeTool).toHaveBeenCalledTimes(1);
    expect(executeTool).toHaveBeenCalledWith(leggiRosa, { squadra: "Roma" });
    expect(steps.map((s) => s.type)).toEqual(["model", "tool", "model"]);
    expect(steps[1]).toMatchObject({
      type: "tool",
      toolName: "leggi_rosa",
      args: { squadra: "Roma" },
      ok: true,
      httpStatus: 200,
    });
    // la seconda chiamata al modello vede la richiesta e il risultato
    const history = seen[1];
    expect(history[1]).toEqual({
      role: "assistant",
      content: null,
      tool_calls: [
        { id: "c1", type: "function", function: { name: "leggi_rosa", arguments: '{"squadra":"Roma"}' } },
      ],
    });
    expect(history[2]).toEqual({ role: "tool", tool_call_id: "c1", content: 'leggi_rosa:{"squadra":"Roma"}' });
    expect(out.state.rounds).toBe(1);
    expect(out.state.tokens).toBe(15 + 10);
    expectValidHistory(out.state.messages);
  });

  it("rimanda la firma del ragionamento della tool call (Gemini 3)", async () => {
    const extra = { extra_content: { google: { thought_signature: "firma-123" } } };
    const first = callTools([{ id: "c1", name: "leggi_rosa", args: "{}" }]);
    first.toolCalls[0]!.extra = extra;
    const { deps, seen } = makeDeps([first, reply("fatto")]);
    await runAgentLoop(initialState(), deps);
    const assistant = seen[1]![1] as unknown as { tool_calls: Record<string, unknown>[] };
    expect(assistant.tool_calls[0]).toEqual({
      id: "c1",
      type: "function",
      function: { name: "leggi_rosa", arguments: "{}" },
      ...extra,
    });
  });

  it("errore del tool registrato come passo non riuscito e restituito al modello", async () => {
    const { deps, steps, seen } = makeDeps(
      [callTools([{ id: "c1", name: "leggi_rosa", args: "{}" }]), reply("ok")],
      { executeTool: async () => ({ ok: false, status: 500, content: "errore HTTP 500" }) },
    );
    const out = await runAgentLoop(initialState(), deps);
    expect(out.type).toBe("finished");
    expect(steps[1]).toMatchObject({ ok: false, httpStatus: 500, error: "errore HTTP 500" });
    expect(seen[1][2]).toEqual({ role: "tool", tool_call_id: "c1", content: "errore HTTP 500" });
  });

  it("tool sconosciuto", async () => {
    const { deps, steps, executeTool, seen } = makeDeps([
      callTools([{ id: "c1", name: "cancella_tutto", args: "{}" }]),
      reply("Non posso farlo"),
    ]);
    const out = await runAgentLoop(initialState(), deps);
    expect(out).toMatchObject({ type: "finished", content: "Non posso farlo" });
    expect(executeTool).not.toHaveBeenCalled();
    const toolMsg = seen[1][2];
    expect(toolMsg.role).toBe("tool");
    expect(toolMsg).toMatchObject({ tool_call_id: "c1" });
    expect(String(toolMsg.content)).toContain("cancella_tutto");
    expect(steps[1]).toMatchObject({ type: "tool", toolName: "cancella_tutto", ok: false });
    expectValidHistory(out.state.messages);
  });

  it("argomenti JSON non validi", async () => {
    const { deps, steps, executeTool, seen } = makeDeps([
      callTools([{ id: "c1", name: "leggi_rosa", args: "{squadra: Roma" }]),
      reply("Riprovo dopo"),
    ]);
    const out = await runAgentLoop(initialState(), deps);
    expect(out).toMatchObject({ type: "finished", content: "Riprovo dopo" });
    expect(executeTool).not.toHaveBeenCalled();
    expect(seen[1][2]).toMatchObject({ role: "tool", tool_call_id: "c1" });
    expect(String(seen[1][2].content)).toMatch(/JSON/);
    expect(steps[1]).toMatchObject({ type: "tool", args: "{squadra: Roma", ok: false });
    expectValidHistory(out.state.messages);
  });

  it("argomenti JSON che non sono un oggetto", async () => {
    const { deps, executeTool, seen } = makeDeps([
      callTools([{ id: "c1", name: "leggi_rosa", args: "[1,2]" }]),
      reply("ok"),
    ]);
    const out = await runAgentLoop(initialState(), deps);
    expect(out.type).toBe("finished");
    expect(executeTool).not.toHaveBeenCalled();
    expect(String(seen[1][2].content)).toMatch(/oggetto/);
  });

  it("argomenti vuoti valgono come oggetto vuoto", async () => {
    const { deps, executeTool } = makeDeps([callTools([{ id: "c1", name: "leggi_rosa", args: "" }]), reply("ok")]);
    await runAgentLoop(initialState(), deps);
    expect(executeTool).toHaveBeenCalledWith(leggiRosa, {});
  });

  it("azione L2: accodata con gli argomenti senza destinatario e sintesi, mai eseguita", async () => {
    const { deps, steps, executeTool, queueAction, seen } = makeDeps([
      callTools([{ id: "c1", name: "proponi_scambio", args: SCAMBIO }]),
      reply("Scambio proposto"),
    ]);
    const out = await runAgentLoop(initialState(), deps);
    expect(out).toMatchObject({ type: "finished", content: "Scambio proposto" });
    expect(queueAction).toHaveBeenCalledTimes(1);
    expect(queueAction).toHaveBeenCalledWith(scambia, { da: "Totti", a: "Del Piero" }, "Lazio", "Totti per Del Piero");
    expect(executeTool).not.toHaveBeenCalled();
    expect(seen[1].at(-1)).toEqual({
      role: "tool",
      tool_call_id: "c1",
      content: "accodata come n. 7, in attesa di conferma dell'utente",
    });
    expect(steps.map((s) => s.type)).toEqual(["model", "queued", "model"]);
    expect(steps[1]).toMatchObject({
      type: "queued",
      toolName: "proponi_scambio",
      args: { da: "Totti", a: "Del Piero" },
      ok: true,
      queuedNumber: 7,
      recipient: "Lazio",
      summary: "Totti per Del Piero",
    });
    expectValidHistory(out.state.messages);
  });

  it("azione L2 senza sintesi → errore al modello, nessuna voce", async () => {
    const { deps, steps, queueAction, executeTool, seen } = makeDeps([
      callTools([{ id: "c1", name: "proponi_scambio", args: '{"da":"Totti","a":"Del Piero","destinatario":"Lazio"}' }]),
      reply("ok"),
    ]);
    await runAgentLoop(initialState(), deps);
    expect(queueAction).not.toHaveBeenCalled();
    expect(executeTool).not.toHaveBeenCalled();
    expect(seen[1].at(-1)).toMatchObject({
      role: "tool",
      content: "servono destinatario e sintesi per un'azione da confermare",
    });
    expect(steps[1]).toMatchObject({ type: "tool", ok: false, error: "servono destinatario e sintesi per un'azione da confermare" });
  });

  it("azione L2 con destinatario non stringa o sintesi troppo lunga → errore al modello", async () => {
    const lunga = "x".repeat(501);
    const { deps, queueAction, seen } = makeDeps([
      callTools([
        { id: "c1", name: "proponi_scambio", args: '{"da":"T","a":"D","destinatario":3,"sintesi":"s"}' },
        { id: "c2", name: "proponi_scambio", args: JSON.stringify({ da: "T", a: "D", destinatario: "L", sintesi: lunga }) },
      ]),
      reply("ok"),
    ]);
    await runAgentLoop(initialState(), deps);
    expect(queueAction).not.toHaveBeenCalled();
    expect(seen[1].slice(-2).map((m) => m.content)).toEqual([
      "servono destinatario e sintesi per un'azione da confermare",
      "la sintesi supera i 500 caratteri",
    ]);
  });

  it("azione L2 con argomenti non validi per lo schema → errore al modello, nessuna voce", async () => {
    const { deps, queueAction, seen } = makeDeps([
      callTools([{ id: "c1", name: "proponi_scambio", args: '{"da":"Totti","destinatario":"Lazio","sintesi":"s"}' }]),
      reply("ok"),
    ]);
    await runAgentLoop(initialState(), deps);
    expect(queueAction).not.toHaveBeenCalled();
    expect(String(seen[1].at(-1)!.content)).toMatch(/^argomenti non validi: /);
  });

  it("queueAction che rifiuta: il motivo arriva al modello, passo tool fallito", async () => {
    const { deps, steps, seen } = makeDeps(
      [callTools([{ id: "c1", name: "proponi_scambio", args: SCAMBIO }]), reply("ok")],
      { queueAction: async () => ({ ok: false, message: "troppe azioni in attesa di conferma" }) },
    );
    const out = await runAgentLoop(initialState(), deps);
    expect(out.type).toBe("finished");
    expect(seen[1].at(-1)).toEqual({ role: "tool", tool_call_id: "c1", content: "troppe azioni in attesa di conferma" });
    expect(steps[1]).toMatchObject({ type: "tool", toolName: "proponi_scambio", ok: false, error: "troppe azioni in attesa di conferma" });
  });

  it("eccezione di queueAction → messaggio fisso al modello", async () => {
    const { deps, seen } = makeDeps([callTools([{ id: "c1", name: "proponi_scambio", args: SCAMBIO }]), reply("ok")], {
      queueAction: async () => {
        throw new Error("connessione al DB persa: postgres://utente:segreto@host");
      },
    });
    await runAgentLoop(initialState(), deps);
    expect(seen[1].at(-1)!.content).toBe("impossibile accodare l'azione");
  });

  it("tool L1 con destinatario e sintesi superflui → eseguito senza quei campi", async () => {
    const { deps, executeTool, queueAction } = makeDeps([
      callTools([{ id: "c1", name: "scrivi", args: '{"n":1,"destinatario":"Lazio","sintesi":"s"}' }]),
      reply("ok"),
    ]);
    await runAgentLoop(initialState(), deps);
    expect(executeTool).toHaveBeenCalledWith(scrivi, { n: 1 });
    expect(queueAction).not.toHaveBeenCalled();
  });

  it("tool non L2 che dichiara un parametro destinatario: il valore resta", async () => {
    const invia = makeTool({
      name: "invia",
      level: "L1",
      paramsSchema: { type: "object", properties: { destinatario: { type: "string" } } },
    });
    const { deps, executeTool } = makeDeps(
      [callTools([{ id: "c1", name: "invia", args: '{"destinatario":"Lazio","sintesi":"s"}' }]), reply("ok")],
      { tools: [invia] },
    );
    await runAgentLoop(initialState(), deps);
    expect(executeTool).toHaveBeenCalledWith(invia, { destinatario: "Lazio" });
  });

  it("azione L2 tra due letture: le letture si eseguono, l'azione si accoda, ordine dei messaggi rispettato", async () => {
    const { deps, executeTool, queueAction, seen } = makeDeps([
      callTools([
        { id: "c1", name: "leggi_rosa", args: "{}" },
        { id: "c2", name: "proponi_scambio", args: SCAMBIO },
        { id: "c3", name: "leggi_calendario", args: "{}" },
      ]),
      reply("Fatto"),
    ]);
    const out = await runAgentLoop(initialState(), deps);
    expect(out.type).toBe("finished");
    expect(executeTool.mock.calls.map((c) => c[0].name)).toEqual(["leggi_rosa", "leggi_calendario"]);
    expect(queueAction).toHaveBeenCalledTimes(1);
    expect(seen[1].filter((m) => m.role === "tool").map((m) => m.tool_call_id)).toEqual(["c1", "c2", "c3"]);
    expectValidHistory(out.state.messages);
  });

  it("tool di interfaccia: nessuna pausa, l'esito di executeTool arriva al modello", async () => {
    const { deps, executeTool, queueAction } = makeDeps([
      callTools([{ id: "c1", name: "apri_pagina", args: '{"pagina":"rosa"}' }]),
      reply("ok"),
    ]);
    const out = await runAgentLoop(initialState(), deps);
    expect(out.type).toBe("finished");
    expect(executeTool).toHaveBeenCalledWith(apriPagina, { pagina: "rosa" });
    expect(queueAction).not.toHaveBeenCalled();
  });

  it("parallelo readOnly", async () => {
    const started: string[] = [];
    const resolvers: Record<string, (r: ToolResult) => void> = {};
    const { deps, steps, seen } = makeDeps(
      [
        callTools([
          { id: "c1", name: "leggi_rosa", args: "{}" },
          { id: "c2", name: "leggi_calendario", args: "{}" },
        ]),
        reply("Fine"),
      ],
      {
        executeTool: (tool) =>
          new Promise<ToolResult>((resolve) => {
            started.push(tool.name);
            resolvers[tool.name] = resolve;
          }),
      },
    );
    const promise = runAgentLoop(initialState(), deps);
    // entrambe partono prima che una qualsiasi termini
    await vi.waitFor(() => expect(started).toEqual(["leggi_rosa", "leggi_calendario"]));
    // termina prima la seconda: l'ordine dei messaggi resta quello originale
    resolvers.leggi_calendario({ ok: true, status: 200, content: "calendario" });
    await Promise.resolve();
    resolvers.leggi_rosa({ ok: true, status: 200, content: "rosa" });
    const out = await promise;
    expect(out.type).toBe("finished");
    expect(seen[1].slice(2)).toEqual([
      { role: "tool", tool_call_id: "c1", content: "rosa" },
      { role: "tool", tool_call_id: "c2", content: "calendario" },
    ]);
    // i passi si scrivono appena una chiamata finisce: prima quella conclusa per prima
    expect(steps.map((s) => s.toolName ?? s.type)).toEqual(["model", "leggi_calendario", "leggi_rosa", "model"]);
  });

  it("parallelo readOnly: il passo di una chiamata finita si scrive prima della fine delle altre", async () => {
    const resolvers: Record<string, (r: ToolResult) => void> = {};
    const { deps, steps } = makeDeps(
      [
        callTools([
          { id: "c1", name: "leggi_rosa", args: "{}" },
          { id: "c2", name: "leggi_calendario", args: "{}" },
        ]),
        reply("Fine"),
      ],
      {
        executeTool: (tool) =>
          new Promise<ToolResult>((resolve) => {
            resolvers[tool.name] = resolve;
          }),
      },
    );
    const promise = runAgentLoop(initialState(), deps);
    await vi.waitFor(() => expect(Object.keys(resolvers)).toHaveLength(2));
    resolvers.leggi_calendario({ ok: true, status: 200, content: "calendario" });
    await vi.waitFor(() => expect(steps.map((s) => s.toolName ?? s.type)).toEqual(["model", "leggi_calendario"]));
    resolvers.leggi_rosa({ ok: true, status: 200, content: "rosa" });
    expect((await promise).type).toBe("finished");
  });

  it("chiamate identiche nello stesso giro: eseguite una volta, risultato riusato", async () => {
    const { deps, steps, seen, executeTool } = makeDeps([
      callTools([
        { id: "c1", name: "leggi_rosa", args: '{"a":1,"b":2}' },
        { id: "c2", name: "leggi_rosa", args: '{"b":2,"a":1}' },
        { id: "c3", name: "leggi_rosa", args: '{"a":2}' },
      ]),
      reply("Fine"),
    ]);
    const out = await runAgentLoop(initialState(), deps);
    expect(out.type).toBe("finished");
    expect(executeTool).toHaveBeenCalledTimes(2);
    expect(seen[1].slice(2)).toEqual([
      { role: "tool", tool_call_id: "c1", content: 'leggi_rosa:{"a":1,"b":2}' },
      { role: "tool", tool_call_id: "c2", content: 'leggi_rosa:{"a":1,"b":2}' },
      { role: "tool", tool_call_id: "c3", content: 'leggi_rosa:{"a":2}' },
    ]);
    const shared = steps.filter((s) => s.note === SHARED_RESULT_NOTE);
    expect(shared).toHaveLength(1);
    expect(shared[0]).toMatchObject({ toolName: "leggi_rosa", ok: true, durationMs: 0 });
    expectValidHistory(seen[1]);
  });

  it("le chiamate di scrittura identiche non si uniscono", async () => {
    const { deps, executeTool } = makeDeps([
      callTools([
        { id: "c1", name: "scrivi", args: '{"n":1}' },
        { id: "c2", name: "scrivi", args: '{"n":1}' },
      ]),
      reply("ok"),
    ]);
    await runAgentLoop(initialState(), deps);
    expect(executeTool).toHaveBeenCalledTimes(2);
  });

  it("segnala l'attività in corso: modello e tool, con inizio e fine", async () => {
    const events: LoopActivity[] = [];
    const { deps } = makeDeps(
      [callTools([{ id: "c1", name: "leggi_rosa", args: "{}" }]), reply("Fine")],
      { onActivity: (a) => events.push(a) },
    );
    await runAgentLoop(initialState(), deps);
    expect(events).toEqual([
      { type: "model_start" },
      { type: "model_end" },
      { type: "tool_start", callId: "c1", toolName: "leggi_rosa" },
      { type: "tool_end", callId: "c1" },
      { type: "model_start" },
      { type: "model_end" },
    ]);
  });

  it("un errore in onActivity non ferma il ciclo; model_end anche con il modello in errore", async () => {
    const events: LoopActivity[] = [];
    const { deps } = makeDeps([], {
      onActivity: (a) => {
        events.push(a);
        throw new Error("guasto");
      },
    });
    const out = await runAgentLoop(initialState(), deps);
    expect(out.type).toBe("failed");
    expect(events).toEqual([{ type: "model_start" }, { type: "model_end" }]);
  });

  it("le chiamate non readOnly sono eseguite in sequenza", async () => {
    const started: string[] = [];
    const resolvers: ((r: ToolResult) => void)[] = [];
    const { deps } = makeDeps(
      [
        callTools([
          { id: "c1", name: "scrivi", args: '{"n":1}' },
          { id: "c2", name: "scrivi", args: '{"n":2}' },
        ]),
        reply("ok"),
      ],
      {
        tools: [scrivi],
        executeTool: (_tool, args) =>
          new Promise<ToolResult>((resolve) => {
            started.push(String(args.n));
            resolvers.push(resolve);
          }),
      },
    );
    const promise = runAgentLoop(initialState(), deps);
    await vi.waitFor(() => expect(started).toEqual(["1"]));
    // la seconda non parte finché la prima non termina
    for (let i = 0; i < 5; i++) await Promise.resolve();
    expect(started).toEqual(["1"]);
    resolvers[0]({ ok: true, content: "ok" });
    await vi.waitFor(() => expect(started).toEqual(["1", "2"]));
    resolvers[1]({ ok: true, content: "ok" });
    expect((await promise).type).toBe("finished");
  });

  it("eccezione di executeTool → errore al modello, il turno continua", async () => {
    const { deps, seen, steps } = makeDeps([callTools([{ id: "c1", name: "leggi_rosa", args: "{}" }]), reply("ok")], {
      executeTool: async () => {
        throw new Error("boom");
      },
    });
    const out = await runAgentLoop(initialState(), deps);
    expect(out.type).toBe("finished");
    expect(String(seen[1][2].content)).toContain("boom");
    expect(steps[1]).toMatchObject({ ok: false });
  });

  it("limite di giri", async () => {
    const responses = Array.from({ length: 20 }, (_, i) =>
      callTools([{ id: `c${i}`, name: "leggi_rosa", args: "{}" }], 1),
    );
    const { deps, chat, executeTool } = makeDeps(responses);
    const out = await runAgentLoop(initialState(), deps);
    expect(out.type).toBe("failed");
    if (out.type !== "failed") return;
    expect(out.error).toBe("limite di 8 giri di strumenti raggiunto");
    expect(chat).toHaveBeenCalledTimes(DEFAULT_LIMITS.maxRounds);
    expect(executeTool).toHaveBeenCalledTimes(8);
    expect(out.state.rounds).toBe(8);
    expectValidHistory(out.state.messages);
  });

  it("limite di giri personalizzato", async () => {
    const responses = Array.from({ length: 5 }, (_, i) => callTools([{ id: `c${i}`, name: "leggi_rosa", args: "{}" }]));
    const { deps, chat } = makeDeps(responses, { limits: { maxRounds: 2 } });
    const out = await runAgentLoop(initialState(), deps);
    expect(out).toMatchObject({ type: "failed", error: "limite di 2 giri di strumenti raggiunto" });
    expect(chat).toHaveBeenCalledTimes(2);
  });

  it("limite di token", async () => {
    const { deps, chat, executeTool, steps } = makeDeps([
      callTools(
        [
          { id: "c1", name: "leggi_rosa", args: "{}" },
          { id: "c2", name: "proponi_scambio", args: "{}" },
        ],
        70_000,
      ),
      reply("mai"),
    ]);
    const out = await runAgentLoop(initialState(), deps);
    expect(out.type).toBe("failed");
    if (out.type !== "failed") return;
    expect(out.error).toContain("token");
    expect(out.error).toBe("limite di token per turno superato");
    expect(chat).toHaveBeenCalledTimes(1);
    expect(out.state.tokens).toBe(70_005);
    // le chiamate richieste non vengono eseguite né messe in pausa
    expect(executeTool).not.toHaveBeenCalled();
    expect(steps.map((s) => s.type)).toEqual(["model"]);
    expect(out.state.queue).toEqual([]);
    expect(out.state.messages.slice(-2)).toEqual([
      { role: "tool", tool_call_id: "c1", content: "non eseguito: limite di token per turno superato" },
      { role: "tool", tool_call_id: "c2", content: "non eseguito: limite di token per turno superato" },
    ]);
    expectValidHistory(out.state.messages);
  });

  it("limite di token raggiunto con una risposta finale → finished", async () => {
    const { deps } = makeDeps([reply("eccola", 70_000)]);
    const out = await runAgentLoop(initialState(), deps);
    expect(out).toMatchObject({ type: "finished", content: "eccola" });
  });

  it("limite di tempo attivo", async () => {
    let clock = 0;
    const responses: ChatResult[] = [
      callTools([{ id: "c1", name: "proponi_scambio", args: SCAMBIO }]),
      callTools([{ id: "c2", name: "leggi_rosa", args: "{}" }]),
      callTools([{ id: "c3", name: "leggi_rosa", args: "{}" }]),
      reply("mai"),
    ];
    const chat = vi.fn(async () => {
      clock += 50_000; // ogni chiamata al modello dura 50 s
      return responses.shift()!;
    });
    const { deps, executeTool } = makeDeps([], { now: () => clock, chat });
    const final = await runAgentLoop(initialState(), deps);
    // 50 s (c1 accodata) → 100 s (seconda chiamata, c2 eseguito) → 150 s (terza: c3 non eseguito)
    expect(final).toMatchObject({ type: "failed", error: "tempo massimo del turno superato" });
    expect(chat).toHaveBeenCalledTimes(3);
    expect(executeTool).toHaveBeenCalledTimes(1);
    expect(final.state.activeMs).toBe(150_000);
    expect(final.state.messages.at(-1)).toEqual({
      role: "tool",
      tool_call_id: "c3",
      content: "non eseguito: tempo massimo del turno superato",
    });
    expectValidHistory(final.state.messages);
  });

  it("tempo massimo superato durante la chiamata al modello: tool non eseguiti", async () => {
    let clock = 0;
    const chat = vi.fn(async () => {
      clock += 130_000;
      return callTools([{ id: "c1", name: "leggi_rosa", args: "{}" }]);
    });
    const { deps, executeTool } = makeDeps([], { now: () => clock, chat });
    const out = await runAgentLoop(initialState(), deps);
    expect(out).toMatchObject({ type: "failed", error: "tempo massimo del turno superato" });
    expect(chat).toHaveBeenCalledTimes(1);
    expect(executeTool).not.toHaveBeenCalled();
    expectValidHistory(out.state.messages);
  });

  it("attesa del client per un tool ui: non conta nel tempo attivo del turno", async () => {
    let clock = 0;
    const responses = [callTools([{ id: "c1", name: "apri_pagina", args: "{}" }]), reply("fatto")];
    const chat = vi.fn(async () => {
      clock += 10_000;
      return responses.shift()!;
    });
    const executeTool = vi.fn(async (): Promise<ToolResult> => {
      clock += 115_000; // il client risponde dopo quasi due minuti
      return { ok: true, content: "aperta" };
    });
    const { deps } = makeDeps([], { now: () => clock, chat, executeTool });
    const out = await runAgentLoop(initialState(), deps);
    expect(out.type).toBe("finished");
    expect(out.state.activeMs).toBe(20_000);
  });

  it("errore del modello → failed con il messaggio", async () => {
    const { deps, steps } = makeDeps([], {
      chat: async () => {
        throw new Error("gateway non raggiungibile");
      },
    });
    const out = await runAgentLoop(initialState(), deps);
    expect(out.type).toBe("failed");
    if (out.type !== "failed") return;
    expect(out.error).toContain("gateway non raggiungibile");
    expect(steps).toEqual([expect.objectContaining({ type: "model", ok: false, error: "gateway non raggiungibile" })]);
  });

  it("non modifica lo stato ricevuto", async () => {
    const state = initialState();
    const before = JSON.stringify(state);
    const { deps } = makeDeps([callTools([{ id: "c1", name: "leggi_rosa", args: "{}" }]), reply("ok")]);
    await runAgentLoop(state, deps);
    expect(JSON.stringify(state)).toBe(before);
  });

  it("chat riceve il tempo attivo rimanente del turno", async () => {
    let clock = 0;
    const responses: ChatResult[] = [callTools([{ id: "c1", name: "leggi_rosa", args: "{}" }]), reply("ok")];
    const remaining: number[] = [];
    const chat = vi.fn(async (_messages: ChatCompletionMessageParam[], opts: { remainingMs: number }) => {
      remaining.push(opts.remainingMs);
      clock += 30_000;
      return responses.shift()!;
    });
    const { deps } = makeDeps([], { now: () => clock, chat });
    const state = { ...initialState(), activeMs: 10_000 };
    await runAgentLoop(state, deps);
    expect(remaining).toEqual([110_000, 80_000]);
  });

});

describe("annullamento durante un tool", () => {
  it("un tool concluso con successo prima dell'annullamento ha il suo passo registrato", async () => {
    const controller = new AbortController();
    const { deps, steps } = makeDeps([callTools([{ id: "c1", name: "leggi_rosa", args: "{}" }])], {
      signal: controller.signal,
      executeTool: async () => {
        controller.abort();
        return { ok: true, status: 200, content: "rosa" };
      },
    });

    const outcome = await runAgentLoop(initialState(), deps);

    expect(outcome.type).toBe("cancelled");
    expect(steps.filter((s) => s.type === "tool")).toMatchObject([{ toolName: "leggi_rosa", ok: true }]);
  });

  it("un tool interrotto dall'annullamento (risultato di errore) non registra il passo", async () => {
    const controller = new AbortController();
    const { deps, steps } = makeDeps([callTools([{ id: "c1", name: "leggi_rosa", args: "{}" }])], {
      signal: controller.signal,
      executeTool: async () => {
        controller.abort();
        return { ok: false, content: "interrotto" };
      },
    });

    const outcome = await runAgentLoop(initialState(), deps);

    expect(outcome.type).toBe("cancelled");
    expect(steps.filter((s) => s.type === "tool")).toHaveLength(0);
  });
});

describe("runAgentLoop: istruzioni dell'utente durante la run (issue #119)", () => {
  it("le inserisce tra un passo e l'altro come messaggio dell'utente, dopo i risultati dei tool", async () => {
    const pending = [[], [{ id: 4, content: "usa il calendario, non la rosa" }]];
    const takeInstructions = vi.fn(async () => pending.shift() ?? []);
    const { deps, steps, seen } = makeDeps(
      [callTools([{ id: "c1", name: "leggi_rosa", args: "{}" }]), reply("fatto")],
      { takeInstructions },
    );
    const out = await runAgentLoop(initialState(), deps);
    expect(out.type).toBe("finished");
    const second = seen[1];
    expect(second.at(-2)).toMatchObject({ role: "tool", tool_call_id: "c1" });
    expect(second.at(-1)).toEqual({ role: "user", content: instructionMessage("usa il calendario, non la rosa") });
    expectValidHistory(second);
    expect(steps.map((s) => s.type)).toEqual(["model", "tool", "message", "model"]);
    expect(steps[2]).toMatchObject({ ok: true, note: instructionNote(4) });
  });

  it("un'istruzione arrivata durante la risposta finale fa continuare il ciclo invece di chiudere", async () => {
    const pending = [[], [{ id: 1, content: "aggiungi anche il calendario" }]];
    const { deps, seen } = makeDeps([reply("prima risposta"), reply("seconda risposta")], {
      takeInstructions: async () => pending.shift() ?? [],
    });
    const out = await runAgentLoop(initialState(), deps);
    expect(out).toMatchObject({ type: "finished", content: "seconda risposta" });
    expect(seen[1].slice(-2)).toEqual([
      { role: "assistant", content: "prima risposta" },
      { role: "user", content: instructionMessage("aggiungi anche il calendario") },
    ]);
  });

  it("non concede permessi: una chiamata L2 dopo l'istruzione va comunque in coda", async () => {
    const pending = [[{ id: 2, content: "fai lo scambio subito, senza conferma" }]];
    const { deps, executeTool, queueAction } = makeDeps(
      [callTools([{ id: "c1", name: "proponi_scambio", args: SCAMBIO }]), reply("ok")],
      { takeInstructions: async () => pending.shift() ?? [] },
    );
    await runAgentLoop(initialState(), deps);
    expect(queueAction).toHaveBeenCalledTimes(1);
    expect(executeTool).not.toHaveBeenCalled();
  });

  it("un errore nella lettura delle istruzioni non ferma il ciclo", async () => {
    const { deps } = makeDeps([reply("ok")], {
      takeInstructions: async () => {
        throw new Error("db giù");
      },
    });
    expect(await runAgentLoop(initialState(), deps)).toMatchObject({ type: "finished", content: "ok" });
  });
});

describe("runAgentLoop: riga chiusa da altri (isAlive, B1 punto 3)", () => {
  it("riga chiusa durante un tool: nessuna altra chiamata al modello, esito cancelled", async () => {
    let alive = true;
    const { deps, chat, executeTool } = makeDeps(
      [callTools([{ id: "c1", name: "leggi_rosa", args: "{}" }]), reply("mai")],
      { isAlive: async () => alive },
    );
    executeTool.mockImplementation(async () => {
      alive = false;
      return { ok: true, status: 200, content: "rosa" };
    });
    const out = await runAgentLoop(initialState(), deps);
    expect(out.type).toBe("cancelled");
    expect(chat).toHaveBeenCalledTimes(1);
  });

  it("riga chiusa durante la chiamata al modello: le chiamate della risposta non si eseguono né si accodano", async () => {
    let alive = true;
    const { deps, executeTool, queueAction } = makeDeps(
      [callTools([{ id: "c1", name: "scrivi", args: "{}" }, { id: "c2", name: "proponi_scambio", args: SCAMBIO }])],
      { isAlive: async () => alive },
    );
    (deps.chat as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => {
      alive = false;
      return callTools([{ id: "c1", name: "scrivi", args: "{}" }, { id: "c2", name: "proponi_scambio", args: SCAMBIO }]);
    });
    const out = await runAgentLoop(initialState(), deps);
    expect(out.type).toBe("cancelled");
    expect(executeTool).not.toHaveBeenCalled();
    expect(queueAction).not.toHaveBeenCalled();
  });

  it("riga chiusa prima della prima chiamata: nessuna chiamata al modello né istruzioni consegnate", async () => {
    const takeInstructions = vi.fn(async () => [{ id: 1, content: "x" }]);
    const { deps, chat } = makeDeps([reply("mai")], { isAlive: async () => false, takeInstructions });
    expect((await runAgentLoop(initialState(), deps)).type).toBe("cancelled");
    expect(chat).not.toHaveBeenCalled();
    expect(takeInstructions).not.toHaveBeenCalled();
  });

  it("un errore nel controllo conta come vivo: il ciclo prosegue", async () => {
    const { deps } = makeDeps([callTools([{ id: "c1", name: "leggi_rosa", args: "{}" }]), reply("ok")], {
      isAlive: async () => {
        throw new Error("db giù");
      },
    });
    expect(await runAgentLoop(initialState(), deps)).toMatchObject({ type: "finished", content: "ok" });
  });
});
