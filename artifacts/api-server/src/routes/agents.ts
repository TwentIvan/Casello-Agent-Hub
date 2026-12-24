import { Router, type IRouter } from "express";
import { and, asc, eq, inArray } from "drizzle-orm";
import {
  db,
  agentSkillsTable,
  agentsTable,
  appsTable,
} from "@workspace/db";
import { runTriggerRateLimit } from "../middlewares/rate-limit";
import {
  ListAgentsQueryParams,
  ListAgentsResponse,
  CreateAgentBody,
  CreateAgentResponse,
  GetAgentParams,
  GetAgentResponse,
  UpdateAgentParams,
  UpdateAgentBody,
  UpdateAgentResponse,
  DeleteAgentParams,
  SetAgentToolsParams,
  SetAgentToolsBody,
  SetAgentToolsResponse,
  SetAppAgentModelsParams,
  SetAppAgentModelsBody,
  SetAppAgentModelsResponse,
  TriggerRunParams,
  TriggerRunBody,
  TriggerRunResponse,
  ListAgentSkillsParams,
  ListAgentSkillsResponse,
  DeleteAgentSkillParams,
  GetAgentModelEvaluationParams,
  GetAgentModelEvaluationResponse,
} from "@workspace/api-zod";
import { AGENT_WITHOUT_MODEL } from "../lib/run-executor";
import { RUN_QUEUE_MESSAGES, createQueuedRun } from "../lib/run-queue";
import { AgentError, createAreaAgent, setAgentTools, updateAgent } from "../lib/agents";
import { budgetColumn, runBudgetBlock } from "../lib/budget";
import { currentUserId, runsTokenRestriction } from "../lib/auth";
import { ORG_MESSAGES } from "../lib/org/messages";
import { orgScope } from "../lib/org/scope";
import { guarded as orgGuard, guardedOrg } from "../lib/org/route-guards";
import { done, failed, serve, type CatalogCtx, type CatalogResult } from "../lib/org/catalog-service";
import { ModelChoiceError, NO_MODEL, chooseOwnModel, type ModelChoice } from "../lib/ai/choice";
import { resolveAgentModel } from "../lib/ai/default-model";
import { EVALUATION_MESSAGES } from "../lib/model-evaluation/evaluate";
import { evaluateAgentModel } from "../lib/model-evaluation/service";
import { toPublicRun, userTokenFrom, withToolIds, withToolIdsOne } from "./serializers";
import { parseRequest } from "../middlewares/error-handler";

const router: IRouter = Router();

router.get("/agents", async (req, res) => {
  const { appId } = parseRequest(ListAgentsQueryParams, req.query);
  const agents = await db
    .select()
    .from(agentsTable)
    .where(and(orgScope(req, "agent"), appId !== undefined ? eq(agentsTable.appId, appId) : undefined))
    .orderBy(asc(agentsTable.id));
  res.json(ListAgentsResponse.parse(await withToolIds(agents)));
});

// Gli agenti creati dalla UI sono sempre di area: il generale nasce con l'app.
// Modello (chi configura paga): `aiModelId` deve essere un modello di un account dell'utente;
// senza, il predefinito dell'utente (se è ancora suo), altrimenti nessuno.
/** POST /agents: l'App del corpo deve essere dell'organizzazione dell'attore (altrimenti 404, come inesistente). */
export async function createAgentService(ctx: CatalogCtx): Promise<CatalogResult> {
  const { aiModelId, ...body } = parseRequest(CreateAgentBody, ctx.body);
  const [app] = await db
    .select({ id: appsTable.id })
    .from(appsTable)
    .where(and(eq(appsTable.id, body.appId), eq(appsTable.organizationId, ctx.actor.organizationId)))
    .limit(1);
  if (!app) return failed(404, ORG_MESSAGES.notFound.app);
  let choice: ModelChoice;
  try {
    choice = await resolveAgentModel(ctx.actor.userId, aiModelId);
  } catch (err) {
    if (!(err instanceof ModelChoiceError)) throw err;
    return failed(400, err.message);
  }
  try {
    const agent = await createAreaAgent(body, choice);
    return done(CreateAgentResponse.parse(await withToolIdsOne(agent)), 201);
  } catch (err) {
    if (!(err instanceof AgentError)) throw err;
    return failed(err.status, err.message);
  }
}

