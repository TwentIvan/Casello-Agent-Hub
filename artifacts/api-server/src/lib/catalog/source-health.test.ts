import { describe, expect, it } from "vitest";
import type { OfferRecord } from "./merge";
import type { SourceEntry } from "./sources";
import { priceLossAnomaly, sourceAnomaly } from "./source-health";

const BASE = { litellmProvider: null, name: null, releasedAt: null, priceCachedInput: null, contextTokens: null, supportsTools: null, deprecationDate: null, mode: "chat" as const, supportsVision: null, supportsReasoning: null };
const entry = (source: "openrouter" | "litellm", i: number, priced = true): SourceEntry => ({
  ...BASE,
  source,
  key: `a/m-${i}`,
  priceInput: priced ? 1 : null,
  priceOutput: priced ? 2 : null,
});
const many = (source: "openrouter" | "litellm", n: number, pricedCount = n) => Array.from({ length: n }, (_, i) => entry(source, i, i < pricedCount));

describe("sourceAnomaly", () => {
  it("nessuna voce → empty", () => {
    expect(sourceAnomaly("openrouter", [], null)).toBe("empty");
  });

  it("meno del 70% delle voci dell'aggiornamento precedente → shrunk", () => {
    expect(sourceAnomaly("openrouter", many("openrouter", 69), 100)).toBe("shrunk");
    expect(sourceAnomaly("openrouter", many("openrouter", 70), 100)).toBeNull();
    // Senza un precedente, o con un precedente piccolo, il confronto non si fa
    expect(sourceAnomaly("openrouter", many("openrouter", 25), null)).toBeNull();
    expect(sourceAnomaly("openrouter", many("openrouter", 5), 10)).toBeNull();
  });

  it("quota di voci con prezzo sotto la soglia della fonte → unpriced", () => {
    // OpenRouter ha sempre i due prezzi: sotto il 90% qualcosa è cambiato
    expect(sourceAnomaly("openrouter", many("openrouter", 100, 89), null)).toBe("unpriced");
    expect(sourceAnomaly("openrouter", many("openrouter", 100, 90), null)).toBeNull();
    // LiteLLM ha molte voci senza prezzo a token (immagini, video): soglia al 40%
    expect(sourceAnomaly("litellm", many("litellm", 100, 39), null)).toBe("unpriced");
    expect(sourceAnomaly("litellm", many("litellm", 100, 40), null)).toBeNull();
    // Le fonti piccole non si giudicano dalla quota
    expect(sourceAnomaly("openrouter", many("openrouter", 10, 0), null)).toBeNull();
  });
});

describe("priceLossAnomaly", () => {
  const offer = (i: number, price: number | null, source: "openrouter" | "litellm" = "litellm"): OfferRecord => ({
    provider: "openai",
    providerModelId: `m-${i}`,
    canonicalKey: `m-${i}`,
    priceInput: price,
    priceOutput: price,
    priceCachedInput: null,
    contextTokens: null,
    supportsTools: null,
    status: "available",
    deprecationDate: null,
    sources: price === null ? {} : { price: source },
  });
  const before = Array.from({ length: 40 }, (_, i) => offer(i, 1));

  it("oltre il 10% delle offerte con il prezzo da quella fonte lo perde → anomalia", () => {
    const after = before.map((o, i) => (i < 5 ? offer(i, null) : o));
    expect(priceLossAnomaly(before, after, "litellm")).toBe(true);
    expect(priceLossAnomaly(before, before.map((o, i) => (i < 4 ? offer(i, null) : o)), "litellm")).toBe(false);
  });

  it("conta solo i prezzi che venivano da quella fonte e le offerte ancora presenti", () => {
    const after = before.map((_, i) => offer(i, null));
    expect(priceLossAnomaly(before, after, "openrouter")).toBe(false);
    // Offerte non più nelle fonti: restano come sono nel catalogo, non perdono il prezzo
    expect(priceLossAnomaly(before, [], "litellm")).toBe(false);
  });

  it("un prezzo che passa a un'altra fonte non è perso; con poche offerte il confronto non si fa", () => {
    expect(priceLossAnomaly(before, before.map((_, i) => offer(i, 3, "openrouter")), "litellm")).toBe(false);
    const few = before.slice(0, 10);
    expect(priceLossAnomaly(few, few.map((_, i) => offer(i, null)), "litellm")).toBe(false);
  });
});
