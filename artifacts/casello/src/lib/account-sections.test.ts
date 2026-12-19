import { describe, expect, it } from "vitest";
import { accountHref, accountSection } from "./account-sections";

describe("accountSection", () => {
  it("senza nome vale la prima sottopagina", () => {
    expect(accountSection(undefined)?.slug).toBe("accessi");
    expect(accountSection("")?.slug).toBe("accessi");
  });

  it("trova la sottopagina per nome e rifiuta quelle che non esistono", () => {
    expect(accountSection("mac")?.label).toBe("Mac e collaudo");
    expect(accountSection("nodi")).toBeNull();
  });
});

describe("accountHref", () => {
  it("la prima sottopagina è /account, le altre hanno il nome", () => {
    expect(accountHref("accessi")).toBe("/account");
    expect(accountHref("modelli")).toBe("/account/modelli");
  });
});