router.post("/agents", guardedOrg("agent", "edit"), serve(createAgentService));

router.get("/agents/:id", orgGuard("agent", "view"), async (req, res) => {
  const { id } = parseRequest(GetAgentParams, req.params);
  const [agent] = await db.select().from(agentsTable).where(eq(agentsTable.id, id)).limit(1);
  if (!agent) {
    res.status(404).json({ error: "Agente non trovato" });
    return;
  }
  res.json(GetAgentResponse.parse(await withToolIdsOne(agent)));
});

// Valutazione del modello (issue #112): solo letture, candidati tra i modelli degli account dell'utente
router.get("/agents/:id/model-evaluation", orgGuard("agent", "view"), async (req, res) => {
  const { id } = parseRequest(GetAgentModelEvaluationParams, req.params);
  const evaluation = await evaluateAgentModel(id, currentUserId(req));
  if (!evaluation) {
    res.status(404).json({ error: EVALUATION_MESSAGES.agentNotFound });
    return;
  }
  res.json(GetAgentModelEvaluationResponse.parse(evaluation));
});

/**
 * Campi del modello da aggiornare. Si controlla solo un modello che CAMBIA: chi modifica un agente
 * configurato da un altro utente (es. solo il nome) ne conserva il modello, e quindi l'account che
 * paga, senza poterlo scegliere lui. `aiModelId: null` toglie il modello: le run non partono finché
 * non se ne sceglie un altro.
 */
async function modelUpdate(
  current: { aiModelId: number | null },
  aiModelId: number | null | undefined,
  userId: number,
): Promise<Partial<ModelChoice>> {
  if (aiModelId === undefined || aiModelId === current.aiModelId) return {};
  if (aiModelId === null) return NO_MODEL;
  return chooseOwnModel(aiModelId, userId);
}

/** Messaggi fissi delle modifiche che con un token si rifiutano (revisione I1). */
export const AGENT_GUARD_MESSAGES = {
  confirmOff: "la conferma delle scritture di un agente si spegne solo dalla console",
  budgetUp: "il tetto di spesa di un agente si alza o si toglie solo dalla console",
} as const;

/** Vero se il nuovo tetto allenta quello salvato: lo toglie (null) o lo alza. Senza tetto salvato ogni valore stringe. */
function budgetRaised(saved: string | null, next: number | null): boolean {
  if (saved === null) return false;
  return next === null || Number(budgetColumn(next)) > Number(saved);
}

/** PATCH /agents/:id. Con un token (non dalla console) i freni dell'agente si stringono ma non si allentano. */
export async function updateAgentService(ctx: CatalogCtx): Promise<CatalogResult> {
  const { id } = parseRequest(UpdateAgentParams, ctx.params);
  const { aiModelId, monthlyBudgetUsd, confirmWrites, ...body } = parseRequest(UpdateAgentBody, ctx.body);
  const [current] = await db
    .select({
      aiModelId: agentsTable.aiModelId,
      role: agentsTable.role,
      confirmWrites: agentsTable.confirmWrites,
      monthlyBudgetUsd: agentsTable.monthlyBudgetUsd,
    })
    .from(agentsTable)
    .where(eq(agentsTable.id, id))
    .limit(1);
  if (!current) return failed(404, ORG_MESSAGES.notFound.agent);
  // Con un token (agente di Botcave, script, pannello) i freni dell'agente si stringono ma non si allentano: spegnere la
  // conferma delle scritture, togliere o alzare il tetto si fa solo dalla console (sessione)
  if (ctx.actor.channel !== "session") {
    // Il Responsabile (general) ha la conferma sempre: il valore si ignora, quindi non allenta nulla
    if (confirmWrites === false && current.confirmWrites && current.role !== "general") return failed(403, AGENT_GUARD_MESSAGES.confirmOff);
    if (monthlyBudgetUsd !== undefined && budgetRaised(current.monthlyBudgetUsd, monthlyBudgetUsd)) return failed(403, AGENT_GUARD_MESSAGES.budgetUp);
  }
  let modelFields: Partial<ModelChoice>;
  try {
    modelFields = await modelUpdate(current, aiModelId, ctx.actor.userId);
  } catch (err) {
    if (!(err instanceof ModelChoiceError)) throw err;
    return failed(400, err.message);
  }
  try {
    const agent = await updateAgent(id, {
      ...body,
      ...modelFields,
      // il Responsabile (general) ha le scritture in coda sempre: il valore si ignora
      ...(confirmWrites !== undefined && current.role !== "general" && { confirmWrites }),
      ...(monthlyBudgetUsd !== undefined && { monthlyBudgetUsd: budgetColumn(monthlyBudgetUsd) }),
    });
    return done(UpdateAgentResponse.parse(await withToolIdsOne(agent)));
  } catch (err) {
    if (!(err instanceof AgentError)) throw err;
    return failed(err.status, err.message);
  }
}

