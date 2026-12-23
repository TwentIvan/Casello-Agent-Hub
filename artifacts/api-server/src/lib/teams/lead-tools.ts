import { and, desc, eq, gte, inArray, isNotNull, ne, or } from "drizzle-orm";
import { dataBlock } from "../data-block";
import { hasMissingPull } from "../code-writer/missing-pulls";
import { WORK_MESSAGES, WorkError, closeWork as closeTeamWork, codeQueueBlock, ensureWorkForCodeTask, getOpenWork, isLegacyCodeTask, releaseBlockReason, roleWritesCode, workPullPending, workSummary, writerTaskActive, type WorkSummary } from "./works";
import { codeErrorMessage } from "../code-writer/session";
import { z } from "zod";
import { db, pendingActionsTable, teamCodeTasksTable, teamInstancesTable, teamPlanVersionsTable, teamTasksTable } from "@workspace/db";
import { completionData } from "../architect/issues";
import { latestCompletedAnalysisId, loadPlanItems } from "../plan-chat/run-turn";
import { enqueuePlanItem } from "../actions/queue";
import { autoApprovePlanItem } from "../evolution/cycle-team";
import { ATTACHMENT_MESSAGES, existingAttachmentIds } from "./attachments";
import { logger } from "../logger";
import type { CatalogTool, ToolResult } from "../tools/types";
import { MAX_BULLETIN, MAX_EVENT_DETAIL, emitEvent } from "./events";
import { InstanceError } from "./instances";
import {
  PLAN_MESSAGES,
  PlanSchema,
  diffSummary,
  getApprovedPlan,
  getPlan,
  getPlanForUpdate,
  isRelevantChange,
  sameProposalContent,
  lastExecutions,
  nextTaskIds,
  patchPlan,
  writePlanVersion,
  type ManualAction,
  type Plan,
  type PlanTask,
  type PlanView,
} from "./plan";
import { internalTool, type InternalHandler } from "./role-tools";
import { roleMessagesOfTasks } from "./role-links-runtime";
import { TeamRuleError } from "./rules";
import type { Executor } from "./skills";
import { TASK_MESSAGES, errName, startTask } from "./task-runner";
import { mergeTeamPull } from "../code-writer/merge";

// Strumenti del capo (spec §4) sopra il PLAN, la coda delle conferme, i compiti e gli eventi. Gli errori tornano al
// modello come risultato dello strumento (ok: false) con messaggi fissi in italiano, mai come eccezioni.

export const LEAD_MESSAGES = {
  invalidArgs: (detail: string) => `argomenti non validi: ${detail}`,
  superseded: "superata da una nuova proposta",
  planChanged: "il piano è cambiato nel frattempo: rileggilo con leggi_piano e riprova",
  taskNotFound: (id: string) => `compito ${id} non trovato nel piano`,
  taskBusy: (id: string) => `il compito ${id} è in corso: aspetta il suo esito`,
  noExecution: (id: string) => `il compito ${id} non è ancora stato eseguito`,
  tooManyManualActions: "troppe azioni manuali nel piano (max 30)",
  notQueued: (message: string) => `piano non proposto, impossibile accodarlo all'utente: ${message}`,
  unknownTaskId: "id di compito sconosciuto: ometti l'id per i compiti nuovi",
  teamNotActive: TASK_MESSAGES.teamNotActive,
  withdrawn: "Il capo ha ritirato la proposta di piano",
  unknownTool: "strumento non disponibile",
  tooManyFailures: "compito fallito 3 volte: segnala all'utente",
  tooManyEnvFailures:
    "compito fermato dall'ambiente 3 volte nell'ultima ora: segnala all'utente il problema (accesso, nodo, GitHub) e aspetta che lo risolva",
  tooManyRuns: "compito eseguito 6 volte nelle ultime 24 ore: segnala all'utente",
  taskAlreadyDone: (id: string) => `il compito ${id} è già finito: per rifarlo proponi una modifica al piano`,
  noAppPlan: "nessun piano per l'app di riferimento",
  proposeAfterDecision:
    "il PLAN approvato è valido: assegna i compiti pronti con assegna_compito. Proponi una modifica solo se l'utente la chiede o se l'esito di un compito la rende necessaria",
  sameAsRejected:
    "questa proposta è uguale a una già rifiutata dall'utente: non riproporla. Assegna i compiti pronti del PLAN approvato con assegna_compito o chiedi all'utente cosa cambiare con segnala",
} as const;

/**
 * Esiti dovuti all'ambiente (accesso a GitHub, Git, nodo, riavvio, tetto) e non al lavoro del ruolo: non contano nel freno dei
 * 3 fallimenti, così dopo aver sistemato permessi o nodo il compito si riassegna senza un id nuovo.
 */
export const ENVIRONMENT_FAILURE_PREFIXES = [
  "accesso al repository non disponibile",
  "repository non raggiungibile",
  "Git non installato",
  "branch base non trovato",
  "push non riuscito: GitHub ha rifiutato le modifiche",
  "push non riuscito: riprova più tardi",
  "preparazione del repository non riuscita",
  "l'App GitHub non ha il permesso",
  "spazio di lavoro mancante o non trovato",
  "nodo non più raggiungibile",
  "nodo disattivato",
  "esecuzione interrotta: nodo fermato",
  "Claude Code non avviabile",
  "interrotto dal riavvio",
  "tetto di spesa della squadra raggiunto",
  "tetto di spesa del ciclo raggiunto",
  "ciclo di evoluzione fermato",
  // Pausa della squadra (ORG_MESSAGES.teamPaused)
  "squadra in pausa",
  // Lavoro su branch unico: CI mancante sui branch di Botcave (WORK_MESSAGES.noCi)
  "nessuna CI sul branch",
] as const;

/** Vero se l'esito (o l'errore) di un'esecuzione è un problema d'ambiente: confronto sull'inizio del testo, senza maiuscole. */
export function isEnvironmentFailure(text: string | null | undefined): boolean {
  if (!text) return false;
  const t = text.trim().toLowerCase();
  return ENVIRONMENT_FAILURE_PREFIXES.some((p) => t.startsWith(p.toLowerCase()));
}

/** Esecuzioni consecutive fallite o bloccate dopo le quali `assegna_compito` rifiuta di riprovare un compito. */
export const MAX_TASK_FAILURES = 3;

