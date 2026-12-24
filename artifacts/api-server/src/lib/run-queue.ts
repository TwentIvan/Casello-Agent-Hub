import { appsTable, db, runsTable, type Agent, type Run } from "@workspace/db";
import { and, eq, sql } from "drizzle-orm";
import { logger } from "./logger";
import type { DbTransaction } from "./tools/types";
import { USER_TOKEN_LOST, startRun } from "./run-executor";
import { heldUserTokenRunIds, setUserToken } from "./user-tokens";
import { publishRunChange } from "./live/events";
import { FLEET_DEFAULTS, readSchedulerPolicy } from "./fleet/policy";

// Coda delle run: il POST crea la run `pending`, lo scheduler di questo processo la avvia quando c'è posto.
// Limiti di concorrenza per agente e in totale, dalla politica della flotta (lib/fleet/policy.ts, letta a ogni giro);
// con la flotta in pausa nessuna run nuova parte. Le run aspettano in ordine di creazione (created_at, id).
// La presa in carico resta l'UPDATE condizionato `pending` → `running` di startRun: ogni run gira una volta.

/** Limiti predefiniti: valgono finché la politica della flotta non li cambia. */
export const MAX_RUNNING_PER_AGENT = FLEET_DEFAULTS.maxRunningPerAgent;
export const MAX_RUNNING_RUNS = FLEET_DEFAULTS.maxRunningRuns;
export const MAX_PENDING_PER_AGENT = 200;
/** Controllo di riserva dello scheduler (oltre a creazione e fine di ogni run). */
const SCHEDULE_INTERVAL_MS = 30_000;
/** Dopo un errore di startRun il giro successivo aspetta un poco: la run resta `pending` e verrebbe ripresa subito. */
const RETRY_AFTER_ERROR_MS = 1_000;

export const RUN_QUEUE_MESSAGES = {
  queueFull: "troppe run in attesa per questo agente",
  userTokenLost: USER_TOKEN_LOST,
} as const;

export type CreateQueuedRunResult = { ok: true; run: Run } | { ok: false; reason: "queue_full" | "no_organization" };

/**
 * Crea una run `pending` dell'agente con il suo modello (chi paga resta chi pagava alla creazione) e la
 * mette in coda. Il token dell'utente va solo in memoria; `has_user_token` ricorda che c'era, perché al
 * riavvio quella run non può ripartire. Coda piena (MAX_PENDING_PER_AGENT) → nessuna riga inserita.
 * Con `tx` conteggio e INSERT stanno nella transazione del chiamante (es. chiave di deduplicazione e run di un
 * innesco, atomiche) e lo scheduler NON si avvia: lo chiama il chiamante dopo il commit con `scheduleRuns()`.
 */
export async function createQueuedRun(input: {
  agent: Agent;
  input: string | null;
  parentRunId?: number | null;
  userToken?: string;
  triggerId?: number | null;
  /** Il chiamante esegue i tool `ui` dell'app (lib/client-actions.ts) */
  clientTools?: boolean;
  /**
   * Chi avvia la run (spec organizzazioni §6.2): la vede e la guida. Null per le run di un innesco (le vede chi ha creato
   * l'innesco) e per quelle di Botcave senza un utente (vaglio dei bug: solo l'admin).
   */
  startedByUserId?: number | null;
  /** Token personale che ha avviato la run: un token `runs` legge solo le run che ha avviato. */
  startedByTokenId?: number | null;
  tx?: DbTransaction;
}): Promise<CreateQueuedRunResult> {
  const { agent, userToken } = input;
  const conn = input.tx ?? db;
  // L'organizzazione è quella dell'App dell'agente, scritta alla creazione: una run senza organizzazione non la vedrebbe
  // nessuno, quindi non si crea
  const [app] = await conn.select({ organizationId: appsTable.organizationId }).from(appsTable).where(eq(appsTable.id, agent.appId)).limit(1);
  const organizationId = app?.organizationId ?? null;
  if (organizationId === null) {
    logger.warn({ agentId: agent.id }, "Run non creata: l'App dell'agente non ha un'organizzazione");
    return { ok: false, reason: "no_organization" };
  }
  const [row] = await conn
    .select({ count: sql<number>`count(*)::int` })
    .from(runsTable)
    .where(and(eq(runsTable.agentId, agent.id), eq(runsTable.status, "pending")));
  if (Number(row?.count ?? 0) >= MAX_PENDING_PER_AGENT) return { ok: false, reason: "queue_full" };

  const [run] = await conn
    .insert(runsTable)
    .values({
      agentId: agent.id,
      aiModelId: agent.aiModelId,
      status: "pending",
      input: input.input,
      parentRunId: input.parentRunId ?? null,
      triggerId: input.triggerId ?? null,
      hasUserToken: Boolean(userToken),
      clientTools: input.clientTools ?? false,
      organizationId,
      startedByUserId: input.startedByUserId ?? null,
      startedByTokenId: input.startedByTokenId ?? null,
    })
    .returning();
  if (userToken) setUserToken(run!.id, userToken);
  publishRunChange(run!.id, run!.agentId);
  if (!input.tx) void scheduleRuns();
  return { ok: true, run: run! };
}

// Run avviate da questo processo e non ancora finite (id → agente). Contano come `running` anche prima
// che startRun abbia scritto lo stato, così un giro successivo non le riavvia né sfora i limiti.
const launched = new Map<number, number>();

