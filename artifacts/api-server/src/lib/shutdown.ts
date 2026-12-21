// Spegnimento ordinato del processo (revisione B1, punto 2). Durante un deploy su Coolify il container nuovo parte e poi il
// vecchio riceve SIGTERM: senza un gestore Node (PID 1 nel container) lo ignora e Docker lo uccide allo scadere del tempo di
// grazia, lasciando `running` tutto il lavoro che stava eseguendo, fino alla soglia della pulizia periodica (fino a 45 minuti):
// posti della flotta occupati, squadra senza turni, App bloccata. Allo spegnimento questo processo:
// 1. smette di prendere lavoro: stato «in spegnimento» (`shutdown-state.ts`, letto da turni del capo, compiti cloud e messaggi in
//    coda delle chat) e giri periodici fermati (coda delle run compresa). Le richieste HTTP già arrivate possono ancora accodare
//    righe: le prende il container nuovo;
// 2. chiude con un esito il lavoro che esegue lui, con le stesse `failInterrupted*` della pulizia periodica limitate ai suoi id
//    (`only`): stessi messaggi «interrotto dal riavvio» e stessi effetti (eventi `interrotto`, PLAN, turno `restart` accodato,
//    istruzioni delle run scartate, conversazione libera), una volta sola; poi annulla i turni delegati al nodo di questo
//    processo (`cancelOwnedNodeTurns`: Claude Code sul Mac si ferma al ping successivo) e infine interrompe i cicli, le cui
//    scritture finali sono condizionate allo stato e quindi non cambiano più nulla;
// 3. aspetta le voci di «Da confermare» e le nuove app da zero in esecuzione (effetti su servizi esterni: non si spezzano a
//    metà), poi una seconda passata chiude quanto è nato nel frattempo e le nuove app da zero non finite; le voci non finite le
//    chiude la pulizia periodica come sempre;
// 4. chiude il server ed esce con 0, in tutto entro `SHUTDOWN_TIMEOUT_MS`. Un secondo segnale esce subito.
// Nel log solo i conteggi per tipo, mai contenuti.

import type { Server } from "node:http";
import { logger } from "./logger";
import { markShuttingDown, isShuttingDown } from "./shutdown-state";
import { abortLiveWork, liveWorkIds, type StaleWorkFilter } from "./live-work";
import { abortAllRuns, failInterruptedRuns, liveRunIds } from "./run-executor";
import { heldUserTokenRunIds } from "./user-tokens";
import { failInterruptedTeamWork } from "./teams/task-runner";
import { failInterruptedAnalyses } from "./architect/run-analysis";
import { abortAllAnalyses, liveAnalysisIds } from "./architect/abort";
import { failInterruptedBootstraps, liveBootstrapIds } from "./app-bootstrap/service";
import { abortAllTurns, liveTurns, type ChatTurnKind, type StaleTurnCloser } from "./stale-turns";
import { failInterruptedPlanTurns } from "./plan-chat/run-turn";
import { failInterruptedCharacterTurns } from "./characters/run-turn";
import { failInterruptedTeamChatTurns } from "./team-chat/run-turn";
import { cancelOwnedNodeTurns } from "./node-turns/sweeper";

/** Tempo massimo dello spegnimento: sotto i 10 s che Docker concede di norma prima del SIGKILL. */
export const SHUTDOWN_TIMEOUT_MS = 8_000;
/** Riservato alla seconda passata e all'uscita: l'attesa delle voci in esecuzione finisce prima. */
export const SHUTDOWN_FINAL_PASS_MS = 2_000;
const WAIT_POLL_MS = 100;

export interface ShutdownCounts {
  runs: number;
  runsUserTokenLost: number;
  teamTurns: number;
  teamTasks: number;
  analyses: number;
  chatTurns: number;
  bootstraps: number;
  /** Turni delegati al nodo di questo processo, annullati (Claude Code sul Mac si ferma al ping successivo). */
  nodeTurns: number;
}

export const emptyCounts = (): ShutdownCounts => ({ runs: 0, runsUserTokenLost: 0, teamTurns: 0, teamTasks: 0, analyses: 0, chatTurns: 0, bootstraps: 0, nodeTurns: 0 });

const errName = (err: unknown) => (err instanceof Error ? err.name : "unknown");

// ─── Giri periodici ─────────────────────────────────────────────────────────

const stoppers: Array<() => void> = [];

/**
 * Registra la funzione che ferma un giro periodico (i `start…` la restituiscono). Se lo spegnimento è già iniziato la chiama
 * subito: un giro avviato in ritardo (dopo le pulizie dell'avvio) non riparte.
 */
export function stopOnShutdown(stop: () => void): void {
  if (isShuttingDown()) {
    stopSafely(stop);
    return;
  }
  stoppers.push(stop);
}