/**
 * Esecuzioni di uno stesso compito del PLAN finite per l'ambiente (`isEnvironmentFailure`) in `ENV_FAILURE_WINDOW_MS` dopo le
 * quali `assegna_compito` rifiuta: il freno dei 3 fallimenti le salta, e senza questo tetto un compito che chiude `blocked` in
 * pochi secondi (GitHub limitato, accesso perso) si riassegnerebbe senza fine.
 */
export const MAX_ENV_FAILURES_PER_HOUR = 3;
export const ENV_FAILURE_WINDOW_MS = 60 * 60_000;
/** Esecuzioni di uno stesso compito del PLAN, qualunque esito (annullate escluse), in `TASK_RUNS_WINDOW_MS`: oltre, rifiuto. */
export const MAX_TASK_RUNS_PER_DAY = 6;
export const TASK_RUNS_WINDOW_MS = 24 * 60 * 60_000;

const MAX_SUMMARY = 500;
const MAX_RESULT_DETAIL = 12_000;

/** Contesto di un turno del capo. */
export interface LeadContext {
  instanceId: number;
  /** Utente che ha attivato la squadra: riceve le voci in coda */
  userId: number;
  teamName: string;
  roleKeys: string[];
  /** Il turno nasce da un messaggio dell'utente: il freno dei 3 fallimenti concede un tentativo. */
  userRequested?: boolean;
  /** Il turno nasce solo da decisioni dell'utente senza nota: `proponi_piano` non riscrive il PLAN approvato. */
  decisionOnly?: boolean;
}

/** Contesto di un turno con lo stato che dura quanto il turno (un handler per turno, vedi `leadToolHandler`). */
interface TurnLeadContext extends LeadContext {
  /** Compiti già assegnati in questo turno: il tentativo concesso da un messaggio dell'utente vale una volta per compito. */
  granted: Set<string>;
}

/** Errore da restituire al modello come risultato dello strumento. */
class LeadToolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LeadToolError";
  }
}

const fail = (content: string): ToolResult => ({ ok: false, content });
const done = (content: string): ToolResult => ({ ok: true, content });

function zodDetail(error: z.ZodError): string {
  return error.issues
    .slice(0, 3)
    .map((i) => `${i.path.join(".") || "argomenti"}: ${i.message}`)
    .join("; ");
}

/** PR e CI di un compito con codice, come le vede il capo. */
export interface TaskPull {
  numero: number;
  stato: "open" | "merged" | "closed" | null;
  ci: string;
}

const CI_LABEL = { pending: "in corso", success: "verde", failure: "rossa", none: "assente" } as const;

/** PR e CI dei compiti della squadra, per id del compito (solo quelli con una PR). */
export async function taskPulls(instanceId: number): Promise<Map<string, TaskPull>> {
  const t = teamCodeTasksTable;
  const rows = await db.select().from(t).where(and(eq(t.instanceId, instanceId), isNotNull(t.prNumber)));
  return new Map(
    rows.map((r) => {
      const retried = r.ciRetriedSha !== null && r.ciRetriedSha === r.headSha && r.ciRetriedAt !== null;
      const label = r.ciState ? CI_LABEL[r.ciState] : "non nota";
      const ci = [label, ...(r.ciState === "failure" && r.ciSummary ? [r.ciSummary] : []), ...(retried ? ["rilanciata da Botcave per un problema di rete"] : [])].join(" · ");
      return [r.planTaskId, { numero: r.prNumber!, stato: r.prState, ci }];
    }),
  );
}

/** PLAN in forma compatta per il modello (senza timestamp). */
export function planForModel(plan: PlanView, lavoro: WorkSummary | null = null, pulls: Map<string, TaskPull> = new Map()): string {
  return JSON.stringify({
    version: plan.version,
    status: plan.status,
    approvedVersion: plan.approvedVersion,
    objective: plan.objective,
    constraints: plan.constraints,
    openPoints: plan.openPoints,
    tasks: plan.tasks.map((t) => ({ id: t.id, title: t.title, roleKey: t.roleKey, instructions: t.instructions, status: t.status, outcome: t.outcome, ...(t.issue ? { issue: t.issue } : {}), ...(pulls.has(t.id) ? { pr: pulls.get(t.id) } : {}) })),
    manualActions: plan.manualActions.map((a) => ({ id: a.id, text: a.text, done: a.done })),
    ...(lavoro ? { lavoro } : {}),
  });
}

// ─── Definizioni ────────────────────────────────────────────────────────────

const STRING_LIST = (description: string) => ({ type: "array", maxItems: 30, items: { type: "string", maxLength: 500 }, description });

