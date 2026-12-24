import { appsTable, db, pendingActionStepsTable, pendingActionsTable, teamInstancesTable, usersTable } from "@workspace/db";
import { ORG_MESSAGES } from "../org/messages";
import { and, count, eq, sql } from "drizzle-orm";
import { logger } from "../logger";
import { isUniqueViolation } from "../pg-errors";
import { encryptSecret } from "../secrets";
import { maskArgsWithSchema } from "../tools/sensitive";
import type { CatalogTool } from "../tools/types";
import type { ProposalInput } from "./proposal";
import { checkQueuedText } from "./text-check";

// Coda delle azioni L2: una chiamata a uno strumento che richiede conferma non si esegue, diventa una
// voce `pending` con un numero progressivo per utente. Gli argomenti si salvano cifrati (per
// l'esecuzione all'approvazione) e oscurati (per mostrarli). L'esecuzione e la decisione stanno altrove.

export const MAX_PENDING_PER_USER = 50;
export const TOO_MANY_PENDING_MESSAGE = "troppe azioni in attesa di conferma";

// Tentativi di numerazione: due accodamenti concorrenti dello stesso utente possono leggere lo stesso
// massimo; il secondo viola l'unico (user_id, number) e riprova con il numero successivo
const NUMBER_ATTEMPTS = 5;
const NUMBER_CONSTRAINT = "pending_actions_user_number_unique";

export type EnqueueResult = { ok: true; number: number } | { ok: false; message: string };

/** Giorni dopo l'ultimo scarto per coda piena in cui «Oggi» mostra l'avviso; dopo, il conteggio riparte da 1. */
export const QUEUE_DROP_WINDOW_DAYS = 7;

/**
 * Registra un'azione scartata perché «Da confermare» era piena (MAX_PENDING_PER_USER voci): il conteggio dell'episodio
 * cresce finché gli scarti arrivano a meno di 7 giorni l'uno dall'altro, poi riparte da 1. Lo legge `GET
 * /dashboard/stats`. Non lancia mai: un errore qui non deve cambiare l'esito dell'accodamento.
 */
export async function recordQueueDrop(userId: number): Promise<void> {
  try {
    await db
      .update(usersTable)
      .set({
        queueFullDrops: sql`case when ${usersTable.queueFullLastAt} is null
          or ${usersTable.queueFullLastAt} < now() - ${QUEUE_DROP_WINDOW_DAYS} * interval '1 day'
          then 1 else ${usersTable.queueFullDrops} + 1 end`,
        queueFullLastAt: sql`now()`,
      })
      .where(eq(usersTable.id, userId));
  } catch (err) {
    logger.error({ userId, errName: err instanceof Error ? err.name : typeof err }, "Scarto per coda piena non registrato");
  }
}

export interface EnqueueInput {
  userId: number;
  appId: number;
  agentId: number | null;
  runId: number | null;
  tool: CatalogTool;
  args: Record<string, unknown>;
  recipient: string;
  summary: string;
  teamInstanceId?: number | null;
}

export async function enqueueAction(input: EnqueueInput): Promise<EnqueueResult> {
  // Controllo sugli argomenti oscurati: i valori x-sensitive non si controllano né si citano nei problemi
  const argsPublic = maskArgsWithSchema(input.tool.paramsSchema, input.args);
  const checked = argsPublic !== null && typeof argsPublic === "object" ? (argsPublic as Record<string, unknown>) : {};
  const problems = checkQueuedText({ recipient: input.recipient, summary: input.summary, args: checked });
  if (problems.length > 0) return { ok: false, message: `testo non pronto: ${problems.join("; ")}` };

  const argsEnc = encryptSecret(JSON.stringify(input.args));
  return insertQueued(
    input.userId,
    {
      appId: input.appId,
      toolId: input.tool.id,
      runId: input.runId,
      agentId: input.agentId,
      teamInstanceId: input.teamInstanceId ?? null,
      argsEnc,
      argsPublic,
      recipient: input.recipient,
      summary: input.summary,
    },
    db,
    true,
  );
}

