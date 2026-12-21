// Lavoro interrotto (revisione del 18 dicembre 2026, B1). Run, turni del capo, compiti cloud delle squadre, analisi cloud,
// voci di «Da confermare» in esecuzione e nuove app da zero girano nel processo dell'API. Durante un deploy su Coolify il
// container nuovo parte mentre il vecchio è ancora acceso e nginx manda richieste a entrambi: una pulizia fatta una volta
// sola all'avvio del nuovo, senza filtri, chiudeva il lavoro che il vecchio stava ancora eseguendo (doppia esecuzione) e non
// vedeva quello che il vecchio avviava dopo, rimasto poi `running` per sempre (lavoro orfano: squadra senza turni, posti della
// flotta occupati, App bloccata). Ora la stessa pulizia gira all'avvio e ogni minuto, e chiude solo:
// - le righe più vecchie della soglia del loro lavoro, misurata dall'inizio dell'esecuzione e scelta ben oltre il tempo
//   massimo reale (vedi le costanti), così il lavoro ancora vivo nell'altro container non si tocca;
// - mai il lavoro che gira in questo processo (registri in memoria: `liveRunIds`, `liveWorkIds`, `liveAnalysisIds`,
//   `liveBootstrapIds`).
// Ogni chiusura è un UPDATE condizionato a stato ed età, con gli effetti di sempre (eventi `interrotto`, PLAN, turno `restart`,
// istruzioni delle run scartate, passi delle proposte) una volta sola. Prezzo accettato: dopo un crash con un solo container le
// righe restano `running` fino alla soglia (al più 45 minuti) prima di essere chiuse.
// Fuori da qui: turni delle chat (`lib/stale-turns.ts`), sintesi dell'architettura (`failInterruptedArchitecture`), turni del
// nodo (lease e scadenze in `lib/node-turns/sweeper.ts`), compiti dei nodi (lease), giri del ciclo di evoluzione (seguono la
// loro analisi), aggiornamenti del catalogo (`failStaleCatalogRuns`).

import { logger } from "./logger";
import { liveWorkIds, type StaleWorkFilter } from "./live-work";
import { failInterruptedRuns, liveRunIds, type InterruptedRunsFilter } from "./run-executor";
import { scheduleRuns } from "./run-queue";
import { heldUserTokenRunIds } from "./user-tokens";
import { failInterruptedTeamWork, type InterruptedTeamWorkFilter } from "./teams/task-runner";
import { failInterruptedAnalyses } from "./architect/run-analysis";
import { liveAnalysisIds } from "./architect/abort";
import { failInterruptedActions } from "./actions/decide";
import { failInterruptedBootstraps, liveBootstrapIds } from "./app-bootstrap/service";

const MINUTE = 60_000;

/**
 * Run `running` o `awaiting_client`, da `started_at`. Più lunga: Responsabile delegato a Claude Code sul nodo, fino a 10 minuti
 * in coda a un nodo occupato (`TURN_BUSY_QUEUE_TIMEOUT_MS`) + 600 s di turno (`PRODUCT_LEAD_NODE_TIMEOUT_MS`) + 60 s di margine,
 * poi il ripiego cloud (180 s di tempo attivo, `PRODUCT_LEAD_LIMITS`): circa 25 minuti. In cloud le attese del client per i tool
 * `ui` (120 s ciascuna, `CLIENT_ACTION_TIMEOUT_MS`) non contano nel tempo attivo: 40 minuti ne lasciano più di 15.
 */
export const RUN_STALE_MS = 40 * MINUTE;
/**
 * Run `pending` con il token utente, da `created_at`: il token vive solo nella memoria del processo che le ha create, e il
 * container vecchio resta acceso solo per pochi minuti dopo l'avvio del nuovo. Una run così che nessun processo vivo può
 * eseguire fallisce «token utente perso al riavvio» (lo scheduler avvia solo quelle con il token in memoria).
 */
export const QUEUED_WITH_TOKEN_STALE_MS = 10 * MINUTE;
/**
 * Turni del capo `running`, da `started_at`. Come le run delegate al nodo: 10 minuti in coda + 600 s (`LEAD_NODE_TIMEOUT_MS`)
 * + 60 s, poi il ripiego cloud con 240 s di tempo attivo (`LEAD_LIMITS`): circa 25 minuti.
 */
export const TEAM_TURN_STALE_MS = 40 * MINUTE;
/**
 * Compiti cloud `running`, da `started_at`. Più lungo: compito con codice, 600 s di tempo attivo (`CODE_TASK_LIMITS`) più le
 * attese che non contano (fino a 3 consultazioni dei colleghi da 60 s, con 30 s di attesa per un collega occupato), il download
 * del codice all'apertura e la PR in bozza alla fine: circa 16 minuti.
 */
export const TEAM_TASK_STALE_MS = 30 * MINUTE;
/**
 * Analisi cloud `queued` o `running`, da `created_at` (partono subito dopo la creazione). Tetto di 30 minuti dall'avvio
 * (`ANALYSIS_MAX_MS`, nessuna chiamata al modello lo supera) più lettura del codice e scritture finali.
 */