router.patch("/agents/:id", orgGuard("agent", "edit"), serve(updateAgentService));

/** DELETE /agents/:id: il Responsabile (general) non si elimina. */
export async function deleteAgentService(ctx: CatalogCtx): Promise<CatalogResult> {
  const { id } = parseRequest(DeleteAgentParams, ctx.params);
  const [agent] = await db.select().from(agentsTable).where(eq(agentsTable.id, id)).limit(1);
  if (!agent) return failed(404, ORG_MESSAGES.notFound.agent);
  if (agent.role === "general") return failed(409, "L'agente generale non si può eliminare");
  await db.delete(agentsTable).where(eq(agentsTable.id, id));
  return { status: 204 };
}

router.delete("/agents/:id", orgGuard("agent", "edit"), serve(deleteAgentService));

// ── Tool assegnati all'agente ───────────────────────────────────────────────

/** PUT /agents/:id/tools: solo tool dell'App dell'agente (quindi della stessa organizzazione), altrimenti 400. */
export async function setAgentToolsService(ctx: CatalogCtx): Promise<CatalogResult> {
  const { id } = parseRequest(SetAgentToolsParams, ctx.params);
  const { toolIds } = parseRequest(SetAgentToolsBody, ctx.body);
  try {
    const updated = await setAgentTools(id, toolIds);
    return done(SetAgentToolsResponse.parse(await withToolIdsOne(updated)));
  } catch (err) {
    if (!(err instanceof AgentError)) throw err;
    return failed(err.status, err.message);
  }
}

router.put("/agents/:id/tools", orgGuard("agent", "edit"), serve(setAgentToolsService));

// ── Mappa dei modelli degli agenti di un'app ────────────────────────────────

// Tutto o niente: prima si verifica ogni agente (dell'app) e ogni modello (dell'utente, come per
// `PATCH /agents/:id`), poi si aggiorna in una sola transazione. null = nessun modello.
export async function setAppAgentModelsService(ctx: CatalogCtx): Promise<CatalogResult> {
  const { id } = parseRequest(SetAppAgentModelsParams, ctx.params);
  const { assignments } = parseRequest(SetAppAgentModelsBody, ctx.body);

  const agentIds = assignments.map((a) => a.agentId);
  if (new Set(agentIds).size !== agentIds.length) return failed(400, "Un agente compare più volte");
  const [app] = await db.select({ id: appsTable.id }).from(appsTable).where(eq(appsTable.id, id)).limit(1);
  if (!app) return failed(404, ORG_MESSAGES.notFound.app);
  const owned = await db
    .select({ id: agentsTable.id })
    .from(agentsTable)
    .where(and(eq(agentsTable.appId, id), inArray(agentsTable.id, agentIds)));
  if (owned.length !== agentIds.length) return failed(400, "Alcuni agenti non esistono o non appartengono all'app");
  const userId = ctx.actor.userId;
  let choices: ModelChoice[];
  try {
    choices = await Promise.all(
      assignments.map((a) => (a.aiModelId === null ? NO_MODEL : chooseOwnModel(a.aiModelId, userId))),
    );
  } catch (err) {
    if (!(err instanceof ModelChoiceError)) throw err;
    return failed(400, err.message);
  }

  const updated = await db.transaction(async (tx) => {
    const rows = [];
    for (const [i, a] of assignments.entries()) {
      const [row] = await tx
        .update(agentsTable)
        .set({ ...choices[i]!, updatedAt: new Date() })
        .where(and(eq(agentsTable.id, a.agentId), eq(agentsTable.appId, id)))
        .returning();
      rows.push(row!);
    }
    return rows;
  });
  return done(SetAppAgentModelsResponse.parse(await withToolIds(updated)));
}

