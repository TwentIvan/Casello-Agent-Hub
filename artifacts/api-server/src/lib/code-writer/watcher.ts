import { and, asc, desc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { WORK_MESSAGES, closeWorkIfDone, sweepWorks } from "../teams/works";
import { mergeIntoWork } from "./merge";
import { watchReleasesOnce } from "../teams/release";
import { appsTable, db, teamCodeTasksTable, teamInstancesTable, teamTasksTable, type TeamCodeTaskRow } from "@workspace/db";
import { githubConfig } from "../github/config";
import { logger } from "../logger";
import { closeBugsForMergedPull } from "../bugs/closure";
import { emitEvent } from "../teams/events";
import { getPlan, getPlanForUpdate, patchPlan } from "../teams/plan";
import type { Executor } from "../teams/skills";
import { enqueueTurnReason, notifyTurnQueued } from "../teams/turn-queue";
import { retryableRuns } from "./ci-retry";
import { ciState, ciSummary, pendingSince } from "./ci-state";
import { getPull, readCi, rerunFailedJobs, type CiSnapshot, type RepoRef } from "./github-git";
import { GithubError } from "../github/app";
import { CodeWriteError } from "./messages";
import { recoverMissingPulls } from "./pull-recovery";
import { codeErrorMessage } from "./session";

/**
 * Sorveglianza della CI delle PR dei compiti con codice (spec §6): un giro ogni minuto, un'unica volta per esito
 * (`ci_notified_sha` = sha già notificato). Lo stato sta tutto nel DB: nessun recupero all'avvio.
 */

export const CODE_WATCH_INTERVAL_MS = 60_000;
export const CODE_WATCH_BATCH = 20;
/** CI ancora in corso dopo tanto tempo dall'ultimo commit o rilancio: avviso una volta sola. */
export const CI_PENDING_ALERT_MS = 2 * 3_600_000;

/** Dopo un rilancio GitHub può riportare ancora per poco l'esito vecchio: fino ad allora la CI vale «in corso». */
export const CI_RETRY_GRACE_MS = 2 * 60_000;
/** Controllo di una PR che fallisce di fila da tanto: evento nel bollettino, una volta sola. */
export const WATCH_ALERT_MS = 5 * 60_000;

export const WATCH_MESSAGES = {
  mergedOutcome: (pr: number) => `PR #${pr} unita`,
  watchFailed: (planTaskId: string, pr: number) => `Compito ${planTaskId}: non riesco a controllare la PR #${pr} su GitHub`,
  internal: "errore interno nel controllo della PR",
} as const;

/**
 * Rifiuti del merge sul lavoro già riferiti al capo (riga → testa e messaggio): uno per testa e per motivo. In memoria: dopo
 * un riavvio fa fede l'esito già scritto nel PLAN.
 */
const reportedRefusals = new Map<number, string>();

export function resetWatcherForTests(): void {
  reportedRefusals.clear();
}

const errName = (err: unknown) => (err instanceof Error ? err.name : typeof err);

/** Ultima esecuzione del compito del PLAN (per collegare l'evento), se si trova. */
async function latestTaskId(instanceId: number, planTaskId: string): Promise<number | undefined> {
  const [row] = await db
    .select({ id: teamTasksTable.id })
    .from(teamTasksTable)
    .where(and(eq(teamTasksTable.instanceId, instanceId), eq(teamTasksTable.planTaskId, planTaskId)))
    .orderBy(desc(teamTasksTable.id))
    .limit(1);
  return row?.id;
}

async function hasActiveExecution(instanceId: number, planTaskId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: teamTasksTable.id })
    .from(teamTasksTable)
    .where(
      and(
        eq(teamTasksTable.instanceId, instanceId),
        eq(teamTasksTable.planTaskId, planTaskId),
        inArray(teamTasksTable.status, ["queued", "running", "waiting_node"]),
      ),
    )
    .limit(1);
  return row !== undefined;
}

/**
 * CI rossa per la rete o il runner: si rilanciano i job falliti, una volta per testa. La prenotazione (`ci_retried_sha`) precede la
 * chiamata: se il rilancio non riesce, al giro dopo la CI si riferisce come rossa. Restituisce true se il giro finisce qui.
 */
