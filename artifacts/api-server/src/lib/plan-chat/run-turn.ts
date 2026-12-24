// Esecuzione dei turni della chat del piano: collega il ciclo puro (`turn.ts`) al DB e al modello.
// `startPlanTurn` risponde subito con il messaggio dell'utente e lancia il turno in background.
// Nei log solo id e conteggi: mai il contenuto dei messaggi.

import { and, asc, desc, eq, inArray, isNull, lt, ne, sql } from "drizzle-orm";
import {
  db,
  analysesTable,
  analysisItemsTable,
  appToolsTable,
  appsTable,
  planConversationsTable,
  planMessagesTable,
  planProposalsTable,
  type AnalysisItem,
  type PlanMessage,
} from "@workspace/db";
import { logger } from "../logger";
import { filterIdCondition } from "../live-work";
import { trackTurn, type StaleTurnFilter } from "../stale-turns";
import { characterBudgetBlock } from "../budget";
import { ProviderError } from "../ai/discovery";
import { ModelAccessError, resolveModel } from "../ai/executor";
import { sliceChars } from "../architect/text";
import {
  PLAN_CHAPTERS,
  buildPlanMessages,
  itemTitle,
  type HistoryMessage,
  type HistoryProposal,
  type OtherAppCard,
  type PlanChapter,
  type PlanItemRow,
} from "./context";
import { itemHash } from "./decide";
import { loadPlanItems, planItemRef } from "./plan-items";

export { latestCompletedAnalysisId, loadPlanItems, planItemRef } from "./plan-items";
import { memoryContextBlock } from "../memory/context";
import { personalInstructionsBlock } from "../characters/personal-instructions";
import {
  INSTRUCTION_PROPOSAL_TOOL,
  InstructionProposer,
  isInstructionProposalTool,
  loadInstructionProposalStatuses,
} from "../characters/instruction-proposals";
import { MEMORY_TOOLS } from "../memory/tools";
import { PLAN_TOOLS, PlanToolRunner, type PlanToolItem } from "./tools";
import { runChatTurn } from "../node-turns/chat-turn";
import { codeAvailability } from "../code-reader/source-cache";
import { CODE_TOOLS, CodeToolRunner, isCodeTool } from "../code-reader/tools";
import { CODE_TURN_LIMITS, STOPPED_TURN_MESSAGE } from "./turn";
import { drainQueued, isTurnOpen } from "../chat-turns/control";
import { turnTotals } from "../chat-turns/totals";
import type { ChatKindSpec } from "../chat-turns/spec";
import { WEB_TOOLS, WebPageReader, isWebTool } from "../web-reader/tool";
import { ARCHITECTURE_CHAT_TOOL, isArchitectureTool, runArchitectureChatTool } from "../architecture/tool";
import { BEST_PRACTICE_TOOLS, BestPracticeSearcher, isBestPracticeTool } from "../best-practice/tool";
import { bestPracticeData, parseToolArgs } from "../best-practice/context";
import { resolveBotNames } from "../apps/bot-names";
import { attachmentNamesByMessage, bindChatAttachments, turnAttachments } from "../chat-attachments/service";
import { historyNote, withAttachmentMessage } from "../chat-attachments/formats";

export const PLAN_MESSAGE_MAX_CHARS = 8_000;
export const INTERRUPTED_TURN_MESSAGE = "Turno interrotto dal riavvio di Botcave: riscrivi il messaggio.";
const NO_MODEL_MESSAGE = "Scegli un modello per la conversazione.";
export const EMPTY_REPLY_MESSAGE = "(nessuna risposta testuale)";
const GENERIC_ERROR_MESSAGE = "Errore nel turno della conversazione.";
const APP_CARD_MAP_MAX_CHARS = 4_000;
const TITLE_MAX_CHARS = 80;

export class TurnBusyError extends Error {
  constructor() {
    super("Un turno della conversazione è già in corso");
    this.name = "TurnBusyError";
  }
}

