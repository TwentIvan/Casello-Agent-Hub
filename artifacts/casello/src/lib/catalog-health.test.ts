import { describe, expect, it } from "vitest";
import { catalogHealthNotice, modelUseLine, offerSeenNote, runStatusLed, sourcesLine } from "./catalog-health";

describe("catalogHealthNotice", () => {
  it("ok: nessun avviso", () => {
    expect(catalogHealthNotice({ state: "ok", lastCompletedAt: "2026-12-19T10:00:00Z", lastError: null })).toBeNull();
  });

  it("degraded: avviso con il motivo e la data dell'ultimo aggiornamento completo", () => {
    expect(
      catalogHealthNotice({
        state: "degraded",
        lastCompletedAt: "2026-12-15T10:00:00Z",
        lastError: "aggiornamento parziale: fonte LiteLLM non raggiungibile: dati non aggiornati",
      }),
    ).toEqual({
      led: "ask",
      text: "Ultimo aggiornamento non completo: aggiornamento parziale: fonte LiteLLM non raggiungibile: dati non aggiornati. I dati di quella fonte restano quelli del 15/12/2026; Botcave riprova da solo.",
    });
  });

  it("stale: nessun aggiornamento completo da oltre 9 giorni, o mai", () => {
    expect(catalogHealthNotice({ state: "stale", lastCompletedAt: "2026-12-01T10:00:00Z", lastError: "aggiornamento non riuscito" })).toEqual({
      led: "ko",
      text: "Catalogo non aggiornato dal 01/12/2026: prezzi, capacità e dismissioni possono essere vecchi. Ultimo errore: aggiornamento non riuscito.",
    });
    expect(catalogHealthNotice({ state: "stale", lastCompletedAt: null, lastError: null })?.text).toBe(
      "Catalogo mai aggiornato per intero: prezzi, capacità e dismissioni possono mancare.",
    );
  });
});

describe("runStatusLed", () => {
  it("un LED e un'etichetta per stato dell'esecuzione", () => {
    expect(runStatusLed("running")).toEqual({ state: "work", label: "In corso" });
    expect(runStatusLed("completed")).toEqual({ state: "ok", label: "Completato" });
    expect(runStatusLed("partial")).toEqual({ state: "ask", label: "Parziale" });
    expect(runStatusLed("failed")).toEqual({ state: "ko", label: "Fallito" });
  });
});

describe("sourcesLine", () => {
  it("una voce per fonte, con il numero di voci o il motivo", () => {
    expect(sourcesLine({ openrouter: { status: "ok", entries: 479 }, litellm: { status: "ok", entries: 12634 } })).toBe(
      "Fonti: OpenRouter 479 voci · LiteLLM 12.634 voci",
    );
    expect(sourcesLine({ openrouter: { status: "anomalous", entries: 12 }, litellm: { status: "unreachable", entries: null } })).toBe(
      "Fonti: OpenRouter dati anomali, non usati · LiteLLM non raggiungibile",
    );
  });

  it("senza dati sulle fonti (esecuzioni vecchie) nessuna riga", () => {
    expect(sourcesLine(undefined)).toBeNull();
    expect(sourcesLine({})).toBeNull();
  });
});

describe("modelUseLine", () => {
  const base = { kind: "team_role" as const, label: "Sviluppo · Revisore", link: "/teams/3", refId: 3, roleKey: "rev", aiModelId: 1, modelName: "Gemini 2.5 Flash" };

  it("dove, modello, stato e sostituto", () => {
    expect(
      modelUseLine({
        ...base,
        deprecationDate: "2027-01-28",
        retired: false,
        replacement: { aiModelId: 2, name: "Gemini 3.5 Flash", accountName: "Google", priceInput: 0.3, priceOutput: 2.5 },
      }),
    ).toBe("Sviluppo · Revisore · Gemini 2.5 Flash: in dismissione il 28/01/2027, sostituto proposto: Gemini 3.5 Flash (Google, 0,3 / 2,5 $ per Mtok)");
  });

  it("ritirato senza sostituto", () => {
    expect(modelUseLine({ ...base, kind: "alfred_voice", label: "Alfred (voce)", deprecationDate: null, retired: true, replacement: null })).toBe(
      "Alfred (voce) · Gemini 2.5 Flash: ritirato, scegli tu un altro modello",
    );
  });
});

describe("offerSeenNote", () => {
  const NOW = new Date("2026-12-20T12:00:00Z");
  it("nessuna nota se l'offerta è stata vista di recente o il dato manca", () => {
    expect(offerSeenNote(null, NOW)).toBeNull();
    expect(offerSeenNote("2026-12-10T12:00:00Z", NOW)).toBeNull();
  });
  it("oltre 14 giorni: non più nelle fonti, con la data", () => {
    expect(offerSeenNote("2026-11-30T12:00:00Z", NOW)).toBe("non più nelle fonti dal 30/11/2026: prezzo di allora");
  });
});
