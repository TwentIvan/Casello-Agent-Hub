import { readTurnProgress } from "../lib/turn-progress/progress";
import { Router, type IRouter, type Request, type Response } from "express";
import { and, asc, desc, eq, isNull, ne } from "drizzle-orm";
import {
  db,
  characterConversationsTable,
  characterMessagesTable,
  characterProposalsTable,
  type CharacterConversation,
  type CharacterMessage,
} from "@workspace/db";
import {
  GetAlfredThreadResponse,
  RestartAlfredThreadResponse,
  ListCharacterConversationsQueryParams,
  ListCharacterConversationsResponse,
  CreateCharacterConversationBody,
  CreateCharacterConversationResponse,
  GetCharacterConversationParams,
  GetCharacterConversationResponse,
  UpdateCharacterConversationParams,
  UpdateCharacterConversationBody,
  UpdateCharacterConversationResponse,
  DeleteCharacterConversationParams,
  SendCharacterMessageParams,
  SendCharacterMessageBody,
  SendCharacterMessageResponse,
  DecideCharacterProposalParams,
  DecideCharacterProposalBody,
  DecideCharacterProposalResponse,
  StopCharacterTurnParams,
  StopCharacterTurnResponse,
  CancelQueuedCharacterMessageParams,
} from "@workspace/api-zod";
import { orgActor, currentUserId } from "../lib/auth";
import { guarded as orgGuard } from "../lib/org/route-guards";
import { characterBudgetBlock } from "../lib/budget";
import { ownModel } from "../lib/ai/default-model";
import { conversationOrg, createConversation, getConversation } from "../lib/characters/conversations";
import { decideCharacterProposal, toProposalView, type ProposalView } from "../lib/characters/proposals";
import { findSubject } from "../lib/characters/registry";
import { embedHostApp } from "../lib/embed/host-app";
import { CHARACTER_CHAT_SPEC, TurnBusyError, startCharacterTurn } from "../lib/characters/run-turn";
import { cancelQueued, getQueued, sendChatMessage, stopChatTurn } from "../lib/chat-turns/control";
import { getAlfredThread, restartAlfredThread } from "../lib/characters/subjects/alfred-thread";
import { CHARACTER_MESSAGES, CHARACTER_MESSAGE_MAX_CHARS, CharacterError, type PageContext } from "../lib/characters/types";
import { consumeCharacterMessage, consumeTurnStop } from "../middlewares/rate-limit";
import { attachmentDecorator, sendChatMessageWithAttachments } from "../lib/chat-attachments/send";
import { ChatAttachmentError, checkAttachmentsForSend } from "../lib/chat-attachments/service";
import { parseRequest } from "../middlewares/error-handler";
import { toNumberOrNull } from "./serializers";

// Route delle conversazioni scritte con Alfred e Lucius: dati dell'utente (per gli altri 404), turno in background
// con polling su GET /character-conversations/:id, decisione sulle schede. Con un token personale valgono gli
// ambiti per metodo (requireAuth).

const LIST_MAX = 100;
const TOO_MANY_STOPS = "Troppe richieste: riprova tra poco";

const toPublicConversation = (c: CharacterConversation) => {
  const { userId: _userId, summarizedAt: _summarizedAt, organizationId: _organizationId, ...rest } = c;
  return { ...rest, costUsd: toNumberOrNull(c.costUsd) };
};

const toPublicMessage = (m: CharacterMessage) => {
  const { conversationId: _conversationId, tokens: _tokens, ...rest } = m;
  const pc = m.pageContext;
  return { ...rest, pageContext: typeof pc === "object" && pc !== null && !Array.isArray(pc) ? (pc as PageContext) : null };
};

const toPublicProposal = (p: ProposalView) => {
  const { conversationId: _conversationId, ...rest } = p;
  const payload = p.payload;
  return { ...rest, payload: typeof payload === "object" && payload !== null && !Array.isArray(payload) ? payload : null };
};

/**
 * L'argomento non si risolve più nell'organizzazione della conversazione (oggetto eliminato, utente non più membro o tipo
 * non registrato); il filo di Alfred non ha oggetto.
 */
async function subjectGone(conv: CharacterConversation): Promise<boolean> {
  if (conv.subjectType === "alfred_thread") return false;
  const handler = findSubject(conv.subjectType);
  if (!handler || handler.character !== conv.character) return true;
  return (await handler.resolve(await conversationOrg(conv), conv.subjectId)) === null;
}

