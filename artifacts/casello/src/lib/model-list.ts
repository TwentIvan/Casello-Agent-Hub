// Tabella dei modelli di un account AI (Account): ricerca e «Mostra altri» per gli account con centinaia di modelli.

/** Oltre questa soglia compaiono la ricerca e le righe a blocchi; fino alla soglia la tabella resta intera. */
export const MODEL_SEARCH_THRESHOLD = 20;
/** Righe mostrate all'inizio e aggiunte a ogni «Mostra altri». */
export const MODEL_PAGE_SIZE = 50;

type Searchable = { modelId: string; displayName: string };

/** Modelli il cui id o nome contiene tutte le parole cercate (senza distinguere le maiuscole); ricerca vuota = tutti. */
export function filterModels<T extends Searchable>(models: readonly T[], query: string): T[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [...models];
  return models.filter((m) => {
    const text = `${m.modelId} ${m.displayName}`.toLowerCase();
    return words.every((w) => text.includes(w));
  });
}

export interface ModelListView<T> {
  /** Vero oltre la soglia: si mostrano la ricerca e il conteggio. */
  searchable: boolean;
  /** Righe da disegnare, nell'ordine dell'elenco. */
  rows: T[];
  /** Modelli che corrispondono alla ricerca. */
  matched: number;
  total: number;
  /** Quanti ne aggiunge il prossimo «Mostra altri» (0 = sono tutti in vista). */
  nextStep: number;
}

/**
 * Righe da mostrare: fino alla soglia tutte (ricerca e limite ignorati), oltre la soglia le prime `shown` tra quelle che
 * corrispondono alla ricerca.
 */
export function modelListView<T extends Searchable>(models: readonly T[], query: string, shown: number): ModelListView<T> {
  const total = models.length;
  if (total <= MODEL_SEARCH_THRESHOLD) return { searchable: false, rows: [...models], matched: total, total, nextStep: 0 };
  const found = filterModels(models, query);
  const limit = Math.max(MODEL_PAGE_SIZE, Math.floor(shown));
  const rows = found.slice(0, limit);
  return { searchable: true, rows, matched: found.length, total, nextStep: Math.min(MODEL_PAGE_SIZE, found.length - rows.length) };
}

/** «Mostrati 50 di 312 modelli» o, con una ricerca, «Mostrati 12 di 12 modelli trovati (312 in tutto)». */
export function modelCountLabel(view: Pick<ModelListView<unknown>, "rows" | "matched" | "total">, query: string): string {
  if (query.trim() === "") return `Mostrati ${view.rows.length} di ${view.total} modelli`;
  const found = view.matched === 1 ? "modello trovato" : "modelli trovati";
  return `Mostrati ${view.rows.length} di ${view.matched} ${found} (${view.total} in tutto)`;
}