const LEAD_TOOL_DEFS = [
  internalTool("leggi_piano", "Legge il PLAN corrente della squadra (JSON), con PR e stato della CI (`pr`) dei compiti con codice.", { type: "object", properties: {} }),
  internalTool(
    "proponi_piano",
    "Propone il PLAN completo (obiettivo, vincoli, punti aperti, compiti). Senza un piano approvato diventa una voce da approvare; dopo, una modifica di obiettivo, vincoli o compiti va riapprovata, mentre i soli punti aperti si aggiornano subito. I compiti esistenti si indicano con il loro id; i nuovi senza id.",
    {
      type: "object",
      properties: {
        objective: { type: "string", maxLength: 2000 },
        constraints: STRING_LIST("Vincoli del lavoro"),
        openPoints: STRING_LIST("Punti aperti"),
        tasks: {
          type: "array",
          maxItems: 50,
          items: {
            type: "object",
            properties: {
              id: { type: "string", description: "Id di un compito esistente (es. t1); omesso per un compito nuovo" },
              title: { type: "string", maxLength: 200 },
              roleKey: { type: "string", description: "Chiave del ruolo che esegue il compito" },
              instructions: { type: "string", maxLength: 4000 },
              issue: { type: "integer", minimum: 1, description: "Numero dell'issue del piano dell'App a cui si riferisce il compito (facoltativo)" },
            },
            required: ["title", "roleKey", "instructions"],
          },
        },
      },
      required: ["objective", "tasks"],
    },
  ),
  internalTool(
    "aggiorna_piano",
    "Aggiorna senza approvazione punti aperti, azioni manuali (elenco completo) e stato/esito dei compiti non in corso. Un compito finito (done) non si riapre: per rifarlo proponi una modifica al piano.",
    {
      type: "object",
      properties: {
        openPoints: STRING_LIST("Elenco completo dei punti aperti"),
        manualActions: {
          type: "array",
          maxItems: 30,
          description: "Elenco completo delle azioni manuali per l'utente",
          items: {
            type: "object",
            properties: { id: { type: "string" }, text: { type: "string", maxLength: 500 }, done: { type: "boolean" } },
            required: ["text"],
          },
        },
        tasks: {
          type: "array",
          items: {
            type: "object",
            properties: {
              id: { type: "string" },
              status: { type: "string", enum: ["planned", "done", "blocked", "failed"] },
              outcome: { type: ["string", "null"], maxLength: 300 },
            },
            required: ["id"],
          },
        },
      },
    },
  ),
  internalTool("assegna_compito", "Assegna al suo ruolo un compito del PLAN approvato (stato planned, blocked o failed).", {
    type: "object",
    properties: {
      taskId: { type: "string", description: "Id del compito nel PLAN (es. t1)" },
      attachments: {
        type: "array",
        maxItems: 20,
        items: { type: "integer" },
        description: "Id degli allegati della squadra (elencati nel contesto) da mettere a disposizione del compito sul nodo",
      },
    },
    required: ["taskId"],
  }),
  internalTool("leggi_esito", "Legge l'esito dell'ultima esecuzione di un compito del PLAN.", {
    type: "object",
    properties: { taskId: { type: "string" } },
    required: ["taskId"],
  }),
  internalTool(
    "leggi_piano_app",
    "Legge il piano dell'App di riferimento (analisi più recente): voci approvate di endpoint, completamento ed evoluzione, con fase, priorità, dipendenze e issue GitHub. Serve a dare ai compiti l'`issue` giusta.",
    { type: "object", properties: {} },
  ),
  internalTool("segnala", "Segnala un evento all'utente nel bollettino; azione_manuale_richiesta aggiunge anche l'azione al PLAN.", {
    type: "object",
    properties: {
      type: { type: "string", enum: ["bloccato", "decisione_richiesta", "azione_manuale_richiesta"] },
      bulletin: { type: "string", maxLength: MAX_BULLETIN, description: "Al massimo due frasi" },
      detail: { type: "string", maxLength: MAX_EVENT_DETAIL },
    },
    required: ["type", "bulletin"],
  }),
  internalTool("chiudi_lavoro", "Dichiara finito il lavoro della squadra (evento lavoro_finito).", {
    type: "object",
    properties: { bulletin: { type: "string", maxLength: MAX_BULLETIN } },
    required: ["bulletin"],
  }),
];

/** Strumenti interni del capo, nell'ordine in cui si offrono al modello. */
export const LEAD_TOOLS: CatalogTool[] = LEAD_TOOL_DEFS;

// ─── Schemi degli argomenti ─────────────────────────────────────────────────

const ProposeSchema = z.object({
  objective: PlanSchema.shape.objective,
  constraints: PlanSchema.shape.constraints.default([]),
  openPoints: PlanSchema.shape.openPoints.default([]),
  tasks: z
    .array(
      z.object({
        id: z.string().min(1).max(40).optional(),
        title: z.string().trim().min(1).max(200),
        roleKey: z.string().min(1).max(40),
        instructions: z.string().max(4000),
        issue: z.number().int().min(1).nullable().optional(),
      }),
    )
    .max(50),
});

const UpdateSchema = z.object({
  openPoints: PlanSchema.shape.openPoints.optional(),
  manualActions: z
    .array(z.object({ id: z.string().min(1).max(40).optional(), text: z.string().trim().min(1).max(500), done: z.boolean().optional() }))
    .max(30)
    .optional(),
  tasks: z
    .array(z.object({ id: z.string().min(1), status: z.enum(["planned", "done", "blocked", "failed"]).optional(), outcome: z.string().max(300).nullable().optional() }))
    .max(50)
    .optional(),
});

const TaskIdSchema = z.object({ taskId: z.string().min(1).max(40) });
const AssignSchema = TaskIdSchema.extend({ attachments: z.array(z.number().int().positive()).max(20).optional() });

const SignalSchema = z.object({
  type: z.enum(["bloccato", "decisione_richiesta", "azione_manuale_richiesta"]),
  bulletin: z.string().trim().min(1).max(MAX_BULLETIN),
  detail: z.string().max(MAX_EVENT_DETAIL).optional(),
});

const CloseWorkSchema = z.object({ bulletin: z.string().trim().min(1).max(MAX_BULLETIN) });

/** Identificatori liberi per le azioni manuali: `m<max+1>`, … */
function nextActionIds(actions: ManualAction[], n: number): string[] {
  const max = actions.reduce((m, a) => {
    const match = /^m(\d+)$/.exec(a.id);
    return match ? Math.max(m, Number(match[1])) : m;
  }, 0);
  return Array.from({ length: n }, (_, i) => `m${max + 1 + i}`);
}

/**
 * Blocca la riga della squadra (FOR SHARE) dentro `tx` e verifica che sia ancora `active`. Ordine dei lock in tutte
 * le scritture delle squadre: riga di `team_instances`, poi riga del PLAN, poi righe di `pending_actions` (come
 * startTask e closeInstance per la squadra, correctPlan e decidePlanItem per PLAN → coda).
 */
async function lockActiveInstance(tx: Executor, instanceId: number): Promise<void> {
  const [row] = await tx
    .select({ status: teamInstancesTable.status })
    .from(teamInstancesTable)
    .where(eq(teamInstancesTable.id, instanceId))
    .for("share")
    .limit(1);
  if (row?.status !== "active") throw new LeadToolError(LEAD_MESSAGES.teamNotActive);
}

const BUSY = new Set<PlanTask["status"]>(["running", "waiting_node"]);

// ─── Strumenti ──────────────────────────────────────────────────────────────

async function readPlan(ctx: LeadContext): Promise<ToolResult> {
  // Con il lavoro su branch unico: numero, stato, branch, PR unite e compito con codice in fila
  return done(planForModel(await getPlan(ctx.instanceId), await workSummary(ctx.instanceId), await taskPulls(ctx.instanceId)));
}

