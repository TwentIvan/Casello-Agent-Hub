import { Router, type IRouter } from "express";
import { and, asc, eq } from "drizzle-orm";
import { db, agentTriggersTable, appToolsTable, pendingActionStepsTable, pendingActionsTable } from "@workspace/db";
import {
  ListAppToolsParams,
  ListAppToolsResponse,
  CreateAppToolParams,
  CreateAppToolBody,
  CreateAppToolResponse,
  UpdateAppToolParams,
  UpdateAppToolBody,
  UpdateAppToolResponse,
  DeleteAppToolParams,
  RefreshAppMcpToolsParams,
  RefreshAppMcpToolsResponse,
} from "@workspace/api-zod";
import { TOOL_NAME, checkParamsSchema, checkPathPlaceholders, parseDefinition } from "../lib/tools/definition";
import { TOOL_LEVELS, effectiveLevel, isValidOverride, type ToolLevel } from "../lib/tools/levels";
import type { HttpDefinition, ToolKind } from "../lib/tools/types";
import { isForeignKeyViolation, isUniqueViolation } from "../lib/pg-errors";
import { loadAppConnection } from "../lib/tools/catalog";
import { McpError, listMcpTools } from "../lib/tools/mcp-client";
import { syncMcpTools } from "../lib/tools/mcp-sync";
import { mcpRefreshRateLimit } from "../middlewares/rate-limit";
import { parseRequest } from "../middlewares/error-handler";
import { TRIGGER_MESSAGES } from "../lib/triggers/messages";
import { ORG_MESSAGES } from "../lib/org/messages";
import { guarded as orgGuard } from "../lib/org/route-guards";
import { done, failed, serve, type CatalogCtx, type CatalogResult } from "../lib/org/catalog-service";

// Catalogo dei tool di un'app: i tool appartengono all'app e si assegnano agli agenti con
// PUT /agents/:id/tools.

const TOOL_HAS_ACTIONS = "il tool ha azioni in coda o già decise: disattivalo invece di eliminarlo";
const TRIGGER_TOOL_FK = "agent_triggers_tool_id_app_tools_id_fk";

const router: IRouter = Router();

const DEFAULT_PARAMS_SCHEMA = { type: "object", properties: {} };
const OVERRIDE_ONLY_RAISES = "il livello può solo essere alzato";
const MCP_LEVEL_READ_ONLY = "il livello dei tool MCP è dichiarato dal servizio";
export const LEVEL_DOWN_ONLY_FROM_CONSOLE = "il livello di un tool si abbassa solo dalla console";
const DUPLICATE_NAME = "Esiste già uno strumento con questo nome nell'app";
const TOOL_NOT_FOUND = "Strumento non trovato";

/** Errore di validazione in italiano, o null se nome, definizione e schema sono coerenti. */
function validateTool(name: string, kind: ToolKind, definition: unknown, paramsSchema: unknown): string | null {
  if (!TOOL_NAME.test(name)) {
    return "nome non valido: da 1 a 64 caratteri tra lettere, cifre, '_' e '-'";
  }
  const parsed = parseDefinition(kind, definition);
  if (!parsed.ok) return parsed.error;
  const schemaError = checkParamsSchema(paramsSchema);
  if (schemaError) return schemaError;
  if (kind === "http") return checkPathPlaceholders(parsed.value as HttpDefinition, paramsSchema as object);
  return null;
}

/** Regole sui livelli: `level` dei tool MCP solo dal servizio, deroga mai sotto il livello. */
function validateLevels(
  kind: ToolKind,
  body: { level?: ToolLevel; levelOverride?: ToolLevel | null },
  current: { level: ToolLevel; levelOverride: ToolLevel | null } | null,
): string | null {
  if (kind === "mcp" && body.level !== undefined) return MCP_LEVEL_READ_ONLY;
  const declared = body.level ?? current?.level ?? "L2";
  const override = body.levelOverride !== undefined ? body.levelOverride : (current?.levelOverride ?? null);
  return isValidOverride(declared, override) ? null : OVERRIDE_ONLY_RAISES;
}

