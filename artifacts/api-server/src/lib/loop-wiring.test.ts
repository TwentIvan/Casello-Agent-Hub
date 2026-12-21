import { describe, expect, it } from "vitest";
import { addUsage, newUsage, usageCost, usageCostPartial } from "./loop-wiring";

const reply = (promptTokens: number, completionTokens: number, costUsd: number | null) => ({
  content: null,
  toolCalls: [],
  promptTokens,
  completionTokens,
  cachedPromptTokens: 0,
  costUsd,
});

describe("usageCost", () => {
  it("nessun token consumato → null", () => {
    expect(usageCost(newUsage())).toBeNull();
  });

  it("tutte le chiamate con prezzo → la somma", () => {
    const usage = newUsage();
    addUsage(usage, reply(1000, 500, 0.001));
    addUsage(usage, reply(1000, 500, 0.002));
    expect(usageCost(usage)).toBe("0.003");
  });

  it("nessuna chiamata con prezzo → null (senza prezzo)", () => {
    const usage = newUsage();
    addUsage(usage, reply(1000, 500, null));
    expect(usageCost(usage)).toBeNull();
  });

  it("costo parziale: resta il costo noto come minimo, non null", () => {
    const usage = newUsage();
    addUsage(usage, reply(1000, 500, 0.001));
    addUsage(usage, reply(1000, 500, null));
    expect(usage.costPartial).toBe(true);
    expect(usageCost(usage)).toBe("0.001");
    // Una chiamata interrotta in volo (uso ignoto) dopo chiamate pagate: il costo già speso resta
    const cancelled = newUsage();
    addUsage(cancelled, reply(1000, 500, 0.004));
    cancelled.costPartial = true;
    expect(usageCost(cancelled)).toBe("0.004");
  });
});

describe("usageCostPartial", () => {
  it("vero solo se il costo salvato è un numero ed è un minimo", () => {
    expect(usageCostPartial(newUsage())).toBe(false);
    const full = newUsage();
    addUsage(full, reply(1000, 500, 0.001));
    expect(usageCostPartial(full)).toBe(false);
    const partial = newUsage();
    addUsage(partial, reply(1000, 500, 0.001));
    addUsage(partial, reply(1000, 500, null));
    expect(usageCostPartial(partial)).toBe(true);
  });

  it("costo null («senza prezzo») → falso, anche con l'uso parziale", () => {
    const unpriced = newUsage();
    addUsage(unpriced, reply(1000, 500, null));
    expect(unpriced.costPartial).toBe(true);
    expect(usageCostPartial(unpriced)).toBe(false);
  });
});