/**
 * Contenuto dell'ultima proposta di piano (`plan`/`plan_change`) rifiutata dall'utente (con `decided_by`: non quelle superate
 * da una nuova proposta o chiuse con la squadra), letto dalla sua versione in `team_plan_versions`.
 */
async function lastRejectedProposal(instanceId: number): Promise<Plan | null> {
  const [row] = await db
    .select({ planVersion: pendingActionsTable.planVersion })
    .from(pendingActionsTable)
    .where(
      and(
        eq(pendingActionsTable.teamInstanceId, instanceId),
        inArray(pendingActionsTable.kind, ["plan", "plan_change"]),
        eq(pendingActionsTable.status, "rejected"),
        isNotNull(pendingActionsTable.decidedBy),
      ),
    )
    .orderBy(desc(pendingActionsTable.decidedAt), desc(pendingActionsTable.id))
    .limit(1);
  if (row?.planVersion == null) return null;
  const [version] = await db
    .select({ plan: teamPlanVersionsTable.plan })
    .from(teamPlanVersionsTable)
    .where(and(eq(teamPlanVersionsTable.instanceId, instanceId), eq(teamPlanVersionsTable.version, row.planVersion)))
    .limit(1);
  return version?.plan ?? null;
}

/** Esito di una transazione di `proponi_piano`. */
type ProposeOutcome =
  | { kind: "changed" }
  | { kind: "patched" }
  | { kind: "approved"; version: number; withdrawn: number }
  | { kind: "proposed"; version: number; number: number }
  | { kind: "notQueued"; version: number; message: string };

/** Annulla la transazione di `proponi_piano` quando la voce non si può accodare (nulla resta scritto). */
class NotQueuedError extends Error {
  constructor(
    readonly version: number,
    message: string,
  ) {
    super(message);
    this.name = "NotQueuedError";
  }
}

/**
 * `proponi_piano`: senza versione approvata → versione `proposed` + voce `plan`; con versione approvata e modifica
 * rilevante → versione `proposed` + voce `plan_change` con le differenze; modifica non rilevante → solo i punti
 * aperti sul posto (o, se la riga corrente non è la versione approvata, versione nuova già approvata: una proposta
 * aperta è ritirata). Tutto in una transazione con l'ordine dei lock instance → PLAN → pending_actions: squadra
 * ancora `active`, PLAN invariato dalla lettura, voci di piano aperte rifiutate («superata da una nuova proposta»),
 * versione nuova e voce in coda insieme (una chiusura concorrente si serializza: o prima o dopo, mai a metà).
 */
