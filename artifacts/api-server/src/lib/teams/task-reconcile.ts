import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { db, teamInstancesTable, teamPlansTable, teamTasksTable, type TeamTaskRow } from "@workspace/db";
import { logger } from "../logger";
import { getPlanForUpdate, type PlanTask } from "./plan";
import { TASK_MESSAGES, errName, writeTaskClosed, type TaskResult } from "./task-runner";
import { notifyTurnQueued } from "./turn-queue";

/**
 * Riconciliatore dei compiti chiusi a metà: la chiusura di un compito scrive riga, PLAN, evento e turno del capo in una
 * transazione, ma se quella non passa (errore del DB, processo fermato dal deploy tra la riga e il resto, nodo disattivato)
 * il compito resta `running` o `waiting_node` nel PLAN senza alcuna esecuzione viva: `assegna_compito` risponderebbe «già in
 * corso» per sempre. A ogni giro, per le squadre attive, un compito del PLAN corrente in quello stato, senza esecuzioni
 * `queued|running|waiting_node` e con l'ultima esecuzione chiusa da oltre 2 minuti, prende stato ed esito di quell'esecuzione
 * (`cancelled` → `failed`), con l'evento e il motivo `task_finished` per il capo: una volta sola, perché dopo il PLAN non
 * è più in corso. Nessuna chiamata di rete né a modelli.
 */

/** Tempo lasciato alla chiusura normale (e al nuovo tentativo del report di un nodo) prima di intervenire. */
export const RECONCILE_AFTER_MS = 2 * 60_000;

export const RECONCILE_MESSAGES = {
  cancelled: "esecuzione annullata",
} as const;

const ACTIVE = ["queued", "running", "waiting_node"] as const;
const STUCK_PLAN = ["running", "waiting_node"] as const;
const isStuck = (t: PlanTask) => (STUCK_PLAN as readonly string[]).includes(t.status);

/** Esito da riportare nel PLAN per un'esecuzione chiusa; null se è ancora viva. */
function resultOf(task: TeamTaskRow): TaskResult | null {
  if ((ACTIVE as readonly string[]).includes(task.status)) return null;
  if (task.status === "cancelled") {
    const outcome = task.outcome ?? RECONCILE_MESSAGES.cancelled;
    return { status: "failed", outcome, error: task.error ?? outcome };
  }
  return { status: task.status as TaskResult["status"], outcome: task.outcome ?? TASK_MESSAGES.noOutcome, error: task.error };
}

const closedAt = (task: TeamTaskRow) => (task.finishedAt ?? task.createdAt).getTime();

/**
 * Riallinea un compito: tutto si ricontrolla con la riga della squadra bloccata (come l'avvio di un'esecuzione, che così non
 * può nascere in mezzo) e con la riga del PLAN bloccata; PLAN, evento e turno nella stessa transazione.
 */
async function reconcileTask(instanceId: number, planTaskId: string, now: Date): Promise<boolean> {
  const done = await db.transaction(async (tx) => {
    const [instance] = await tx
      .select({ status: teamInstancesTable.status })
      .from(teamInstancesTable)
      .where(eq(teamInstancesTable.id, instanceId))
      .for("update")
      .limit(1);
    if (instance?.status !== "active") return null;
    const [active] = await tx
      .select({ id: teamTasksTable.id })
      .from(teamTasksTable)
      .where(and(eq(teamTasksTable.instanceId, instanceId), eq(teamTasksTable.planTaskId, planTaskId), inArray(teamTasksTable.status, [...ACTIVE])))
      .limit(1);
    if (active) return null;
    const [last] = await tx
      .select()
      .from(teamTasksTable)
      .where(and(eq(teamTasksTable.instanceId, instanceId), eq(teamTasksTable.planTaskId, planTaskId)))
      .orderBy(desc(teamTasksTable.id))
      .limit(1);
    if (!last || now.getTime() - closedAt(last) < RECONCILE_AFTER_MS) return null;
    const result = resultOf(last);
    if (!result) return null;
    const plan = await getPlanForUpdate(instanceId, tx);
    const current = plan.tasks.find((t) => t.id === planTaskId);
    if (!current || !isStuck(current)) return null;
    await writeTaskClosed(last, result, tx);
    return last.id;
  });
  if (done === null) return false;
  notifyTurnQueued(instanceId);
  logger.warn({ instanceId, teamTaskId: done }, "Compito chiuso con il PLAN rimasto in corso: riallineato");
  return true;
}

/** Un giro: restituisce quanti compiti ha riallineato. Un errore su un compito (solo il nome nel log) non ferma gli altri. */
export async function reconcileStuckTasks(now: Date = new Date()): Promise<number> {
  const plans = await db
    .select({ instanceId: teamPlansTable.instanceId, tasks: teamPlansTable.tasks })
    .from(teamPlansTable)
    .innerJoin(teamInstancesTable, eq(teamInstancesTable.id, teamPlansTable.instanceId))
    .where(
      and(
        eq(teamInstancesTable.status, "active"),
        sql`(${teamPlansTable.tasks} @> '[{"status":"running"}]'::jsonb or ${teamPlansTable.tasks} @> '[{"status":"waiting_node"}]'::jsonb)`,
      ),
    );
  let reconciled = 0;
  for (const plan of plans) {
    for (const task of plan.tasks as PlanTask[]) {
      if (!isStuck(task)) continue;
      try {
        if (await reconcileTask(plan.instanceId, task.id, now)) reconciled++;
      } catch (err) {
        logger.error({ instanceId: plan.instanceId, errName: errName(err) }, "Riallineamento del compito non riuscito");
      }
    }
  }
  return reconciled;
}
