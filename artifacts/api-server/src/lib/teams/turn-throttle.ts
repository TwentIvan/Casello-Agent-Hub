import { and, eq, gte, like, ne, sql } from "drizzle-orm";
import { db, teamEventsTable, teamInstancesTable, teamTurnsTable, type TeamTurnReason } from "@workspace/db";
import { logger } from "../logger";
import { emitEvent } from "./events";

// Tetto orario dei turni automatici del capo (revisione I22). Un turno è automatico se nessuno dei suoi motivi viene
// dall'utente (messaggio `request` con `source: user`, o una sua `decision`): esiti dei compiti, CI, PR, sollecito, ritento,
// riavvio, testi generati da Botcave. Esiti che si susseguono in pochi secondi (compiti chiusi dall'ambiente, CI rosse)
// farebbero girare il capo a vuoto: oltre `MAX_AUTO_TURNS_PER_HOUR` turni automatici avviati nell'ultima ora il turno in
// coda non parte e aspetta. Lo riprende il giro periodico delle squadre (`resumeDeferredTurns` in `stalled.ts`) quando la
// finestra si libera, oppure subito un messaggio o una decisione dell'utente, che si aggiungono al turno in coda e lo
// rendono non automatico. Nessuno stato in memoria: conteggio ed evento si ricavano da `team_turns` e `team_events`.

export const MAX_AUTO_TURNS_PER_HOUR = 12;
export const AUTO_TURN_WINDOW_MS = 60 * 60_000;

export const AUTO_TURN_THROTTLE_PREFIX = "Troppi turni automatici";
export const AUTO_TURN_THROTTLE_BULLETIN = `${AUTO_TURN_THROTTLE_PREFIX} nell'ultima ora: il capo riprende tra poco. Scrivigli per farlo ripartire subito.`;

/**
 * Vero se tra i motivi non c'è nessuna richiesta (dell'utente o di Botcave dopo un'azione dell'utente) né una decisione.
 */
export function isAutomaticTurn(reasons: readonly TeamTurnReason[]): boolean {
  // Ogni `request` conta come voluta: quelle `system` nascono quasi sempre da un'azione dell'utente (correzione del PLAN,
  // rifiuto di Porta in produzione, tetto alzato, bug approvato) e non devono aspettare la finestra. I giri automatici sono
  // gli altri motivi (esiti dei compiti, CI, merge, ritento, sollecito, riavvio).
  return !reasons.some((r) => r.type === "request" || r.type === "decision");
}

/** Turni automatici della squadra avviati da `since` in poi (anche falliti: ogni avvio conta). */
export async function automaticTurnsStarted(instanceId: number, since: Date): Promise<number> {
  const rows = await db
    .select({ reasons: teamTurnsTable.reasons })
    .from(teamTurnsTable)
    .where(and(eq(teamTurnsTable.instanceId, instanceId), ne(teamTurnsTable.status, "queued"), gte(teamTurnsTable.startedAt, since)));
  return rows.filter((r) => isAutomaticTurn(r.reasons)).length;
}

/**
 * Evento `bloccato` del rinvio, una volta per finestra: se la squadra ne ha già uno nell'ultima ora non ne nasce un altro.
 * Riga della squadra bloccata, come `emitOncePerTurn`: due processi che rimandano insieme non scrivono due eventi. L'ora
 * dell'evento la scrive il DB (`defaultNow`), quindi il confronto usa l'orologio del DB.
 */
async function emitThrottleOnce(instanceId: number): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [locked] = await tx.select({ status: teamInstancesTable.status }).from(teamInstancesTable).where(eq(teamInstancesTable.id, instanceId)).limit(1).for("update");
    if (!locked || locked.status !== "active") return false;
    const [existing] = await tx
      .select({ id: teamEventsTable.id })
      .from(teamEventsTable)
      .where(
        and(
          eq(teamEventsTable.instanceId, instanceId),
          eq(teamEventsTable.type, "bloccato"),
          like(teamEventsTable.bulletin, `${AUTO_TURN_THROTTLE_PREFIX}%`),
          // Costante del codice, non un valore esterno
          sql`${teamEventsTable.createdAt} >= now() - ${sql.raw(`interval '${AUTO_TURN_WINDOW_MS / 1000} seconds'`)}`,
        ),
      )
      .limit(1);
    if (existing) return false;
    await emitEvent({ instanceId, type: "bloccato", bulletin: AUTO_TURN_THROTTLE_BULLETIN }, tx);
    return true;
  });
}

/**
 * Vero se il turno in coda della squadra deve aspettare: è automatico, nessun turno è in corso (altrimenti non partirebbe
 * comunque e l'evento sarebbe fuori luogo) e la squadra ha già avviato `MAX_AUTO_TURNS_PER_HOUR` turni automatici
 * nell'ultima ora. Al primo rinvio della finestra scrive l'evento per l'utente. Lo chiama `pumpTurn` prima della presa in carico.
 */
export async function deferAutomaticTurn(instanceId: number, now: Date = new Date()): Promise<boolean> {
  const open = await db
    .select({ status: teamTurnsTable.status, reasons: teamTurnsTable.reasons })
    .from(teamTurnsTable)
    .where(and(eq(teamTurnsTable.instanceId, instanceId), sql`${teamTurnsTable.status} in ('queued', 'running')`));
  const queued = open.find((t) => t.status === "queued");
  if (!queued || open.some((t) => t.status === "running")) return false;
  if (!isAutomaticTurn(queued.reasons)) return false;
  const started = await automaticTurnsStarted(instanceId, new Date(now.getTime() - AUTO_TURN_WINDOW_MS));
  if (started < MAX_AUTO_TURNS_PER_HOUR) return false;
  if (await emitThrottleOnce(instanceId)) logger.info({ instanceId, started }, "Turno automatico del capo rimandato: tetto orario raggiunto");
  return true;
}
