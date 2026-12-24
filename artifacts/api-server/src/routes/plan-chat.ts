import { readTurnProgress } from "../lib/turn-progress/progress";
import { Router, type IRouter, type Request } from "express";
import { can } from "../lib/org/permissions";
import { ORG_MESSAGES } from "../lib/org/messages";
import { actorFor } from "../lib/org/scope";
import { guarded as orgGuard } from "../lib/org/route-guards";
import { and, asc, desc, eq, gt, inArray, isNull } from "drizzle-orm";
import {
  db,
  aiModelsTable,
  analysesTable,
  analysisItemsTable,
  appsTable,
  modelOffersTable,
  planConversationsTable,
  planMessagesTable,
  planProposalsTable,
  type PlanConversation,
  type PlanProposal,
} from "@workspace/db";
import {
  GetAppPlanParams,
  GetAppPlanResponse,
  ListPlanConversationsParams,
  ListPlanConversationsResponse,
  CreatePlanConversationParams,
  CreatePlanConversationBody,
  GetPlanConversationParams,
  GetPlanConversationResponse,
  UpdatePlanConversationParams,
  UpdatePlanConversationBody,
  UpdatePlanConversationResponse,
  DeletePlanConversationParams,
  SendPlanMessageParams,
  SendPlanMessageBody,
  SendPlanMessageResponse,
  DecidePlanProposalParams,
  DecidePlanProposalBody,
  DecidePlanProposalResponse,
  StopPlanTurnParams,
  StopPlanTurnResponse,
  CancelQueuedPlanMessageParams,
} from "@workspace/api-zod";
import { currentUserId } from "../lib/auth";
import { ModelChoiceError, chooseOwnModel } from "../lib/ai/choice";
import { characterBudgetBlock } from "../lib/budget";
import { characterModelFor, luciusBestPracticeDefault } from "../lib/characters/settings";
import { effectiveStatus } from "../lib/ai/model-status";
import { itemTitle, type PlanChapter } from "../lib/plan-chat/context";
import { ProposalConflictError, ProposalNotFoundError, decideProposal } from "../lib/plan-chat/decide";
import { PLAN_CHAT_SPEC, TurnBusyError, latestCompletedAnalysisId, loadPlanItems, startPlanTurn } from "../lib/plan-chat/run-turn";
import { cancelQueued, getQueued, sendChatMessage, stopChatTurn } from "../lib/chat-turns/control";
import { planIssuesSummary } from "../lib/plan-issues/service";
import { consumeTurnStop, rateLimit } from "../middlewares/rate-limit";
import { attachmentDecorator, sendChatMessageWithAttachments } from "../lib/chat-attachments/send";
import { checkAttachmentsForSend } from "../lib/chat-attachments/service";
import { guardedAttachments } from "./chat-attachments";
import { parseRequest } from "../middlewares/error-handler";
import {
  toPublicItem,
  toPublicPlanConversation,
  toPublicPlanMessage,
  toPublicPlanProposal,
} from "./serializers";

// Route della chat del piano: conversazioni con il bot sul piano di un'app, messaggi (il turno del bot
// gira in background e la UI fa polling su GET /plan-conversations/:id) e decisione sulle proposte.
// Conversazioni e proposte sono visibili solo al loro proprietario: per gli altri 404.

const APP_NOT_FOUND = "App non trovata";
const CONVERSATION_NOT_FOUND = "Conversazione non trovata";
const NO_COMPLETED_ANALYSIS = "L'app non ha un'analisi completata";
const MODEL_UNAVAILABLE = "Il modello non è più disponibile: scegline un altro";
const TURN_RUNNING = "Il bot sta già rispondendo";
const TOO_MANY_STOPS = "Troppe richieste: riprova tra poco";

/** Conversazione dell'utente (404 per le altre). */
async function findConversation(id: number, userId: number): Promise<PlanConversation | undefined> {
  const [row] = await db
    .select()
    .from(planConversationsTable)
    .where(and(eq(planConversationsTable.id, id), eq(planConversationsTable.userId, userId)))
    .limit(1);
  return row;
}