type QueuedValues = Omit<typeof pendingActionsTable.$inferInsert, "userId" | "number">;

/** Esecutore delle scritture in coda: il pool o una transazione aperta dal chiamante. */
export type QueueExecutor = Pick<typeof db, "select" | "insert" | "transaction">;

/**
 * Organizzazione della voce (spec organizzazioni §4.2, copia scritta alla creazione): quella data, altrimenti quella della
 * squadra, altrimenti quella dell'App. Null se non si ricava: la voce non si accoda (non la vedrebbe nessuno).
 */
async function queueOrganization(values: QueuedValues, executor: QueueExecutor): Promise<number | null> {
  if (values.organizationId != null) return values.organizationId;
  if (values.teamInstanceId != null) {
    // La squadra sta nell'organizzazione della sua App di riferimento: quella vale se la riga della squadra non la porta
    const [team] = await executor
      .select({ organizationId: teamInstancesTable.organizationId, refOrganizationId: appsTable.organizationId })
      .from(teamInstancesTable)
      .leftJoin(appsTable, eq(appsTable.id, teamInstancesTable.refAppId))
      .where(eq(teamInstancesTable.id, values.teamInstanceId))
      .limit(1);
    const organizationId = team?.organizationId ?? team?.refOrganizationId ?? null;
    if (organizationId !== null) return organizationId;
  }
  if (values.appId != null) {
    const [app] = await executor.select({ organizationId: appsTable.organizationId }).from(appsTable).where(eq(appsTable.id, values.appId)).limit(1);
    if (app?.organizationId != null) return app.organizationId;
  }
  return null;
}

/**
 * Limite per utente e numerazione progressiva (con nuovo tentativo sull'unico), uguali per ogni tipo di voce. Dentro
 * una transazione del chiamante ogni tentativo d'inserimento è un savepoint: una violazione dell'unico non annulla
 * la transazione intera. Con `recordDrop` una coda piena si registra (`recordQueueDrop`): vale per le voci che nessuno
 * riprova (azioni delle run e delle squadre, piani, merge); fuori dalla transazione del chiamante, che può annullarsi.
 */
async function insertQueued(
  userId: number,
  values: QueuedValues,
  executor: QueueExecutor = db,
  recordDrop = false,
): Promise<EnqueueResult> {
  const [pending] = await executor
    .select({ n: count() })
    .from(pendingActionsTable)
    .where(and(eq(pendingActionsTable.userId, userId), eq(pendingActionsTable.status, "pending")));
  if (Number(pending?.n ?? 0) >= MAX_PENDING_PER_USER) {
    if (recordDrop) {
      // Dentro una transazione del chiamante non si aspetta: la scrittura parte su un'altra connessione.
      if (executor === db) await recordQueueDrop(userId);
      else void recordQueueDrop(userId);
    }
    return { ok: false, message: TOO_MANY_PENDING_MESSAGE };
  }
  const organizationId = await queueOrganization(values, executor);
  if (organizationId === null) {
    logger.warn({ userId, kind: values.kind ?? "action" }, "Voce non accodata: organizzazione non ricavabile");
    return { ok: false, message: ORG_MESSAGES.queueNoOrganization };
  }

  for (let attempt = 1; ; attempt++) {
    try {
      const insert = (ex: QueueExecutor) =>
        ex
          .insert(pendingActionsTable)
          .values({
            ...values,
            organizationId,
            userId,
            // Numero letto e scritto nella stessa istruzione: il massimo dell'utente + 1
            number: sql`(select coalesce(max(${pendingActionsTable.number}), 0) + 1 from ${pendingActionsTable} where ${pendingActionsTable.userId} = ${userId})`,
          })
          .returning({ number: pendingActionsTable.number });
      const [row] = executor === db ? await insert(db) : await executor.transaction((sp) => insert(sp));
      return { ok: true, number: row!.number };
    } catch (err) {
      if (attempt < NUMBER_ATTEMPTS && isUniqueViolation(err, NUMBER_CONSTRAINT)) continue;
      throw err;
    }
  }
}

