import { readTurnProgress } from "../lib/turn-progress/progress";
import { Router, type IRouter, type Request, type Response } from "express";
import { and, asc, desc, eq, isNull } from "drizzle-orm";
import {
  db,
  teamChatConversationsTable,
  teamChatMessagesTable,
  teamChatProposalsTable,
  teamInstanceSkillsTable,
  type TeamChatConversation,
  type TeamChatMessage,
} from "@workspace/db";
import {
  ListTeamChatConversationsParams,
  ListTeamChatConversationsResponse,
  CreateTeamChatConversationParams,
  CreateTeamChatConversationBody,
  GetTeamChatConversationParams,
  GetTeamChatConversationResponse,
  DeleteTeamChatConversationParams,
  UpdateTeamChatConversationParams,
  UpdateTeamChatConversationBody,
  UpdateTeamChatConversationResponse,
  SendTeamChatMessageParams,
  SendTeamChatMessageBody,
  SendTeamChatMessageResponse,
  DecideTeamChatProposalParams,
  DecideTeamChatProposalBody,
  DecideTeamChatProposalResponse,
  DownloadRoleInstructionsParams,
  DownloadRolesExportParams,
  StopTeamChatTurnParams,
  StopTeamChatTurnResponse,
  CancelQueuedTeamChatMessageParams,
} from "@workspace/api-zod";
import { currentUserId } from "../lib/auth";
import { guarded as orgGuard } from "../lib/org/route-guards";
import { requireOrgObject } from "../lib/org/scope";
import { ModelChoiceError, chooseOwnModel } from "../lib/ai/choice";
import { characterBudgetBlock } from "../lib/budget";
import { characterModelFor, luciusBestPracticeDefault } from "../lib/characters/settings";
import { buildZip } from "../lib/zip-writer";
import { TeamChatError, decideTeamChatProposal, toProposalView, type ProposalView } from "../lib/team-chat/decide";
import { instructionsSkillCode } from "../lib/team-chat/instructions-file";
import { TEAM_CHAT_MESSAGE_MAX_CHARS, TEAM_CHAT_SPEC, TurnBusyError, startTeamChatTurn } from "../lib/team-chat/run-turn";
import { cancelQueued, getQueued, sendChatMessage, stopChatTurn } from "../lib/chat-turns/control";
import { loadTeamSnapshot } from "../lib/team-chat/snapshot";
import { INSTANCE_MESSAGES, InstanceError, getInstance } from "../lib/teams/instances";
import { TeamRuleError } from "../lib/teams/rules";
import { consumeTeamChatMessage, consumeTurnStop } from "../middlewares/rate-limit";
import { attachmentDecorator, sendChatMessageWithAttachments } from "../lib/chat-attachments/send";
import { ChatAttachmentError, checkAttachmentsForSend } from "../lib/chat-attachments/service";
import { parseRequest } from "../middlewares/error-handler";
import { toNumberOrNull } from "./serializers";

// Route della chat di Lucius sulla squadra: conversazioni private dell'utente (per gli altri 404), messaggi (il
// turno gira in background e la UI fa polling su GET /team-chat-conversations/:id), decisione sulle schede e
// scarico delle istruzioni dei ruoli. Con un token personale valgono gli ambiti per metodo.

const CONVERSATION_NOT_FOUND = "conversazione non trovata";
const TURN_RUNNING = "Lucius sta già rispondendo";
const EMPTY_MESSAGE = "messaggio vuoto";
const TOO_MANY = "Troppe richieste: riprova tra poco";
const NO_INSTRUCTIONS = "il ruolo non ha istruzioni";

const toPublicConversation = (c: TeamChatConversation) => {
  const { userId: _userId, summarizedAt: _summarizedAt, costUsd, ...rest } = c;
  return { ...rest, costUsd: toNumberOrNull(costUsd) };
};

const toPublicMessage = (m: TeamChatMessage) => {
  const { conversationId: _conversationId, tokens: _tokens, ...rest } = m;
  return rest;
};

const toPublicProposal = (p: ProposalView, currentValue: string) => {
  const { conversationId: _conversationId, ...rest } = p;
  return { ...rest, payload: typeof p.payload === "object" && p.payload !== null && !Array.isArray(p.payload) ? p.payload : null, currentValue };
};

/** Identità o istruzioni attuali del ruolo ("" se non ci sono), da uno snapshot della squadra. */
function currentValueOf(team: { roles: ReadonlyArray<{ key: string; task: string }>; localSkills: ReadonlyArray<{ code: string; content: string }> }, p: ProposalView): string {
  if (p.kind === "role_identity") return team.roles.find((r) => r.key === p.roleKey)?.task ?? "";
  return team.localSkills.find((s) => s.code === instructionsSkillCode(p.roleKey))?.content ?? "";
}