async function retryCi(code: TeamCodeTaskRow, r: RepoRef, s: CiSnapshot, headSha: string, taskId: number | undefined, now: Date): Promise<boolean> {
  const t = teamCodeTasksTable;
  let runs: number[] | null;
  try {
    runs = await retryableRuns(r, s);
  } catch (err) {
    // Motivo del fallimento non leggibile: vale come una CI rossa qualsiasi
    logger.warn({ codeTaskId: code.id, errName: errName(err) }, "Motivo della CI rossa non leggibile");
    return false;
  }
  if (!runs) return false;
  const [won] = await db
    .update(t)
    .set({ headSha, ciRetriedSha: headSha, ciRetriedAt: now, ciState: "pending", ciSummary: null, ciPendingNotified: false, ciCheckedAt: now, updatedAt: now })
    .where(and(eq(t.id, code.id), eq(t.prState, "open"), sql`${t.ciRetriedSha} is distinct from ${headSha}`, sql`${t.headSha} is not distinct from ${code.headSha}`))
    .returning({ id: t.id });
  if (!won) return true;
  try {
    for (const runId of runs) await rerunFailedJobs(r, runId);
    logger.info({ codeTaskId: code.id, sha: headSha.slice(0, 7), runs: runs.length }, "CI fallita per la rete o il runner: rilanciata");
  } catch (err) {
    logger.warn({ codeTaskId: code.id, errName: errName(err) }, "Rilancio della CI non riuscito");
    await db.update(t).set({ ciRetriedAt: null }).where(and(eq(t.id, code.id), eq(t.ciRetriedSha, headSha)));
    if (err instanceof CodeWriteError && (err.status === 403 || err.status === 422)) {
      await emitEvent({
        instanceId: code.instanceId,
        type: "bloccato",
        taskId,
        bulletin: `Compito ${code.planTaskId}: CI della PR #${code.prNumber} fallita per la rete, non ho potuto rilanciarla`,
        detail: err.message,
      });
    }
  }
  return true;
}

/**
 * PR unita dopo un blocco messo dalla sorveglianza (CI rossa o assente, merge rifiutato): il compito del PLAN torna `done`.
 * Solo se è ancora `blocked` (il capo non l'ha rimesso `planned`) e la sua ultima esecuzione è `done`: un'esecuzione attiva
 * è sempre l'ultima, e con un'ultima esecuzione `blocked` o `failed` il blocco è del ruolo, non della CI né del merge.
 */
async function planDoneAfterMerge(code: TeamCodeTaskRow, tx: Executor): Promise<void> {
  const plan = await getPlanForUpdate(code.instanceId, tx);
  if (plan.tasks.find((t) => t.id === code.planTaskId)?.status !== "blocked") return;
  const [last] = await tx
    .select({ status: teamTasksTable.status })
    .from(teamTasksTable)
    .where(and(eq(teamTasksTable.instanceId, code.instanceId), eq(teamTasksTable.planTaskId, code.planTaskId)))
    .orderBy(desc(teamTasksTable.id))
    .limit(1);
  if (last?.status !== "done") return;
  await patchPlan(code.instanceId, { tasks: [{ id: code.planTaskId, status: "done", outcome: WATCH_MESSAGES.mergedOutcome(code.prNumber!) }] }, tx);
}