function stopSafely(stop: () => void): void {
  try {
    stop();
  } catch (err) {
    logger.error({ errName: errName(err) }, "Arresto di un giro periodico non riuscito");
  }
}

/** Ferma tutti i giri registrati (una volta sola). */
export function stopRegisteredTimers(): void {
  for (const stop of stoppers.splice(0)) stopSafely(stop);
}

// ─── Lavoro in volo ─────────────────────────────────────────────────────────

/** Filtro che prende solo gli id indicati, a qualunque età. */
function onlyIds(ids: number[]): StaleWorkFilter {
  // Un giorno avanti: «iniziato prima» vale per ogni riga, conta solo `only`
  return { olderThan: new Date(Date.now() + 24 * 60 * 60_000), exclude: [], only: ids };
}

const CHAT_CLOSERS: Record<ChatTurnKind, StaleTurnCloser> = {
  plan: failInterruptedPlanTurns,
  character: failInterruptedCharacterTurns,
  team: failInterruptedTeamChatTurns,
};

/**
 * Chiude con un esito il lavoro in esecuzione in questo processo e ne interrompe i cicli: run (e run in coda con il token
 * utente tenuto qui, che nessun altro processo può eseguire), turni del capo, compiti cloud, analisi cloud, turni di chat e,
 * con `bootstraps`, le nuove app da zero. Tre tempi:
 * 1. le righe, con le `failInterrupted*` ristrette agli id di qui: gli effetti sono quelli della pulizia, una volta sola;
 * 2. i turni delegati al nodo di questo processo (`cancelOwnedNodeTurns`), annullati: chi li aspetta ha già la riga chiusa,
 *    riceve «annullato» (mai un motivo di ripiego cloud) e le sue scritture finali, condizionate allo stato, non cambiano
 *    nulla. Prima delle righe, un turno del capo si chiuderebbe da sé come errore, senza evento `interrotto` né turno
 *    `restart`, e una chat scriverebbe «Risposta interrotta.» al posto del messaggio del riavvio;
 * 3. l'interruzione dei cicli, che non scrivono più nulla.
 * Ogni parte per conto suo: un errore finisce nel log con il solo nome.
 */
export async function closeLiveWork(opts: { bootstraps: boolean }): Promise<ShutdownCounts> {
  const counts = emptyCounts();
  const part = async (label: string, fn: () => Promise<void> | void) => {
    try {
      await fn();
    } catch (err) {
      logger.error({ part: label, errName: errName(err) }, "Chiusura del lavoro in volo allo spegnimento non riuscita");
    }
  };
  // 1. Righe
  await part("runs", async () => {
    const running = liveRunIds();
    const held = heldUserTokenRunIds();
    if (running.length === 0 && held.length === 0) return;
    const r = await failInterruptedRuns({ started: onlyIds(running), queuedWithToken: onlyIds(held) });
    counts.runs = r.failed;
    counts.runsUserTokenLost = r.userTokenLost;
  });
  await part("teamWork", async () => {
    const turns = liveWorkIds("teamTurn");
    const tasks = liveWorkIds("teamTask");
    if (turns.length === 0 && tasks.length === 0) return;
    const r = await failInterruptedTeamWork({ turns: onlyIds(turns), tasks: onlyIds(tasks) });
    counts.teamTurns = r.turns;
    counts.teamTasks = r.tasks;
  });
  await part("analyses", async () => {
    const ids = liveAnalysisIds();
    if (ids.length > 0) counts.analyses = await failInterruptedAnalyses(onlyIds(ids));
  });
  for (const kind of Object.keys(CHAT_CLOSERS) as ChatTurnKind[]) {
    await part(`chat:${kind}`, async () => {
      const ids = liveTurns(kind);
      if (ids.length > 0) counts.chatTurns += await CHAT_CLOSERS[kind](onlyIds(ids));
    });
  }
  if (opts.bootstraps) {
    await part("bootstraps", async () => {
      const ids = liveBootstrapIds();
      if (ids.length > 0) counts.bootstraps = await failInterruptedBootstraps(onlyIds(ids));
    });
  }
  // 2. Turni del nodo (Claude Code sul Mac si ferma al ping successivo)
  await part("nodeTurns", async () => {
    counts.nodeTurns = await cancelOwnedNodeTurns();
  });
  // 3. Cicli
  await part("abort", () => {
    abortAllRuns();
    abortLiveWork("teamTurn");
    abortLiveWork("teamTask");
    abortAllAnalyses();
    for (const kind of Object.keys(CHAT_CLOSERS) as ChatTurnKind[]) abortAllTurns(kind);
  });
  return counts;
}

/** Voci di «Da confermare» e nuove app da zero in esecuzione qui: effetti su servizi esterni, si aspetta che finiscano. */
export function externalWorkInFlight(): number {
  return liveWorkIds("action").length + liveBootstrapIds().length;
}