/**
 * Vero se la modifica abbassa il livello dichiarato o quello effettivo rispetto ai valori salvati: togliere o abbassare
 * una deroga che alza il livello conta come abbassare.
 */
function isLowered(
  current: { level: ToolLevel; levelOverride: ToolLevel | null },
  next: { level: ToolLevel; levelOverride: ToolLevel | null },
): boolean {
  const rank = (level: ToolLevel) => TOOL_LEVELS.indexOf(level);
  return rank(next.level) < rank(current.level) || rank(effectiveLevel(next)) < rank(effectiveLevel(current));
}

router.get("/apps/:id/tools", orgGuard("app", "view"), async (req, res) => {
  const { id } = parseRequest(ListAppToolsParams, req.params);
  const tools = await db.select().from(appToolsTable).where(eq(appToolsTable.appId, id)).orderBy(asc(appToolsTable.id));
  res.json(ListAppToolsResponse.parse(tools));
});

/** POST /apps/:id/tools: nuovo tool nel catalogo dell'App. */
export async function createAppToolService(ctx: CatalogCtx): Promise<CatalogResult> {
  const { id } = parseRequest(CreateAppToolParams, ctx.params);
  const body = parseRequest(CreateAppToolBody, ctx.body);
  const paramsSchema = body.paramsSchema ?? DEFAULT_PARAMS_SCHEMA;
  const error = validateTool(body.name, body.kind, body.definition, paramsSchema) ?? validateLevels(body.kind, body, null);
  if (error) return failed(400, error);
  try {
    const [tool] = await db
      .insert(appToolsTable)
      .values({ ...body, paramsSchema, appId: id })
      .returning();
    return done(CreateAppToolResponse.parse(tool), 201);
  } catch (err) {
    if (isForeignKeyViolation(err)) return failed(404, ORG_MESSAGES.notFound.app);
    if (!isUniqueViolation(err, "app_tools_app_id_name_unique")) throw err;
    return failed(409, DUPLICATE_NAME);
  }
}

router.post("/apps/:id/tools", orgGuard("app", "edit"), serve(createAppToolService));

/** POST /apps/:id/mcp-tools/refresh: rilegge gli strumenti del server MCP dell'app e allinea il catalogo. */
export async function refreshAppMcpToolsService(ctx: CatalogCtx): Promise<CatalogResult> {
  const { id } = parseRequest(RefreshAppMcpToolsParams, ctx.params);
  const conn = await loadAppConnection(id);
  if (!conn.mcpUrl) return failed(409, "l'app non ha un server MCP");
  try {
    const tools = await listMcpTools(conn, { appId: id });
    return done(RefreshAppMcpToolsResponse.parse(await syncMcpTools(id, tools)));
  } catch (err) {
    if (!(err instanceof McpError)) throw err;
    return failed(502, err.message);
  }
}

router.post("/apps/:id/mcp-tools/refresh", mcpRefreshRateLimit, orgGuard("app", "edit"), serve(refreshAppMcpToolsService));

