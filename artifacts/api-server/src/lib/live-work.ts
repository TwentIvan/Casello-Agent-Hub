// Lavoro in esecuzione in questo processo (revisione B1): turni del capo, compiti cloud delle squadre e voci di «Da confermare»
// in esecuzione. La pulizia del lavoro interrotto (`lib/interrupted-work.ts`) non tocca mai ciò che gira qui: durante un deploy
// il container nuovo e il vecchio sono accesi insieme, e solo il processo che esegue un lavoro sa che è vivo. Run, analisi e
// nuove app da zero hanno già il loro registro (`liveRunIds`, `liveAnalysisIds`, `liveBootstrapIds`). Solo in memoria.

export type LiveWorkKind = "teamTurn" | "teamTask" | "action";

/** Id → quante esecuzioni (di norma una: il conteggio evita che una seconda esecuzione finita tolga la prima). */
const live: Record<LiveWorkKind, Map<number, number>> = { teamTurn: new Map(), teamTask: new Map(), action: new Map() };

/** Segna il lavoro come in esecuzione in questo processo fino alla fine di `run` (anche se `run` lancia). */
export async function trackLiveWork<T>(kind: LiveWorkKind, id: number, run: () => Promise<T>): Promise<T> {
  const ids = live[kind];
  ids.set(id, (ids.get(id) ?? 0) + 1);
  try {
    return await run();
  } finally {
    const left = (ids.get(id) ?? 1) - 1;
    if (left <= 0) ids.delete(id);
    else ids.set(id, left);
  }
}

/** Id del lavoro di quel tipo in esecuzione in questo processo. */
export function liveWorkIds(kind: LiveWorkKind): number[] {
  return [...live[kind].keys()];
}

/**
 * Filtro della pulizia del lavoro interrotto: solo le righe con l'inizio dell'esecuzione precedente a `olderThan` (soglia
 * oltre il tempo massimo del lavoro) e mai quelle in `exclude` (in esecuzione in questo processo).
 */
export interface StaleWorkFilter {
  olderThan: Date;
  exclude: number[];
}
