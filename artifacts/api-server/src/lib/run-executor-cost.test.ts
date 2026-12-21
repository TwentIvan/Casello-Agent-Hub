import { describe, expect, it } from "vitest";
import { newUsage } from "./loop-wiring";
import { totalCostPartial } from "./run-executor";

// Colonna cost_partial delle run: vera solo se il costo salvato è un numero che è un minimo
const fresh = { promptTokens: null, completionTokens: null, costUsd: null, costPartial: false };
const segment = (costUsd: number, costPartial: boolean) => ({ ...newUsage(), promptTokens: 100, completionTokens: 50, costUsd, costPartial });

describe("totalCostPartial", () => {
  it("segmento con tutti i prezzi → falso", () => {
    expect(totalCostPartial(fresh, segment(0.01, false))).toBe(false);
  });

  it("segmento parziale con un importo → vero", () => {
    expect(totalCostPartial(fresh, segment(0.01, true))).toBe(true);
  });

  it("segmento parziale senza alcun importo (costo null, «senza prezzo») → falso", () => {
    expect(totalCostPartial(fresh, segment(0, true))).toBe(false);
  });

  it("ripresa: un costo precedente già parziale resta un minimo anche se il segmento è completo", () => {
    const prior = { promptTokens: 100, completionTokens: 50, costUsd: "0.01", costPartial: true };
    expect(totalCostPartial(prior, segment(0.02, false))).toBe(true);
  });

  it("ripresa: segmento precedente con token e costo null → il totale noto è un minimo", () => {
    const prior = { promptTokens: 100, completionTokens: 50, costUsd: null, costPartial: false };
    expect(totalCostPartial(prior, segment(0.02, false))).toBe(true);
  });

  it("nessun token né prima né ora → falso", () => {
    expect(totalCostPartial(fresh, newUsage())).toBe(false);
  });
});