async function watchRow(code: TeamCodeTaskRow, r: RepoRef, now: Date): Promise<void> {
  const t = teamCodeTasksTable;
  const n = code.prNumber!;
  const pull = await getPull(r, n);
  const taskId = await latestTaskId(code.instanceId, code.planTaskId);

  if (pull.state !== "open") {
    const merged = pull.state === "merged";
    // Una sola volta: l'UPDATE condizionato a `open` decide chi emette l'evento; tutto in una transazione
    const won = await db.transaction(async (tx) => {
      const [w] = await tx
        .update(t)
        .set({ prState: pull.state, ciCheckedAt: now, updatedAt: now })
        .where(and(eq(t.id, code.id), eq(t.prState, "open")))
        .returning({ id: t.id });
      if (!w) return false;
      // Il blocco della CI o del merge non vale più: il codice del compito è unito. Prima dell'evento e del turno, come le
      // altre transazioni: il PLAN si blocca sempre prima di accodare il turno del capo
      if (merged) await planDoneAfterMerge(code, tx);
      await emitEvent(
        merged
          ? { instanceId: code.instanceId, type: "compito_finito", taskId, bulletin: `Compito ${code.planTaskId}: PR #${n} unita` }
          : { instanceId: code.instanceId, type: "bloccato", taskId, bulletin: `Compito ${code.planTaskId}: PR #${n} chiusa senza merge` },
        tx,
      );
      await enqueueTurnReason(code.instanceId, { type: "pr_closed", taskCodeId: code.id, merged }, tx);
      // Squadra per i bug: le segnalazioni del compito diventano «corrette» (una volta sola, nella transazione vinta)
      if (merged) await closeBugsForMergedPull(tx, { instanceId: code.instanceId, planTaskId: code.planTaskId, prUrl: code.prUrl });
      return true;
    });
    reportedRefusals.delete(code.id);
    if (won) notifyTurnQueued(code.instanceId);
    // Lavoro su branch unico: una PR del lavoro chiusa può essere l'ultima (chiusura, versione di prova, voce)
    if (won && code.workId !== null) await closeWorkIfDone(code.instanceId);
    return;
  }

  // Commit nuovo sulla PR: la CI riparte e la notifica si riapre
  let headSha = code.headSha;
  let lastCommitAt = code.lastCommitAt ?? now;
  let pendingNotified = code.ciPendingNotified;
  if (pull.headSha !== code.headSha) {
    headSha = pull.headSha;
    lastCommitAt = now;
    pendingNotified = false;
  }

  const snapshot = await readCi(r, pull.headSha);
  const retried = pull.headSha === code.ciRetriedSha;
  const retriedAt = retried ? code.ciRetriedAt : null;
  const read = ciState(snapshot, now.getTime() - lastCommitAt.getTime());
  const state = read === "failure" && retriedAt && now.getTime() - retriedAt.getTime() < CI_RETRY_GRACE_MS ? "pending" : read;
  const summary = ciSummary(snapshot);
  const finished = state !== "pending";
  // Compito del PLAN ancora in esecuzione: l'esito si notifica al giro dopo la sua fine (il PLAN non va sovrascritto)
  const deferred = finished && pull.headSha !== code.ciNotifiedSha && (await hasActiveExecution(code.instanceId, code.planTaskId));
  const notify = finished && pull.headSha !== code.ciNotifiedSha && !deferred;
  if (notify && state === "failure" && !retried && (await retryCi(code, r, snapshot, pull.headSha, taskId, now))) return;
  const alertPending =
    state === "pending" && !pendingNotified && now.getTime() - pendingSince(snapshot, lastCommitAt, retriedAt).getTime() >= CI_PENDING_ALERT_MS;

  const won = await db.transaction(async (tx) => {
    // Prenotazione condizionata allo stato letto (anche lo sha): due giri o un commit concorrente non la sovrascrivono
    const [w] = await tx
      .update(t)
      .set({
        headSha,
        lastCommitAt,
        ciState: state,
        ciSummary: finished && state !== "none" ? summary : null,
        ciCheckedAt: now,
        updatedAt: now,
        ciPendingNotified: alertPending ? true : pendingNotified,
        // CI rosse di fila: +1 a ogni rossa notificata, azzerate da un esito verde o senza CI (freno di `assegna_compito`)
        ...(notify ? { ciNotifiedSha: pull.headSha, ciFailures: state === "failure" ? sql`${t.ciFailures} + 1` : 0 } : {}),
      })
      .where(
        and(
          eq(t.id, code.id),
          eq(t.prState, "open"),
          code.headSha === null ? sql`${t.headSha} is null` : eq(t.headSha, code.headSha),
          code.ciNotifiedSha === null ? sql`${t.ciNotifiedSha} is null` : eq(t.ciNotifiedSha, code.ciNotifiedSha),
          eq(t.ciPendingNotified, code.ciPendingNotified),
        ),
      )
      .returning({ id: t.id });
    if (!w) return false;
    if (notify) {
      if (state === "success") {
        await emitEvent({ instanceId: code.instanceId, type: "compito_finito", taskId, bulletin: `Compito ${code.planTaskId}: CI verde, PR #${n} pronta per la revisione` }, tx);
      } else if (state === "none" && code.workId !== null) {
        // Lavoro su branch unico: senza CI non si unisce nulla (CI obbligatoria)
        await emitEvent({ instanceId: code.instanceId, type: "bloccato", taskId, bulletin: `Compito ${code.planTaskId}: nessuna CI sulla PR #${n}`, detail: WORK_MESSAGES.noCi }, tx);
        await patchPlan(code.instanceId, { tasks: [{ id: code.planTaskId, status: "blocked", outcome: WORK_MESSAGES.noCi }] }, tx);
      } else if (state === "none") {
        await emitEvent({ instanceId: code.instanceId, type: "compito_finito", taskId, bulletin: `Compito ${code.planTaskId}: nessuna CI configurata, PR #${n} pronta per la revisione` }, tx);
      } else {
        await emitEvent({ instanceId: code.instanceId, type: "bloccato", taskId, bulletin: `Compito ${code.planTaskId}: CI non superata sulla PR #${n}`, detail: summary }, tx);
        await patchPlan(code.instanceId, { tasks: [{ id: code.planTaskId, status: "blocked", outcome: summary }] }, tx);
      }
      await enqueueTurnReason(code.instanceId, { type: "ci_finished", taskCodeId: code.id, outcome: state as "success" | "failure" | "none" }, tx);
    } else if (alertPending) {
      await emitEvent({ instanceId: code.instanceId, type: "bloccato", taskId, bulletin: `CI della PR #${n} non conclusa da 2 ore` }, tx);
    }
    return true;
  });
  if (won && notify) notifyTurnQueued(code.instanceId);
  // Lavoro su branch unico: con la CI verde Botcave unisce la PR sul branch del lavoro (il pr_closed arriva al giro dopo)
  // Merge già tentato su questa testa senza riuscire (rifiuto, errore temporaneo di GitHub, lavoro non aperto): si ritenta a ogni
  // giro. Non con un'esecuzione del compito attiva (il capo l'ha riassegnato dopo un rifiuto): sta per committare sullo stesso
  // branch, e il merge aspetta la sua fine e la CI della testa nuova
  const retry =
    !notify && state === "success" && code.workId !== null && pull.headSha === code.ciNotifiedSha && !(await hasActiveExecution(code.instanceId, code.planTaskId));
  if (won && state === "success" && code.workId !== null && (notify || retry)) await mergeWorkPull({ ...code, headSha }, taskId, notify);
}