async function appExists(id: number): Promise<boolean> {
  const [row] = await db.select({ id: appsTable.id }).from(appsTable).where(eq(appsTable.id, id)).limit(1);
  return row !== undefined;
}

/** Lo stato effettivo del modello (come la tendina) non è "disponibile". Un modello assente non blocca: ci pensa il turno. */
async function isModelUnavailable(aiModelId: number | null): Promise<boolean> {
  if (aiModelId === null) return false;
  const [row] = await db
    .select({ availability: aiModelsTable.availability, status: modelOffersTable.status, deprecationDate: modelOffersTable.deprecationDate })
    .from(aiModelsTable)
    .leftJoin(modelOffersTable, eq(aiModelsTable.offerId, modelOffersTable.id))
    .where(eq(aiModelsTable.id, aiModelId))
    .limit(1);
  if (!row) return false;
  const status = effectiveStatus(
    { availability: row.availability, catalogStatus: row.status ?? null, deprecationDate: row.deprecationDate ?? null },
    new Date(),
  );
  return status !== "available";
}

/** Proposte nella forma pubblica, col titolo della voce proposta o (discard) di quella di destinazione. */
async function publicProposals(proposals: PlanProposal[]) {
  const targetIds = proposals.map((p) => p.targetItemId).filter((id): id is number => id !== null);
  const targets = targetIds.length
    ? await db.select().from(analysisItemsTable).where(inArray(analysisItemsTable.id, targetIds))
    : [];
  const targetById = new Map(targets.map((t) => [t.id, t]));
  return proposals.map((p) => {
    const target = p.targetItemId === null ? undefined : targetById.get(p.targetItemId);
    const title =
      p.kind === "discard"
        ? target
          ? itemTitle(target.chapter as PlanChapter, target.payload)
          : "(voce rimossa)"
        : p.chapter === null
          ? `Azioni per ${typeof (p.payload as { page?: unknown } | null)?.page === "string" ? (p.payload as { page: string }).page : "pagina"}`
          : itemTitle(p.chapter as PlanChapter, p.payload);
    return toPublicPlanProposal(p, title);
  });
}

/** id del percorso come intero valido per una colonna integer, altrimenti null (404). */
function pathId(req: Request): number | null {
  const id = Number(req.params["id"]);
  return Number.isSafeInteger(id) && id >= 1 && id <= 2_147_483_647 ? id : null;
}

/** App della conversazione del piano del percorso (l'organizzazione si controlla sull'App), null se non c'è. */
async function conversationAppId(req: Request): Promise<number | null> {
  const id = pathId(req);
  if (id === null) return null;
  const [row] = await db.select({ appId: planConversationsTable.appId }).from(planConversationsTable).where(eq(planConversationsTable.id, id)).limit(1);
  return row?.appId ?? null;
}

/** App della scheda del piano del percorso, null se non c'è. */
async function proposalAppId(req: Request): Promise<number | null> {
  const id = pathId(req);
  if (id === null) return null;
  const [row] = await db
    .select({ appId: planConversationsTable.appId })
    .from(planProposalsTable)
    .innerJoin(planConversationsTable, eq(planConversationsTable.id, planProposalsTable.conversationId))
    .where(eq(planProposalsTable.id, id))
    .limit(1);
  return row?.appId ?? null;
}