async function findConversation(id: number, userId: number): Promise<TeamChatConversation | undefined> {
  const [row] = await db
    .select()
    .from(teamChatConversationsTable)
    .where(and(eq(teamChatConversationsTable.id, id), eq(teamChatConversationsTable.userId, userId)))
    .limit(1);
  return row;
}

/** Id positivo dal percorso, altrimenti null. */
function pathId(req: Request): number | null {
  const raw = req.params["id"];
  return typeof raw === "string" && /^\d{1,10}$/.test(raw) ? Number(raw) : null;
}

/**
 * Squadra della conversazione dell'utente (`:id` = conversazione), per il controllo per organizzazione: una conversazione
 * sulla squadra si apre solo finché l'utente vede la squadra (spec organizzazioni §4.2). Conversazione altrui o inesistente → null (404).
 */
async function conversationTeam(req: Request): Promise<number | null> {
  const id = pathId(req);
  if (id === null) return null;
  return (await findConversation(id, currentUserId(req)))?.teamInstanceId ?? null;
}

/** Squadra della scheda (`:id` = scheda) di una conversazione dell'utente; altrimenti null (404). */
async function proposalTeam(req: Request): Promise<number | null> {
  const id = pathId(req);
  if (id === null) return null;
  const [row] = await db
    .select({ teamInstanceId: teamChatConversationsTable.teamInstanceId })
    .from(teamChatProposalsTable)
    .innerJoin(teamChatConversationsTable, eq(teamChatConversationsTable.id, teamChatProposalsTable.conversationId))
    .where(and(eq(teamChatProposalsTable.id, id), eq(teamChatConversationsTable.userId, currentUserId(req))))
    .limit(1);
  return row?.teamInstanceId ?? null;
}

const viaConversation = { resolve: conversationTeam };

/** Esegue la richiesta e traduce gli errori di istanza, regole e schede nel loro stato HTTP. */
async function guarded(res: Response, run: () => Promise<void>): Promise<void> {
  try {
    await run();
  } catch (err) {
    if (!(err instanceof TeamRuleError) && !(err instanceof InstanceError) && !(err instanceof TeamChatError) && !(err instanceof ChatAttachmentError)) throw err;
    res.status(err.status).json({ error: err.message });
  }
}

/** Nome del file zip: minuscole ASCII, tutto ciò che non è alfanumerico diventa «-», niente «-» ai bordi. */
export function zipSlug(name: string): string {
  const slug = name
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug === "" ? "squadra" : slug;
}

