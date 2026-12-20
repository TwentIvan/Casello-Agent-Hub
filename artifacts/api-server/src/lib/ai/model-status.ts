import { and, eq, ne } from "drizzle-orm";
import { db, aiModelsTable } from "@workspace/db";
import { logger } from "../logger";

/**
 * Stato effettivo di un modello di un account, dalla sua disponibilità (vista da Casello) e dal
 * catalogo; selezionabilità e preselezione nella tendina dei modelli.
 */

export type EffectiveStatus = "available" | "unavailable" | "retired";

/** Ritirato (catalogo `retired` o dismissione passata) prima di non disponibile; altrimenti disponibile. */
export function effectiveStatus(
  m: {
    availability: "available" | "unavailable" | "unknown";
    catalogStatus: "available" | "deprecated" | "retired" | null;
    deprecationDate: Date | null;
  },
  now: Date,
): EffectiveStatus {
  if (m.catalogStatus === "retired") return "retired";
  if (m.deprecationDate !== null && m.deprecationDate.getTime() <= now.getTime()) return "retired";
  if (m.availability === "unavailable") return "unavailable";
  return "available";
}

const PREVIEW_RE = /(^|[-_./:])(preview|exp|experimental)([-_./:]|$)/i;

/** Modello in anteprima: id con la parola preview, exp o experimental. */
export function isPreviewModel(modelId: string): boolean {
  return PREVIEW_RE.test(modelId);
}

const AUDIO_ONLY_RE = /(^|[-_./:])(live|audio|tts|transcribe|realtime)([-_./:]|$)/i;

/**
 * Modello solo vocale o audio (Gemini Live, audio nativo, trascrizione, sintesi vocale, realtime): non risponde alle
 * chiamate di chat (il provider le rifiuta con un 400), quindi non si propone per agenti, squadre e personaggi. Il
 * modello vocale di Alfred ha la sua scelta (`lib/alfred/settings.ts`).
 */
export function isAudioOnlyModel(modelId: string): boolean {
  return AUDIO_ONLY_RE.test(modelId);
}

/** Selezionabile: disponibile, senza strumenti esclusi (null = non noto, ammesso) e non solo audio. */
export function isSelectable(status: EffectiveStatus, supportsTools: boolean | null, modelId: string): boolean {
  return status === "available" && supportsTools !== false && !isAudioOnlyModel(modelId);
}

/**
 * Modello da preselezionare in un gruppo: tra i selezionabili con strumenti e non in anteprima, il
 * prezzo noto (input + output) più basso, o il primo se nessuno ha prezzo; se non ce ne sono, lo stesso
 * criterio sui selezionabili non in anteprima, poi su tutti i selezionabili; altrimenti null.
 */
export function pickRecommended<
  M extends {
    id: number;
    modelId: string;
    status: EffectiveStatus;
    supportsTools: boolean | null;
    priceInput: number | null;
    priceOutput: number | null;
  },
>(models: M[]): number | null {
  const selectable = models.filter((m) => isSelectable(m.status, m.supportsTools, m.modelId));
  const notPreview = selectable.filter((m) => !isPreviewModel(m.modelId));
  const withTools = notPreview.filter((m) => m.supportsTools === true);
  const pool = [withTools, notPreview, selectable].find((p) => p.length > 0);
  if (!pool) return null;
  let best: M | null = null;
  for (const m of pool) {
    if (m.priceInput === null || m.priceOutput === null) continue;
    if (best === null || m.priceInput + m.priceOutput < best.priceInput! + best.priceOutput!) best = m;
  }
  return (best ?? pool[0]!).id;
}

/**
 * Segna il modello come non disponibile (il provider ha detto che non esiste, o una serie di 404 di fila).
 * Non lancia mai: un errore del DB finisce solo nel log, con il nome dell'errore.
 */
export async function markModelUnavailable(aiModelId: number): Promise<void> {
  notFoundStreak.delete(aiModelId);
  markedAvailableAt.delete(aiModelId);
  try {
    await db
      .update(aiModelsTable)
      .set({ availability: "unavailable", updatedAt: new Date() })
      .where(eq(aiModelsTable.id, aiModelId));
  } catch (err) {
    logger.error({ aiModelId, errName: err instanceof Error ? err.name : "unknown" }, "Modello non segnato come non disponibile");
  }
}

/**
 * Segna il modello come disponibile (una chiamata reale è riuscita). Scrive solo se lo stato cambia.
 * Non lancia mai: un errore del DB finisce solo nel log, con il nome dell'errore.
 */
export async function markModelAvailable(aiModelId: number): Promise<void> {
  try {
    await db
      .update(aiModelsTable)
      .set({ availability: "available", updatedAt: new Date() })
      .where(and(eq(aiModelsTable.id, aiModelId), ne(aiModelsTable.availability, "available")));
  } catch (err) {
    logger.error({ aiModelId, errName: err instanceof Error ? err.name : "unknown" }, "Modello non segnato come disponibile");
  }
}

/** 404 di fila (senza `model_not_found`) dopo i quali un modello diventa `unavailable`. */
export const NOT_FOUND_STREAK = 3;

/** Per quanto una chiamata riuscita non riscrive `available` (un altro processo può averlo cambiato intanto). */
const AVAILABLE_MEMO_MS = 5 * 60 * 1000;

// Memoria del processo: serie dei 404 per modello e ultimo `available` scritto. Si perde al riavvio, e va bene:
// la serie riparte da zero e la prima chiamata riuscita riscrive lo stato.
const notFoundStreak = new Map<number, number>();
const markedAvailableAt = new Map<number, number>();

/** Solo per i test: gli id dei modelli si ripetono tra un test e l'altro. */
export function resetAvailabilityMemory(): void {
  notFoundStreak.clear();
  markedAvailableAt.clear();
}

/**
 * Una chiamata al modello ha ricevuto «non trovato». `certain` = il provider ha nominato il modello (codice
 * `model_not_found`): diventa subito `unavailable`. Un 404 senza quel codice può essere un indirizzo sbagliato o un
 * errore di instradamento del provider: conta solo dopo `NOT_FOUND_STREAK` di fila, senza chiamate riuscite in mezzo.
 */
export async function noteModelNotFound(aiModelId: number, certain: boolean): Promise<void> {
  const streak = (notFoundStreak.get(aiModelId) ?? 0) + 1;
  if (!certain && streak < NOT_FOUND_STREAK) {
    notFoundStreak.set(aiModelId, streak);
    return;
  }
  await markModelUnavailable(aiModelId);
}

/** Una chiamata al modello è riuscita: azzera la serie dei 404 e rimette il modello `available` se non lo era. */
export async function noteModelSuccess(aiModelId: number, now: number = Date.now()): Promise<void> {
  notFoundStreak.delete(aiModelId);
  const last = markedAvailableAt.get(aiModelId);
  if (last !== undefined && now - last < AVAILABLE_MEMO_MS) return;
  markedAvailableAt.set(aiModelId, now);
  await markModelAvailable(aiModelId);
}