async function proposePlan(ctx: LeadContext, args: Record<string, unknown>): Promise<ToolResult> {
  const parsed = ProposeSchema.safeParse(args);
  if (!parsed.success) return fail(LEAD_MESSAGES.invalidArgs(zodDetail(parsed.error)));
  const input = parsed.data;
  const keys = new Set(ctx.roleKeys);
  const seen = new Set<string>();
  for (const task of input.tasks) {
    if (!keys.has(task.roleKey)) return fail(PLAN_MESSAGES.roleMissing(task.roleKey));
    if (task.id !== undefined) {
      if (seen.has(task.id)) return fail(PLAN_MESSAGES.duplicateTask(task.id));
      seen.add(task.id);
    }
  }

  // Letture dal pool fuori dalla transazione; sotto lock si verifica che il PLAN non sia cambiato nel frattempo
  const current = await getPlan(ctx.instanceId);
  const approved = await getApprovedPlan(ctx.instanceId, current);
  const executions = await lastExecutions(ctx.instanceId);
  const knownIds = new Set([...current.tasks.map((t) => t.id), ...(approved?.tasks ?? []).map((t) => t.id)]);
  if (input.tasks.some((t) => t.id !== undefined && !knownIds.has(t.id))) return fail(LEAD_MESSAGES.unknownTaskId);
  // Id nuovi oltre a quelli del PLAN e delle esecuzioni passate: un compito nuovo non eredita l'esito di uno vecchio
  const usedIds = [...knownIds, ...executions.keys()].map((id) => ({ id }) as PlanTask);
  const fresh = nextTaskIds({ ...current, tasks: usedIds }, input.tasks.filter((t) => t.id === undefined).length);
  const tasks: PlanTask[] = input.tasks.map((t) => ({
    id: t.id ?? fresh.shift()!,
    title: t.title,
    roleKey: t.roleKey,
    instructions: t.instructions,
    ...(t.issue ? { issue: t.issue } : {}),
    status: "planned",
    outcome: null,
  }));
  const draft: Plan = { objective: input.objective, constraints: input.constraints, openPoints: input.openPoints, tasks, manualActions: current.manualActions };
  const relevant = approved === null || isRelevantChange(approved, draft);
  const kind = approved === null ? "plan" : "plan_change";
  const changes = diffSummary(approved, draft);
  const approvedTasks = new Map((approved?.tasks ?? []).map((t) => [t.id, t]));
  // Freni contro le riproposte a vuoto (salvo che l'utente abbia scritto nel turno): dopo una decisione senza nota il PLAN
  // approvato non si riscrive, e una proposta uguale a quella appena rifiutata dall'utente non torna in coda
  if (relevant && !ctx.userRequested) {
    if (approved !== null && ctx.decisionOnly) return fail(LEAD_MESSAGES.proposeAfterDecision);
    const rejected = await lastRejectedProposal(ctx.instanceId);
    if (rejected && sameProposalContent(rejected, draft)) return fail(LEAD_MESSAGES.sameAsRejected);
  }

  let outcome: ProposeOutcome;
  try {
    outcome = await db.transaction(async (tx): Promise<ProposeOutcome> => {
      await lockActiveInstance(tx, ctx.instanceId);
      const locked = await getPlanForUpdate(ctx.instanceId, tx);
      if (locked.version !== current.version || locked.status !== current.status || locked.approvedVersion !== current.approvedVersion) {
        return { kind: "changed" };
      }
      if (!relevant && locked.version === locked.approvedVersion) {
        await patchPlan(ctx.instanceId, { openPoints: draft.openPoints }, tx);
        return { kind: "patched" };
      }
      // Stato ed esito dei compiti restano quelli registrati: dalla riga corrente, altrimenti dall'ultima esecuzione o
      // dalla versione approvata (un compito tolto da una proposta e poi rimesso non torna `planned`); i nuovi `planned`
      const prev = new Map(locked.tasks.map((t) => [t.id, t]));
      const merged = draft.tasks.map((t) => {
        const old = prev.get(t.id) ?? executions.get(t.id) ?? approvedTasks.get(t.id);
        return old ? { ...t, status: old.status, outcome: old.outcome } : t;
      });
      const view = await writePlanVersion(ctx.instanceId, { ...draft, tasks: merged, manualActions: locked.manualActions }, relevant ? "proposed" : "approved", tx);
      const decidedAt = new Date();
      const withdrawn = await tx
        .update(pendingActionsTable)
        .set({ status: "rejected", decisionNote: LEAD_MESSAGES.superseded, decidedAt, finishedAt: decidedAt })
        .where(
          and(
            eq(pendingActionsTable.teamInstanceId, ctx.instanceId),
            inArray(pendingActionsTable.kind, ["plan", "plan_change"]),
            eq(pendingActionsTable.status, "pending"),
          ),
        )
        .returning({ id: pendingActionsTable.id });
      if (!relevant) {
        if (withdrawn.length > 0) {
          await emitEvent({ instanceId: ctx.instanceId, type: "piano_proposto", bulletin: LEAD_MESSAGES.withdrawn }, tx);
        }
        return { kind: "approved", version: view.version, withdrawn: withdrawn.length };
      }

      const summary = (kind === "plan" ? `PLAN della squadra ${ctx.teamName}: ${draft.tasks.length} compiti` : `Modifica del PLAN della squadra ${ctx.teamName}: ${changes}`).slice(0, MAX_SUMMARY);
      const queued = await enqueuePlanItem(
        {
          userId: ctx.userId,
          instanceId: ctx.instanceId,
          kind,
          planVersion: view.version,
          recipient: ctx.teamName,
          summary,
          detail: {
            planVersion: view.version,
            objective: draft.objective,
            constraints: draft.constraints,
            tasks: draft.tasks.map((t) => ({ id: t.id, title: t.title, roleKey: t.roleKey })),
            ...(kind === "plan_change" ? { changes } : {}),
          },
        },
        tx,
      );
      if (!queued.ok) throw new NotQueuedError(view.version, queued.message);
      await emitEvent(
        {
          instanceId: ctx.instanceId,
          type: "piano_proposto",
          bulletin:
            kind === "plan"
              ? `Piano proposto (versione ${view.version}): approva o rifiuta la voce n. ${queued.number}.`
              : `Modifica del piano proposta (versione ${view.version}): approva o rifiuta la voce n. ${queued.number}.`,
          detail: kind === "plan" ? draft.objective : changes,
        },
        tx,
      );
      return { kind: "proposed", version: view.version, number: queued.number };
    });
  } catch (err) {
    if (!(err instanceof NotQueuedError)) throw err;
    outcome = { kind: "notQueued", version: err.version, message: err.message };
  }

  switch (outcome.kind) {
    case "changed":
      return fail(LEAD_MESSAGES.planChanged);
    case "patched":
      return done("nessuna modifica rilevante: punti aperti aggiornati senza approvazione");
    case "approved":
      return done(
        outcome.withdrawn > 0
          ? `nessuna modifica rilevante rispetto al piano approvato: proposta aperta ritirata, versione ${outcome.version} approvata`
          : `nessuna modifica rilevante rispetto al piano approvato: versione ${outcome.version} approvata senza nuova richiesta`,
      );
    case "notQueued":
      // Nulla è stato scritto (transazione annullata): l'utente lo sa dal bollettino, il capo dal risultato
      logger.warn({ instanceId: ctx.instanceId }, "Piano proposto dal capo non accodato");
      await emitEvent({ instanceId: ctx.instanceId, type: "bloccato", bulletin: `Piano non proposto: ${outcome.message}` });
      return fail(LEAD_MESSAGES.notQueued(outcome.message));
    case "proposed":
      // Squadra di un ciclo di evoluzione attivo: il ciclo approva da solo il PLAN (spec §15.8)
      if (await autoApprovePlanItem(ctx.instanceId, ctx.userId, outcome.number)) {
        return done(`piano proposto (versione ${outcome.version}) e approvato dal ciclo di evoluzione (voce n. ${outcome.number}): assegna i compiti pronti con assegna_compito`);
      }
      return done(`piano proposto (versione ${outcome.version}): voce n. ${outcome.number} in attesa dell'approvazione dell'utente`);
  }
}

/** `aggiorna_piano`: punti aperti, azioni manuali e stato/esito dei compiti, sulla riga corrente bloccata. */
async function updatePlan(ctx: LeadContext, args: Record<string, unknown>): Promise<ToolResult> {
  const parsed = UpdateSchema.safeParse(args);
  if (!parsed.success) return fail(LEAD_MESSAGES.invalidArgs(zodDetail(parsed.error)));
  const input = parsed.data;
  await db.transaction(async (tx) => {
    await lockActiveInstance(tx, ctx.instanceId);
    const locked = await getPlanForUpdate(ctx.instanceId, tx);
    const byId = new Map(locked.tasks.map((t) => [t.id, t]));
    for (const change of input.tasks ?? []) {
      const task = byId.get(change.id);
      if (!task) throw new LeadToolError(LEAD_MESSAGES.taskNotFound(change.id));
      if (BUSY.has(task.status)) throw new LeadToolError(LEAD_MESSAGES.taskBusy(change.id));
      // Un compito finito non si riapre da qui: tornando planned, blocked o failed si potrebbe riassegnare con lo stesso id
      // (un'esecuzione riuscita azzera il freno dei 3 fallimenti), quindi si rifà con un compito nuovo proposto nel PLAN.
      // L'esito si può ancora correggere; la correzione del PLAN dall'utente (PUT …/plan) resta libera
      if (task.status === "done" && change.status !== undefined && change.status !== "done") {
        throw new LeadToolError(LEAD_MESSAGES.taskAlreadyDone(change.id));
      }
    }
    let manualActions: ManualAction[] | undefined;
    if (input.manualActions) {
      const existing = new Map(locked.manualActions.map((a) => [a.id, a]));
      const fresh = nextActionIds(locked.manualActions, input.manualActions.length);
      const now = new Date().toISOString();
      manualActions = input.manualActions.map((a, i) => {
        const old = a.id !== undefined ? existing.get(a.id) : undefined;
        // Un'azione già segnata come fatta (dall'utente) resta fatta
        const isDone = (old?.done ?? false) || (a.done ?? false);
        return { id: old?.id ?? fresh[i]!, text: a.text, done: isDone, doneAt: isDone ? (old?.doneAt ?? now) : null };
      });
    }
    await patchPlan(
      ctx.instanceId,
      {
        ...(input.openPoints ? { openPoints: input.openPoints } : {}),
        ...(manualActions ? { manualActions } : {}),
        ...(input.tasks ? { tasks: input.tasks } : {}),
      },
      tx,
    );
  });
  return done("piano aggiornato");
}

