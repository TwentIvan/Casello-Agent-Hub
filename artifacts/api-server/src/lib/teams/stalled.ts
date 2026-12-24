import { and, eq, inArray, isNull, lte, or, sql } from "drizzle-orm";
import { db, pendingActionsTable, teamCodeTasksTable, teamInstancesTable, teamTasksTable, teamTurnStepsTable, teamTurnsTable, teamWorksTable } from "@workspace/db";
import { teamPaused } from "./pause";
import { logger } from "../logger";
import { getPlan } from "./plan";
import { errName, resumeQueuedTasks } from "./task-runner";
import { teamCapBlock } from "./team-budget";
import { carriedReasons, pumpTurn, readyTaskIds } from "./turn-runner";
import {
  TURN_RETRY_DELAYS_MS,
  emitOncePerTurn,
  enqueueAfterTurn,
  failedWithoutTokens,
  recentTurns,
  retryFailedTurn,
  turnCalledTools,
  type RetryOutcome,
  type RetryTurnRow,
} from "./turn-retry";

// Controllo periodico delle squadre attive (revisione 2026-12-18, I9): una squadra non deve fermarsi in silenzio.
// Per ogni squadra attiva senza turni in coda o in corso, dall'ultimo turno:
// - fallito senza arrivare al modello → ritento dopo un errore temporaneo (`turn-retry.ts`), altrimenti nulla (il motivo
//   è già nel bollettino);
// - arrivato al modello → controllo «squadra ferma»: PLAN approvato con compiti pronti (o un lavoro aperto senza PR da
//   unire) e nessuno al lavoro da 10 minuti → un turno di sollecito (`nudge`); se dopo il sollecito è ancora ferma, un
//   evento `bloccato` una volta sola e più nessun turno. Costo: un turno del capo per fermo, mai a raffica.
// Tutto si ricava dai dati (turni, compiti, voci in coda, eventi): nessuno stato in memoria. Log: solo id ed esiti.

/** Da quanto deve essere finito l'ultimo turno perché la squadra sia considerata ferma. */
export const STALL_AFTER_MS = 10 * 60_000;
export const TEAM_WATCH_INTERVAL_MS = 60_000;
/** Primo giro dopo l'avvio: i turni `restart` e quelli rimasti in coda devono poter partire prima. */
export const TEAM_WATCH_FIRST_DELAY_MS = 2 * 60_000;
export const TEAM_WATCH_BATCH = 20;

export const STALLED_PREFIX = "Squadra ferma";
const STALLED_ADVICE = "Scrivi al capo o controlla il piano.";

/** Che cosa aspetta di essere fatto in una squadra ferma: compiti pronti del PLAN, o un lavoro aperto senza PR da unire. */
export type StallCause = { ready: number; openWork: number | null };

/** Bollettino della squadra rimasta ferma dopo il sollecito. */
export function stalledBulletin(cause: StallCause): string {
  if (cause.ready > 0) {
    const tasks = cause.ready === 1 ? "1 compito pronto" : `${cause.ready} compiti pronti`;
    return `${STALLED_PREFIX}: ${tasks} e nessuno al lavoro. ${STALLED_ADVICE}`;
  }
  return `${STALLED_PREFIX}: il lavoro ${cause.openWork ?? "?"} è aperto senza PR da unire e nessuno sta lavorando. ${STALLED_ADVICE}`;
}

export type TeamCheckOutcome = RetryOutcome | "nudge" | "stalled_event";

async function hasOpenTurn(instanceId: number): Promise<boolean> {
  const [open] = await db
    .select({ id: teamTurnsTable.id })
    .from(teamTurnsTable)
    .where(and(eq(teamTurnsTable.instanceId, instanceId), inArray(teamTurnsTable.status, ["queued", "running"])))
    .limit(1);
  return open !== undefined;
}