/**
 * Salva il messaggio dell'utente (con i suoi allegati, già controllati dalla route) e avvia il turno in background. Un
 * solo turno alla volta per conversazione.
 */
export async function startPlanTurn(conversationId: number, content: string, attachmentIds: number[] = []): Promise<PlanMessage> {
  const [conv] = await db
    .update(planConversationsTable)
    .set({ turnStatus: "running", updatedAt: new Date() })
    .where(and(eq(planConversationsTable.id, conversationId), eq(planConversationsTable.turnStatus, "idle")))
    .returning();
  if (!conv) throw new TurnBusyError();

  try {
    const [{ n }] = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(planMessagesTable)
      .where(and(eq(planMessagesTable.conversationId, conversationId), isNull(planMessagesTable.queuedAt)));
    // Messaggio e legame con gli allegati insieme: un allegato non più libero annulla entrambi
    const userMessage = await db.transaction(async (tx) => {
      const [row] = await tx.insert(planMessagesTable).values({ conversationId, role: "user", content }).returning();
      await bindChatAttachments(tx, "plan_chat", conversationId, row!.id, attachmentIds);
      return row!;
    });
    if (n === 0) {
      const title = sliceChars(content.replace(/\s+/g, " ").trim(), TITLE_MAX_CHARS);
      await db.update(planConversationsTable).set({ title }).where(eq(planConversationsTable.id, conversationId));
    }
    const [assistant] = await db
      .insert(planMessagesTable)
      .values({ conversationId, role: "assistant", content: "" })
      .returning();
    void executePlanTurn(conversationId, assistant!.id);
    return userMessage;
  } catch (err) {
    // Il turno non è partito: la conversazione non deve restare bloccata
    await db
      .update(planConversationsTable)
      .set({ turnStatus: "idle" })
      .where(eq(planConversationsTable.id, conversationId))
      .catch(() => {});
    throw err;
  }
}

function toRow(i: AnalysisItem, conversationAnalysisId: number): PlanItemRow {
  const p = (i.payload && typeof i.payload === "object" ? i.payload : {}) as Record<string, unknown>;
  return {
    ref: planItemRef(i, conversationAnalysisId),
    chapter: i.chapter as PlanChapter,
    title: itemTitle(i.chapter as PlanChapter, i.payload),
    phase: typeof p.phase === "number" ? p.phase : null,
    dependsOn: Array.isArray(p.dependsOn) ? p.dependsOn.filter((d): d is string => typeof d === "string") : [],
    effort: typeof p.effort === "string" ? p.effort : null,
    priority: typeof p.priority === "number" ? p.priority : null,
    status: i.status,
    origin: i.origin,
  };
}

async function activeToolNames(appId: number): Promise<string[]> {
  const rows = await db
    .select({ name: appToolsTable.name })
    .from(appToolsTable)
    .where(and(eq(appToolsTable.appId, appId), eq(appToolsTable.status, "active")))
    .orderBy(asc(appToolsTable.name));
  return rows.map((r) => r.name);
}

/**
 * Scheda testuale di un'app per `read_app`: mai indirizzi né segreti. Solo un'App dell'organizzazione dell'App del piano:
 * un'App di un'altra organizzazione non esiste (null, come una inesistente).
 */
async function readAppCard(slug: string, organizationId: number | null): Promise<string | null> {
  if (organizationId === null) return null;
  const [app] = await db.select().from(appsTable).where(and(eq(appsTable.slug, slug), eq(appsTable.organizationId, organizationId)));
  if (!app) return null;
  const tools = await activeToolNames(app.id);
  const [analysis] = await db
    .select({ map: analysesTable.architectureMap })
    .from(analysesTable)
    .where(and(eq(analysesTable.appId, app.id), sql`${analysesTable.architectureMap} is not null`))
    .orderBy(desc(analysesTable.id))
    .limit(1);
  return [
    `App: ${app.name} (${app.slug})`,
    `Descrizione: ${app.functionalDescription ?? app.description ?? "nessuna"}`,
    `Strumenti attivi: ${tools.length > 0 ? tools.join(", ") : "nessuno"}`,
    `Mappa: ${sliceChars(JSON.stringify(analysis?.map ?? null), APP_CARD_MAP_MAX_CHARS)}`,
  ].join("\n");
}