/** Quante esecuzioni recenti si leggono per trovare le ultime 3 non dovute all'ambiente. */
const BRAKE_LOOKBACK = 30;

/**
 * Freno ai tentativi: ultime 3 esecuzioni tutte fallite o bloccate, o 3 CI rosse di fila sulla PR del compito. Le esecuzioni
 * finite male per l'ambiente (`isEnvironmentFailure`) si saltano: non contano e non azzerano il conto.
 */
async function failureBrake(instanceId: number, taskId: string): Promise<boolean> {
  const rows = await db
    .select({ status: teamTasksTable.status, outcome: teamTasksTable.outcome, error: teamTasksTable.error })
    .from(teamTasksTable)
    .where(and(eq(teamTasksTable.instanceId, instanceId), eq(teamTasksTable.planTaskId, taskId)))
    .orderBy(desc(teamTasksTable.id))
    .limit(BRAKE_LOOKBACK);
  const bad = (r: (typeof rows)[number]) => r.status === "failed" || r.status === "blocked";
  const recent = rows.filter((r) => !(bad(r) && (isEnvironmentFailure(r.outcome) || isEnvironmentFailure(r.error)))).slice(0, MAX_TASK_FAILURES);
  if (recent.length === MAX_TASK_FAILURES && recent.every(bad)) return true;
  // Stesso freno per il giro «CI rossa → riassegna»: l'esecuzione resta `done`, le CI rosse di fila le conta la sorveglianza
  const [code] = await db
    .select({ ciFailures: teamCodeTasksTable.ciFailures })
    .from(teamCodeTasksTable)
    .where(and(eq(teamCodeTasksTable.instanceId, instanceId), eq(teamCodeTasksTable.planTaskId, taskId)))
    .limit(1);
  return code !== undefined && code.ciFailures >= MAX_TASK_FAILURES;
}

/**
 * Tetti sulle esecuzioni recenti di un compito del PLAN (revisione I22), che valgono anche per gli esiti d'ambiente saltati da
 * `failureBrake`: al più `MAX_ENV_FAILURES_PER_HOUR` esecuzioni finite per l'ambiente (fallite o bloccate, per `finished_at`)
 * nell'ultima ora e al più `MAX_TASK_RUNS_PER_DAY` esecuzioni create nelle ultime 24 ore, qualunque esito. Le esecuzioni
 * annullate non contano. Restituisce il messaggio fisso del rifiuto, o null.
 */
async function runBrake(instanceId: number, taskId: string, now: Date = new Date()): Promise<string | null> {
  const hourAgo = new Date(now.getTime() - ENV_FAILURE_WINDOW_MS);
  const dayAgo = new Date(now.getTime() - TASK_RUNS_WINDOW_MS);
  const rows = await db
    .select({ status: teamTasksTable.status, outcome: teamTasksTable.outcome, error: teamTasksTable.error, createdAt: teamTasksTable.createdAt, finishedAt: teamTasksTable.finishedAt })
    .from(teamTasksTable)
    .where(
      and(
        eq(teamTasksTable.instanceId, instanceId),
        eq(teamTasksTable.planTaskId, taskId),
        ne(teamTasksTable.status, "cancelled"),
        or(gte(teamTasksTable.createdAt, dayAgo), gte(teamTasksTable.finishedAt, hourAgo)),
      ),
    );
  const envFailures = rows.filter(
    (r) =>
      (r.status === "failed" || r.status === "blocked") &&
      r.finishedAt !== null &&
      r.finishedAt >= hourAgo &&
      (isEnvironmentFailure(r.outcome) || isEnvironmentFailure(r.error)),
  ).length;
  if (envFailures >= MAX_ENV_FAILURES_PER_HOUR) return LEAD_MESSAGES.tooManyEnvFailures;
  if (rows.filter((r) => r.createdAt >= dayAgo).length >= MAX_TASK_RUNS_PER_DAY) return LEAD_MESSAGES.tooManyRuns;
  return null;
}

/**
 * `assegna_compito`: solo un compito del PLAN approvato in stato planned, blocked o failed, e non se le sue ultime 3
 * esecuzioni sono tutte fallite o bloccate o se la sua PR ha avuto 3 CI rosse di fila (`team_code_tasks.ci_failures`), né oltre
 * i tetti di `runBrake` (ambiente nell'ultima ora, esecuzioni nelle 24 ore). In un turno nato da un messaggio dell'utente i freni
 * non valgono per la prima assegnazione di ciascun compito nel turno (`TurnLeadContext.granted`). Lo stato della squadra lo
 * verifica startTask con la riga della squadra bloccata («la squadra non è attiva»).
 */