/** Numero del lavoro `open` della squadra senza PR aperte (c'è da assegnare la revisione o da chiuderlo); null se non c'è. */
async function idleOpenWork(instanceId: number): Promise<number | null> {
  const [work] = await db
    .select({ id: teamWorksTable.id, number: teamWorksTable.number })
    .from(teamWorksTable)
    .where(and(eq(teamWorksTable.instanceId, instanceId), eq(teamWorksTable.status, "open")))
    .limit(1);
  if (!work) return null;
  const [pull] = await db
    .select({ id: teamCodeTasksTable.id })
    .from(teamCodeTasksTable)
    .where(and(eq(teamCodeTasksTable.workId, work.id), eq(teamCodeTasksTable.prState, "open")))
    .limit(1);
  return pull ? null : work.number;
}

/**
 * Vero se una PR aperta della squadra è ancora seguita dalla sorveglianza: CI non ancora letta o in corso, oppure verde
 * su una PR del lavoro (la unisce Botcave). Arriverà un turno `ci_finished`, `pr_closed` o `merge_failed`: il capo che
 * aspetta a assegnare il compito successivo fa bene. Con la CI rossa o assente il capo è già stato avvisato.
 */
async function pullInProgress(instanceId: number): Promise<boolean> {
  const pulls = await db
    .select({ ciState: teamCodeTasksTable.ciState, workId: teamCodeTasksTable.workId })
    .from(teamCodeTasksTable)
    .where(and(eq(teamCodeTasksTable.instanceId, instanceId), eq(teamCodeTasksTable.prState, "open")));
  return pulls.some((p) => p.ciState === null || p.ciState === "pending" || (p.ciState === "success" && p.workId !== null));
}

/**
 * Che cosa è fermo nella squadra, o null se non è ferma: serve un PLAN con una versione approvata, nessun compito in
 * coda, in corso o in attesa del nodo, nessuna voce della squadra in «Da confermare» (in attesa o in esecuzione),
 * nessuna PR che la sorveglianza sta ancora seguendo, e almeno un compito pronto o un lavoro aperto senza PR da unire.
 */
async function stallCause(instanceId: number): Promise<StallCause | null> {
  const plan = await getPlan(instanceId);
  if (plan.approvedVersion === null) return null;
  const [task] = await db
    .select({ id: teamTasksTable.id })
    .from(teamTasksTable)
    .where(and(eq(teamTasksTable.instanceId, instanceId), inArray(teamTasksTable.status, ["queued", "running", "waiting_node"])))
    .limit(1);
  if (task) return null;
  const [item] = await db
    .select({ id: pendingActionsTable.id })
    .from(pendingActionsTable)
    .where(and(eq(pendingActionsTable.teamInstanceId, instanceId), inArray(pendingActionsTable.status, ["pending", "executing"])))
    .limit(1);
  if (item) return null;
  if (await pullInProgress(instanceId)) return null;
  const ready = readyTaskIds(plan).length;
  const openWork = await idleOpenWork(instanceId);
  return ready > 0 || openWork !== null ? { ready, openWork } : null;
}

/** Vero se nel turno il capo ha avvisato l'utente con `segnala`: la squadra aspetta lui, non è ferma in silenzio. */
async function turnSignalled(turnId: number): Promise<boolean> {
  const [step] = await db
    .select({ id: teamTurnStepsTable.id })
    .from(teamTurnStepsTable)
    .where(and(eq(teamTurnStepsTable.turnId, turnId), eq(teamTurnStepsTable.type, "tool"), eq(teamTurnStepsTable.toolName, "segnala"), eq(teamTurnStepsTable.ok, true)))
    .limit(1);
  return step !== undefined;
}

/**
 * Sollecito o evento per una squadra il cui ultimo turno (`last`) è arrivato al modello ed è finito da almeno
 * `STALL_AFTER_MS`. Un solo sollecito per fermo: se l'ultimo turno era già il sollecito (anche riportato da un ritento)
 * e la squadra è ancora ferma, niente altro turno ma un evento `bloccato`, una volta sola per quel turno.
 */