async function loadHistory(conversationId: number, assistantMessageId: number): Promise<HistoryMessage[]> {
  const messages = await db
    .select()
    .from(planMessagesTable)
    // Il messaggio in coda non è ancora partito: fuori dalla cronologia
    .where(and(eq(planMessagesTable.conversationId, conversationId), isNull(planMessagesTable.queuedAt)))
    .orderBy(asc(planMessagesTable.id));
  const proposals = await db
    .select()
    .from(planProposalsTable)
    .where(eq(planProposalsTable.conversationId, conversationId))
    .orderBy(asc(planProposalsTable.id));
  const instructionStatuses = await loadInstructionProposalStatuses("plan_chat", conversationId);
  const attachmentNames = await attachmentNamesByMessage("plan_chat", conversationId);
  const targetIds = proposals.filter((p) => p.payload === null && p.targetItemId !== null).map((p) => p.targetItemId!);
  const targets = targetIds.length > 0 ? await db.select().from(analysisItemsTable).where(inArray(analysisItemsTable.id, targetIds)) : [];
  const targetById = new Map(targets.map((t) => [t.id, t]));

  const titleOf = (p: (typeof proposals)[number]): string => {
    if (p.kind === "page_actions") {
      const page = (p.payload as { page?: unknown } | null)?.page;
      return `Azioni per ${typeof page === "string" ? page : "pagina"}`;
    }
    if (p.payload !== null && p.chapter !== null) return itemTitle(p.chapter as PlanChapter, p.payload);
    const t = p.targetItemId !== null ? targetById.get(p.targetItemId) : undefined;
    return t ? itemTitle(t.chapter as PlanChapter, t.payload) : "voce non più disponibile";
  };

  return messages
    // Fuori il messaggio vuoto del turno in corso (e ogni altro assistant vuoto): la cronologia finisce con l'utente
    .filter((m) => m.id !== assistantMessageId && !(m.role === "assistant" && m.content === ""))
    .map((m) => ({
      role: m.role,
      content: m.content + historyNote(attachmentNames.get(m.id) ?? []),
      proposals: proposals
        .filter((p) => p.messageId === m.id)
        .map((p): HistoryProposal => ({ kind: p.kind as HistoryProposal["kind"], title: titleOf(p), status: p.status })),
      instructionProposals: instructionStatuses.get(m.id) ?? [],
    }));
}

function errorText(err: unknown): string {
  if (err instanceof ProviderError || err instanceof ModelAccessError) return err.message;
  return GENERIC_ERROR_MESSAGE;
}

/** La chat del piano per «Ferma» e «Accoda» (`lib/chat-turns/control.ts`); la pagina non serve. */
export const PLAN_CHAT_SPEC: ChatKindSpec = {
  kind: "plan",
  consumer: "plan_chat",
  conversationsTable: "plan_conversations",
  messagesTable: "plan_messages",
  hasPageContext: false,
  start: (conversationId, content) => startPlanTurn(conversationId, content),
};

/**
 * Esegue il turno e lo chiude sempre (messaggio dell'assistente, totali, `idle`), poi fa partire il messaggio in coda.
 * «Ferma» interrompe il turno con il segnale: risposta «Risposta interrotta.». Non lancia mai.
 */
export function executePlanTurn(conversationId: number, assistantMessageId: number): Promise<void> {
  return trackTurn("plan", conversationId, (signal) => executePlanTurnInner(conversationId, assistantMessageId, signal), assistantMessageId)
    .catch((err: unknown) => {
      logger.error({ conversationId, errName: err instanceof Error ? err.name : typeof err }, "Turno della chat del piano non chiuso");
    })
    .then(() => drainQueued(PLAN_CHAT_SPEC, conversationId));
}

