import type { TeamInstanceStatus, TeamTask, TeamTurn } from "@workspace/api-client-react";

/** Aggiornamento rapido: un turno o un compito è in coda, in corso o in attesa del nodo (o è appena finito). */
export const TEAM_POLL_MS = 5000;

/**
 * Aggiornamento di fondo di una squadra attiva senza lavoro «vivo»: la CI di una PR, un merge, un collaudo o un turno
 * accodato dal server cambiano la pagina anche quando nessun turno o compito è aperto.
 */
export const TEAM_IDLE_POLL_MS = 20_000;

export function isTurnLive(turn: Pick<TeamTurn, "status">): boolean {
  return turn.status === "queued" || turn.status === "running";
}

/** Un compito `waiting_node` lo esegue il Mac: conta come lavoro in corso, la pagina deve accorgersi di quando parte e finisce. */
export function isTaskLive(task: Pick<TeamTask, "status">): boolean {
  return task.status === "queued" || task.status === "running" || task.status === "waiting_node";
}

/**
 * Ogni quanto si rilegge la pagina squadra: 5 s con lavoro vivo (o nel periodo di grazia), 20 s per una squadra attiva
 * senza lavoro vivo, mai per una squadra in bozza o chiusa (stato non ancora noto: come in bozza).
 */
export function teamPollInterval(status: TeamInstanceStatus | undefined, busy: boolean): number | false {
  if (busy) return TEAM_POLL_MS;
  return status === "active" ? TEAM_IDLE_POLL_MS : false;
}