async function checkStalled(instanceId: number, last: RetryTurnRow, now: Date): Promise<TeamCheckOutcome> {
  if (last.finishedAt === null || now.getTime() - last.finishedAt.getTime() < STALL_AFTER_MS) return null;
  const cause = await stallCause(instanceId);
  if (!cause) return null;
  if (await turnSignalled(last.id)) return null;
  // Tetto della squadra (o del suo ciclo) raggiunto: il turno fallirebbe, e il bollettino lo dice già
  if ((await teamCapBlock(instanceId)) !== null) return null;
  const delivered = [...(await carriedReasons({ id: last.id, instanceId, reasons: last.reasons })), ...last.reasons];
  if (!delivered.some((r) => r.type === "nudge")) {
    const queued = await enqueueAfterTurn(instanceId, last.id, { type: "nudge" });
    if (queued) logger.info({ instanceId, ready: cause.ready, openWork: cause.openWork !== null }, "Squadra ferma: sollecito al capo");
    return queued ? "nudge" : null;
  }
  const emitted = await emitOncePerTurn(instanceId, last.id, STALLED_PREFIX, stalledBulletin(cause));
  if (emitted) logger.info({ instanceId, ready: cause.ready, openWork: cause.openWork !== null }, "Squadra ancora ferma dopo il sollecito");
  return emitted ? "stalled_event" : null;
}

/**
 * Controllo di una squadra: ritento di un turno fallito per un errore temporaneo, sollecito a una squadra ferma o
 * evento per l'utente; null se non c'è nulla da fare. `now` si può passare nei test: le attese si contano dalla fine
 * dell'ultimo turno.
 */
export async function checkTeam(instanceId: number, now: Date = new Date()): Promise<TeamCheckOutcome> {
  const [instance] = await db.select({ status: teamInstancesTable.status }).from(teamInstancesTable).where(eq(teamInstancesTable.id, instanceId)).limit(1);
  if (!instance || instance.status !== "active") return null;
  if (await hasOpenTurn(instanceId)) return null;
  const turns = await recentTurns(instanceId);
  const last = turns[0];
  if (!last) return null;
  // Squadra di un ciclo di evoluzione fermato: i turni resterebbero in coda fino a «Riprendi»
  if (await teamPaused(instanceId)) return null;
  // Fallito senza token: il capo non è partito, a meno che Claude Code sul nodo abbia già chiamato strumenti
  if (failedWithoutTokens(last) && !(await turnCalledTools(last.id))) return retryFailedTurn(instanceId, turns, now);
  return checkStalled(instanceId, last, now);
}

/**
 * Un giro: fino a `TEAM_WATCH_BATCH` squadre attive senza turni in coda o in corso, il cui ultimo turno è finito da
 * almeno la prima attesa del ritento; prima quelle con il turno più recente (le altre sono già state sollecitate o
 * avvisate nei giri precedenti). Un errore su una squadra (solo il nome nel log) non ferma le altre.
 */
export async function watchTeamsOnce(now: Date = new Date()): Promise<{ instanceId: number; outcome: Exclude<TeamCheckOutcome, null> }[]> {
  const cutoff = new Date(now.getTime() - TURN_RETRY_DELAYS_MS[0]);
  // Trasversale alle organizzazioni (giro dello scheduler): ogni squadra si controlla da sola e il turno di sollecito gira
  // con la guida e l'organizzazione della sua riga
  const candidates = await db
    .select({ id: teamInstancesTable.id })
    .from(teamInstancesTable)
    .where(
      and(
        eq(teamInstancesTable.status, "active"),
        or(isNull(teamInstancesTable.lastTurnAt), lte(teamInstancesTable.lastTurnAt, cutoff)),
        sql`not exists (select 1 from team_turns t where t.instance_id = ${teamInstancesTable.id} and t.status in ('queued', 'running'))`,
      ),
    )
    .orderBy(sql`${teamInstancesTable.lastTurnAt} desc nulls last`, teamInstancesTable.id)
    .limit(TEAM_WATCH_BATCH);
  const results: { instanceId: number; outcome: Exclude<TeamCheckOutcome, null> }[] = [];
  for (const { id } of candidates) {
    try {
      const outcome = await checkTeam(id, now);
      if (outcome !== null) results.push({ instanceId: id, outcome });
    } catch (err) {
      logger.error({ instanceId: id, errName: errName(err) }, "Controllo della squadra non riuscito");
    }
  }
  return results;
}

