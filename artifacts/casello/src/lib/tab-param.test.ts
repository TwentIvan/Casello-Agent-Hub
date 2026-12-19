import { describe, expect, it } from "vitest";
import { readTab, tabHref } from "./tab-param";

const TABS = ["panoramica", "codice", "plugin"] as const;

describe("readTab", () => {
  it("senza parametro o con un valore sconosciuto vale la prima scheda", () => {
    expect(readTab("", TABS)).toBe("panoramica");
    expect(readTab("?scheda=altro", TABS)).toBe("panoramica");
    expect(readTab("scheda=", TABS)).toBe("panoramica");
  });

  it("legge la scheda, con o senza il punto interrogativo", () => {
    expect(readTab("?scheda=codice", TABS)).toBe("codice");
    expect(readTab("x=1&scheda=plugin", TABS)).toBe("plugin");
  });
});

describe("tabHref", () => {
  it("la prima scheda non ha parametro", () => {
    expect(tabHref("/apps/1", "?scheda=codice", "panoramica", TABS)).toBe("/apps/1");
  });

  it("le altre schede lo hanno, e gli altri parametri restano", () => {
    expect(tabHref("/apps/1", "", "codice", TABS)).toBe("/apps/1?scheda=codice");
    expect(tabHref("/apps/1", "x=1&scheda=codice", "plugin", TABS)).toBe("/apps/1?x=1&scheda=plugin");
  });
});