async function detail(conv: CharacterConversation) {
  // Il messaggio in coda non è ancora nella cronologia: si espone a parte (`queuedMessage`)
  const messages = await db
    .select()
    .from(characterMessagesTable)
    .where(and(eq(characterMessagesTable.conversationId, conv.id), isNull(characterMessagesTable.queuedAt)))
    .orderBy(asc(characterMessagesTable.id));
  const proposals = await db.select().from(characterProposalsTable).where(eq(characterProposalsTable.conversationId, conv.id)).orderBy(asc(characterProposalsTable.id));
  const withAttachments = await attachmentDecorator("character", conv.id, messages.map((m) => m.id));
  return {
    ...toPublicConversation(conv),
    subjectGone: await subjectGone(conv),
    messages: messages.map((m) => withAttachments(toPublicMessage(m))),
    progress: conv.turnStatus === "running" ? readTurnProgress("character", conv.id) : null,
    proposals: proposals.map((p) => toPublicProposal(toProposalView(p))),
    queuedMessage: await getQueued(CHARACTER_CHAT_SPEC, conv.id),
  };
}

/**
 * Conversazione della scheda del percorso (`:id` = scheda), per il controllo per organizzazione: la scheda si decide solo
 * dalla conversazione visibile all'utente. Inesistente → null (404).
 */
async function proposalConversation(req: Request): Promise<number | null> {
  const raw = req.params["id"];
  if (typeof raw !== "string" || !/^\d{1,10}$/.test(raw) || Number(raw) > 2_147_483_647) return null;
  const [row] = await db
    .select({ conversationId: characterProposalsTable.conversationId })
    .from(characterProposalsTable)
    .where(eq(characterProposalsTable.id, Number(raw)))
    .limit(1);
  return row?.conversationId ?? null;
}

// Le route per id controllano la conversazione con can() (lib/org/permissions.ts, tipo character_conversation): solo il suo
// proprietario e solo dalla sua organizzazione (da un'altra non esiste: 404); il filo di Alfred si legge da ogni
// organizzazione dell'utente e prende quella da cui scrive solo quando scrive.
const viewConversation = () => orgGuard("character_conversation", "view");
const editConversation = () => orgGuard("character_conversation", "edit");

/** Esegue la richiesta e traduce `CharacterError` nel suo stato HTTP. */
async function guarded(res: Response, run: () => Promise<void>): Promise<void> {
  try {
    await run();
  } catch (err) {
    if (!(err instanceof CharacterError) && !(err instanceof ChatAttachmentError)) throw err;
    res.status(err.status).json({ error: err.message });
  }
}

