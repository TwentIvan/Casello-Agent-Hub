import { Router, type IRouter, type Response } from "express";
import { and, desc, eq, inArray } from "drizzle-orm";
import {
  ApprovePendingActionBody,
  ApprovePendingActionParams,
  ApprovePendingActionResponse,
  GetPendingActionParams,
  GetPendingActionResponse,
  ListPendingActionsQueryParams,
  ListPendingActionsResponse,
  RejectPendingActionBody,
  RejectPendingActionParams,
  RejectPendingActionResponse,
} from "@workspace/api-zod";
import { db, appToolsTable, appsTable, pendingActionsTable, teamInstancesTable } from "@workspace/db";
import { loadProposalSteps } from "../lib/actions/proposal-exec";
import { toProposalView } from "../lib/actions/proposal-view";
import { ACTION_MESSAGES, approveAction, rejectAction, type DecideResult } from "../lib/actions/decide";
import { currentUserId } from "../lib/auth";
import { releaseTestsForActions, type ReleaseTestBrief } from "../lib/collaudo/view";
import { actionDecideRateLimit } from "../middlewares/rate-limit";
import { parseRequest } from "../middlewares/error-handler";

// Coda delle azioni L2: elenco, dettaglio, approvazione (esegue la chiamata memorizzata) e rifiuto.
// Le voci sono sempre dell'utente corrente: quelle di altri risultano inesistenti (404).

const MAX_LIST = 200;

const selectQueued = () =>
  db
    .select({
      action: pendingActionsTable,
      appName: appsTable.name,
      toolName: appToolsTable.name,
      toolIdentity: appToolsTable.identity,
      teamName: teamInstancesTable.name,
    })
    .from(pendingActionsTable)
    // Left join: le voci `plan`/`plan_change` non hanno app né strumento
    .leftJoin(appsTable, eq(appsTable.id, pendingActionsTable.appId))
    .leftJoin(appToolsTable, eq(appToolsTable.id, pendingActionsTable.toolId))
    .leftJoin(teamInstancesTable, eq(teamInstancesTable.id, pendingActionsTable.teamInstanceId));

type QueuedRow = Awaited<ReturnType<typeof selectQueued>>[number];

type StepsMap = Awaited<ReturnType<typeof loadProposalSteps>>;
type ToolNames = Map<number, string>;
type QueuedData = { steps: StepsMap; toolNames: ToolNames; releaseTests: Map<number, ReleaseTestBrief> };

// Passi e nomi dei tool delle sole proposte e ultimo collaudo delle voci `release`, con una lettura per ciascuno per tutte le voci
async function loadProposalData(rows: QueuedRow[]): Promise<QueuedData> {
  const ids = rows.filter((r) => r.action.kind === "proposal").map((r) => r.action.id);
  const steps = await loadProposalSteps(ids);
  const toolIds = [...new Set([...steps.values()].flat().map((s) => s.toolId))];
  const toolNames: ToolNames = new Map();
  if (toolIds.length > 0) {
    const tools = await db.select({ id: appToolsTable.id, name: appToolsTable.name }).from(appToolsTable).where(inArray(appToolsTable.id, toolIds));
    for (const t of tools) toolNames.set(t.id, t.name);
  }
  const releaseTests = await releaseTestsForActions(rows.filter((r) => r.action.kind === "release").map((r) => r.action.id));
  return { steps, toolNames, releaseTests };
}

