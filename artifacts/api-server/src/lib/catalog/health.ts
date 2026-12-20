import { desc, eq, isNotNull } from "drizzle-orm";
import { db, catalogRunsTable, type CatalogRun } from "@workspace/db";

// Salute dell'autoaggiornamento del catalogo: dice se i dati (prezzi, capacità, dismissioni) sono freschi. La leggono
// `GET /api/catalog/status` e la pagina «Oggi». Solo letture.

const DAY_MS = 24 * 60 * 60 * 1000;

/** Oltre questi giorni senza un aggiornamento completo il catalogo è «non aggiornato» (7 dell'intervallo più 2 di margine). */
export const CATALOG_STALE_DAYS = 9;

/**
 * `ok`: ultimo aggiornamento completo e recente. `degraded`: l'ultima esecuzione conclusa è parziale o fallita (i dati
 * di una fonte sono rimasti quelli di prima), ma c'è un aggiornamento completo recente. `stale`: nessun aggiornamento
 * completo da oltre `CATALOG_STALE_DAYS` giorni.
 */
export type CatalogHealthState = "ok" | "degraded" | "stale";

export interface CatalogHealth {
  state: CatalogHealthState;
  lastCompletedAt: Date | null;
  /** Testo fisso dell'ultima esecuzione conclusa, se non è andata a buon fine. */
  lastError: string | null;
}

/** Funzione pura. Senza esecuzioni concluse (installazione nuova) il catalogo è `ok`: il primo aggiornamento parte da solo. */
export function catalogHealthOf(
  input: { lastCompletedAt: Date | null; last: Pick<CatalogRun, "status" | "finishedAt" | "error"> | null },
  now: Date,
): CatalogHealth {
  const { lastCompletedAt, last } = input;
  const lastError = last && last.status !== "completed" ? last.error : null;
  if (last === null) return { state: "ok", lastCompletedAt, lastError: null };
  const fresh = lastCompletedAt !== null && now.getTime() - lastCompletedAt.getTime() <= CATALOG_STALE_DAYS * DAY_MS;
  if (!fresh) return { state: "stale", lastCompletedAt, lastError };
  return { state: last.status === "completed" ? "ok" : "degraded", lastCompletedAt, lastError };
}

export async function catalogHealth(now: Date = new Date()): Promise<CatalogHealth> {
  const [completed] = await db
    .select({ finishedAt: catalogRunsTable.finishedAt })
    .from(catalogRunsTable)
    .where(eq(catalogRunsTable.status, "completed"))
    .orderBy(desc(catalogRunsTable.finishedAt))
    .limit(1);
  const [last] = await db
    .select({ status: catalogRunsTable.status, finishedAt: catalogRunsTable.finishedAt, error: catalogRunsTable.error })
    .from(catalogRunsTable)
    .where(isNotNull(catalogRunsTable.finishedAt))
    .orderBy(desc(catalogRunsTable.finishedAt), desc(catalogRunsTable.id))
    .limit(1);
  return catalogHealthOf({ lastCompletedAt: completed?.finishedAt ?? null, last: last ?? null }, now);
}