export function createCharactersRouter(): IRouter {
  const router: IRouter = Router();

  router.get("/characters/alfred/thread", async (req, res) => {
    const userId = currentUserId(req);
    await guarded(res, async () => {
      const conv = await getAlfredThread(userId, orgActor(req).organizationId);
      res.json(GetAlfredThreadResponse.parse(await detail(conv)));
    });
  });

  router.post("/characters/alfred/thread/restart", async (req, res) => {
    const userId = currentUserId(req);
    await guarded(res, async () => {
      const conv = await restartAlfredThread(userId, orgActor(req).organizationId);
      res.json(RestartAlfredThreadResponse.parse(await detail(conv)));
    });
  });

  router.get("/character-conversations", async (req, res) => {
    const q = parseRequest(ListCharacterConversationsQueryParams, req.query);
    const conditions = [
      eq(characterConversationsTable.userId, currentUserId(req)),
      // Solo le conversazioni dell'organizzazione della richiesta (gli argomenti sono oggetti di quell'organizzazione)
      eq(characterConversationsTable.organizationId, orgActor(req).organizationId),
      eq(characterConversationsTable.character, q.character),
      ne(characterConversationsTable.subjectType, "alfred_thread"),
    ];
    if (q.subjectType !== undefined) conditions.push(eq(characterConversationsTable.subjectType, q.subjectType));
    if (q.subjectId !== undefined) conditions.push(eq(characterConversationsTable.subjectId, q.subjectId));
    const rows = await db
      .select()
      .from(characterConversationsTable)
      .where(and(...conditions))
      .orderBy(desc(characterConversationsTable.updatedAt), desc(characterConversationsTable.id))
      .limit(LIST_MAX);
    res.json(ListCharacterConversationsResponse.parse(rows.map(toPublicConversation)));
  });

  router.post("/character-conversations", async (req, res) => {
    const body = parseRequest(CreateCharacterConversationBody, req.body);
    await guarded(res, async () => {
      // Nell'organizzazione della richiesta: l'argomento deve esserne visibile, il turno lavorerà lì
      const actor = orgActor(req);
      const org = { organizationId: actor.organizationId, userId: actor.userId, role: actor.role };
      const conv = await createConversation(org, body.character, body.subjectType, body.subjectId ?? null, body.bestPractice);
      res.status(201).json(CreateCharacterConversationResponse.parse(toPublicConversation(conv)));
    });
  });

  router.get("/character-conversations/:id", viewConversation(), async (req, res) => {
    const { id } = parseRequest(GetCharacterConversationParams, req.params);
    const userId = currentUserId(req);
    await guarded(res, async () => {
      const conv = await getConversation(userId, id);
      res.json(GetCharacterConversationResponse.parse(await detail(conv)));
    });
  });

  router.patch("/character-conversations/:id", editConversation(), async (req, res) => {
    const { id } = parseRequest(UpdateCharacterConversationParams, req.params);
    const body = parseRequest(UpdateCharacterConversationBody, req.body);
    const userId = currentUserId(req);
    await guarded(res, async () => {
      const current = await getConversation(userId, id);
      const set: Partial<typeof characterConversationsTable.$inferInsert> = {};
      if (body.bestPractice !== undefined) {
        if (current.character !== "lucius") throw new CharacterError(400, CHARACTER_MESSAGES.bestPracticeOnlyLucius);
        set.bestPractice = body.bestPractice;
      }
      if (body.aiModelId !== undefined) {
        if (body.aiModelId !== null && !(await ownModel(userId, body.aiModelId, db))) {
          throw new CharacterError(400, CHARACTER_MESSAGES.modelUnavailable);
        }
        set.aiModelId = body.aiModelId;
      }
      if (body.title !== undefined) set.title = body.title;
      const [row] =
        Object.keys(set).length === 0
          ? await db.select().from(characterConversationsTable).where(eq(characterConversationsTable.id, id))
          : await db
              .update(characterConversationsTable)
              .set(Object.keys(set).length === 1 && "bestPractice" in set ? set : { ...set, updatedAt: new Date() })
              .where(and(eq(characterConversationsTable.id, id), eq(characterConversationsTable.userId, userId)))
              .returning();
      if (!row) throw new CharacterError(404, CHARACTER_MESSAGES.notFound);
      res.json(UpdateCharacterConversationResponse.parse(toPublicConversation(row)));
    });
  });

  router.delete("/character-conversations/:id", editConversation(), async (req, res) => {
    const { id } = parseRequest(DeleteCharacterConversationParams, req.params);
    const userId = currentUserId(req);
    await guarded(res, async () => {
      const conv = await getConversation(userId, id);
      if (conv.subjectType === "alfred_thread" && conv.archivedAt === null) {
        throw new CharacterError(409, CHARACTER_MESSAGES.threadKeep);
      }
      // Messaggi e schede vanno a cascata
      const deleted = await db
        .delete(characterConversationsTable)
        .where(and(eq(characterConversationsTable.id, id), eq(characterConversationsTable.userId, userId)))
        .returning({ id: characterConversationsTable.id });
      if (!deleted.length) throw new CharacterError(404, CHARACTER_MESSAGES.notFound);
      res.status(204).end();
    });
  });

  router.post("/character-conversations/:id/messages", editConversation(), async (req, res) => {
    const { id } = parseRequest(SendCharacterMessageParams, req.params);
    const body = parseRequest(SendCharacterMessageBody, req.body);
    const userId = currentUserId(req);
    // Un messaggio di soli spazi non è un messaggio
    const content = body.content.trim();
    if (content === "") {
      res.status(400).json({ error: CHARACTER_MESSAGES.empty });
      return;
    }
    let page = body.pageContext ?? null;
    await guarded(res, async () => {
      // Con il pannello incorporato `host.app` lo scrive la pagina ospite: lo slug vero è quello dell'App del token
      if (page?.host && req.auth?.kind === "token" && req.auth.via === "embed") {
        // Origine senza App registrata: nessun nome canonico, il contesto della pagina ospite si toglie invece di dare errore
        const hostApp = req.auth.embedOrigin === undefined ? null : await embedHostApp(req.auth.embedOrigin, req.auth.organizationId);
        page = hostApp ? { ...page, host: { ...page.host, app: hostApp.slug } } : null;
      }
      const conv = await getConversation(userId, id);
      const organizationId = orgActor(req).organizationId;
      // Il filo di Alfred prende l'organizzazione da cui l'utente scrive quando il messaggio parte (anche dalla coda:
      // il messaggio in coda la ricorda); una conversazione su un oggetto resta della sua organizzazione e da un'altra non
      // esiste (controllato da editConversation)
      // Le regole dell'avvio del turno valgono anche per un messaggio che va in coda
      if (content.length > CHARACTER_MESSAGE_MAX_CHARS) throw new CharacterError(400, CHARACTER_MESSAGES.tooLong);
      if (page && (page.page === "host") !== (page.host !== undefined)) throw new CharacterError(400, CHARACTER_MESSAGES.badPageContext);
      if (conv.archivedAt !== null) throw new CharacterError(409, CHARACTER_MESSAGES.archived);
      if (await subjectGone(conv)) throw new CharacterError(409, CHARACTER_MESSAGES.subjectGone);
      // Tetto raggiunto: 409 col motivo, prima di consumare il limite dei messaggi
      const blocked = await characterBudgetBlock(userId, conv.character, conv.aiModelId);
      if (blocked) {
        res.status(409).json({ error: blocked });
        return;
      }
      const attachmentIds = body.attachmentIds ?? [];
      // Allegati: della conversazione, non ancora mandati e leggibili dal modello della conversazione (issue #120)
      await checkAttachmentsForSend(userId, "character", id, attachmentIds, conv.aiModelId);
      if (!consumeCharacterMessage(userId, conv.character)) {
        res.status(429).json({ error: CHARACTER_MESSAGES.tooMany });
        return;
      }
      try {
        const outcome = await sendChatMessageWithAttachments(
          CHARACTER_CHAT_SPEC,
          id,
          content,
          page,
          body.mode ?? "normal",
          attachmentIds,
          (ids) => startCharacterTurn(id, content, page, ids, organizationId),
          organizationId,
        );
        const message =
          outcome.kind === "started"
            ? (await attachmentDecorator("character", id, [outcome.message.id]))(toPublicMessage(outcome.message))
            : { ...outcome.queued, role: "user" as const, error: false, pageContext: page };
        res.status(202).json(SendCharacterMessageResponse.parse(message));
      } catch (err) {
        if (!(err instanceof TurnBusyError)) throw err;
        res.status(409).json({ error: CHARACTER_MESSAGES.busy });
      }
    });
  });

  router.post("/character-conversations/:id/stop", editConversation(), async (req, res) => {
    const { id } = parseRequest(StopCharacterTurnParams, req.params);
    const userId = currentUserId(req);
    await guarded(res, async () => {
      await getConversation(userId, id);
      if (!consumeTurnStop(userId)) {
        res.status(429).json({ error: TOO_MANY_STOPS });
        return;
      }
      const stopped = await stopChatTurn(CHARACTER_CHAT_SPEC, id);
      res.json(StopCharacterTurnResponse.parse({ stopped }));
    });
  });

  router.delete("/character-conversations/:id/queued", editConversation(), async (req, res) => {
    const { id } = parseRequest(CancelQueuedCharacterMessageParams, req.params);
    const userId = currentUserId(req);
    await guarded(res, async () => {
      await getConversation(userId, id);
      await cancelQueued(CHARACTER_CHAT_SPEC, id);
      res.status(204).end();
    });
  });

  router.post("/character-proposals/:id/decision", orgGuard("character_conversation", "decide", { resolve: proposalConversation }), async (req, res) => {
    const { id } = parseRequest(DecideCharacterProposalParams, req.params);
    const { action } = parseRequest(DecideCharacterProposalBody, req.body);
    await guarded(res, async () => {
      const view = await decideCharacterProposal(currentUserId(req), id, action, orgActor(req).organizationId);
      res.json(DecideCharacterProposalResponse.parse(toPublicProposal(view)));
    });
  });

  return router;
}
