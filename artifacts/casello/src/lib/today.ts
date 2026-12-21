// Logica pura della pagina iniziale «Oggi»: cosa aspetta l'utente, cosa lavora, cosa si è fermato e i primi passi.

/** Quanto serve di un evento del bollettino: il tipo decide in quale blocco finisce. */
export interface TodayEvent {
  id: number;
  instanceId: number;
  type: string;
  bulletin: string;
  createdAt: string;
}

/** Eventi con cui una squadra chiede qualcosa all'utente. */
const ASKING = new Set(["decisione_richiesta", "azione_manuale_richiesta"]);
/** Eventi con cui una squadra dice che si è fermata. */
const STOPPED = new Set(["bloccato", "interrotto"]);

export const TODAY_LIMITS = { actions: 5, events: 5, teams: 6, agents: 6 } as const;

/** Voci `pending` al più per utente in «Da confermare» (MAX_PENDING_PER_USER dell'API). */
export const PENDING_QUEUE_LIMIT = 50;

/** Dal più recente; gli eventi sono quelli non letti del bollettino. */
function newestFirst<T extends TodayEvent>(events: T[]): T[] {
  return [...events].sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id - a.id);
}

/** Richieste delle squadre all'utente (decisioni, azioni manuali) non ancora lette. */
export function askingEvents<T extends TodayEvent>(events: T[]): T[] {
  return newestFirst(events.filter((e) => ASKING.has(e.type)));
}

/** Fermi delle squadre (blocchi, interruzioni) non ancora letti. */
export function stoppedEvents<T extends TodayEvent>(events: T[]): T[] {
  return newestFirst(events.filter((e) => STOPPED.has(e.type)));
}

export interface AgentWork {
  agentId: number;
  state: string;
  runningRuns: number;
  pendingRuns: number;
  activeChildRuns: number;
}

/** Agenti al lavoro, prima quelli con più run in corso. */
export function workingAgents<T extends AgentWork>(activity: T[]): T[] {
  return activity
    .filter((a) => a.state === "working")
    .sort((a, b) => b.runningRuns - a.runningRuns || b.pendingRuns - a.pendingRuns || a.agentId - b.agentId);
}

/** «2 run in corso · 1 in coda»: solo le parti diverse da zero. */
export function agentWorkText(a: AgentWork): string {
  const parts: string[] = [];
  if (a.runningRuns > 0) parts.push(`${a.runningRuns} run in corso`);
  if (a.pendingRuns > 0) parts.push(`${a.pendingRuns} in coda`);
  if (a.activeChildRuns > 0) {
    parts.push(`${a.activeChildRuns} ${a.activeChildRuns === 1 ? "segnalazione aperta" : "segnalazioni aperte"}`);
  }
  return parts.join(" · ") || "al lavoro";
}

/** Un fermo che non viene dal bollettino: un contatore con il posto dove sistemarlo. */
export interface StoppedCounter {
  key: "fleet" | "triggers" | "cycles" | "queue" | "catalog" | "models";
  /** `ko` = fermo; `ask` = avviso da guardare prima che fermi qualcosa. */
  led: "ko" | "ask";
  text: string;
  href: string;
  action: string;
}

