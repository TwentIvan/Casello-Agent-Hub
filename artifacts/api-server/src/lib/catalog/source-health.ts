import type { OfferRecord } from "./merge";
import { MIN_ITEMS_FOR_SHARE, type SourceEntry, type SourceName } from "./sources";

// Soglie di sanità di una fonte prima di scrivere nel catalogo (funzioni pure). Una fonte che risponde ma con dati
// non credibili (elenco dimezzato, prezzi spariti) vale come caduta: i suoi dati restano quelli di prima e
// l'aggiornamento è `partial`, invece di cancellare prezzi e capacità con esito «completato».

export type SourceAnomaly = "empty" | "shrunk" | "unpriced";

/** Una fonte non può dare meno di questa quota delle voci dell'ultimo aggiornamento in cui era sana. */
const SHRINK_MIN = 0.7;
/** Quota minima di voci con il prezzo: OpenRouter ha sempre i due prezzi, LiteLLM ha molte voci senza prezzo a token (misurato: 69%). */
const PRICED_SHARE_MIN: Record<SourceName, number> = { openrouter: 0.9, litellm: 0.4 };
/** Quota massima di offerte, con il prezzo da quella fonte, che possono perderlo in un aggiornamento. */
const PRICE_LOSS_MAX = 0.1;

/** Anomalia delle voci di una fonte rispetto al conteggio dell'ultimo aggiornamento sano (null = non noto); null se sana. */
export function sourceAnomaly(source: SourceName, entries: SourceEntry[], previousCount: number | null): SourceAnomaly | null {
  if (entries.length === 0) return "empty";
  if (previousCount !== null && previousCount >= MIN_ITEMS_FOR_SHARE && entries.length < previousCount * SHRINK_MIN) return "shrunk";
  if (entries.length >= MIN_ITEMS_FOR_SHARE) {
    const priced = entries.filter((e) => e.priceInput !== null && (source === "litellm" || e.priceOutput !== null)).length;
    if (priced / entries.length < PRICED_SHARE_MIN[source]) return "unpriced";
  }
  return null;
}

/**
 * Vero se, tra le offerte che avevano il prezzo da `source` e sono ancora nelle fonti, più del 10% lo perde (resta
 * senza prezzo da nessuna fonte). Le offerte non più nelle fonti non contano: nel catalogo restano come sono.
 */
export function priceLossAnomaly(before: OfferRecord[], after: OfferRecord[], source: SourceName): boolean {
  const key = (o: OfferRecord) => `${o.provider}\u0000${o.providerModelId}`;
  const next = new Map(after.map((o) => [key(o), o]));
  let had = 0;
  let lost = 0;
  for (const old of before) {
    if (old.sources.price !== source || old.priceInput === null || old.priceOutput === null) continue;
    const now = next.get(key(old));
    if (!now) continue;
    had++;
    if (now.priceInput === null || now.priceOutput === null) lost++;
  }
  return had >= MIN_ITEMS_FOR_SHARE && lost / had > PRICE_LOSS_MAX;
}
