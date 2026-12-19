import { describe, expect, it } from "vitest";
import { TEAM_IDLE_POLL_MS, TEAM_POLL_MS, isTaskLive, isTurnLive, teamPollInterval } from "./team-poll";

describe("aggiornamento della pagina squadra", () => {
  it("lavoro vivo: turni in coda o in corso, compiti anche in attesa del nodo", () => {
    expect(isTurnLive({ status: "queued" })).toBe(true);
    expect(isTurnLive({ status: "running" })).toBe(true);
    expect(isTurnLive({ status: "done" })).toBe(false);
    expect(isTurnLive({ status: "failed" })).toBe(false);
    expect(isTaskLive({ status: "queued" })).toBe(true);
    expect(isTaskLive({ status: "running" })).toBe(true);
    expect(isTaskLive({ status: "waiting_node" })).toBe(true);
    for (const status of ["done", "blocked", "failed", "cancelled"] as const) expect(isTaskLive({ status })).toBe(false);
  });

  it("con lavoro vivo si rilegge ogni 5 s, qualunque sia lo stato della squadra", () => {
    expect(teamPollInterval("active", true)).toBe(TEAM_POLL_MS);
    expect(teamPollInterval("draft", true)).toBe(TEAM_POLL_MS);
    expect(teamPollInterval("closed", true)).toBe(TEAM_POLL_MS);
    expect(teamPollInterval(undefined, true)).toBe(TEAM_POLL_MS);
  });

  it("squadra attiva senza lavoro vivo: aggiornamento di fondo ogni 20 s", () => {
    expect(teamPollInterval("active", false)).toBe(TEAM_IDLE_POLL_MS);
    expect(TEAM_IDLE_POLL_MS).toBe(20_000);
  });

  it("squadra in bozza o chiusa senza lavoro vivo: nessun aggiornamento", () => {
    expect(teamPollInterval("draft", false)).toBe(false);
    expect(teamPollInterval("closed", false)).toBe(false);
    expect(teamPollInterval(undefined, false)).toBe(false);
  });
});
