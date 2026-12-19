import { describe, expect, it } from "vitest";
import { alfredPageContext, leadHostPage, badgeIntervalMs, cleanAppSlug, consoleUrl, findAppBySlug, isClosePanelKey, isPanelOpen, nextBadge, VISITOR_BADGE_CLOSED_MS, VISITOR_BADGE_OPEN_MS } from "./panel-helpers";

describe("alfredPageContext", () => {
  it("senza contesto della pagina ospite: console", () => {
    expect(alfredPageContext("hubup", null)).toEqual({ page: "console" });
  });
  it("con contesto: pagina host con l'app e i campi presenti", () => {
    expect(alfredPageContext("hubup", { page: "workitem", id: "1174", title: "WI 1174" })).toEqual({
      page: "host",
      host: { app: "hubup", page: "workitem", id: "1174", title: "WI 1174" },
    });
    expect(alfredPageContext("hubup", { page: "home" })).toEqual({ page: "host", host: { app: "hubup", page: "home" } });
  });
  it("slug non accettato dal server (vuoto o oltre 64 caratteri): console", () => {
    expect(alfredPageContext("", { page: "home" })).toEqual({ page: "console" });
    expect(alfredPageContext("a".repeat(65), { page: "home" })).toEqual({ page: "console" });
    expect(alfredPageContext("a".repeat(64), { page: "home" })).toEqual({ page: "host", host: { app: "a".repeat(64), page: "home" } });
  });
});

describe("leadHostPage", () => {
  it("con contesto: la pagina dell'app ospite; senza: nessuna", () => {
    expect(leadHostPage("hubup", { page: "workitem", id: "7" })).toEqual({ page: "host", host: { app: "hubup", page: "workitem", id: "7" } });
    expect(leadHostPage("hubup", null)).toBeNull();
    expect(leadHostPage("", { page: "home" })).toBeNull();
  });
});

describe("findAppBySlug", () => {
  const apps = [
    { id: 1, slug: "mister" },
    { id: 2, slug: "hubup" },
  ];
  it("trova l'app con lo slug esatto", () => {
    expect(findAppBySlug(apps, "hubup")?.id).toBe(2);
  });
  it("nessuna corrispondenza, slug vuoto o elenco mancante: null", () => {
    expect(findAppBySlug(apps, "HUBUP")).toBeNull();
    expect(findAppBySlug(apps, "")).toBeNull();
    expect(findAppBySlug(undefined, "hubup")).toBeNull();
  });
});

describe("isPanelOpen e badgeIntervalMs", () => {
  it("aperto solo con documento visibile e pannello mostrato", () => {
    expect(isPanelOpen({ visible: true, shown: true })).toBe(true);
    expect(isPanelOpen({ visible: true, shown: false })).toBe(false);
    expect(isPanelOpen({ visible: false, shown: true })).toBe(false);
    expect(isPanelOpen({ visible: false, shown: false })).toBe(false);
  });
  it("5 s a pannello aperto, 30 s altrimenti", () => {
    expect(badgeIntervalMs(true)).toBe(5_000);
    expect(badgeIntervalMs(false)).toBe(30_000);
  });
});

describe("nextBadge", () => {
  it("si manda solo quando il conteggio cambia", () => {
    expect(nextBadge(null, 0)).toBe(0);
    expect(nextBadge(0, 0)).toBeNull();
    expect(nextBadge(0, 3)).toBe(3);
    expect(nextBadge(3, 3)).toBeNull();
  });
  it("conteggi non validi non si mandano", () => {
    expect(nextBadge(null, -1)).toBeNull();
    expect(nextBadge(null, 1.5)).toBeNull();
    expect(nextBadge(null, Number.NaN)).toBeNull();
  });
});

describe("consoleUrl", () => {
  it("unisce l'origine di Botcave e il percorso", () => {
    expect(consoleUrl("https://casello.fantamister.cloud", "/pending-actions")).toBe(
      "https://casello.fantamister.cloud/pending-actions",
    );
    expect(consoleUrl("https://casello.fantamister.cloud", "/teams/12")).toBe("https://casello.fantamister.cloud/teams/12");
  });
});

describe("cleanAppSlug", () => {
  it("stesso formato del server: fino a 64 caratteri, minuscole, cifre e trattini", () => {
    expect(cleanAppSlug("hub-up")).toBe("hub-up");
    expect(cleanAppSlug("a".repeat(64))).toBe("a".repeat(64));
    expect(cleanAppSlug("a".repeat(65))).toBe("");
    expect(cleanAppSlug("-hub")).toBe("");
    expect(cleanAppSlug("Hub")).toBe("");
    expect(cleanAppSlug(null)).toBe("");
  });
});

describe("intervalli del contatore del visitatore", () => {
  it("10 s a pannello aperto, 60 s chiuso", () => {
    expect(VISITOR_BADGE_OPEN_MS).toBe(10_000);
    expect(VISITOR_BADGE_CLOSED_MS).toBe(60_000);
  });
});

describe("isClosePanelKey", () => {
  it("Esc chiude il pannello", () => {
    expect(isClosePanelKey({ key: "Escape", defaultPrevented: false })).toBe(true);
    expect(isClosePanelKey({ key: "Escape", defaultPrevented: false, isComposing: false })).toBe(true);
  });
  it("non gli altri tasti", () => {
    expect(isClosePanelKey({ key: "Enter", defaultPrevented: false })).toBe(false);
    expect(isClosePanelKey({ key: "Esc", defaultPrevented: false })).toBe(false);
  });
  it("non se un dialogo o un menu ha già consumato il tasto, né durante la composizione di un carattere", () => {
    expect(isClosePanelKey({ key: "Escape", defaultPrevented: true })).toBe(false);
    expect(isClosePanelKey({ key: "Escape", defaultPrevented: false, isComposing: true })).toBe(false);
  });
});