export const ANALYSIS_STALE_MS = 45 * MINUTE;
/**
 * Voci `executing` di «Da confermare», da `decided_at`. Più lunga: proposta multipla con 20 passi da al più 15 s ciascuno
 * (5 minuti); merge e segnalazioni approvate fanno una manciata di chiamate a GitHub con il loro timeout. `release` e
 * `app_bootstrap` non passano di qui.
 */
export const ACTION_STALE_MS = 15 * MINUTE;
/** Nuove app da zero `running`, da `updated_at` (scritto a ogni passo): un passo dura al più pochi minuti di chiamate a GitHub. */
export const BOOTSTRAP_STALE_MS = 30 * MINUTE;

const SWEEP_EVERY_MS = MINUTE;
/** Primo giro: dopo le pulizie dell'avvio e la ripartenza delle code. */
const FIRST_SWEEP_MS = 2 * MINUTE;

export interface InterruptedWorkFilters {
  runs: InterruptedRunsFilter;
  teamWork: InterruptedTeamWorkFilter;
  analyses: StaleWorkFilter;
  actions: StaleWorkFilter;
  bootstraps: StaleWorkFilter;
}

/** Soglie a `now` e lavoro in esecuzione in questo processo, letti adesso. */
export function interruptedWorkFilters(now: number = Date.now()): InterruptedWorkFilters {
  const older = (ms: number) => new Date(now - ms);
  return {
    runs: {
      started: { olderThan: older(RUN_STALE_MS), exclude: liveRunIds() },
      queuedWithToken: { olderThan: older(QUEUED_WITH_TOKEN_STALE_MS), exclude: heldUserTokenRunIds() },
    },
    teamWork: {
      turns: { olderThan: older(TEAM_TURN_STALE_MS), exclude: liveWorkIds("teamTurn") },
      tasks: { olderThan: older(TEAM_TASK_STALE_MS), exclude: liveWorkIds("teamTask") },
    },
    analyses: { olderThan: older(ANALYSIS_STALE_MS), exclude: liveAnalysisIds() },
    actions: { olderThan: older(ACTION_STALE_MS), exclude: liveWorkIds("action") },
    bootstraps: { olderThan: older(BOOTSTRAP_STALE_MS), exclude: liveBootstrapIds() },
  };
}

export interface InterruptedWorkCounts {
  runs: number;
  runsUserTokenLost: number;
  teamTasks: number;
  teamTurns: number;
  analyses: number;
  bootstraps: number;
  actions: number;
}

const errName = (err: unknown) => (err instanceof Error ? err.name : "unknown");

/**
 * Un giro: chiude il lavoro interrotto oltre le soglie, mai quello di questo processo. Non lancia mai: ogni parte per conto
 * suo, un errore finisce nel log con il solo nome. Le nuove app da zero prima delle azioni (la loro voce la chiude la richiesta).
 */
export async function sweepInterruptedWork(now: number = Date.now()): Promise<InterruptedWorkCounts> {
  const filters = interruptedWorkFilters(now);
  const counts: InterruptedWorkCounts = { runs: 0, runsUserTokenLost: 0, teamTasks: 0, teamTurns: 0, analyses: 0, bootstraps: 0, actions: 0 };
  const part = async (label: string, fn: () => Promise<void>) => {
    try {
      await fn();
    } catch (err) {
      logger.error({ part: label, errName: errName(err) }, "Chiusura del lavoro interrotto non riuscita");
    }
  };
  await part("runs", async () => {
    const r = await failInterruptedRuns(filters.runs);
    counts.runs = r.failed;
    counts.runsUserTokenLost = r.userTokenLost;
    // Posti della flotta liberati: la coda riparte
    if (r.failed + r.userTokenLost + r.cancelled > 0) void scheduleRuns();
  });
  await part("teamWork", async () => {
    const r = await failInterruptedTeamWork(filters.teamWork);
    counts.teamTasks = r.tasks;
    counts.teamTurns = r.turns;
  });
  await part("analyses", async () => {
    counts.analyses = await failInterruptedAnalyses(filters.analyses);
  });
  await part("bootstraps", async () => {
    counts.bootstraps = await failInterruptedBootstraps(filters.bootstraps);
  });
  await part("actions", async () => {
    counts.actions = await failInterruptedActions(filters.actions);
  });
  if (Object.values(counts).some((n) => n > 0)) logger.warn(counts, "Lavoro interrotto chiuso (processo fermato durante un deploy o un riavvio)");
  return counts;
}

/** Giro periodico: il primo dopo 2 minuti, poi ogni minuto, mai due giri sovrapposti. Restituisce la funzione che lo ferma. */
export function startInterruptedWorkSweeper(): () => void {
  let running = false;
  const tick = () => {
    if (running) return;
    running = true;
    void sweepInterruptedWork().finally(() => {
      running = false;
    });
  };
  let interval: NodeJS.Timeout | null = null;
  const first = setTimeout(() => {
    tick();
    interval = setInterval(tick, SWEEP_EVERY_MS);
    interval.unref();
  }, FIRST_SWEEP_MS);
  first.unref();
  return () => {
    clearTimeout(first);
    if (interval) clearInterval(interval);
  };
}
