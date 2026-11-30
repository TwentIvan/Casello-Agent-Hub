import { describe, expect, it } from "vitest";
import { characterInstructions } from "./instructions";

describe("characterInstructions", () => {
  it("senza opzioni, o con il nome canonico, il testo è invariato", () => {
    expect(characterInstructions("alfred")).not.toContain("ti chiami");
    expect(characterInstructions("alfred", { displayName: "Alfred" })).toBe(characterInstructions("alfred"));
    expect(characterInstructions("lucius", { displayName: "Lucius" })).toBe(characterInstructions("lucius"));
  });

  it("con un nome diverso aggiunge la riga dopo la prima", () => {
    const lines = characterInstructions("alfred", { displayName: "Jeeves" }).split("\n");
    expect(lines[0]).toContain("Sei Alfred");
    expect(lines[1]).toBe("In questa app ti chiami Jeeves.");
    expect(lines.slice(2)).toEqual(characterInstructions("alfred").split("\n").slice(1));
  });

  it("vale anche per Lucius", () => {
    expect(characterInstructions("lucius", { displayName: "Edison" }).split("\n")[1]).toBe("In questa app ti chiami Edison.");
  });
});

describe("Alfred conosce l'utente, il Responsabile il prodotto", () => {
  it("la regola è nelle istruzioni scritte e in quelle a voce, prima di quelle sul Responsabile", async () => {
    const { ALFRED_KNOWS_USER } = await import("./instructions");
    const { alfredInstructions } = await import("../alfred/instructions");
    for (const text of [characterInstructions("alfred"), alfredInstructions("Ivan")]) {
      const at = text.indexOf(ALFRED_KNOWS_USER);
      expect(at).toBeGreaterThan(0);
      expect(at).toBeLessThan(text.indexOf("Ogni App ha un Responsabile di prodotto"));
    }
    expect(characterInstructions("lucius")).not.toContain(ALFRED_KNOWS_USER);
  });
});