// Un giro alla volta: una chiamata durante un giro ne programma esattamente un altro, subito dopo.
let currentLoop: Promise<void> | null = null;
let rerunRequested = false;
// Lo scheduler gira solo dopo startRunQueue: all'avvio prima vanno chiuse le run interrotte dal riavvio
// (failInterruptedRuns), altrimenti un POST arrivato prima potrebbe avviare run che stanno per essere chiuse.
let queueStarted = false;

/**
 * Avvia le run in attesa che stanno nei limiti. Non lancia: gli errori finiscono nel log. Prima di
 * startRunQueue (o dopo averlo fermato) non fa nulla: le run create restano `pending`.
 */
export function scheduleRuns(): Promise<void> {
  if (!queueStarted) return Promise.resolve();
  if (currentLoop) {
    rerunRequested = true;
    return currentLoop;
  }
  currentLoop = (async () => {
    try {
      do {
        rerunRequested = false;
        try {
          await schedulePass();
        } catch (err) {
          logger.error({ errName: err instanceof Error ? err.name : typeof err }, "Giro dello scheduler delle run non riuscito");
        }
      } while (rerunRequested);
    } finally {
      currentLoop = null;
    }
  })();
  return currentLoop;
}

async function schedulePass(): Promise<void> {
  const policy = await readSchedulerPolicy();
  // Flotta in pausa: le run restano `pending` e partono alla ripresa (resumeFleet chiama scheduleRuns)
  if (policy.paused) return;
  const maxRunning = policy.maxRunningRuns;
  const maxPerAgent = policy.maxRunningPerAgent;
  const busy = new Map<number, number>(launched);
  // Trasversale alle organizzazioni: i limiti di concorrenza della flotta sono globali di Botcave (ruling del Task 8)
  const running = await db
    .select({ id: runsTable.id, agentId: runsTable.agentId })
    .from(runsTable)
    .where(eq(runsTable.status, "running"));
  for (const r of running) busy.set(r.id, r.agentId);
  if (busy.size >= maxRunning) return;

  const perAgent = new Map<number, number>();
  for (const agentId of busy.values()) perAgent.set(agentId, (perAgent.get(agentId) ?? 0) + 1);

  // Run con un token utente: le avvia solo il processo che ha il token in memoria (durante un deploy può essere
  // l'altro container); senza nessuno che lo abbia le chiude la pulizia del lavoro interrotto (USER_TOKEN_LOST).
  const held = heldUserTokenRunIds();
  const startable =
    held.length > 0 ? sql`(not has_user_token or id in (${sql.join(held.map((id) => sql`${id}`), sql`, `)}))` : sql`not has_user_token`;
  // Per ogni agente bastano le prime maxPerAgent in attesa: quelle già avviate da qui ma ancora
  // `pending` nel DB occupano un posto dell'agente. L'elenco resta piccolo anche con molte run in coda.
  const candidates = await db.execute<{ id: number; agent_id: number }>(sql`
    select id, agent_id from (
      select id, agent_id, created_at,
             row_number() over (partition by agent_id order by created_at, id) as position
        from runs
       where status = 'pending' and ${startable}
    ) queued
     where position <= ${maxPerAgent}
     order by created_at, id`);

  let total = busy.size;
  for (const c of candidates.rows) {
    if (total >= maxRunning) break;
    const id = Number(c.id);
    const agentId = Number(c.agent_id);
    if (busy.has(id)) continue;
    if ((perAgent.get(agentId) ?? 0) >= maxPerAgent) continue;
    busy.set(id, agentId);
    perAgent.set(agentId, (perAgent.get(agentId) ?? 0) + 1);
    total++;
    launch(id, agentId);
  }
}

// Aggancio a fine run (es. chiusura del vaglio di una segnalazione), registrato all'avvio: errori solo nel log.
let onRunSettled: ((runId: number) => Promise<void>) | null = null;

export function setOnRunSettled(fn: (runId: number) => Promise<void>): void {
  onRunSettled = fn;
}

function settle(runId: number): void {
  if (!onRunSettled) return;
  onRunSettled(runId).catch((err: unknown) =>
    logger.error({ runId, errName: err instanceof Error ? err.name : typeof err }, "Aggancio di fine run non riuscito"),
  );
}

function launch(runId: number, agentId: number): void {
  launched.set(runId, agentId);
  let failed = false;
  startRun(runId)
    .catch((err: unknown) => {
      failed = true;
      logger.error({ runId, errName: err instanceof Error ? err.name : typeof err }, "Esecuzione della run fallita");
    })
    .finally(() => {
      launched.delete(runId);
      settle(runId);
      if (failed) setTimeout(() => void scheduleRuns(), RETRY_AFTER_ERROR_MS).unref();
      else void scheduleRuns();
    });
}

/**
 * Avvia lo scheduler: da qui scheduleRuns lavora, un giro subito, poi uno ogni 30 s di riserva.
 * Restituisce la funzione che lo ferma (scheduleRuns torna a non fare nulla).
 */
export function startRunQueue(): () => void {
  queueStarted = true;
  void scheduleRuns();
  const timer = setInterval(() => void scheduleRuns(), SCHEDULE_INTERVAL_MS);
  timer.unref();
  return () => {
    clearInterval(timer);
    queueStarted = false;
  };
}