export function stoppedCounters(stats: {
  fleetPaused: boolean;
  triggersInError: number;
  evolutionCyclesPaused: number;
  catalogState?: "ok" | "degraded" | "stale";
  modelDeprecations?: number;
  /** Azioni non messe in «Da confermare» perché era piena (ultimi 7 giorni, vedi GET /dashboard/stats). */
  queueFullDrops?: number;
}): StoppedCounter[] {
  const out: StoppedCounter[] = [];
  if (stats.fleetPaused) {
    out.push({ key: "fleet", led: "ko", text: "Flotta in pausa: nessuna run nuova parte", href: "/agents?scheda=salute", action: "Apri la salute degli agenti" });
  }
  if (stats.triggersInError > 0) {
    const n = stats.triggersInError;
    out.push({
      key: "triggers",
      led: "ko",
      text: `${n} ${n === 1 ? "innesco in errore" : "inneschi in errore"}`,
      href: "/agents",
      action: "Apri gli Agenti",
    });
  }
  if (stats.evolutionCyclesPaused > 0) {
    const n = stats.evolutionCyclesPaused;
    out.push({
      key: "cycles",
      led: "ko",
      text: `${n} ${n === 1 ? "ciclo di evoluzione in pausa" : "cicli di evoluzione in pausa"}`,
      href: "/apps",
      action: "Apri le App",
    });
  }
  const drops = stats.queueFullDrops ?? 0;
  if (drops > 0) {
    out.push({
      key: "queue",
      led: "ko",
      text: `${drops} ${drops === 1 ? "azione non messa" : "azioni non messe"} in coda: «Da confermare» è piena (${PENDING_QUEUE_LIMIT} voci). Decidi le voci in attesa.`,
      href: "/pending-actions",
      action: "Apri Da confermare",
    });
  }
  // Catalogo e modelli: non fermano nulla oggi, ma prezzi vecchi e modelli ritirati fermano le squadre domani
  if (stats.catalogState === "stale") {
    out.push({ key: "catalog", led: "ko", text: "Catalogo dei modelli non aggiornato da oltre 9 giorni", href: "/models", action: "Apri il catalogo" });
  } else if (stats.catalogState === "degraded") {
    out.push({ key: "catalog", led: "ask", text: "Ultimo aggiornamento del catalogo dei modelli non completo", href: "/models", action: "Apri il catalogo" });
  }
  const uses = stats.modelDeprecations ?? 0;
  if (uses > 0) {
    out.push({
      key: "models",
      led: "ask",
      text: uses === 1 ? "1 uso di un modello ritirato o in dismissione" : `${uses} usi di modelli ritirati o in dismissione`,
      href: "/models",
      action: "Vedi dove",
    });
  }
  return out;
}

/** Un passo per arrivare alla prima squadra al lavoro. */
export interface FirstStep {
  key: "ai_account" | "github" | "app" | "agent" | "template" | "team";
  label: string;
  hint: string;
  href: string;
  action: string;
  done: boolean;
}

export interface FirstStepsInput {
  aiAccounts: number;
  /** null = GitHub non configurato su questa installazione di Botcave: il passo non si mostra. */
  githubLinked: boolean | null;
  apps: number;
  activeAgents: number;
  templates: number;
  teams: number;
}

/**
 * I primi passi di un utente nuovo, nell'ordine in cui servono: i prerequisiti che oggi si scoprono solo sbattendoci
 * contro (account AI, GitHub, modello di squadra).
 */
export function firstSteps(input: FirstStepsInput): FirstStep[] {
  const steps: FirstStep[] = [
    {
      key: "ai_account",
      label: "Aggiungi un account AI",
      hint: "La chiave di un provider (OpenRouter, DeepSeek, Gemini…): senza un modello nessun agente parte.",
      href: "/account/modelli",
      action: "Apri Account",
      done: input.aiAccounts > 0,
    },
  ];
  if (input.githubLinked !== null) {
    steps.push({
      key: "github",
      label: "Collega GitHub",
      hint: "Serve per leggere il codice delle tue app e, con le squadre, per aprire le PR.",
      href: "/account",
      action: "Apri Account",
      done: input.githubLinked,
    });
  }
  steps.push(
    {
      key: "app",
      label: "Registra la tua prima App",
      hint: "Da un repository GitHub, a mano oppure da zero.",
      href: "/apps",
      action: "Apri le App",
      done: input.apps > 0,
    },
    {
      key: "agent",
      label: "Attiva un agente con un modello",
      hint: "Il Responsabile di prodotto nasce con l'App: scegli il suo modello e attivalo.",
      href: "/agents",
      action: "Apri gli Agenti",
      done: input.activeAgents > 0,
    },
    {
      key: "template",
      label: "Disegna un modello di squadra",
      hint: "I ruoli, il capo e le skill: lo riusi per ogni lavoro.",
      href: "/team-templates",
      action: "Apri i modelli di squadra",
      done: input.templates > 0,
    },
    {
      key: "team",
      label: "Metti al lavoro una squadra",
      hint: "Da un modello, su un lavoro preciso di un'App.",
      href: "/teams",
      action: "Apri le Squadre",
      done: input.teams > 0,
    },
  );
  return steps;
}

/** Il primo passo ancora da fare: è quello su cui la pagina mette il pulsante. */
export function nextStep(steps: FirstStep[]): FirstStep | null {
  return steps.find((s) => !s.done) ?? null;
}
