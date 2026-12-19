import { describe, expect, it } from "vitest";
import { crumbsFromPath, documentTitle, parentCrumb } from "./crumbs";

describe("crumbsFromPath", () => {
  it("pagina iniziale", () => {
    expect(crumbsFromPath("/")).toEqual([{ label: "Oggi" }]);
  });

  it("elenco di una sezione: una sola tappa senza indirizzo", () => {
    expect(crumbsFromPath("/apps")).toEqual([{ label: "App" }]);
    expect(crumbsFromPath("/pending-actions")).toEqual([{ label: "Da confermare" }]);
    expect(crumbsFromPath("/models")).toEqual([{ label: "Catalogo modelli" }]);
    expect(crumbsFromPath("/team-templates")).toEqual([{ label: "Modelli di squadra" }]);
  });

  it("scheda: la sezione porta all'elenco, la scheda ha un nome provvisorio", () => {
    expect(crumbsFromPath("/teams/12")).toEqual([{ label: "Squadre", href: "/teams" }, { label: "Squadra #12" }]);
    expect(crumbsFromPath("/skills/revisione-codice")).toEqual([
      { label: "Skill", href: "/skills" },
      { label: "revisione-codice" },
    ]);
    expect(crumbsFromPath("/team-templates/new").at(-1)).toEqual({ label: "Nuovo modello" });
  });

  it("pagine sotto un'App", () => {
    expect(crumbsFromPath("/apps/3/plan")).toEqual([
      { label: "App", href: "/apps" },
      { label: "App #3", href: "/apps/3" },
      { label: "Piano" },
    ]);
    expect(crumbsFromPath("/apps/3/bugs/7").at(-1)).toEqual({ label: "Segnalazione #7" });
    expect(crumbsFromPath("/analyses/9")).toEqual([{ label: "App", href: "/apps" }, { label: "Analisi #9" }]);
  });

  it("ignora query e ancora", () => {
    expect(crumbsFromPath("/account#nodi")).toEqual([{ label: "Account" }]);
    expect(crumbsFromPath("/account/mac")).toEqual([{ label: "Account", href: "/account" }, { label: "Mac e collaudo" }]);
    expect(crumbsFromPath("/account/nulla")).toEqual([{ label: "Pagina non trovata" }]);
    expect(crumbsFromPath("/nodes/pair?code=ABCD")).toEqual([
      { label: "Account", href: "/account" },
      { label: "Collega un Mac" },
    ]);
  });

  it("indirizzo sconosciuto", () => {
    expect(crumbsFromPath("/nulla")).toEqual([{ label: "Pagina non trovata" }]);
    expect(crumbsFromPath("/fleet/1")).toEqual([{ label: "Pagina non trovata" }]);
    expect(crumbsFromPath("/apps/1/altro")).toEqual([{ label: "Pagina non trovata" }]);
  });
});

describe("documentTitle", () => {
  it("la pagina iniziale è solo il prodotto", () => {
    expect(documentTitle([{ label: "Oggi" }])).toBe("Botcave");
  });

  it("altrove la pagina corrente e poi il prodotto", () => {
    expect(documentTitle([{ label: "App", href: "/apps" }, { label: "The Hub Up" }])).toBe("The Hub Up · Botcave");
    expect(documentTitle([])).toBe("Botcave");
  });
});

describe("parentCrumb", () => {
  it("l'ultima tappa con un indirizzo prima della pagina corrente", () => {
    const crumbs = [{ label: "App", href: "/apps" }, { label: "The Hub Up", href: "/apps/1" }, { label: "Piano" }];
    expect(parentCrumb(crumbs)).toEqual({ label: "The Hub Up", href: "/apps/1" });
    expect(parentCrumb([{ label: "App" }])).toBeNull();
  });
});
