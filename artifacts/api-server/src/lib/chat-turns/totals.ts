// Totali di una conversazione (token e costo cumulati) aggiornati alla fine di un turno: le stesse espressioni per le
// tre chat, sia quando il turno chiude la conversazione sia quando il turno è stato chiuso altrove (Ferma da un altro
// processo, turni appesi): in quel caso chi l'ha chiuso non somma nulla, quindi qui non si conta due volte.

import { sql, type SQL } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";

/**
 * Espressioni per `tokens_used` e `cost_usd`. Il costo è il minimo noto: un turno con token ma senza prezzo non lo
 * cambia (resta null solo se nessun turno ha mai avuto un prezzo: «senza prezzo»), e i turni con prezzo si sommano
 * sempre. Così un solo turno senza prezzo non toglie per sempre la conversazione dalla spesa del mese. Un turno senza
 * token lascia il costo com'è.
 */
export function turnTotals(
  tokensUsed: AnyPgColumn,
  costUsdColumn: AnyPgColumn,
  tokens: number,
  costUsd: string | null,
): { tokensUsed: SQL; costUsd: SQL } {
  return {
    tokensUsed: sql`${tokensUsed} + ${tokens}`,
    costUsd: tokens === 0 || costUsd === null ? sql`${costUsdColumn}` : sql`coalesce(${costUsdColumn}, 0) + ${costUsd}::numeric`,
  };
}
