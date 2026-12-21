import { describe, expect, it } from "vitest";
import { formatPairCodeInput, isCompletePairCode, returnToPath } from "./pair-code";

describe("returnToPath", () => {
  it("per la pagina di abbinamento toglie il codice dal returnTo e non lo mette da parte", () => {
    const path = returnToPath(new URL("https://c.example/nodes/pair?code=ABCD-1234"));
    expect(path).toBe("/nodes/pair");
    expect(path).not.toContain("ABCD");
  });
  it("le altre pagine restano invariate", () => {
    expect(returnToPath(new URL("https://c.example/runs?x=1"))).toBe("/runs?x=1");
  });
});

describe("formatPairCodeInput / isCompletePairCode", () => {
  it("maiuscolo, solo caratteri dell'alfabeto, trattino dopo i primi quattro, al più otto", () => {
    expect(formatPairCodeInput("abcd")).toBe("ABCD");
    expect(formatPairCodeInput("abcde")).toBe("ABCD-E");
    expect(formatPairCodeInput("ab cd-ef gh")).toBe("ABCD-EFGH");
    expect(formatPairCodeInput("ABCD-EFGH-JK")).toBe("ABCD-EFGH");
    // 0, O, 1, I, L, U non sono nell'alfabeto
    expect(formatPairCodeInput("0O1ILU")).toBe("");
  });
  it("completo solo con otto caratteri validi", () => {
    expect(isCompletePairCode("ABCD-EFGH")).toBe(true);
    expect(isCompletePairCode("abcdefgh")).toBe(true);
    expect(isCompletePairCode("ABCD-EFG")).toBe(false);
    expect(isCompletePairCode("")).toBe(false);
  });
});