export interface EnqueuePlanInput {
  userId: number;
  instanceId: number;
  kind: "plan" | "plan_change";
  planVersion: number;
  /** Nome della squadra. */
  recipient: string;
  summary: string;
  detail: Record<string, unknown>;
}

/**
 * Accoda un piano (o una modifica del piano) proposto dal capo di una squadra: stessa coda e numerazione delle azioni.
 * Con `executor` l'inserimento avviene nella transazione del chiamante (insieme alla versione del PLAN).
 */
export async function enqueuePlanItem(input: EnqueuePlanInput, executor: QueueExecutor = db): Promise<EnqueueResult> {
  return insertQueued(input.userId, {
    kind: input.kind,
    teamInstanceId: input.instanceId,
    planVersion: input.planVersion,
    argsEnc: encryptSecret(JSON.stringify(input.detail)),
    argsPublic: input.detail,
    recipient: input.recipient,
    summary: input.summary,
  }, executor, true);
}

export interface EnqueueProposalInput {
  userId: number;
  appId: number;
  agentId: number;
  runId: number;
  /** Nome dell'app. */
  recipient: string;
  proposal: ProposalInput;
  /** Proposta con gli argomenti `x-sensitive` oscurati. */
  publicProposal: Record<string, unknown>;
  steps: { key: string; position: number; toolId: number; summary: string }[];
}

/**
 * Accoda una proposta con più passi: voce `proposal` (stessa coda, limite e numerazione delle azioni) e una riga per
 * passo, nella stessa transazione. Gli argomenti stanno solo in `args_enc`, cifrati.
 */
export async function enqueueProposal(input: EnqueueProposalInput): Promise<EnqueueResult> {
  const result = await db.transaction(async (tx) => {
    const queued = await insertQueued(
      input.userId,
      {
        kind: "proposal",
        appId: input.appId,
        toolId: null,
        agentId: input.agentId,
        runId: input.runId,
        argsEnc: encryptSecret(JSON.stringify(input.proposal)),
        argsPublic: input.publicProposal,
        recipient: input.recipient,
        summary: input.proposal.title,
      },
      tx,
    );
    if (!queued.ok) return queued;
    const [row] = await tx
      .select({ id: pendingActionsTable.id })
      .from(pendingActionsTable)
      .where(and(eq(pendingActionsTable.userId, input.userId), eq(pendingActionsTable.number, queued.number)))
      .limit(1);
    await tx.insert(pendingActionStepsTable).values(
      input.steps.map((s) => ({ pendingActionId: row!.id, key: s.key, position: s.position, toolId: s.toolId, summary: s.summary })),
    );
    return queued;
  });
  // Coda piena: si registra a transazione chiusa.
  if (!result.ok && result.message === TOO_MANY_PENDING_MESSAGE) await recordQueueDrop(input.userId);
  return result;
}

export interface EnqueueMergeInput {
  userId: number;
  instanceId: number;
  /** Repository della PR. */
  recipient: string;
  summary: string;
  detail: Record<string, unknown>;
}

/** Accoda il merge di una PR di una squadra con script `-post` (voce `merge`, senza app né tool; `detail` porta anche `postScripts`). */
export async function enqueueMergeItem(input: EnqueueMergeInput): Promise<EnqueueResult> {
  return insertQueued(
    input.userId,
    {
      kind: "merge",
      teamInstanceId: input.instanceId,
      argsEnc: encryptSecret(JSON.stringify(input.detail)),
      argsPublic: input.detail,
      recipient: input.recipient,
      summary: input.summary,
    },
    db,
    true,
  );
}

