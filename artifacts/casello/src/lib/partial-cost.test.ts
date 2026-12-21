import { describe, expect, it } from "vitest";
import { formatExecutionCost, partialCostNote, PARTIAL_COST_TITLE } from "./partial-cost";

describe("formatExecutionCost", () => {
  it("importo esatto: come formatCost, senza tooltip", () => {
    expect(formatExecutionCost(0.0123, 100, false)).toEqual({ text: "0,0123 $", partial: false });
  });

  it("importo parziale: «(minimo)» e tooltip", () => {
    expect(formatExecutionCost(0.0123, 100, true)).toEqual({ text: "0,0123 $ (minimo)", partial: true });
    expect(formatExecutionCost(0.00001, 100, true)).toEqual({ text: "< 0,0001 $ (minimo)", partial: true });
  });

  it("costo null con token: «senza prezzo», senza minimo", () => {
    expect(formatExecutionCost(null, 100, true)).toEqual({ text: "senza prezzo", partial: false });
    expect(formatExecutionCost(null, 100, false)).toEqual({ text: "senza prezzo", partial: false });
  });

  it("niente da mostrare → null", () => {
    expect(formatExecutionCost(null, 0, false)).toBeNull();
  });

  it("tooltip senza punti esclamativi", () => {
    expect(PARTIAL_COST_TITLE).toBe("Costo parziale: una chiamata non aveva prezzo o è stata interrotta");
  });
});

describe("partialCostNote", () => {
  it("vuota con zero, singolare e plurale", () => {
    expect(partialCostNote(0)).toBe("");
    expect(partialCostNote(1)).toBe(" Un'esecuzione ha un costo parziale: conta solo il minimo noto.");
    expect(partialCostNote(3)).toBe(" 3 esecuzioni hanno un costo parziale: contano solo il minimo noto.");
  });
});
