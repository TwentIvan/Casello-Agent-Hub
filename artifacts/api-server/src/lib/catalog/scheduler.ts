import { desc, eq } from "drizzle-orm";
import { db, catalogRunsTable, modelOffersTable } from "@workspace/db";
import { logger } from "../logger";
import { CatalogBusyError, failStaleCatalogRuns, startCatalogRefresh } from "./refresh";

// Aggiornamento settimanale del catalogo nel processo dell'API: un controllo 5 minuti dopo l'avvio e poi ogni ora.
// Parte se l'ultimo aggiornamento COMPLETO ha più di 7 giorni o se il catalogo è vuoto: un aggiornamento parziale
// (una fonte caduta) o fallito non vale come riuscito e si ritenta, ma non prima di 6 ore dall'ultimo tentativo
// (i deploy riavviano spesso il processo). Ogni controllo chiude le esecuzioni rimaste `running` troppo a lungo.

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const RETRY_MIN_MS = 6 * 60 * 60 * 1000;
const FIRST_CHECK_MS = 5 * 60 * 1000;
const CHECK_EVERY_MS = 60 * 60 * 1000;

/** Dovuto senza aggiornamenti conclusi o se l'ultimo ha più di 7 giorni. */
export function isWeeklyRefreshDue(lastFinishedAt: Date | null, now: Date): boolean {
  return lastFinishedAt === null || now.getTime() - lastFinishedAt.getTime() > WEEK_MS;
}

/**
 * Dovuto con il catalogo vuoto o senza un aggiornamento completo negli ultimi 7 giorni; mai entro 6 ore dall'ultimo
 * tentativo, qualunque esito abbia avuto.
 */
export function isRefreshDue(
  state: { hasOffers: boolean; lastCompletedAt: Date | null; lastAttemptAt: Date | null },
  now: Date,
): boolean {
  if (state.lastAttemptAt !== null && now.getTime() - state.lastAttemptAt.getTime() < RETRY_MIN_MS) return false;
  return !state.hasOffers || isWeeklyRefreshDue(state.lastCompletedAt, now);
}

/** Avvia l'aggiornamento pianificato se è dovuto; true se l'ha avviato. Uno già in corso non è un errore. */
export async function checkWeeklyRefresh(now: Date = new Date(), start: typeof startCatalogRefresh = startCatalogRefresh): Promise<boolean> {
  await failStaleCatalogRuns(now);
  const [anyOffer] = await db.select({ id: modelOffersTable.id }).from(modelOffersTable).limit(1);
  const [completed] = await db
    .select({ finishedAt: catalogRunsTable.finishedAt })
    .from(catalogRunsTable)
    .where(eq(catalogRunsTable.status, "completed"))
    .orderBy(desc(catalogRunsTable.finishedAt))
    .limit(1);
  const [attempt] = await db
    .select({ startedAt: catalogRunsTable.startedAt })
    .from(catalogRunsTable)
    .orderBy(desc(catalogRunsTable.startedAt))
    .limit(1);
  const due = isRefreshDue(
    { hasOffers: anyOffer !== undefined, lastCompletedAt: completed?.finishedAt ?? null, lastAttemptAt: attempt?.startedAt ?? null },
    now,
  );
  if (!due) return false;
  try {
    await start({ trigger: "scheduled", userId: null });
    return true;
  } catch (err) {
    if (err instanceof CatalogBusyError) return false;
    throw err;
  }
}

function tick(): void {
  checkWeeklyRefresh()
    .then((started) => {
      if (started) logger.info("Aggiornamento pianificato del catalogo avviato");
    })
    .catch((err: unknown) =>
      logger.error({ errName: err instanceof Error ? err.name : "unknown" }, "Controllo dell'aggiornamento del catalogo non riuscito"),
    );
}

/** Avvia i controlli periodici; i timer non tengono in vita il processo. */
export function startCatalogScheduler(): void {
  setTimeout(() => {
    tick();
    setInterval(tick, CHECK_EVERY_MS).unref();
  }, FIRST_CHECK_MS).unref();
}