async function assignTask(ctx: TurnLeadContext, args: Record<string, unknown>): Promise<ToolResult> {
  const parsed = AssignSchema.safeParse(args);
  if (!parsed.success) return fail(LEAD_MESSAGES.invalidArgs(zodDetail(parsed.error)));
  const { taskId } = parsed.data;
  // Solo allegati non eliminati di questa squadra; ripetizioni tolte, ordine per id
  const attachmentIds = [...new Set(parsed.data.attachments ?? [])].sort((a, b) => a - b);
  const existing = await existingAttachmentIds(ctx.instanceId, attachmentIds);
  const missing = attachmentIds.find((id) => !existing.has(id));
  if (missing !== undefined) return fail(ATTACHMENT_MESSAGES.missing(missing));
  const current = await getPlan(ctx.instanceId);
  const approved = await getApprovedPlan(ctx.instanceId, current);
  if (!approved?.tasks.some((t) => t.id === taskId)) return fail(TASK_MESSAGES.notInPlan);
  const status = current.tasks.find((t) => t.id === taskId)?.status ?? "planned";
  if (BUSY.has(status)) return fail(TASK_MESSAGES.alreadyActive);
  if (status === "done") return fail(TASK_MESSAGES.notInPlan);
  // Freni ai tentativi: dopo 3 esecuzioni di fila finite male, 3 fermate dall'ambiente in un'ora o 6 esecuzioni in un giorno
  // il capo deve passare la mano all'utente. Un messaggio dell'utente nel turno vale come sua decisione di riprovare: la prima
  // assegnazione del compito nel turno passa, poi i freni tornano a valere (anche nello stesso turno, se l'esecuzione concessa
  // finisce subito: un compito d'ambiente si chiude in pochi secondi). Il turno dopo, senza un nuovo messaggio, ha i freni
  const granted = ctx.userRequested === true && !ctx.granted.has(taskId);
  if (!granted) {
    if (await failureBrake(ctx.instanceId, taskId)) return fail(LEAD_MESSAGES.tooManyFailures);
    const limit = await runBrake(ctx.instanceId, taskId);
    if (limit !== null) return fail(limit);
  }
  // Lavoro su branch unico: un compito di un ruolo che scrive codice apre (o riusa) il lavoro e va in fila
  let guard: Parameters<typeof startTask>[3] = {};
  const [instance] = await db.select().from(teamInstancesTable).where(eq(teamInstancesTable.id, ctx.instanceId)).limit(1);
  const roleKey = approved.tasks.find((t) => t.id === taskId)!.roleKey;
  // Un compito con una PR di prima della 3b (verso il base) continua come prima: niente lavoro né fila
  if (instance && roleWritesCode(instance, roleKey) && !(await isLegacyCodeTask(ctx.instanceId, taskId))) {
    let work;
    try {
      work = await ensureWorkForCodeTask(instance);
    } catch (err) {
      if (err instanceof WorkError) return fail(err.message);
      const message = codeErrorMessage(err);
      if (message !== null) return fail(message);
      throw err;
    }
    if (work.status !== "open") return fail(WORK_MESSAGES.workNotOpen);
    guard = {
      guard: async (tx) => {
        const blocked = await codeQueueBlock(instance, work.id, tx, taskId);
        if (blocked) throw new TeamRuleError(blocked);
      },
    };
  }
  try {
    const row = await startTask(ctx.instanceId, taskId, attachmentIds, guard);
    // Il tentativo concesso dal messaggio dell'utente è usato: una nuova assegnazione nello stesso turno ha i freni
    ctx.granted.add(taskId);
    return done(
      row.status === "waiting_node"
        ? `compito ${taskId} assegnato al ruolo ${row.roleKey}: in attesa del nodo locale`
        : `compito ${taskId} assegnato al ruolo ${row.roleKey}: l'esito arriverà in un turno successivo`,
    );
  } catch (err) {
    if (err instanceof InstanceError || err instanceof TeamRuleError) return fail(err.message);
    throw err;
  }
}

const MAX_APP_PLAN_ITEMS = 100;
const MAX_APP_PLAN_CHARS = 20_000;

/**
 * `leggi_piano_app`: voci approvate del piano dell'App di riferimento (sola lettura). Le voci con l'issue chiusa sono
 * già fatte (o scartate su GitHub): non si offrono al capo e le loro chiavi escono dalle dipendenze delle altre.
 */
async function readAppPlan(ctx: LeadContext): Promise<ToolResult> {
  const [instance] = await db.select({ refAppId: teamInstancesTable.refAppId }).from(teamInstancesTable).where(eq(teamInstancesTable.id, ctx.instanceId)).limit(1);
  if (!instance) return fail(LEAD_MESSAGES.noAppPlan);
  const analysisId = await latestCompletedAnalysisId(instance.refAppId);
  if (analysisId === null) return fail(LEAD_MESSAGES.noAppPlan);
  const approved = (await loadPlanItems(analysisId, instance.refAppId)).filter((i) => i.status === "approved");
  const closedKeys = new Set(
    approved.filter((i) => i.issueState === "closed" && i.chapter === "completion").map((i) => completionData(i).key),
  );
  const items = approved.filter((i) => i.issueState !== "closed").slice(0, MAX_APP_PLAN_ITEMS);
  const view = items.map((item) => {
    const p = (item.payload ?? {}) as Record<string, unknown>;
    const completion = item.chapter === "completion" ? completionData(item) : null;
    const title = typeof p["title"] === "string" ? p["title"] : typeof p["path"] === "string" ? `${typeof p["method"] === "string" ? `${p["method"]} ` : ""}${p["path"]}` : item.ref;
    return {
      id: item.id,
      chapter: item.chapter,
      key: completion?.key ?? null,
      title,
      phase: completion ? completion.phase : null,
      priority: typeof p["priority"] === "number" ? p["priority"] : null,
      dependsOn: (completion?.dependsOn ?? []).filter((k) => !closedKeys.has(k)),
      issue: item.issueNumber !== null && item.issueNumber !== undefined ? { number: item.issueNumber, state: item.issueState ?? "open" } : null,
    };
  });
  while (view.length > 0 && JSON.stringify(view).length > MAX_APP_PLAN_CHARS) view.pop();
  return done(JSON.stringify(view));
}

/** `leggi_esito`: ultima esecuzione del compito. */
async function readOutcome(ctx: LeadContext, args: Record<string, unknown>): Promise<ToolResult> {
  const parsed = TaskIdSchema.safeParse(args);
  if (!parsed.success) return fail(LEAD_MESSAGES.invalidArgs(zodDetail(parsed.error)));
  const [row] = await db
    .select()
    .from(teamTasksTable)
    .where(and(eq(teamTasksTable.instanceId, ctx.instanceId), eq(teamTasksTable.planTaskId, parsed.data.taskId)))
    .orderBy(desc(teamTasksTable.id))
    .limit(1);
  if (!row) return fail(LEAD_MESSAGES.noExecution(parsed.data.taskId));
  // Consultazioni e messaggi ai colleghi dell'esecuzione (dati, troncati)
  const colleagues = (await roleMessagesOfTasks([row.id])).map((m) => ({
    kind: m.kind === "consult" ? "consultazione" : "messaggio",
    to: m.toRole,
    status: m.status,
    text: m.text.slice(0, 500),
    answer: m.answer === null ? null : m.answer.slice(0, 1_000),
  }));
  // Esito, dettaglio e scambi li scrive un ruolo (o Claude Code sul Mac): sempre in un blocco di dati delimitato
  return done(
    dataBlock(
      `Esito dell'ultima esecuzione del compito ${row.planTaskId}`,
      JSON.stringify({
        taskId: row.planTaskId,
        roleKey: row.roleKey,
        status: row.status,
        outcome: row.outcome,
        detail: row.detail === null ? null : row.detail.slice(0, MAX_RESULT_DETAIL),
        error: row.error,
        ...(colleagues.length > 0 ? { colleagues } : {}),
      }),
    ),
  );
}

