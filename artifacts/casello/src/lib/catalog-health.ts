import type { CatalogHealth, CatalogRunView, CatalogSummaryView, ModelUseDeprecation } from "@workspace/api-client-react";
import { deprecationLabel } from "./agent-deprecations";
import { formatModelPrice } from "./format";

// Salute dell'autoaggiornamento del catalogo dei modelli e usi dei modelli in dismissione: testi della pagina
// «Catalogo modelli». Funzioni pure.

type LedState = "ok" | "work" | "ask" | "ko";

/** gg/mm/aaaa di una data ISO (giorno UTC, come le date del catalogo). */
function italianDay(iso: string): string {
  const [y, m, d] = iso.slice(0, 10).split("-");
  return `${d}/${m}/${y}`;
}

/** Avviso sulla freschezza del catalogo; null quando è tutto a posto. */
export function catalogHealthNotice(health: CatalogHealth): { led: "ask" | "ko"; text: string } | null {
  if (health.state === "ok") return null;
  if (health.state === "degraded") {
    const since = health.lastCompletedAt ? ` I dati di quella fonte restano quelli del ${italianDay(health.lastCompletedAt)}; Botcave riprova da solo.` : "";
    return { led: "ask", text: `Ultimo aggiornamento non completo${health.lastError ? `: ${health.lastError}` : ""}.${since}` };
  }
  const error = health.lastError ? ` Ultimo errore: ${health.lastError}.` : "";
  if (!health.lastCompletedAt) {
    return { led: "ko", text: `Catalogo mai aggiornato per intero: prezzi, capacità e dismissioni possono mancare.${error}` };
  }
  return {
    led: "ko",
    text: `Catalogo non aggiornato dal ${italianDay(health.lastCompletedAt)}: prezzi, capacità e dismissioni possono essere vecchi.${error}`,
  };
}

const RUN_STATUS: Record<CatalogRunView["status"], { state: LedState; label: string }> = {
  running: { state: "work", label: "In corso" },
  completed: { state: "ok", label: "Completato" },
  partial: { state: "ask", label: "Parziale" },
  failed: { state: "ko", label: "Fallito" },
};

/** LED ed etichetta dell'esito di un aggiornamento. */
export function runStatusLed(status: CatalogRunView["status"]): { state: LedState; label: string } {
  return RUN_STATUS[status];
}

const SOURCE_NAMES = [
  ["openrouter", "OpenRouter"],
  ["litellm", "LiteLLM"],
] as const;

/** «Fonti: OpenRouter 479 voci · LiteLLM non raggiungibile»; null se l'esecuzione non riporta le fonti. */
export function sourcesLine(sources: CatalogSummaryView["sources"]): string | null {
  if (!sources) return null;
  const parts: string[] = [];
  for (const [key, name] of SOURCE_NAMES) {
    const s = sources[key];
    if (!s) continue;
    if (s.status === "ok") parts.push(`${name} ${(s.entries ?? 0).toLocaleString("it-IT")} voci`);
    else parts.push(`${name} ${s.status === "anomalous" ? "dati anomali, non usati" : "non raggiungibile"}`);
  }
  return parts.length ? `Fonti: ${parts.join(" · ")}` : null;
}

/** Riga di un uso di un modello in dismissione: dove, modello, stato e sostituto. */
export function modelUseLine(item: ModelUseDeprecation): string {
  const r = item.replacement;
  const next = r
    ? `sostituto proposto: ${r.name} (${r.accountName}, ${formatModelPrice(r.priceInput, r.priceOutput)})`
    : "scegli tu un altro modello";
  return `${item.label} · ${item.modelName}: ${deprecationLabel(item).toLowerCase()}, ${next}`;
}

const DAY_MS = 24 * 60 * 60 * 1000;
/** Oltre questi giorni senza comparire nelle fonti un'offerta si segnala (l'aggiornamento è settimanale). */
const OFFER_UNSEEN_DAYS = 14;

/** Nota per un'offerta che le fonti non elencano più; null se è recente o se il dato manca. */
export function offerSeenNote(lastSeenAt: string | null, now: Date = new Date()): string | null {
  if (!lastSeenAt) return null;
  if (now.getTime() - new Date(lastSeenAt).getTime() <= OFFER_UNSEEN_DAYS * DAY_MS) return null;
  return `non più nelle fonti dal ${italianDay(lastSeenAt)}: prezzo di allora`;
}