async function executePlanTurnInner(conversationId: number, assistantMessageId: number, signal: AbortSignal): Promise<void> {
  // Turno chiuso nel DB prima di partire davvero (Ferma da un altro processo): niente modello. Se «Ferma» è arrivato
  // prima che il messaggio dell'assistente fosse scritto, quel messaggio è rimasto vuoto: diventa «Risposta interrotta.»
  if (!(await isTurnOpen(PLAN_CHAT_SPEC, conversationId, assistantMessageId))) {
    await db
      .update(planMessagesTable)
      .set({ content: STOPPED_TURN_MESSAGE, error: false })
      .where(and(eq(planMessagesTable.id, assistantMessageId), eq(planMessagesTable.content, "")));
    return;
  }
  let content = GENERIC_ERROR_MESSAGE;
  let isError = true;
  let tokens = 0;
  let costUsd: string | null = null;
  try {
    const [conv] = await db.select().from(planConversationsTable).where(eq(planConversationsTable.id, conversationId));
    if (!conv) return;
    const blocked = conv.aiModelId === null ? null : await characterBudgetBlock(conv.userId, "lucius", conv.aiModelId);
    if (conv.aiModelId === null) {
      content = NO_MODEL_MESSAGE;
    } else if (blocked) {
      content = blocked;
    } else {
      const [app] = await db.select().from(appsTable).where(eq(appsTable.id, conv.appId));
      const [analysis] = await db.select().from(analysesTable).where(eq(analysesTable.id, conv.analysisId));
      if (!app || !analysis) throw new Error("app o analisi non trovata");

      const items = await loadPlanItems(analysis.id, app.id);
      const toolItems = new Map<string, PlanToolItem>();
      for (const i of items) {
        // Ref univoco: le voci di altre analisi (giri del ciclo, analisi precedenti) hanno il prefisso dell'analisi
        const ref = planItemRef(i, analysis.id);
        if (!toolItems.has(ref)) {
          toolItems.set(ref, { id: i.id, ref, chapter: i.chapter as PlanChapter, payload: i.payload, status: i.status, evidence: i.evidence });
        }
      }
      // Le altre App della stessa organizzazione (integrazioni): mai quelle di un'altra
      const others =
        app.organizationId === null
          ? []
          : await db
              .select()
              .from(appsTable)
              .where(and(ne(appsTable.id, app.id), eq(appsTable.organizationId, app.organizationId)))
              .orderBy(asc(appsTable.id));
      const otherApps: OtherAppCard[] = [];
      for (const o of others) {
        otherApps.push({
          name: o.name,
          slug: o.slug,
          description: o.functionalDescription ?? o.description ?? null,
          toolNames: await activeToolNames(o.id),
        });
      }
      const codeInfo = await codeAvailability(conv.userId, app);
      const contextMessages = buildPlanMessages({
        app: {
          name: app.name,
          slug: app.slug,
          functionalDescription: app.functionalDescription ?? null,
          architectureMap: analysis.architectureMap,
          toolNames: await activeToolNames(app.id),
        },
        items: items.map((i) => toRow(i, analysis.id)),
        otherApps,
        history: await loadHistory(conversationId, assistantMessageId),
        luciusName: resolveBotNames(app).lucius,
        pageActions: app.pageActions,
        pagesSeen: app.embedPagesSeen,
        memory: await memoryContextBlock(conv.userId, "lucius"),
        personalInstructions: await personalInstructionsBlock(conv.userId, "lucius"),
        code: codeInfo.ok ? { available: true, repo: codeInfo.repo, branch: codeInfo.branch } : { available: false, reason: codeInfo.reason },
        // Il valore dell'interruttore si legge all'inizio del turno
        ...(conv.bestPractice ? { bestPractice: { data: await bestPracticeData(conv.userId, app.id) } } : {}),
      });
      // Allegati dell'ultimo messaggio dell'utente: solo in questo turno (issue #120)
      const messages = withAttachmentMessage(
        contextMessages,
        await turnAttachments("plan_chat", conversationId, assistantMessageId, "plan_messages"),
      );

      const resolved = await resolveModel(conv.aiModelId, { userId: conv.userId, mustOwn: true });
      const runner = new PlanToolRunner(
        {
        items: toolItems,
        readApp: (slug: string) => readAppCard(slug, app.organizationId),
        hash: itemHash,
        pageActions: () => app.pageActions,
        pagesSeen: () => app.embedPagesSeen,
        saveProposal: async (p) => {
          const [row] = await db
            .insert(planProposalsTable)
            .values({
              conversationId,
              messageId: assistantMessageId,
              kind: p.kind,
              chapter: p.chapter,
              payload: p.payload,
              rationale: p.rationale,
              targetItemId: p.targetItemId,
              targetHash: p.targetHash,
            })
            .returning({ id: planProposalsTable.id });
          return row!.id;
        },
        },
        conv.userId,
      );
      // Un solo lettore del codice per turno (un solo controllo dello sha per app)
      const codeRunner = codeInfo.ok ? new CodeToolRunner(conv.userId, app.id, app.organizationId) : null;
      // Un solo lettore di pagine web per turno (sempre offerto)
      const webReader = new WebPageReader(conv.userId);
      // Una sola ricerca delle best practice per turno (con l'interruttore acceso)
      const searcher = conv.bestPractice ? new BestPracticeSearcher(conv.userId) : null;
      // Una proposta di istruzioni personali di Lucius per turno
      const proposer = new InstructionProposer({
        userId: conv.userId,
        character: "lucius",
        conversationKind: "plan_chat",
        conversationId,
        messageId: assistantMessageId,
      });
      const outcome = await runChatTurn({
        resolved,
        userId: conv.userId,
        consumer: "plan_chat",
        refId: conversationId,
        messageId: assistantMessageId,
        messages,
        tools: [
          ...PLAN_TOOLS,
          ...MEMORY_TOOLS,
          INSTRUCTION_PROPOSAL_TOOL,
          ...(codeRunner ? CODE_TOOLS : []),
          ...WEB_TOOLS,
          ARCHITECTURE_CHAT_TOOL,
          ...(searcher ? BEST_PRACTICE_TOOLS : []),
        ],
        ...(codeRunner ? { limits: CODE_TURN_LIMITS } : {}),
        runTool: (call) =>
          isInstructionProposalTool(call.name)
            ? proposer.run(call.arguments)
            : codeRunner && isCodeTool(call.name)
              ? codeRunner.run(call)
              : isWebTool(call.name)
                ? webReader.run(call)
                : isArchitectureTool(call.name)
                  ? runArchitectureChatTool(app, call.arguments, app.organizationId)
                  : searcher && isBestPracticeTool(call.name)
                    ? searcher.run(parseToolArgs(call.arguments))
                    : runner.run(call),
        caller: "plan-chat",
        budgetCheck: (aiModelId) => characterBudgetBlock(conv.userId, "lucius", aiModelId),
        signal,
      });
      tokens = outcome.tokens;
      costUsd = outcome.costUsd;
      // Un esito arrivato subito dopo «Ferma» (es. dal nodo) vale come interruzione
      if ((!outcome.ok && outcome.stopped === true) || signal.aborted) {
        content = STOPPED_TURN_MESSAGE;
        isError = false;
      } else if (outcome.ok) {
        content = outcome.content.trim() === "" ? EMPTY_REPLY_MESSAGE : outcome.content;
        isError = false;
      } else {
        content = outcome.error;
      }
    }
  } catch (err) {
    if (signal.aborted) {
      content = STOPPED_TURN_MESSAGE;
      isError = false;
    } else {
      content = errorText(err);
      logger.warn({ conversationId, errName: err instanceof Error ? err.name : typeof err }, "Turno della chat del piano non riuscito");
    }
  }

  try {
    await db.transaction(async (tx) => {
      // Solo se il messaggio è ancora vuoto: altrimenti il turno è stato chiuso altrove (si sommano solo i totali)
      const written = await tx
        .update(planMessagesTable)
        .set({ content, error: isError, tokens })
        .where(and(eq(planMessagesTable.id, assistantMessageId), eq(planMessagesTable.content, "")))
        .returning({ id: planMessagesTable.id });
      const totals = turnTotals(planConversationsTable.tokensUsed, planConversationsTable.costUsd, tokens, costUsd);
      if (written.length === 0) {
        // Turno chiuso altrove: chi l'ha chiuso non somma i totali, quindi i token spesi si sommano qui; stato e
        // updated_at restano quelli della chiusura
        if (tokens > 0) await tx.update(planConversationsTable).set(totals).where(eq(planConversationsTable.id, conversationId));
        return;
      }
      await tx
        .update(planConversationsTable)
        .set({
          ...totals,
          turnStatus: "idle",
          updatedAt: new Date(),
        })
        .where(eq(planConversationsTable.id, conversationId));
    });
  } catch (err) {
    logger.error({ conversationId, errName: err instanceof Error ? err.name : typeof err }, "Chiusura del turno della chat del piano non riuscita");
    // Ultimo tentativo: almeno sbloccare la conversazione
    await db
      .update(planConversationsTable)
      .set({ turnStatus: "idle" })
      .where(eq(planConversationsTable.id, conversationId))
      .catch(() => {});
  }
  logger.info({ conversationId, assistantMessageId, tokens, error: isError, stopped: signal.aborted }, "Turno della chat del piano chiuso");
}