function toQueuedAction(
  { action, appName, toolName, toolIdentity, teamName }: QueuedRow,
  data: QueuedData,
) {
  const test = data.releaseTests.get(action.id);
  return {
    number: action.number,
    status: action.status,
    kind: action.kind,
    proposal: toProposalView(action, data.steps.get(action.id) ?? [], data.toolNames),
    team: action.teamInstanceId !== null && teamName !== null ? { id: action.teamInstanceId, name: teamName } : null,
    app: action.appId !== null && appName !== null ? { id: action.appId, name: appName } : null,
    tool:
      action.toolId !== null && toolName !== null && toolIdentity !== null
        ? { id: action.toolId, name: toolName, identity: toolIdentity }
        : null,
    agentId: action.agentId,
    runId: action.runId,
    recipient: action.recipient,
    summary: action.summary,
    args: action.argsPublic,
    result: action.result,
    errorMessage: action.errorMessage,
    decisionNote: action.decisionNote,
    decidedByCycle: action.decidedByCycle,
    // Ultimo collaudo completo del lavoro, solo per le voci «Porta in produzione» che ne hanno uno, con l'ultimo «Riaccendi»
    releaseTest: test ? { id: test.id, status: test.status, outcome: test.outcome, relight: test.relight } : null,
    createdAt: action.createdAt,
    decidedAt: action.decidedAt,
    finishedAt: action.finishedAt,
  };
}

async function loadQueued(userId: number, number: number) {
  const [row] = await selectQueued()
    .where(and(eq(pendingActionsTable.userId, userId), eq(pendingActionsTable.number, number)))
    .limit(1);
  return row;
}

export function createPendingActionsRouter(): IRouter {
  const router: IRouter = Router();

  router.get("/pending-actions", async (req, res) => {
    const { status } = parseRequest(ListPendingActionsQueryParams, req.query);
    const userId = currentUserId(req);
    const rows = await selectQueued()
      .where(
        status === "all"
          ? eq(pendingActionsTable.userId, userId)
          : and(eq(pendingActionsTable.userId, userId), eq(pendingActionsTable.status, status)),
      )
      .orderBy(desc(pendingActionsTable.number))
      .limit(MAX_LIST);
    const data = await loadProposalData(rows);
    res.json(ListPendingActionsResponse.parse({ actions: rows.map((r) => toQueuedAction(r, data)) }));
  });

  router.get("/pending-actions/:number", async (req, res) => {
    const { number } = parseRequest(GetPendingActionParams, req.params);
    const row = await loadQueued(currentUserId(req), number);
    if (!row) {
      res.status(404).json({ error: ACTION_MESSAGES.notFound });
      return;
    }
    res.json(GetPendingActionResponse.parse(toQueuedAction(row, await loadProposalData([row]))));
  });

  // Dopo la decisione la risposta è la voce completa; `decided.ok = false` porta lo stato HTTP dell'errore
  async function respond(res: Response, userId: number, decided: DecideResult, parse: (v: unknown) => unknown) {
    if (!decided.ok) {
      res.status(decided.status).json({ error: decided.message });
      return;
    }
    const row = await loadQueued(userId, decided.action.number);
    if (!row) {
      res.status(404).json({ error: ACTION_MESSAGES.notFound });
      return;
    }
    res.json(parse(toQueuedAction(row, await loadProposalData([row]))));
  }

  router.post("/pending-actions/:number/approve", actionDecideRateLimit, async (req, res) => {
    const { number } = parseRequest(ApprovePendingActionParams, req.params);
    const body = parseRequest(ApprovePendingActionBody, req.body ?? {});
    const userId = currentUserId(req);
    const decided = await approveAction(userId, number, {
      ...(body.userToken !== undefined ? { userToken: body.userToken } : {}),
      ...(body.escludi !== undefined ? { exclude: body.escludi } : {}),
      channel: req.auth?.kind === "session" ? "session" : req.auth?.kind === "token" && req.auth.via === "embed" ? "embed" : "token",
    });
    await respond(res, userId, decided, (v) => ApprovePendingActionResponse.parse(v));
  });

  router.post("/pending-actions/:number/reject", actionDecideRateLimit, async (req, res) => {
    const { number } = parseRequest(RejectPendingActionParams, req.params);
    const body = parseRequest(RejectPendingActionBody, req.body ?? {});
    const userId = currentUserId(req);
    const decided = await rejectAction(userId, number, body.note ?? null);
    await respond(res, userId, decided, (v) => RejectPendingActionResponse.parse(v));
  });

  return router;
}