/** PATCH /apps/:id/tools/:toolId: il tool deve essere dell'App del percorso (altrimenti 404). */
export async function updateAppToolService(ctx: CatalogCtx): Promise<CatalogResult> {
  const { id, toolId } = parseRequest(UpdateAppToolParams, ctx.params);
  const body = parseRequest(UpdateAppToolBody, ctx.body);
  const [current] = await db
    .select()
    .from(appToolsTable)
    .where(and(eq(appToolsTable.id, toolId), eq(appToolsTable.appId, id)))
    .limit(1);
  if (!current) return failed(404, TOOL_NOT_FOUND);

  // Si valida il tool risultante: cambiare solo kind, definizione o schema deve restare coerente
  const kind = body.kind ?? current.kind;
  // Diventando MCP il livello scelto a mano non vale più: L2 (come un tool MCP nuovo) e niente deroga,
  // finché la sincronizzazione successiva non porta il livello dichiarato dal servizio
  const toMcp = kind === "mcp" && current.kind !== "mcp";
  const levels = toMcp ? { level: "L2" as const, levelOverride: body.levelOverride ?? null } : {};
  const error =
    validateTool(
      body.name ?? current.name,
      kind,
      body.definition ?? current.definition,
      body.paramsSchema ?? current.paramsSchema,
    ) ?? validateLevels(kind, body, toMcp ? { level: "L2", levelOverride: null } : current);
  if (error) return failed(400, error);
  // Con un token (agente di Botcave, script, pannello) il livello non scende: abbassarlo toglierebbe la conferma alle
  // scritture del tool. Alzare è sempre ammesso; abbassare solo dalla console (sessione)
  if (ctx.actor.channel !== "session") {
    const next = toMcp
      ? { level: "L2" as const, levelOverride: body.levelOverride ?? null }
      : { level: body.level ?? current.level, levelOverride: body.levelOverride !== undefined ? body.levelOverride : current.levelOverride };
    if (isLowered(current, next)) return failed(403, LEVEL_DOWN_ONLY_FROM_CONSOLE);
  }

  try {
    const [tool] = await db
      .update(appToolsTable)
      .set({ ...body, ...levels, updatedAt: new Date() })
      .where(and(eq(appToolsTable.id, toolId), eq(appToolsTable.appId, id)))
      .returning();
    if (!tool) return failed(404, TOOL_NOT_FOUND);
    return done(UpdateAppToolResponse.parse(tool));
  } catch (err) {
    if (!isUniqueViolation(err, "app_tools_app_id_name_unique")) throw err;
    return failed(409, DUPLICATE_NAME);
  }
}

router.patch("/apps/:id/tools/:toolId", orgGuard("app", "edit"), serve(updateAppToolService));

/** DELETE /apps/:id/tools/:toolId: il tool deve essere dell'App del percorso (altrimenti 404). */
export async function deleteAppToolService(ctx: CatalogCtx): Promise<CatalogResult> {
  const { id, toolId } = parseRequest(DeleteAppToolParams, ctx.params);
  const [exists] = await db
    .select({ id: appToolsTable.id })
    .from(appToolsTable)
    .where(and(eq(appToolsTable.id, toolId), eq(appToolsTable.appId, id)))
    .limit(1);
  if (!exists) return failed(404, TOOL_NOT_FOUND);
  // Lo storico delle approvazioni non si perde: un tool con azioni in coda o già decise si disattiva
  const [queued] = await db
    .select({ id: pendingActionsTable.id })
    .from(pendingActionsTable)
    .where(eq(pendingActionsTable.toolId, toolId))
    .limit(1);
  // Vale anche per un passo di una proposta, in coda o già decisa (FK RESTRICT)
  const [inStep] = await db
    .select({ id: pendingActionStepsTable.id })
    .from(pendingActionStepsTable)
    .where(eq(pendingActionStepsTable.toolId, toolId))
    .limit(1);
  if (queued || inStep) return failed(409, TOOL_HAS_ACTIONS);
  // Un innesco di sorveglianza lo chiama a ogni giro (FK RESTRICT): si elimina prima l'innesco
  const [usedBy] = await db
    .select({ id: agentTriggersTable.id })
    .from(agentTriggersTable)
    .where(eq(agentTriggersTable.toolId, toolId))
    .limit(1);
  if (usedBy) return failed(409, TRIGGER_MESSAGES.toolInUse);
  let tool;
  try {
    [tool] = await db
      .delete(appToolsTable)
      .where(and(eq(appToolsTable.id, toolId), eq(appToolsTable.appId, id)))
      .returning();
  } catch (err) {
    // Un'azione o un innesco sono arrivati tra il controllo e la cancellazione (FK RESTRICT)
    if (!isForeignKeyViolation(err)) throw err;
    return failed(409, isForeignKeyViolation(err, TRIGGER_TOOL_FK) ? TRIGGER_MESSAGES.toolInUse : TOOL_HAS_ACTIONS);
  }
  if (!tool) return failed(404, TOOL_NOT_FOUND);
  return { status: 204 };
}

router.delete("/apps/:id/tools/:toolId", orgGuard("app", "edit"), serve(deleteAppToolService));

export default router;