export interface EnqueueReleaseInput {
  userId: number;
  instanceId: number;
  /** Repository del lavoro. */
  recipient: string;
  summary: string;
  detail: Record<string, unknown>;
}

/** Accoda «Porta in produzione» di un lavoro su branch unico (voce `release`, squadra, senza app né tool). */
export async function enqueueReleaseItem(input: EnqueueReleaseInput, executor?: QueueExecutor): Promise<EnqueueResult> {
  return insertQueued(
    input.userId,
    {
      kind: "release",
      teamInstanceId: input.instanceId,
      argsEnc: encryptSecret(JSON.stringify(input.detail)),
      argsPublic: input.detail,
      recipient: input.recipient,
      summary: input.summary,
    },
    executor,
  );
}

export interface EnqueueBugInput {
  userId: number;
  appId: number;
  /** Nome dell'app. */
  recipient: string;
  summary: string;
  detail: Record<string, unknown>;
}

/**
 * Accoda una segnalazione di un bug da approvare (voce `bug`, app senza tool): stessa coda, limite e numerazione delle
 * azioni. Con `executor` l'inserimento avviene nella transazione del chiamante (insieme al legame con la segnalazione).
 */
export async function enqueueBugItem(input: EnqueueBugInput, executor: QueueExecutor = db): Promise<EnqueueResult> {
  return insertQueued(
    input.userId,
    {
      kind: "bug",
      appId: input.appId,
      toolId: null,
      argsEnc: encryptSecret(JSON.stringify(input.detail)),
      argsPublic: input.detail,
      recipient: input.recipient,
      summary: input.summary,
    },
    executor,
  );
}

export interface EnqueueAppBootstrapInput {
  userId: number;
  /** Organizzazione in cui nascerà l'App (quella attiva di chi chiede). */
  organizationId: number;
  /** Repository di destinazione. */
  recipient: string;
  summary: string;
  detail: Record<string, unknown>;
}

/**
 * Accoda la nascita di un'App da zero (voce `app_bootstrap`, senza app né tool): stessa coda, limite e numerazione delle
 * azioni. Con `executor` l'inserimento avviene nella transazione del chiamante (insieme alla riga di `app_bootstraps`).
 */
export async function enqueueAppBootstrapItem(input: EnqueueAppBootstrapInput, executor: QueueExecutor = db): Promise<EnqueueResult> {
  return insertQueued(
    input.userId,
    {
      kind: "app_bootstrap",
      appId: null,
      toolId: null,
      organizationId: input.organizationId,
      argsEnc: encryptSecret(JSON.stringify(input.detail)),
      argsPublic: input.detail,
      recipient: input.recipient,
      summary: input.summary,
    },
    executor,
  );
}

export interface EnqueueCatalogChangeInput {
  /** Admin che riceve la voce. */
  userId: number;
  organizationId: number;
  /** App toccata dalla modifica (per App, agenti e tool), altrimenti null. */
  appId: number | null;
  recipient: string;
  summary: string;
  /** Richiesta da rieseguire all'approvazione (metodo, percorso, corpo): cifrata. */
  request: Record<string, unknown>;
  /** Copia leggibile per la coda (stessa richiesta, nessun segreto: le modifiche dei segreti non si propongono). */
  detail: Record<string, unknown>;
}

/**
 * Accoda una proposta di modifica di un catalogo (voce `catalog_change`, senza tool) per un admin dell'organizzazione:
 * stessa coda, limite e numerazione delle azioni. Con `executor` nella transazione del chiamante.
 */
export async function enqueueCatalogChangeItem(input: EnqueueCatalogChangeInput, executor: QueueExecutor = db): Promise<EnqueueResult> {
  return insertQueued(
    input.userId,
    {
      kind: "catalog_change",
      appId: input.appId,
      toolId: null,
      organizationId: input.organizationId,
      argsEnc: encryptSecret(JSON.stringify(input.request)),
      argsPublic: input.detail,
      recipient: input.recipient,
      summary: input.summary,
    },
    executor,
  );
}