/** All'avvio i turni rimasti `running` sono stati interrotti dal riavvio: si chiudono con un messaggio. */
export async function failInterruptedPlanTurns(filter?: StaleTurnFilter): Promise<number> {
  const ids = await closeInterruptedPlanTurns(filter);
  // Le conversazioni chiuse possono avere un messaggio in coda: parte ora
  for (const id of ids) await drainQueued(PLAN_CHAT_SPEC, id);
  return ids.length;
}

async function closeInterruptedPlanTurns(filter?: StaleTurnFilter): Promise<number[]> {
  return db.transaction(async (tx) => {
    const interrupted = await tx
      .update(planConversationsTable)
      .set({ turnStatus: "idle", updatedAt: new Date() })
      .where(
        and(
          eq(planConversationsTable.turnStatus, "running"),
          filter ? lt(planConversationsTable.updatedAt, filter.olderThan) : undefined,
          filterIdCondition(planConversationsTable.id, filter),
        ),
      )
      .returning({ id: planConversationsTable.id });
    if (interrupted.length === 0) return [];
    const ids = interrupted.map((c) => c.id);
    // Il messaggio vuoto del turno interrotto (l'ultimo per conversazione) diventa il messaggio d'errore;
    // se manca se ne crea uno
    const lastEmpties = await tx
      .select({ id: sql<number>`max(${planMessagesTable.id})::int` })
      .from(planMessagesTable)
      .where(and(inArray(planMessagesTable.conversationId, ids), eq(planMessagesTable.role, "assistant"), eq(planMessagesTable.content, "")))
      .groupBy(planMessagesTable.conversationId);
    const empties =
      lastEmpties.length === 0
        ? []
        : await tx
            .update(planMessagesTable)
            .set({ content: INTERRUPTED_TURN_MESSAGE, error: true })
            .where(inArray(planMessagesTable.id, lastEmpties.map((m) => m.id)))
            .returning({ conversationId: planMessagesTable.conversationId });
    const covered = new Set(empties.map((m) => m.conversationId));
    const missing = ids.filter((id) => !covered.has(id));
    if (missing.length > 0) {
      await tx
        .insert(planMessagesTable)
        .values(missing.map((conversationId) => ({ conversationId, role: "assistant" as const, content: INTERRUPTED_TURN_MESSAGE, error: true })));
    }
    return ids;
  });
}
