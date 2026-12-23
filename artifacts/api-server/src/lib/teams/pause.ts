import { eq } from "drizzle-orm";
import { db, teamInstancesTable } from "@workspace/db";
import { cycleForTeam } from "../evolution/cycle-team";
import { EVOLUTION_MESSAGES } from "../evolution/messages";
import { ORG_MESSAGES } from "../org/messages";

// Squadra ferma: in pausa per decisione dell'admin o di chi la guida (`team_instances.paused_at`, spec organizzazioni §6.2) o
// squadra di un ciclo di evoluzione in pausa. In entrambi i casi niente turni del capo (restano in coda), compiti nuovi,
// consultazioni né merge automatici finché non riprende.

/** Messaggio del motivo per cui la squadra è ferma, null se lavora. */
export async function teamPauseMessage(instanceId: number): Promise<string | null> {
  const [row] = await db.select({ pausedAt: teamInstancesTable.pausedAt }).from(teamInstancesTable).where(eq(teamInstancesTable.id, instanceId)).limit(1);
  if (row?.pausedAt != null) return ORG_MESSAGES.teamPaused;
  const cycle = await cycleForTeam(instanceId);
  return cycle !== null && cycle.status === "paused" ? EVOLUTION_MESSAGES.cyclePaused : null;
}

/** La squadra è ferma (pausa propria o ciclo di evoluzione in pausa). */
export async function teamPaused(instanceId: number): Promise<boolean> {
  return (await teamPauseMessage(instanceId)) !== null;
}