/** Quante squadre con un turno in coda e nessuno in corso si riprendono al più per giro. */
export const DEFERRED_TURNS_BATCH = 50;

/**
 * Riprende i turni rimasti in coda senza un turno in corso, dai più vecchi: soprattutto quelli rimandati dal tetto orario dei
 * turni automatici (`turn-throttle.ts`), che nessun altro evento farebbe ripartire (il controllo «squadra ferma» salta le
 * squadre con un turno in coda). `pumpTurn` ricontrolla tutto (squadra attiva, ciclo in pausa, tetto orario), quindi un
 * turno ancora oltre il tetto resta in coda fino al giro dopo. Risponde quanti turni ha avviato.
 */
export async function resumeDeferredTurns(): Promise<number> {
  const rows = await db
    .select({ instanceId: teamTurnsTable.instanceId })
    .from(teamTurnsTable)
    .innerJoin(teamInstancesTable, eq(teamTurnsTable.instanceId, teamInstancesTable.id))
    .where(
      and(
        eq(teamTurnsTable.status, "queued"),
        eq(teamInstancesTable.status, "active"),
        sql`not exists (select 1 from team_turns r where r.instance_id = ${teamTurnsTable.instanceId} and r.status = 'running')`,
      ),
    )
    .orderBy(teamTurnsTable.createdAt, teamTurnsTable.id)
    .limit(DEFERRED_TURNS_BATCH);
  let started = 0;
  for (const { instanceId } of rows) {
    try {
      if (await pumpTurn(instanceId)) started++;
    } catch (err) {
      logger.error({ instanceId, errName: errName(err) }, "Ripresa del turno in coda non riuscita");
    }
  }
  return started;
}

/** Avvia il controllo periodico (primo giro dopo 2 minuti, poi ogni minuto, un giro alla volta); restituisce la funzione che lo ferma. */
export function startTeamStallWatcher(): () => void {
  let running = false;
  const tick = (): void => {
    if (running) return;
    running = true;
    // Prima i turni rimasti in coda (tetto orario dei turni automatici, processo spento durante un deploy), poi i compiti
    // cloud rimasti in coda (lasciati dal processo spento: nessun altro evento li farebbe partire), poi ritenti e solleciti
    resumeDeferredTurns()
      .catch((err: unknown) => logger.error({ errName: errName(err) }, "Ripresa dei turni in coda non riuscita"))
      .then(() => resumeQueuedTasks())
      .catch((err: unknown) => logger.error({ errName: errName(err) }, "Ripresa dei compiti in coda non riuscita"))
      .then(() => watchTeamsOnce())
      .catch((err: unknown) => logger.error({ errName: errName(err) }, "Controllo delle squadre ferme non riuscito"))
      .finally(() => {
        running = false;
      });
  };
  let interval: ReturnType<typeof setInterval> | null = null;
  const first = setTimeout(() => {
    tick();
    interval = setInterval(tick, TEAM_WATCH_INTERVAL_MS);
    interval.unref();
  }, TEAM_WATCH_FIRST_DELAY_MS);
  first.unref();
  return () => {
    clearTimeout(first);
    if (interval) clearInterval(interval);
  };
}
