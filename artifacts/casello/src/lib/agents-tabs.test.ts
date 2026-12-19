import { describe, expect, it } from "vitest";
import { AGENTS_HEALTH_HREF, agentsTabFromSearch, agentsTabHref, healthTabAlert } from "./agents-tabs";

describe("schede della pagina Agenti", () => {
  it("la scheda si legge dalla query: senza parametro o con un valore sconosciuto vale Elenco", () => {
    expect(agentsTabFromSearch("")).toBe("list");
    expect(agentsTabFromSearch("scheda=salute")).toBe("health");
    expect(agentsTabFromSearch("?scheda=salute")).toBe("health");
    expect(agentsTabFromSearch("scheda=elenco")).toBe("list");
    expect(agentsTabFromSearch("scheda=Salute")).toBe("list");
    expect(agentsTabFromSearch("scheda=")).toBe("list");
    expect(agentsTabFromSearch("altro=1&scheda=salute")).toBe("health");
  });

  it("l'indirizzo di Elenco è pulito, quello di Salute porta il parametro", () => {
    expect(agentsTabHref("list")).toBe("/agents");
    expect(agentsTabHref("health")).toBe("/agents?scheda=salute");
    expect(agentsTabHref("health")).toBe(AGENTS_HEALTH_HREF);
    expect(agentsTabHref("list", "scheda=salute")).toBe("/agents");
    expect(agentsTabHref("health", "?scheda=salute")).toBe("/agents?scheda=salute");
  });

  it("cambiare scheda non tocca gli altri parametri della query", () => {
    expect(agentsTabHref("health", "appId=3")).toBe("/agents?appId=3&scheda=salute");
    expect(agentsTabHref("list", "appId=3&scheda=salute")).toBe("/agents?appId=3");
  });

  it("andata e ritorno: l'indirizzo scritto si rilegge come la stessa scheda", () => {
    for (const tab of ["list", "health"] as const) {
      const href = agentsTabHref(tab);
      expect(agentsTabFromSearch(href.split("?")[1] ?? "")).toBe(tab);
    }
  });

  it("LED della linguetta Salute: flotta in pausa o agenti che falliscono, altrimenti nulla", () => {
    expect(healthTabAlert({ fleetPaused: false, failing: 0 })).toBeNull();
    expect(healthTabAlert({ fleetPaused: undefined, failing: undefined })).toBeNull();
    expect(healthTabAlert({ fleetPaused: false, failing: null })).toBeNull();
    expect(healthTabAlert({ fleetPaused: true, failing: null })).toBe("flotta in pausa");
    expect(healthTabAlert({ fleetPaused: false, failing: 1 })).toBe("1 agente fallisce");
    expect(healthTabAlert({ fleetPaused: true, failing: 3 })).toBe("flotta in pausa · 3 agenti falliscono");
  });
});