/** Il rifiuto è già stato riferito: in questo processo (stessa testa e stesso motivo) oppure, dopo un riavvio, è l'esito nel PLAN. */
async function refusalReported(code: TeamCodeTaskRow, key: string, refused: string): Promise<boolean> {
  if (reportedRefusals.get(code.id) === key) return true;
  const task = (await getPlan(code.instanceId)).tasks.find((t) => t.id === code.planTaskId);
  return task?.status === "blocked" && task.outcome === refused.slice(0, 300);
}

/**
 * Merge automatico sul branch del lavoro; un rifiuto blocca il compito con il messaggio fisso e lo dice al capo, una volta per
 * testa e per motivo: al primo tentativo sempre, ai tentativi dopo solo se non è già stato riferito (il primo può essere
 * andato a vuoto per un errore temporaneo di GitHub, che non è un rifiuto).
 */
async function mergeWorkPull(code: TeamCodeTaskRow, taskId: number | undefined, firstTry: boolean): Promise<void> {
  const result = await mergeIntoWork(code);
  if (result === "merged" || result === "skipped") return;
  const key = `${code.headSha ?? ""}\n${result.refused}`;
  const reported = !firstTry && (await refusalReported(code, key, result.refused));
  reportedRefusals.set(code.id, key);
  if (reported) return;
  await db.transaction(async (tx) => {
    await emitEvent({ instanceId: code.instanceId, type: "bloccato", taskId, bulletin: `Compito ${code.planTaskId}: PR #${code.prNumber} non unita nel lavoro`, detail: result.refused }, tx);
    await patchPlan(code.instanceId, { tasks: [{ id: code.planTaskId, status: "blocked", outcome: result.refused }] }, tx);
    await enqueueTurnReason(code.instanceId, { type: "merge_failed", taskCodeId: code.id, message: result.refused }, tx);
  });
  notifyTurnQueued(code.instanceId);
}

/**
 * Controllo della PR non riuscito: la riga va a fondo coda (un errore persistente non blocca le altre) e si segna da quando
 * fallisce. Dopo `WATCH_ALERT_MS` di errori di fila (permesso non accettato, App disinstallata, GitHub giù) un evento
 * `bloccato` nel bollettino, una volta sola, con il messaggio fisso dell'errore: mai il testo di GitHub.
 */