router.put("/apps/:id/agent-models", orgGuard("app", "edit"), serve(setAppAgentModelsService));

// ── Skill dell'agente (create approvando le proposte dell'architetto) ───────

router.get("/agents/:id/skills", orgGuard("agent", "view"), async (req, res) => {
  const { id } = parseRequest(ListAgentSkillsParams, req.params);
  const skills = await db
    .select()
    .from(agentSkillsTable)
    .where(eq(agentSkillsTable.agentId, id))
    .orderBy(asc(agentSkillsTable.id));
  res.json(ListAgentSkillsResponse.parse(skills));
});

// La skill deve appartenere all'agente del percorso: altrimenti 404, come se non esistesse
/** DELETE /agents/:id/skills/:skillId: la skill deve appartenere all'agente del percorso (altrimenti 404). */
export async function deleteAgentSkillService(ctx: CatalogCtx): Promise<CatalogResult> {
  const { id, skillId } = parseRequest(DeleteAgentSkillParams, ctx.params);
  const [skill] = await db
    .delete(agentSkillsTable)
    .where(and(eq(agentSkillsTable.id, skillId), eq(agentSkillsTable.agentId, id)))
    .returning({ id: agentSkillsTable.id });
  if (!skill) return failed(404, "Skill non trovata");
  return { status: 204 };
}

router.delete("/agents/:id/skills/:skillId", orgGuard("agent", "edit"), serve(deleteAgentSkillService));

// ── Run (avviate su un agente) ──────────────────────────────────────────────

router.post("/agents/:id/runs", orgGuard("agent", "run"), runTriggerRateLimit, async (req, res) => {
  const { id } = parseRequest(TriggerRunParams, req.params);
  const body = parseRequest(TriggerRunBody, req.body);
  const userToken = userTokenFrom(req);

  const [agent] = await db.select().from(agentsTable).where(eq(agentsTable.id, id)).limit(1);
  if (!agent) {
    res.status(404).json({ error: "Agente non trovato" });
    return;
  }
  // Token `runs`: solo sugli agenti della sua App (un vecchio token senza App: qualunque App della sua organizzazione,
  // già controllata da `guarded`)
  const restricted = runsTokenRestriction(req);
  if (restricted !== null && restricted.appId !== null && agent.appId !== restricted.appId) {
    res.status(403).json({ error: ORG_MESSAGES.runsTokenOtherApp });
    return;
  }
  // Niente più ripiego sul gateway: senza modello la run non parte (nessuna run creata)
  if (agent.aiModelId === null) {
    res.status(409).json({ error: AGENT_WITHOUT_MODEL });
    return;
  }

  const blocked = await runBudgetBlock(agent);
  if (blocked) {
    res.status(409).json({ error: blocked });
    return;
  }

  // Il modello si fissa sulla run: la spesa resta di chi pagava alla partenza anche se l'agente cambia modello.
  // La run va in coda: la avvia lo scheduler (run-queue.ts) quando c'è posto, e la UI ne segue lo stato con
  // GET /runs/:id. Tetti e modello si ricontrollano alla partenza.
  const auth = req.auth;
  const queued = await createQueuedRun({
    agent,
    input: body.input ?? null,
    userToken,
    clientTools: body.clientTools ?? false,
    startedByUserId: currentUserId(req),
    startedByTokenId: auth?.kind === "token" ? auth.tokenId : null,
  });
  if (!queued.ok) {
    res.status(429).json({ error: RUN_QUEUE_MESSAGES.queueFull });
    return;
  }
  const run = queued.run;

  res.status(202).json(TriggerRunResponse.parse(toPublicRun(run)));
});

export default router;
