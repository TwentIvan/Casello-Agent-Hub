import { describe, expect, it } from "vitest";
import {
  agentWorkText,
  askingEvents,
  firstSteps,
  nextStep,
  stoppedCounters,
  stoppedEvents,
  workingAgents,
} from "./today";

const event = (id: number, type: string, createdAt: string) => ({ id, instanceId: 1, type, bulletin: `evento ${id}`, createdAt });

describe("eventi del bollettino", () => {
  const events = [
    event(1, "bloccato", "2026-12-19T10:00:00Z"),
    event(2, "decisione_richiesta", "2026-12-19T11:00:00Z"),
    event(3, "compito_finito", "2026-12-19T12:00:00Z"),
    event(4, "interrotto", "2026-12-19T13:00:00Z"),
    event(5, "azione_manuale_richiesta", "2026-12-19T09:00:00Z"),
    event(6, "risposta_capo", "2026-12-19T14:00:00Z"),
  ];

  it("le richieste all'utente, dalla più recente", () => {
    expect(askingEvents(events).map((e) => e.id)).toEqual([2, 5]);
  });

  it("i fermi, dal più recente", () => {
    expect(stoppedEvents(events).map((e) => e.id)).toEqual([4, 1]);
  });

  it("gli altri tipi non finiscono in nessun blocco", () => {
    const shown = new Set([...askingEvents(events), ...stoppedEvents(events)].map((e) => e.id));
    expect(shown.has(3)).toBe(false);
    expect(shown.has(6)).toBe(false);
  });
});

describe("agenti al lavoro", () => {
  const work = (agentId: number, state: string, runningRuns = 0, pendingRuns = 0, activeChildRuns = 0) => ({
    agentId,
    state,
    runningRuns,
    pendingRuns,
    activeChildRuns,
  });

  it("solo quelli al lavoro, prima chi ha più run in corso", () => {
    const list = [work(1, "working", 1), work(2, "waiting_user", 0), work(3, "working", 2), work(4, "idle")];
    expect(workingAgents(list).map((a) => a.agentId)).toEqual([3, 1]);
  });

  it("testo con le sole parti diverse da zero", () => {
    expect(agentWorkText(work(1, "working", 2, 1))).toBe("2 run in corso · 1 in coda");
    expect(agentWorkText(work(1, "working", 0, 0, 1))).toBe("1 segnalazione aperta");
    expect(agentWorkText(work(1, "working"))).toBe("al lavoro");
  });
});

describe("stoppedCounters", () => {
  it("niente quando tutto gira", () => {
    expect(stoppedCounters({ fleetPaused: false, triggersInError: 0, evolutionCyclesPaused: 0 })).toEqual([]);
  });

  it("un contatore per fermo, con singolare e plurale", () => {
    const out = stoppedCounters({ fleetPaused: true, triggersInError: 1, evolutionCyclesPaused: 2 });
    expect(out.map((c) => c.key)).toEqual(["fleet", "triggers", "cycles"]);
    expect(out[1].text).toBe("1 innesco in errore");
    expect(out[2].text).toBe("2 cicli di evoluzione in pausa");
    expect(out.every((c) => c.led === "ko")).toBe(true);
  });

  it("catalogo non aggiornato o parziale e modelli in dismissione: avvisi con il link giusto", () => {
    const base = { fleetPaused: false, triggersInError: 0, evolutionCyclesPaused: 0 };
    expect(stoppedCounters({ ...base, catalogState: "ok", modelDeprecations: 0 })).toEqual([]);
    expect(stoppedCounters({ ...base, catalogState: "stale", modelDeprecations: 0 })).toEqual([
      { key: "catalog", led: "ko", text: "Catalogo dei modelli non aggiornato da oltre 9 giorni", href: "/models", action: "Apri il catalogo" },
    ]);
    expect(stoppedCounters({ ...base, catalogState: "degraded", modelDeprecations: 2 })).toEqual([
      { key: "catalog", led: "ask", text: "Ultimo aggiornamento del catalogo dei modelli non completo", href: "/models", action: "Apri il catalogo" },
      { key: "models", led: "ask", text: "2 usi di modelli ritirati o in dismissione", href: "/models", action: "Vedi dove" },
    ]);
    expect(stoppedCounters({ ...base, modelDeprecations: 1 })[0].text).toBe("1 uso di un modello ritirato o in dismissione");
  });

  it("azioni scartate per coda piena: avviso con il link a Da confermare", () => {
    const base = { fleetPaused: false, triggersInError: 0, evolutionCyclesPaused: 0 };
    expect(stoppedCounters({ ...base, queueFullDrops: 0 })).toEqual([]);
    expect(stoppedCounters({ ...base, queueFullDrops: 3 })).toEqual([
      {
        key: "queue",
        led: "ko",
        text: "3 azioni non messe in coda: «Da confermare» è piena (50 voci). Decidi le voci in attesa.",
        href: "/pending-actions",
        action: "Apri Da confermare",
      },
    ]);
    expect(stoppedCounters({ ...base, queueFullDrops: 1 })[0].text).toBe(
      "1 azione non messa in coda: «Da confermare» è piena (50 voci). Decidi le voci in attesa.",
    );
  });
});

describe("firstSteps", () => {
  const empty = { aiAccounts: 0, githubLinked: false, apps: 0, activeAgents: 0, templates: 0, teams: 0 };

  it("utente nuovo: il primo passo è l'account AI", () => {
    const steps = firstSteps(empty);
    expect(steps.map((s) => s.key)).toEqual(["ai_account", "github", "app", "agent", "template", "team"]);
    expect(nextStep(steps)?.key).toBe("ai_account");
  });

  it("senza GitHub configurato il passo non compare", () => {
    expect(firstSteps({ ...empty, githubLinked: null }).some((s) => s.key === "github")).toBe(false);
  });

  it("il prossimo passo è il primo non fatto, anche se uno dopo è già fatto", () => {
    const steps = firstSteps({ ...empty, aiAccounts: 1, githubLinked: true, apps: 0, teams: 1 });
    expect(nextStep(steps)?.key).toBe("app");
  });

  it("tutto fatto: nessun passo da proporre", () => {
    const steps = firstSteps({ aiAccounts: 1, githubLinked: true, apps: 2, activeAgents: 1, templates: 1, teams: 1 });
    expect(steps.every((s) => s.done)).toBe(true);
    expect(nextStep(steps)).toBeNull();
  });
});
