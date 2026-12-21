// Lavoro in esecuzione in questo processo (revisione B1): turni del capo, compiti cloud delle squadre e voci di «Da confermare»
// in esecuzione. La pulizia del lavoro interrotto (`lib/interrupted-work.ts`) non tocca mai ciò che gira qui: durante un deploy
// il container nuovo e il vecchio sono accesi insieme, e solo il processo che esegue un lavoro sa che è vivo. Run, analisi e
// nuove app da zero hanno già il loro registro (`liveRunIds`, `liveAnalysisIds`, `liveBootstrapIds`). Solo in memoria.

import { and, inArray, notInArray, type Column, type SQL } from "drizzle-orm";

export type LiveWorkKind = "teamTurn" | "teamTask" | "action";

/** Id → quante esecuzioni (di norma una: il conteggio evita che una seconda esecuzione finita tolga la prima). */
const live: Record<LiveWorkKind, Map<number, number>> = { teamTurn: new Map(), teamTask: new Map(), action: new Map() };
/** Interruttori delle esecuzioni in corso: li usa lo spegnimento del processo (`lib/shutdown.ts`). */
const controllers: Record<LiveWorkKind, Set<AbortController>> = { teamTurn: new Set(), teamTask: new Set(), action: new Set() };

/**
 * Segna il lavoro come in esecuzione in questo processo fino alla fine di `run` (anche se `run` lancia). `run` riceve il
 * segnale che lo interrompe allo spegnimento del processo (`abortLiveWork`); chi non lo usa non viene interrotto.
 */
export async function trackLiveWork<T>(kind: LiveWorkKind, id: number, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const ids = live[kind];
  ids.set(id, (ids.get(id) ?? 0) + 1);
  const controller = new AbortController();
  controllers[kind].add(controller);
  try {
    return await run(controller.signal);
  } finally {
    controllers[kind].delete(controller);
    const left = (ids.get(id) ?? 1) - 1;
    if (left <= 0) ids.delete(id);
    else ids.set(id, left);
  }
}

/** Interrompe tutte le esecuzioni di quel tipo in corso in questo processo; restituisce quante erano. */
export function abortLiveWork(kind: LiveWorkKind): number {
  const all = [...controllers[kind]];
  for (const c of all) c.abort();
  return all.length;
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
  /** Solo queste righe: lo spegnimento del processo chiude il lavoro che esegue lui (`lib/shutdown.ts`). */
  only?: number[];
}

/** Condizione sugli id di un filtro: mai quelli in `exclude` e, con `only`, solo quelli (elenco vuoto: nessuna riga). */
export function filterIdCondition(id: Column, f: { exclude: number[]; only?: number[] } | undefined): SQL | undefined {
  if (!f) return undefined;
  return and(f.exclude.length > 0 ? notInArray(id, f.exclude) : undefined, f.only ? inArray(id, f.only) : undefined);
}