// ─── Sequenza ───────────────────────────────────────────────────────────────

export interface ShutdownDeps {
  stopTimers: () => void;
  /** Smette di accettare connessioni (`server.close`). */
  closeServer: () => void;
  /** Chiude anche le connessioni ancora aperte (flussi SSE di `/api/live`), subito prima dell'uscita. */
  closeConnections: () => void;
  closeLiveWork: (opts: { bootstraps: boolean }) => Promise<ShutdownCounts>;
  externalWorkInFlight: () => number;
  exit: (code: number) => void;
  timeoutMs?: number;
  finalPassMs?: number;
  pollMs?: number;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function sumCounts(a: ShutdownCounts, b: ShutdownCounts): ShutdownCounts {
  const out = emptyCounts();
  for (const k of Object.keys(out) as (keyof ShutdownCounts)[]) out[k] = a[k] + b[k];
  return out;
}

/**
 * Gestore dei segnali: al primo segnale la sequenza di spegnimento, entro `timeoutMs` (un timer la chiude comunque, anche se
 * il DB non risponde); a un secondo segnale l'uscita immediata. Restituisce la funzione da agganciare a SIGTERM e SIGINT.
 */
export function createShutdownHandler(deps: ShutdownDeps): (signal: string) => Promise<void> {
  const timeoutMs = deps.timeoutMs ?? SHUTDOWN_TIMEOUT_MS;
  const finalPassMs = deps.finalPassMs ?? SHUTDOWN_FINAL_PASS_MS;
  const pollMs = deps.pollMs ?? WAIT_POLL_MS;
  let started = false;
  let exited = false;
  const exit = (code: number) => {
    if (exited) return;
    exited = true;
    deps.exit(code);
  };

  return async (signal: string) => {
    if (started) {
      logger.warn({ signal }, "Secondo segnale durante lo spegnimento: esco subito");
      exit(1);
      return;
    }
    started = true;
    const t0 = Date.now();
    markShuttingDown();
    logger.info({ signal, timeoutMs }, "Spegnimento: non prendo più lavoro, chiudo quello in corso");
    const hardStop = setTimeout(() => {
      logger.warn({ elapsedMs: Date.now() - t0 }, "Spegnimento oltre il tempo massimo: esco");
      try {
        deps.closeConnections();
      } catch {
        // si esce comunque
      }
      exit(0);
    }, timeoutMs);
    hardStop.unref?.();

    const step = (label: string, fn: () => void) => {
      try {
        fn();
      } catch (err) {
        logger.error({ part: label, errName: errName(err) }, "Passo dello spegnimento non riuscito");
      }
    };
    step("timers", deps.stopTimers);
    step("server", deps.closeServer);

    let counts = await deps.closeLiveWork({ bootstraps: false }).catch((err: unknown) => {
      logger.error({ errName: errName(err) }, "Chiusura del lavoro in volo allo spegnimento non riuscita");
      return emptyCounts();
    });

    // Voci in esecuzione: si aspetta che finiscano, lasciando il tempo per la seconda passata e l'uscita
    const waitUntil = t0 + Math.max(0, timeoutMs - finalPassMs);
    let pending = deps.externalWorkInFlight();
    while (pending > 0 && Date.now() < waitUntil && !exited) {
      await sleep(Math.min(pollMs, Math.max(1, waitUntil - Date.now())));
      pending = deps.externalWorkInFlight();
    }
    if (exited) return;

    const late = await deps.closeLiveWork({ bootstraps: true }).catch((err: unknown) => {
      logger.error({ errName: errName(err) }, "Seconda chiusura del lavoro in volo allo spegnimento non riuscita");
      return emptyCounts();
    });
    counts = sumCounts(counts, late);
    if (exited) return;
    clearTimeout(hardStop);
    logger.info(
      { ...counts, actionsLeft: deps.externalWorkInFlight(), elapsedMs: Date.now() - t0 },
      "Spegnimento completato: lavoro in volo chiuso",
    );
    step("connections", deps.closeConnections);
    exit(0);
  };
}

/**
 * Aggancia lo spegnimento a SIGTERM (Docker, Coolify) e SIGINT (Ctrl+C in sviluppo). Lo chiama solo `index.ts`: importare il
 * modulo (test) non registra nulla.
 */
export function installShutdownHandlers(server: Server): void {
  const handler = createShutdownHandler({
    stopTimers: stopRegisteredTimers,
    closeServer: () => {
      server.close((err) => {
        if (err) logger.warn({ errName: errName(err) }, "Chiusura del server non riuscita");
      });
    },
    closeConnections: () => server.closeAllConnections(),
    closeLiveWork,
    externalWorkInFlight,
    exit: (code) => process.exit(code),
  });
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.on(signal, () => {
      void handler(signal);
    });
  }
}