/** `segnala`: evento nel bollettino; `azione_manuale_richiesta` aggiunge anche l'azione al PLAN. */
async function signal(ctx: LeadContext, args: Record<string, unknown>): Promise<ToolResult> {
  const parsed = SignalSchema.safeParse(args);
  if (!parsed.success) return fail(LEAD_MESSAGES.invalidArgs(zodDetail(parsed.error)));
  const input = parsed.data;
  await db.transaction(async (tx) => {
    await lockActiveInstance(tx, ctx.instanceId);
    if (input.type === "azione_manuale_richiesta") {
      const locked = await getPlanForUpdate(ctx.instanceId, tx);
      if (locked.manualActions.length >= 30) throw new LeadToolError(LEAD_MESSAGES.tooManyManualActions);
      const [id] = nextActionIds(locked.manualActions, 1);
      await patchPlan(ctx.instanceId, { manualActions: [...locked.manualActions, { id: id!, text: input.bulletin, done: false, doneAt: null }] }, tx);
    }
    await emitEvent({ instanceId: ctx.instanceId, type: input.type, bulletin: input.bulletin, ...(input.detail ? { detail: input.detail } : {}) }, tx);
  });
  return done("segnalazione registrata nel bollettino");
}

/** Squadra attiva (con la riga bloccata il tempo del controllo): altrimenti «la squadra non è attiva». */
async function lockActiveInstanceOnce(instanceId: number): Promise<void> {
  await db.transaction(async (tx) => {
    await lockActiveInstance(tx, instanceId);
  });
}

/** `chiudi_lavoro`: evento `lavoro_finito` (la squadra resta attiva finché l'utente non la chiude). */
async function closeWork(ctx: LeadContext, args: Record<string, unknown>): Promise<ToolResult> {
  const parsed = CloseWorkSchema.safeParse(args);
  if (!parsed.success) return fail(LEAD_MESSAGES.invalidArgs(zodDetail(parsed.error)));
  // Lavoro su branch unico: un solo «Lavoro finito» per lavoro, poi versione di prova e «Porta in produzione»
  const work = await getOpenWork(ctx.instanceId);
  if (work && work.status !== "open") return fail(WORK_MESSAGES.alreadyClosed);
  if (work) {
    const [instance] = await db.select().from(teamInstancesTable).where(eq(teamInstancesTable.id, ctx.instanceId)).limit(1);
    // Un compito con codice ancora in corso finirebbe fuori dal lavoro: si chiude dopo il suo esito
    if (instance && (await writerTaskActive(instance))) return fail(WORK_MESSAGES.closeBusy);
    // Una PR con la CI in corso o verde sta per entrare nel lavoro: chiuderlo ora la lascerebbe fuori dal rilascio
    if (await workPullPending(work.id)) return fail(WORK_MESSAGES.closePullPending);
    if (hasMissingPull(ctx.instanceId)) return fail(WORK_MESSAGES.closePullMissing);
    await lockActiveInstanceOnce(ctx.instanceId);
    const { result, release } = await closeTeamWork(ctx.instanceId, { fromLead: true, bulletin: parsed.data.bulletin });
    if (result === "already") return fail(WORK_MESSAGES.alreadyClosed);
    if (result === "abandoned") return done(WORK_MESSAGES.closedAbandoned);
    // La voce può non essere entrata in coda (coda piena, accesso perso, GitHub fermo): il capo riceve il motivo vero,
    // Botcave riprova a ogni giro della sorveglianza
    const reason = release === null ? null : releaseBlockReason(release);
    return done(reason === null ? WORK_MESSAGES.closedQueued : WORK_MESSAGES.releasePending(reason));
  }
  await db.transaction(async (tx) => {
    await lockActiveInstance(tx, ctx.instanceId);
    await emitEvent({ instanceId: ctx.instanceId, type: "lavoro_finito", bulletin: parsed.data.bulletin }, tx);
  });
  return done("lavoro dichiarato finito: l'utente chiuderà la squadra");
}

const HANDLERS: Record<string, (ctx: TurnLeadContext, args: Record<string, unknown>) => Promise<ToolResult>> = {
  leggi_piano: readPlan,
  proponi_piano: proposePlan,
  aggiorna_piano: updatePlan,
  assegna_compito: assignTask,
  leggi_esito: readOutcome,
  leggi_piano_app: readAppPlan,
  segnala: signal,
  chiudi_lavoro: closeWork,
  // Offerto solo al capo con `code: merge` (turn-runner.ts): i controlli stanno in mergeTeamPull
  unisci_pr: (ctx, args) => mergeTeamPull(ctx.instanceId, args),
};

/**
 * Esecutore degli strumenti interni del capo: un errore atteso torna al modello, uno inatteso diventa un messaggio fisso.
 * Si crea uno per turno: lo stato del turno (tentativi concessi dall'utente) vive nell'esecutore.
 */
export function leadToolHandler(ctx: LeadContext): InternalHandler {
  const turnCtx: TurnLeadContext = { ...ctx, granted: new Set() };
  return async (tool, args) => {
    const handler = HANDLERS[tool.name];
    if (!handler) return fail(LEAD_MESSAGES.unknownTool);
    try {
      return await handler(turnCtx, args);
    } catch (err) {
      if (err instanceof LeadToolError) return fail(err.message);
      if (err instanceof z.ZodError) return fail(LEAD_MESSAGES.invalidArgs(zodDetail(err)));
      logger.error({ instanceId: ctx.instanceId, tool: tool.name, errName: errName(err) }, "Strumento del capo non riuscito");
      return fail(`errore interno nello strumento ${tool.name}`);
    }
  };
}
