import { and, eq, gte, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import { db, teamCodeTasksTable, teamEventsTable, teamInstancesTable, teamTasksTable, teamWorksTable, type TeamTaskRow } from "@workspace/db";
import { GithubError } from "../github/app";
import { logger } from "../logger";
import { emitEvent } from "../teams/events";
import { CodeWriteError } from "./messages";
import { clearMissingPull, markMissingPull, missingPullIds } from "./missing-pulls";
import { PullAccessError, adoptPull } from "./node-git";

/**
 * Recupero delle PR dei compiti con codice: alla fine di un compito `done` (report del nodo, o ruolo cloud che ha committato
 * senza `apri_pr`) Botcave prova una volta ad aprire o adottare la PR; se non ci riesce (GitHub momentaneamente giù, branch non
 * ancora visibile) il compito resterebbe finito senza PR e la squadra ferma. La sorveglianza riprova a ogni giro, con attese
 * crescenti, e dopo qualche minuto dice il motivo nel bollettino.
 */

/** Compiti finiti da più tempo non si recuperano. */
export const PULL_RECOVERY_WINDOW_MS = 3 * 86_400_000;
/** Branch assente o senza commit nuovi da più di tanto dopo la fine: il compito non ha scritto codice. */
export const PULL_SETTLE_MS = 10 * 60_000;
export const PULL_ALERT_MS = 5 * 60_000;
const RETRY_MS = 60_000;
const RETRY_MAX_MS = 30 * 60_000;
const BATCH = 20;

const attempts = new Map<number, { failures: number; next: number }>();
const settled = new Set<number>();

export function resetPullRecoveryForTests(): void {
  for (const id of [...attempts.keys(), ...settled]) clearMissingPull(id);
  attempts.clear();
  settled.clear();
}

/** Motivo per l'utente: solo messaggi fissi, mai il testo di GitHub o del DB. */
const reason = (err: unknown) => (err instanceof CodeWriteError || err instanceof GithubError || err instanceof PullAccessError ? err.message : "errore interno");

/**
 * Ultima esecuzione dei compiti finiti `done` di recente, di squadre attive, senza una PR seguita: i compiti dei nodi senza
 * riga in `team_code_tasks`, e quelli cloud che hanno scritto codice, cioè con la riga dei commit ancora senza PR o segnati
 * a fine compito (`missing-pulls.ts`). Un compito cloud senza commit non ha riga e non è un candidato.
 */
async function candidates(now: Date): Promise<TeamTaskRow[]> {
  const t = teamTasksTable;
  const marked = missingPullIds();
  const rows = await db
    .select({ task: t })
    .from(t)
    .innerJoin(teamInstancesTable, eq(teamInstancesTable.id, t.instanceId))
    .leftJoin(teamCodeTasksTable, and(eq(teamCodeTasksTable.instanceId, t.instanceId), eq(teamCodeTasksTable.planTaskId, t.planTaskId)))
    .where(
      and(
        eq(teamInstancesTable.status, "active"),
        eq(t.status, "done"),
        gte(t.finishedAt, new Date(now.getTime() - PULL_RECOVERY_WINDOW_MS)),
        or(isNull(teamCodeTasksTable.id), isNull(teamCodeTasksTable.prNumber)),
        or(isNotNull(t.nodeId), isNotNull(teamCodeTasksTable.id), ...(marked.length > 0 ? [inArray(t.id, marked)] : [])),
        sql`not exists (select 1 from team_tasks later where later.instance_id = ${t.instanceId} and later.plan_task_id = ${t.planTaskId} and later.id > ${t.id})`,
      ),
    )
    .orderBy(t.id);
  return rows.map((r) => r.task);
}

/** Con il lavoro su branch unico la PR va nel lavoro in cui è nato il compito: altrimenti si aspetta o si lascia stare. */
async function rightWork(task: TeamTaskRow): Promise<boolean> {
  const works = await db.select().from(teamWorksTable).where(eq(teamWorksTable.instanceId, task.instanceId));
  if (works.length === 0) return true;
  return works.some((w) => w.status === "open" && task.finishedAt !== null && w.createdAt <= task.finishedAt);
}

async function alertOnce(task: TeamTaskRow, detail: string): Promise<void> {
  const bulletin = `Compito ${task.planTaskId}: finito, ma non riesco ad aprire la sua PR`;
  const [seen] = await db
    .select({ id: teamEventsTable.id })
    .from(teamEventsTable)
    .where(and(eq(teamEventsTable.taskId, task.id), eq(teamEventsTable.bulletin, bulletin)))
    .limit(1);
  if (seen) return;
  await emitEvent({ instanceId: task.instanceId, type: "bloccato", taskId: task.id, bulletin, detail: `${detail}. Botcave continua a riprovare.` });
}

export async function recoverMissingPulls(now: Date = new Date()): Promise<void> {
  const rows = (await candidates(now)).filter((t) => !settled.has(t.id));
  const ids = new Set(rows.map((t) => t.id));
  // Compiti recuperati, riassegnati o troppo vecchi: non trattengono più il lavoro
  for (const id of new Set([...attempts.keys(), ...missingPullIds()])) {
    if (ids.has(id)) continue;
    attempts.delete(id);
    clearMissingPull(id);
  }
  const due = rows.filter((t) => (attempts.get(t.id)?.next ?? 0) <= now.getTime()).slice(0, BATCH);
  for (const task of due) {
    const age = now.getTime() - (task.finishedAt?.getTime() ?? 0);
    try {
      if (!(await rightWork(task))) continue;
      const result = await adoptPull(task, { outcome: task.outcome ?? "" }, { recovery: true });
      if (result === "adopted") logger.info({ instanceId: task.instanceId, taskId: task.id }, "PR del compito recuperata");
      else if (age < PULL_SETTLE_MS) continue;
      else settled.add(task.id);
      attempts.delete(task.id);
      clearMissingPull(task.id);
    } catch (err) {
      const failures = (attempts.get(task.id)?.failures ?? 0) + 1;
      attempts.set(task.id, { failures, next: now.getTime() + Math.min(RETRY_MS * 2 ** (failures - 1), RETRY_MAX_MS) });
      markMissingPull(task.id, task.instanceId);
      logger.warn({ instanceId: task.instanceId, taskId: task.id, failures, reason: reason(err) }, "PR del compito non ancora recuperata");
      if (age >= PULL_ALERT_MS) await alertOnce(task, reason(err));
    }
  }
}
