import { describe, expect, it } from "vitest";
import { MODEL_PAGE_SIZE, MODEL_SEARCH_THRESHOLD, filterModels, modelCountLabel, modelListView } from "./model-list";

const model = (modelId: string, displayName = modelId) => ({ modelId, displayName });
const many = (n: number) => Array.from({ length: n }, (_, i) => model(`provider/model-${i + 1}`, `Model ${i + 1}`));

describe("filterModels", () => {
  const models = [model("openai/gpt-4o-mini", "GPT-4o mini"), model("anthropic/claude-sonnet", "Claude Sonnet"), model("deepseek-chat", "DeepSeek Chat")];

  it("ricerca vuota o di soli spazi: tutti", () => {
    expect(filterModels(models, "")).toHaveLength(3);
    expect(filterModels(models, "   ")).toHaveLength(3);
  });

  it("cerca nell'id e nel nome, senza distinguere le maiuscole", () => {
    expect(filterModels(models, "CLAUDE").map((m) => m.modelId)).toEqual(["anthropic/claude-sonnet"]);
    expect(filterModels(models, "openai/").map((m) => m.modelId)).toEqual(["openai/gpt-4o-mini"]);
    expect(filterModels(models, "deepseek chat").map((m) => m.modelId)).toEqual(["deepseek-chat"]);
  });

  it("tutte le parole devono esserci, in qualunque ordine", () => {
    expect(filterModels(models, "mini gpt").map((m) => m.modelId)).toEqual(["openai/gpt-4o-mini"]);
    expect(filterModels(models, "gpt sonnet")).toEqual([]);
  });
});

describe("modelListView", () => {
  it("fino alla soglia: tabella intera, senza ricerca né «Mostra altri»", () => {
    const models = many(MODEL_SEARCH_THRESHOLD);
    const view = modelListView(models, "model-3", 1);
    expect(view.searchable).toBe(false);
    expect(view.rows).toHaveLength(MODEL_SEARCH_THRESHOLD);
    expect(view.nextStep).toBe(0);
  });

  it("oltre la soglia: 50 righe alla volta", () => {
    const models = many(120);
    const first = modelListView(models, "", MODEL_PAGE_SIZE);
    expect(first.searchable).toBe(true);
    expect(first.rows).toHaveLength(50);
    expect(first.rows[0].modelId).toBe("provider/model-1");
    expect(first.nextStep).toBe(50);
    const second = modelListView(models, "", 100);
    expect(second.rows).toHaveLength(100);
    expect(second.nextStep).toBe(20);
    const all = modelListView(models, "", 150);
    expect(all.rows).toHaveLength(120);
    expect(all.nextStep).toBe(0);
  });

  it("la ricerca conta su tutti i modelli, non solo sulle righe in vista", () => {
    const models = [...many(120), model("z-ai/glm-test", "GLM di prova")];
    const view = modelListView(models, "glm", MODEL_PAGE_SIZE);
    expect(view.rows.map((m) => m.modelId)).toEqual(["z-ai/glm-test"]);
    expect(view.matched).toBe(1);
    expect(view.total).toBe(121);
    expect(view.nextStep).toBe(0);
  });

  it("un limite non valido vale una pagina", () => {
    expect(modelListView(many(120), "", 0).rows).toHaveLength(MODEL_PAGE_SIZE);
  });

  it("nessun risultato", () => {
    const view = modelListView(many(30), "inesistente", MODEL_PAGE_SIZE);
    expect(view.rows).toEqual([]);
    expect(view.matched).toBe(0);
    expect(view.searchable).toBe(true);
  });
});

describe("modelCountLabel", () => {
  it("senza ricerca", () => {
    expect(modelCountLabel(modelListView(many(120), "", 50), "")).toBe("Mostrati 50 di 120 modelli");
  });

  it("con una ricerca", () => {
    const models = [...many(120), model("z-ai/glm-test")];
    expect(modelCountLabel(modelListView(models, "glm", 50), "glm")).toBe("Mostrati 1 di 1 modello trovato (121 in tutto)");
    expect(modelCountLabel(modelListView(models, "model-1", 50), "model-1")).toBe("Mostrati 32 di 32 modelli trovati (121 in tutto)");
  });
});