export function createPlanChatRouter(opts: { messageLimit?: number } = {}): IRouter {
  const router: IRouter = Router();
  // 10 messaggi al minuto per utente: ogni turno consuma token sul modello dell'utente
  const messageRateLimit = rateLimit({
    limit: opts.messageLimit ?? 10,
    windowMs: 60_000,
    key: (req) => String(currentUserId(req)),
  });

  router.get("/apps/:id/plan", orgGuard("app", "view"), async (req, res) => {
    const { id } = parseRequest(GetAppPlanParams, req.params);
    if (!(await appExists(id))) {
      res.status(404).json({ error: APP_NOT_FOUND });
      return;
    }
    const analysisId = await latestCompletedAnalysisId(id);
    const items = analysisId === null ? [] : await loadPlanItems(analysisId, id);
    const issues = await planIssuesSummary(id, currentUserId(req), items);
    res.json(GetAppPlanResponse.parse({ analysisId, items: items.map(toPublicItem), issues }));
  });

  router.get("/apps/:id/plan-conversations", orgGuard("app", "view"), async (req, res) => {
    const { id } = parseRequest(ListPlanConversationsParams, req.params);
    if (!(await appExists(id))) {
      res.status(404).json({ error: APP_NOT_FOUND });
      return;
    }
    const rows = await db
      .select()
      .from(planConversationsTable)
      .where(and(eq(planConversationsTable.appId, id), eq(planConversationsTable.userId, currentUserId(req))))
      .orderBy(desc(planConversationsTable.updatedAt), desc(planConversationsTable.id));
    res.json(ListPlanConversationsResponse.parse(rows.map(toPublicPlanConversation)));
  });

  router.post("/apps/:id/plan-conversations", orgGuard("app", "view"), async (req, res) => {
    const { id } = parseRequest(CreatePlanConversationParams, req.params);
    const body = parseRequest(CreatePlanConversationBody, req.body);
    const userId = currentUserId(req);
    if (!(await appExists(id))) {
      res.status(404).json({ error: APP_NOT_FOUND });
      return;
    }
    let aiModelId: number | null;
    if (body.aiModelId !== undefined && body.aiModelId !== null) {
      try {
        await chooseOwnModel(body.aiModelId, userId);
      } catch (err) {
        if (!(err instanceof ModelChoiceError)) throw err;
        res.status(400).json({ error: err.message });
        return;
      }
      if (await isModelUnavailable(body.aiModelId)) {
        res.status(400).json({ error: MODEL_UNAVAILABLE });
        return;
      }
      aiModelId = body.aiModelId;
    } else {
      // Senza modello nel corpo: quello di Lucius, con ripiego sul predefinito
      aiModelId = await characterModelFor(userId, "lucius");
    }

    let analysisId: number | null;
    if (body.analysisId !== undefined) {
      // L'analisi indicata deve essere di questa app (404 altrimenti) e completata
      const [row] = await db
        .select({ id: analysesTable.id, status: analysesTable.status })
        .from(analysesTable)
        .where(and(eq(analysesTable.id, body.analysisId), eq(analysesTable.appId, id)))
        .limit(1);
      if (!row) {
        res.status(404).json({ error: "Analisi non trovata" });
        return;
      }
      analysisId = row.status === "completed" ? row.id : null;
    } else {
      analysisId = await latestCompletedAnalysisId(id);
    }
    if (analysisId === null) {
      res.status(409).json({ error: NO_COMPLETED_ANALYSIS });
      return;
    }

    const [conv] = await db
      .insert(planConversationsTable)
      .values({ appId: id, analysisId, userId, aiModelId, title: "", bestPractice: body.bestPractice ?? (await luciusBestPracticeDefault(userId)) })
      .returning();
    res.status(201).json(toPublicPlanConversation(conv!));
  });

  router.get("/plan-conversations/:id", orgGuard("app", "view", { resolve: conversationAppId }), async (req, res) => {
    const { id } = parseRequest(GetPlanConversationParams, req.params);
    const conv = await findConversation(id, currentUserId(req));
    if (!conv) {
      res.status(404).json({ error: CONVERSATION_NOT_FOUND });
      return;
    }
    const messages = await db
      .select()
      .from(planMessagesTable)
      // Il messaggio in coda non è ancora nella cronologia: si espone a parte (`queuedMessage`)
      .where(and(eq(planMessagesTable.conversationId, id), isNull(planMessagesTable.queuedAt)))
      .orderBy(asc(planMessagesTable.id));
    const proposals = await db
      .select()
      .from(planProposalsTable)
      .where(eq(planProposalsTable.conversationId, id))
      .orderBy(asc(planProposalsTable.id));
    const [newer] = await db
      .select({ id: analysesTable.id })
      .from(analysesTable)
      .where(and(eq(analysesTable.appId, conv.appId), eq(analysesTable.status, "completed"), gt(analysesTable.id, conv.analysisId)))
      .orderBy(desc(analysesTable.id))
      .limit(1);
    const withAttachments = await attachmentDecorator("plan_chat", id, messages.map((m) => m.id));
    res.json(
      GetPlanConversationResponse.parse({
        ...toPublicPlanConversation(conv),
        messages: messages.map((m) => withAttachments(toPublicPlanMessage(m))),
        proposals: await publicProposals(proposals),
        newerAnalysisId: newer?.id ?? null,
        progress: conv.turnStatus === "running" ? readTurnProgress("plan_chat", id) : null,
        queuedMessage: await getQueued(PLAN_CHAT_SPEC, id),
      }),
    );
  });

  router.patch("/plan-conversations/:id", orgGuard("app", "view", { resolve: conversationAppId }), async (req, res) => {
    const { id } = parseRequest(UpdatePlanConversationParams, req.params);
    const { aiModelId, bestPractice } = parseRequest(UpdatePlanConversationBody, req.body);
    const userId = currentUserId(req);
    if (aiModelId === undefined && bestPractice === undefined) {
      res.status(400).json({ error: "indica il modello o le best practice" });
      return;
    }
    const conv = await findConversation(id, userId);
    if (!conv) {
      res.status(404).json({ error: CONVERSATION_NOT_FOUND });
      return;
    }
    if (aiModelId === undefined) {
      // Solo l'interruttore: vale dal turno successivo, nessun vincolo sul turno in corso
      const [row] = await db
        .update(planConversationsTable)
        // updatedAt non si tocca (mese del costo, riassunti)
        .set({ bestPractice: bestPractice! })
        .where(and(eq(planConversationsTable.id, id), eq(planConversationsTable.userId, userId)))
        .returning();
      if (!row) {
        res.status(404).json({ error: CONVERSATION_NOT_FOUND });
        return;
      }
      res.json(UpdatePlanConversationResponse.parse(toPublicPlanConversation(row)));
      return;
    }
    if (conv.turnStatus !== "idle") {
      res.status(409).json({ error: TURN_RUNNING });
      return;
    }
    try {
      await chooseOwnModel(aiModelId, userId);
    } catch (err) {
      if (!(err instanceof ModelChoiceError)) throw err;
      res.status(400).json({ error: err.message });
      return;
    }
    if (await isModelUnavailable(aiModelId)) {
      res.status(400).json({ error: MODEL_UNAVAILABLE });
      return;
    }
    // Condizionato su idle: un turno partito nel frattempo non si perde il modello a metà
    const [updated] = await db
      .update(planConversationsTable)
      .set({ aiModelId, ...(bestPractice !== undefined ? { bestPractice } : {}), updatedAt: new Date() })
      .where(and(eq(planConversationsTable.id, id), eq(planConversationsTable.turnStatus, "idle")))
      .returning();
    if (!updated) {
      res.status(409).json({ error: TURN_RUNNING });
      return;
    }
    res.json(UpdatePlanConversationResponse.parse(toPublicPlanConversation(updated)));
  });

  router.delete("/plan-conversations/:id", orgGuard("app", "view", { resolve: conversationAppId }), async (req, res) => {
    const { id } = parseRequest(DeletePlanConversationParams, req.params);
    // Messaggi e proposte vanno a cascata; le voci accettate restano (conversation_id → null)
    const deleted = await db
      .delete(planConversationsTable)
      .where(and(eq(planConversationsTable.id, id), eq(planConversationsTable.userId, currentUserId(req))))
      .returning({ id: planConversationsTable.id });
    if (!deleted.length) {
      res.status(404).json({ error: CONVERSATION_NOT_FOUND });
      return;
    }
    res.status(204).end();
  });

  router.post("/plan-conversations/:id/messages", orgGuard("app", "view", { resolve: conversationAppId }), messageRateLimit, async (req, res) => {
    const { id } = parseRequest(SendPlanMessageParams, req.params);
    const body = parseRequest(SendPlanMessageBody, req.body);
    // Un messaggio di soli spazi non è un messaggio; titolo e cronologia usano il testo senza spazi ai bordi
    const content = body.content.trim();
    if (content === "") {
      res.status(400).json({ error: "Il messaggio è vuoto" });
      return;
    }
    const conv = await findConversation(id, currentUserId(req));
    if (!conv) {
      res.status(404).json({ error: CONVERSATION_NOT_FOUND });
      return;
    }
    if (await isModelUnavailable(conv.aiModelId)) {
      res.status(409).json({ error: MODEL_UNAVAILABLE });
      return;
    }
    const blocked = await characterBudgetBlock(currentUserId(req), "lucius", conv.aiModelId);
    if (blocked) {
      res.status(409).json({ error: blocked });
      return;
    }
    const attachmentIds = body.attachmentIds ?? [];
    await guardedAttachments(res, async () => {
      // Allegati: della conversazione, non ancora mandati e leggibili dal modello della conversazione (issue #120)
      await checkAttachmentsForSend(currentUserId(req), "plan_chat", id, attachmentIds, conv.aiModelId);
      try {
        const outcome = await sendChatMessageWithAttachments(PLAN_CHAT_SPEC, id, content, null, body.mode ?? "normal", attachmentIds, (ids) =>
          startPlanTurn(id, content, ids),
        );
        const message =
          outcome.kind === "started"
            ? (await attachmentDecorator("plan_chat", id, [outcome.message.id]))(toPublicPlanMessage(outcome.message))
            : { ...outcome.queued, role: "user" as const, error: false };
        res.status(202).json(SendPlanMessageResponse.parse(message));
      } catch (err) {
        if (!(err instanceof TurnBusyError)) throw err;
        res.status(409).json({ error: TURN_RUNNING });
      }
    });
  });

  router.post("/plan-conversations/:id/stop", orgGuard("app", "view", { resolve: conversationAppId }), async (req, res) => {
    const { id } = parseRequest(StopPlanTurnParams, req.params);
    const userId = currentUserId(req);
    if (!(await findConversation(id, userId))) {
      res.status(404).json({ error: CONVERSATION_NOT_FOUND });
      return;
    }
    if (!consumeTurnStop(userId)) {
      res.status(429).json({ error: TOO_MANY_STOPS });
      return;
    }
    const stopped = await stopChatTurn(PLAN_CHAT_SPEC, id);
    res.json(StopPlanTurnResponse.parse({ stopped }));
  });

  router.delete("/plan-conversations/:id/queued", orgGuard("app", "view", { resolve: conversationAppId }), async (req, res) => {
    const { id } = parseRequest(CancelQueuedPlanMessageParams, req.params);
    if (!(await findConversation(id, currentUserId(req)))) {
      res.status(404).json({ error: CONVERSATION_NOT_FOUND });
      return;
    }
    await cancelQueued(PLAN_CHAT_SPEC, id);
    res.status(204).end();
  });

  // Accettare una scheda cambia il piano (o le azioni della pagina) dell'App: solo l'admin; rifiutarla resta di chi chatta
  router.post("/plan-proposals/:id/decision", orgGuard("app", "view", { resolve: proposalAppId }), async (req, res) => {
    const { id } = parseRequest(DecidePlanProposalParams, req.params);
    const { action } = parseRequest(DecidePlanProposalBody, req.body);
    const app = res.locals.orgObject!;
    if (action === "accept" && can(actorFor(req, "app", "edit"), "edit", app) !== "allow") {
      res.status(403).json({ error: ORG_MESSAGES.catalogAdminOnly });
      return;
    }
    try {
      const { proposal, item } = await decideProposal(id, currentUserId(req), action);
      const [publicProposal] = await publicProposals([proposal]);
      res.json(DecidePlanProposalResponse.parse({ proposal: publicProposal, item: item ? toPublicItem(item) : null }));
    } catch (err) {
      if (err instanceof ProposalNotFoundError) {
        res.status(404).json({ error: err.message });
        return;
      }
      if (err instanceof ProposalConflictError) {
        res.status(409).json({ error: err.message });
        return;
      }
      throw err;
    }
  });

  return router;
}