export function createTeamChatRouter(): IRouter {
  const router: IRouter = Router();

  router.get("/team-instances/:id/team-chat-conversations", orgGuard("team", "view"), async (req, res) => {
    const { id } = parseRequest(ListTeamChatConversationsParams, req.params);
    await guarded(res, async () => {
      await getInstance(id);
      const rows = await db
        .select()
        .from(teamChatConversationsTable)
        .where(and(eq(teamChatConversationsTable.teamInstanceId, id), eq(teamChatConversationsTable.userId, currentUserId(req))))
        .orderBy(desc(teamChatConversationsTable.updatedAt), desc(teamChatConversationsTable.id));
      res.json(ListTeamChatConversationsResponse.parse(rows.map(toPublicConversation)));
    });
  });

  router.post("/team-instances/:id/team-chat-conversations", orgGuard("team", "view"), async (req, res) => {
    const { id } = parseRequest(CreateTeamChatConversationParams, req.params);
    const body = parseRequest(CreateTeamChatConversationBody, req.body ?? {});
    const userId = currentUserId(req);
    await guarded(res, async () => {
      await getInstance(id);
      let aiModelId: number | null;
      if (body.aiModelId !== undefined && body.aiModelId !== null) {
        try {
          await chooseOwnModel(body.aiModelId, userId);
        } catch (err) {
          if (!(err instanceof ModelChoiceError)) throw err;
          res.status(400).json({ error: err.message });
          return;
        }
        aiModelId = body.aiModelId;
      } else {
        // Modello di Lucius, con ripiego sul predefinito (solo se ancora di un account dell'utente)
        aiModelId = await characterModelFor(userId, "lucius");
      }
      const [conv] = await db.insert(teamChatConversationsTable).values({ teamInstanceId: id, userId, aiModelId, title: "", bestPractice: body.bestPractice ?? (await luciusBestPracticeDefault(userId)) }).returning();
      res.status(201).json(toPublicConversation(conv!));
    });
  });

  router.get("/team-chat-conversations/:id", orgGuard("team", "view", viaConversation), async (req, res) => {
    const { id } = parseRequest(GetTeamChatConversationParams, req.params);
    const conv = await findConversation(id, currentUserId(req));
    if (!conv) {
      res.status(404).json({ error: CONVERSATION_NOT_FOUND });
      return;
    }
    // Il messaggio in coda non è ancora nella cronologia: si espone a parte (`queuedMessage`)
    const messages = await db
      .select()
      .from(teamChatMessagesTable)
      .where(and(eq(teamChatMessagesTable.conversationId, id), isNull(teamChatMessagesTable.queuedAt)))
      .orderBy(asc(teamChatMessagesTable.id));
    const queuedMessage = await getQueued(TEAM_CHAT_SPEC, id);
    const proposals = await db.select().from(teamChatProposalsTable).where(eq(teamChatProposalsTable.conversationId, id)).orderBy(asc(teamChatProposalsTable.id));
    await guarded(res, async () => {
      const team = proposals.length > 0 ? await loadTeamSnapshot(conv.teamInstanceId) : { roles: [], localSkills: [] };
      const withAttachments = await attachmentDecorator("team_chat", id, messages.map((m) => m.id));
      res.json(
        GetTeamChatConversationResponse.parse({
          ...toPublicConversation(conv),
          messages: messages.map((m) => withAttachments(toPublicMessage(m))),
          progress: conv.turnStatus === "running" ? readTurnProgress("team_chat", id) : null,
          queuedMessage,
          proposals: proposals.map((p) => {
            const view = toProposalView(p);
            return toPublicProposal(view, currentValueOf(team, view));
          }),
        }),
      );
    });
  });

  router.patch("/team-chat-conversations/:id", orgGuard("team", "view", viaConversation), async (req, res) => {
    const { id } = parseRequest(UpdateTeamChatConversationParams, req.params);
    const { bestPractice } = parseRequest(UpdateTeamChatConversationBody, req.body);
    // Vale dal turno successivo: nessun vincolo sul turno in corso
    const [row] = await db
      .update(teamChatConversationsTable)
      // updatedAt non si tocca: il costo conta nel mese di updated_at e i riassunti ripartono se cambia
      .set({ bestPractice })
      .where(and(eq(teamChatConversationsTable.id, id), eq(teamChatConversationsTable.userId, currentUserId(req))))
      .returning();
    if (!row) {
      res.status(404).json({ error: CONVERSATION_NOT_FOUND });
      return;
    }
    res.json(UpdateTeamChatConversationResponse.parse(toPublicConversation(row)));
  });

  router.delete("/team-chat-conversations/:id", orgGuard("team", "view", viaConversation), async (req, res) => {
    const { id } = parseRequest(DeleteTeamChatConversationParams, req.params);
    // Messaggi e schede vanno a cascata
    const deleted = await db
      .delete(teamChatConversationsTable)
      .where(and(eq(teamChatConversationsTable.id, id), eq(teamChatConversationsTable.userId, currentUserId(req))))
      .returning({ id: teamChatConversationsTable.id });
    if (!deleted.length) {
      res.status(404).json({ error: CONVERSATION_NOT_FOUND });
      return;
    }
    res.status(204).end();
  });

  router.post("/team-chat-conversations/:id/messages", orgGuard("team", "view", viaConversation), async (req, res) => {
    const { id } = parseRequest(SendTeamChatMessageParams, req.params);
    const body = parseRequest(SendTeamChatMessageBody, req.body);
    const userId = currentUserId(req);
    // Un messaggio di soli spazi non è un messaggio; titolo e cronologia usano il testo senza spazi ai bordi
    const content = body.content.trim();
    if (content === "" || content.length > TEAM_CHAT_MESSAGE_MAX_CHARS) {
      res.status(400).json({ error: EMPTY_MESSAGE });
      return;
    }
    if (!consumeTeamChatMessage(userId)) {
      res.status(429).json({ error: TOO_MANY });
      return;
    }
    const conv = await findConversation(id, userId);
    if (!conv) {
      res.status(404).json({ error: CONVERSATION_NOT_FOUND });
      return;
    }
    const blocked = conv.aiModelId === null ? null : await characterBudgetBlock(userId, "lucius", conv.aiModelId);
    if (blocked) {
      res.status(409).json({ error: blocked });
      return;
    }
    await guarded(res, async () => {
      // Squadra chiusa: 409 anche per un messaggio che andrebbe in coda
      const instance = await getInstance(conv.teamInstanceId);
      if (instance.status === "closed") throw new InstanceError(409, INSTANCE_MESSAGES.closed);
      const attachmentIds = body.attachmentIds ?? [];
      // Allegati: della conversazione, non ancora mandati e leggibili dal modello della conversazione (issue #120)
      await checkAttachmentsForSend(userId, "team_chat", id, attachmentIds, conv.aiModelId);
      try {
        const outcome = await sendChatMessageWithAttachments(TEAM_CHAT_SPEC, id, content, null, body.mode ?? "normal", attachmentIds, (ids) =>
          startTeamChatTurn(id, content, ids),
        );
        const message =
          outcome.kind === "started"
            ? (await attachmentDecorator("team_chat", id, [outcome.message.id]))(toPublicMessage(outcome.message))
            : { ...outcome.queued, role: "user" as const, error: false };
        res.status(202).json(SendTeamChatMessageResponse.parse(message));
      } catch (err) {
        if (!(err instanceof TurnBusyError)) throw err;
        res.status(409).json({ error: TURN_RUNNING });
      }
    });
  });

  router.post("/team-chat-conversations/:id/stop", orgGuard("team", "view", viaConversation), async (req, res) => {
    const { id } = parseRequest(StopTeamChatTurnParams, req.params);
    const userId = currentUserId(req);
    if (!(await findConversation(id, userId))) {
      res.status(404).json({ error: CONVERSATION_NOT_FOUND });
      return;
    }
    if (!consumeTurnStop(userId)) {
      res.status(429).json({ error: TOO_MANY });
      return;
    }
    const stopped = await stopChatTurn(TEAM_CHAT_SPEC, id);
    res.json(StopTeamChatTurnResponse.parse({ stopped }));
  });

  router.delete("/team-chat-conversations/:id/queued", orgGuard("team", "view", viaConversation), async (req, res) => {
    const { id } = parseRequest(CancelQueuedTeamChatMessageParams, req.params);
    if (!(await findConversation(id, currentUserId(req)))) {
      res.status(404).json({ error: CONVERSATION_NOT_FOUND });
      return;
    }
    await cancelQueued(TEAM_CHAT_SPEC, id);
    res.status(204).end();
  });

  router.post("/team-chat-proposals/:id/decision", orgGuard("team", "view", { resolve: proposalTeam }), async (req, res) => {
    const { id } = parseRequest(DecideTeamChatProposalParams, req.params);
    const { action } = parseRequest(DecideTeamChatProposalBody, req.body);
    // Accettare scrive nella squadra (identità o istruzioni di un ruolo): solo chi la guida, o chi l'ha creata se è in bozza
    if (action === "accept" && (await requireOrgObject(req, res, "team", res.locals.orgObject!.id, "edit")) === null) return;
    await guarded(res, async () => {
      const view = await decideTeamChatProposal(currentUserId(req), id, action);
      const conv = await db
        .select({ teamInstanceId: teamChatConversationsTable.teamInstanceId })
        .from(teamChatConversationsTable)
        .where(eq(teamChatConversationsTable.id, view.conversationId))
        .limit(1);
      const team = await loadTeamSnapshot(conv[0]!.teamInstanceId);
      res.json(DecideTeamChatProposalResponse.parse(toPublicProposal(view, currentValueOf(team, view))));
    });
  });

  router.get("/team-instances/:id/roles/:key/instructions.md", orgGuard("team", "view"), async (req, res) => {
    const { id, key } = parseRequest(DownloadRoleInstructionsParams, req.params);
    await guarded(res, async () => {
      await getInstance(id);
      const [skill] = await db
        .select({ content: teamInstanceSkillsTable.content })
        .from(teamInstanceSkillsTable)
        .where(and(eq(teamInstanceSkillsTable.instanceId, id), eq(teamInstanceSkillsTable.code, instructionsSkillCode(key))))
        .limit(1);
      if (!skill) {
        res.status(404).json({ error: NO_INSTRUCTIONS });
        return;
      }
      res.setHeader("Content-Type", "text/markdown; charset=utf-8");
      res.setHeader("Content-Disposition", `attachment; filename="${key.replace(/[^A-Za-z0-9._-]/g, "_")}.md"`);
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.send(skill.content);
    });
  });

  router.get("/team-instances/:id/roles-export.zip", orgGuard("team", "view"), async (req, res) => {
    const { id } = parseRequest(DownloadRolesExportParams, req.params);
    await guarded(res, async () => {
      const instance = await getInstance(id);
      const skills = await db.select().from(teamInstanceSkillsTable).where(eq(teamInstanceSkillsTable.instanceId, id));
      const files = instance.roles.flatMap((role) => {
        const skill = skills.find((s) => s.code === instructionsSkillCode(role.key));
        return skill ? [{ name: `${role.key}.md`, content: Buffer.from(skill.content, "utf8") }] : [];
      });
      if (files.length === 0) {
        res.status(404).json({ error: INSTANCE_MESSAGES.noRoleInstructions });
        return;
      }
      res.setHeader("Content-Type", "application/zip");
      res.setHeader("Content-Disposition", `attachment; filename="${zipSlug(instance.name)}-ruoli.zip"`);
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.send(buildZip(files));
    });
  });

  return router;
}