async function watchFailed(code: TeamCodeTaskRow, err: unknown, now: Date): Promise<void> {
  const t = teamCodeTasksTable;
  const since = code.watchFailedSince ?? now;
  await db.update(t).set({ ciCheckedAt: now, watchFailedSince: since }).where(eq(t.id, code.id));
  if (code.watchErrorNotified || now.getTime() - since.getTime() < WATCH_ALERT_MS) return;
  const detail = (err instanceof CodeWriteError || err instanceof GithubError ? codeErrorMessage(err) : null) ?? WATCH_MESSAGES.internal;
  const taskId = await latestTaskId(code.instanceId, code.planTaskId);
  await db.transaction(async (tx) => {
    const [won] = await tx
      .update(t)
      .set({ watchErrorNotified: true })
      .where(and(eq(t.id, code.id), eq(t.watchErrorNotified, false)))
      .returning({ id: t.id });
    if (!won) return;
    await emitEvent({ instanceId: code.instanceId, type: "bloccato", taskId, bulletin: WATCH_MESSAGES.watchFailed(code.planTaskId, code.prNumber!), detail }, tx);
  });
}

/** Un giro: fino a 20 PR aperte di squadre attive, le meno recenti per ultimo controllo per prime. */
export async function watchCodeTasksOnce(now: Date = new Date()): Promise<void> {
  const cfg = githubConfig();
  if (!cfg) return;
  // PR mai aperte o adottate dei compiti finiti con codice (dei nodi, o cloud senza `apri_pr`): prima del controllo dei
  // lavori, che altrimenti si chiuderebbero senza
  await recoverMissingPulls(now).catch((err: unknown) => logger.error({ errName: errName(err) }, "Recupero delle PR non riuscito"));
  const t = teamCodeTasksTable;
  const rows = await db
    .select({ code: t, installationId: appsTable.sourceInstallationId })
    .from(t)
    .innerJoin(teamInstancesTable, eq(teamInstancesTable.id, t.instanceId))
    .innerJoin(appsTable, eq(appsTable.id, teamInstancesTable.refAppId))
    .where(and(eq(t.prState, "open"), isNotNull(t.prNumber), isNotNull(appsTable.sourceInstallationId), eq(teamInstancesTable.status, "active")))
    .orderBy(sql`${t.ciCheckedAt} asc nulls first`, asc(t.id))
    .limit(CODE_WATCH_BATCH);
  let skipped = 0;
  for (const { code, installationId } of rows) {
    if (installationId === null || code.prNumber === null) {
      skipped += 1;
      continue;
    }
    try {
      await watchRow(code, { cfg, installationId, repo: code.repo }, now);
      // Controllo riuscito: il conto degli errori di fila riparte da zero
      if (code.watchFailedSince !== null || code.watchErrorNotified) {
        await db
          .update(t)
          .set({ watchFailedSince: null, watchErrorNotified: false })
          .where(eq(t.id, code.id))
          .catch((e: unknown) => logger.error({ codeTaskId: code.id, errName: errName(e) }, "Conto degli errori del controllo della PR non azzerato"));
      }
    } catch (err) {
      logger.warn({ codeTaskId: code.id, instanceId: code.instanceId, errName: errName(err) }, "Controllo della PR non riuscito");
      await watchFailed(code, err, now).catch((e: unknown) => logger.error({ codeTaskId: code.id, errName: errName(e) }, "Errore del controllo della PR non registrato"));
    }
  }
  if (skipped > 0) logger.info({ count: skipped }, "PR dei compiti senza installazione GitHub: saltate");
  // Lavori su branch unico: chiusura quando non resta nulla da fare, voce «Porta in produzione» non ancora accodata
  await sweepWorks();
  // «Porta in produzione» approvate: CI della PR di rilascio, poi merge o esito negativo
  await watchReleasesOnce(now);
}

/** Avvia la sorveglianza ogni minuto, un giro alla volta; restituisce la funzione che la ferma. */
export function startCodeWatcher(): () => void {
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    watchCodeTasksOnce()
      .catch((err: unknown) => logger.error({ errName: errName(err) }, "Sorveglianza della CI non riuscita"))
      .finally(() => {
        running = false;
      });
  }, CODE_WATCH_INTERVAL_MS);
  timer.unref();
  return () => clearInterval(timer);
}
