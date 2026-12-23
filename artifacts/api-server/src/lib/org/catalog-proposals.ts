import { randomUUID } from "node:crypto";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { agentsTable, appsTable, db, organizationMembersTable, pendingActionsTable, usersTable, type PendingActionRow } from "@workspace/db";
import { enqueueCatalogChangeItem, TOO_MANY_PENDING_MESSAGE } from "../actions/queue";
import type { DecideResult } from "../actions/decide";
import { AGENT_DENIED_ROUTES, TOKEN_MESSAGES } from "../auth";
import { logger } from "../logger";
import { decryptSecret } from "../secrets";
import { RequestValidationError, zodErrorMessage } from "../../middlewares/error-handler";
import { AGENT_MERGE_DENIED, grantsMerge } from "../teams/merge-guard";
import { membership } from "./membership";
import { ORG_MESSAGES } from "./messages";
import { can } from "./permissions";
import { loadOrgObject, type OrgObjectType } from "./load";
import { resultError, type CatalogCtx, type CatalogResult, type CatalogService } from "./catalog-service";
import type { OrgActor, OrgObject } from "./types";

// Proposte dei membri sui cataloghi (spec organizzazioni §6.2): un membro (o il token `agent` di Barbara, §6.5) non
// modifica App, agenti, tool, skill e modelli di squadra; propone la modifica, che diventa una voce `catalog_change` in
// «Da confermare» per ciascun admin dell'organizzazione. Il primo admin che approva la esegue: la stessa funzione di
// servizio della route (mai una richiesta HTTP interna), con lui come attore e con la validazione della route rifatta;
// le voci degli altri admin si chiudono. Si propongono solo le route di catalogo con azione `edit` elencate qui sotto;
// le altre route `edit` dei cataloghi stanno in NOT_PROPOSABLE con il motivo. src/lib/org/catalog-proposals.test.ts
// confronta i due elenchi con i middleware `guarded` montati sulle route.

type Method = "POST" | "PUT" | "PATCH" | "DELETE";
interface Schema {
  parse(value: unknown): unknown;
}

/** Oggetto che la modifica tocca: parametro del percorso, campo del corpo (es. `appId` di POST /agents) o nessuno (creazione). */
type Target = { type: OrgObjectType; param: string } | { type: OrgObjectType; bodyField: string } | { type: OrgObjectType; create: true };

export interface CatalogProposalRoute {
  method: Method;
  /** Percorso come registrato in Express, rispetto a /api. */
  path: string;
  target: Target;
  /** Schemi della route: la proposta si valida già alla creazione (400 con il messaggio di sempre). */
  params?: Schema;
  body?: Schema;
  execute: CatalogService;
  /** Il corpo cambia indirizzi, autenticazione o segreti dell'oggetto: non si propone. */
  touchesSecrets?: (ctx: CatalogCtx) => Promise<boolean>;
  /** Controllo in più per il token `agent` (Barbara): messaggio del rifiuto o null. */
  agentCheck?: (ctx: CatalogCtx) => Promise<string | null>;
}


/**
 * Route `edit` dei cataloghi che non si propongono, con il motivo. Le route con `edit_secrets` (creazione di un'App,
 * segreto d'identità, nuova app da zero) non sono qui: non sono `edit` e restano solo dell'admin dalla console.
 */
export const NOT_PROPOSABLE: Readonly<Record<string, string>> = {
  "POST /apps/:id/architecture/refresh": "generazione a pagamento della sintesi dell'architettura: la avvia l'admin",
  "PUT /apps/:id/evolution": "il ciclo di evoluzione vuole il consenso di chi lo attiva e paga",
  "DELETE /apps/:id/evolution": "il ciclo di evoluzione si ferma e si elimina dalla console dell'admin",
  "POST /apps/:id/evolution/stop": "il ciclo di evoluzione si ferma dalla console dell'admin",
  "POST /apps/:id/evolution/resume": "il ciclo di evoluzione lo riprende chi lo paga, con il suo consenso",
  "POST /apps/:id/evolution/run-now": "un giro del ciclo di evoluzione lo avvia chi lo paga",
  "POST /apps/:id/identity-test": "prova del segreto d'identità: uno strumento dell'admin, non una modifica",
  "PATCH /analysis-items/:id": "la revisione delle proposte dell'architetto è già la decisione dell'admin",
};

/** Route proponibili, con la loro funzione di servizio (import dinamici: i moduli delle route importano questo file). */
export async function catalogProposalRoutes(): Promise<CatalogProposalRoute[]> {
  const [zod, apps, tools, agents, skills, templates, bugs, tests] = await Promise.all([
    import("@workspace/api-zod"),
    import("../../routes/apps"),
    import("../../routes/app-tools"),
    import("../../routes/agents"),
    import("../../routes/skills"),
    import("../../routes/team-templates"),
    import("../../routes/app-bugs"),
    import("../../routes/release-tests"),
  ]);
  const { getTemplate } = await import("../teams/templates");
  const app = (param = "id"): Target => ({ type: "app", param });
  const roles = (body: unknown): Array<{ key: string; code?: string | null }> | undefined => {
    const r = (body as { roles?: unknown } | null)?.roles;
    return Array.isArray(r) ? (r as Array<{ key: string; code?: string | null }>) : undefined;
  };
  return [
    {
      method: "PATCH",
      path: "/apps/:id",
      target: app(),
      params: zod.UpdateAppParams,
      body: zod.UpdateAppBody,
      execute: apps.updateAppService,
      touchesSecrets: async (ctx) => {
        const found = await loadAppRow(Number(ctx.params["id"]));
        return found !== null && apps.appSecretChanges(ctx.body, found).length > 0;
      },
    },
    { method: "PUT", path: "/apps/:id/page-actions", target: app(), params: zod.UpdateAppPageActionsParams, body: zod.UpdateAppPageActionsBody, execute: apps.updateAppPageActionsService },
    { method: "DELETE", path: "/apps/:id", target: app(), params: zod.DeleteAppParams, execute: apps.deleteAppService },
    { method: "POST", path: "/apps/:id/tools", target: app(), params: zod.CreateAppToolParams, body: zod.CreateAppToolBody, execute: tools.createAppToolService },
    { method: "POST", path: "/apps/:id/mcp-tools/refresh", target: app(), params: zod.RefreshAppMcpToolsParams, execute: tools.refreshAppMcpToolsService },
    { method: "PATCH", path: "/apps/:id/tools/:toolId", target: app(), params: zod.UpdateAppToolParams, body: zod.UpdateAppToolBody, execute: tools.updateAppToolService },
    { method: "DELETE", path: "/apps/:id/tools/:toolId", target: app(), params: zod.DeleteAppToolParams, execute: tools.deleteAppToolService },
    { method: "PUT", path: "/apps/:id/agent-models", target: app(), params: zod.SetAppAgentModelsParams, body: zod.SetAppAgentModelsBody, execute: agents.setAppAgentModelsService },
    { method: "POST", path: "/agents", target: { type: "app", bodyField: "appId" }, body: zod.CreateAgentBody, execute: agents.createAgentService },
    { method: "PATCH", path: "/agents/:id", target: { type: "agent", param: "id" }, params: zod.UpdateAgentParams, body: zod.UpdateAgentBody, execute: agents.updateAgentService },
    { method: "DELETE", path: "/agents/:id", target: { type: "agent", param: "id" }, params: zod.DeleteAgentParams, execute: agents.deleteAgentService },
    { method: "PUT", path: "/agents/:id/tools", target: { type: "agent", param: "id" }, params: zod.SetAgentToolsParams, body: zod.SetAgentToolsBody, execute: agents.setAgentToolsService },
    { method: "DELETE", path: "/agents/:id/skills/:skillId", target: { type: "agent", param: "id" }, params: zod.DeleteAgentSkillParams, execute: agents.deleteAgentSkillService },
    { method: "POST", path: "/skills", target: { type: "skill", create: true }, body: zod.CreateSkillBody, execute: skills.createSkillService },
    { method: "PATCH", path: "/skills/:code", target: { type: "skill", param: "code" }, params: zod.UpdateSkillParams, body: zod.UpdateSkillBody, execute: skills.updateSkillService },
    { method: "POST", path: "/skills/:code/deprecate", target: { type: "skill", param: "code" }, params: zod.DeprecateSkillParams, execute: skills.deprecateSkillService },
    {
      method: "POST",
      path: "/team-templates",
      target: { type: "team_template", create: true },
      body: zod.CreateTeamTemplateBody,
      execute: templates.createTeamTemplateService,
      // Solo l'utente concede il merge a un ruolo (lib/teams/merge-guard.ts): Barbara non lo propone
      agentCheck: async (ctx) => (grantsMerge(roles(ctx.body) ?? [], []) ? AGENT_MERGE_DENIED : null),
    },
    {
      method: "PUT",
      path: "/team-templates/:id",
      target: { type: "team_template", param: "id" },
      params: zod.SaveTeamTemplateParams,
      body: zod.SaveTeamTemplateBody,
      execute: templates.saveTeamTemplateService,
      agentCheck: async (ctx) => {
        const next = roles(ctx.body);
        if (!next) return null;
        const current = await getTemplate(Number(ctx.params["id"])).catch(() => null);
        return current && grantsMerge(next, current.roles) ? AGENT_MERGE_DENIED : null;
      },
    },
    { method: "DELETE", path: "/team-templates/:id", target: { type: "team_template", param: "id" }, params: zod.DeleteTeamTemplateParams, execute: templates.deleteTeamTemplateService },
    { method: "PATCH", path: "/apps/:id/bug-settings", target: app(), params: zod.UpdateBugSettingsParams, body: zod.UpdateBugSettingsBody, execute: bugs.updateBugSettingsService },
    { method: "PUT", path: "/apps/:id/test-recipe", target: app(), params: zod.UpdateAppTestRecipeParams, body: zod.UpdateAppTestRecipeBody, execute: tests.updateTestRecipeService },
  ];
}

async function loadAppRow(id: number) {
  if (!Number.isSafeInteger(id) || id < 1 || id > 2_147_483_647) return null;
  const [row] = await db.select().from(appsTable).where(eq(appsTable.id, id)).limit(1);
  return row ?? null;
}

// ── Percorsi ────────────────────────────────────────────────────────────────

const METHODS: readonly Method[] = ["POST", "PUT", "PATCH", "DELETE"];

/** Percorso normalizzato rispetto a /api (senza `/api` iniziale né barra finale), o null se non valido. */
export function normalizeProposalPath(raw: string): string | null {
  let path = raw.trim();
  if (path.startsWith("/api/")) path = path.slice(4);
  if (!path.startsWith("/") || path.length > 300 || /[?#\s\\]/.test(path)) return null;
  if (path.length > 1 && path.endsWith("/")) path = path.slice(0, -1);
  const segments = path.split("/").slice(1);
  if (segments.some((s) => s === "" || s === "." || s === "..")) return null;
  return path;
}

/** Parametri del percorso se `path` corrisponde al modello (`/agents/:id`), altrimenti null. */
export function matchPath(pattern: string, path: string): Record<string, string> | null {
  const p = pattern.split("/").slice(1);
  const s = path.split("/").slice(1);
  if (p.length !== s.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < p.length; i++) {
    const seg = p[i]!;
    if (seg.startsWith(":")) {
      let value: string;
      try {
        value = decodeURIComponent(s[i]!);
      } catch {
        return null;
      }
      params[seg.slice(1)] = value;
    } else if (seg.toLowerCase() !== s[i]!.toLowerCase()) return null;
  }
  return params;
}

function findRoute(routes: CatalogProposalRoute[], method: string, path: string): { route: CatalogProposalRoute; params: Record<string, string> } | null {
  for (const route of routes) {
    if (route.method !== method) continue;
    const params = matchPath(route.path, path);
    if (params) return { route, params };
  }
  return null;
}

/** Id dell'oggetto toccato dalla modifica (stringa per le skill, numero per gli altri tipi); null se manca. */
function targetId(target: Target, ctx: CatalogCtx): number | string | null {
  if ("create" in target) return null;
  const raw = "param" in target ? ctx.params[target.param] : (ctx.body as Record<string, unknown> | null)?.[target.bodyField];
  if (target.type === "skill") return typeof raw === "string" && raw.length > 0 ? raw : null;
  const n = typeof raw === "number" ? raw : typeof raw === "string" && /^\d{1,10}$/.test(raw) ? Number(raw) : NaN;
  return Number.isSafeInteger(n) && n >= 1 && n <= 2_147_483_647 ? n : null;
}

type Fail = { ok: false; status: 400 | 403 | 404 | 409; message: string };
const fail = (status: Fail["status"], message: string): Fail => ({ ok: false, status, message });

/**
 * Controlla l'oggetto della modifica per l'attore e l'azione: inesistente, di un'altra organizzazione o non visibile → 404
 * col messaggio del tipo; azione non permessa → 403. Per le creazioni il permesso sull'organizzazione dell'attore.
 * Restituisce l'App toccata (per la colonna `app_id` della voce) o null.
 */
async function checkTarget(actor: OrgActor, target: Target, ctx: CatalogCtx, action: "view" | "edit"): Promise<{ ok: true; appId: number | null } | Fail> {
  if ("create" in target) {
    const decision = can(actor, action, { type: target.type, organizationId: actor.organizationId } as OrgObject);
    return decision === "allow" ? { ok: true, appId: null } : fail(403, ORG_MESSAGES.catalogAdminOnly);
  }
  const id = targetId(target, ctx);
  const object = id === null ? null : await loadOrgObject(target.type, id, actor.organizationId);
  const decision = object === null ? "hidden" : can(actor, action, object);
  if (decision === "hidden" || object === null) return fail(404, ORG_MESSAGES.notFound[target.type]);
  if (decision === "forbidden") return fail(403, ORG_MESSAGES.catalogAdminOnly);
  let appId: number | null = null;
  if (target.type === "app") appId = object.id;
  else if (target.type === "agent") {
    const [row] = await db.select({ appId: agentsTable.appId }).from(agentsTable).where(eq(agentsTable.id, object.id)).limit(1);
    appId = row?.appId ?? null;
  }
  return { ok: true, appId };
}

/** Valida parametri e corpo con gli schemi della route: il messaggio di sempre, o null. */
function validationError(route: CatalogProposalRoute, ctx: CatalogCtx): string | null {
  try {
    route.params?.parse(ctx.params);
    route.body?.parse(ctx.body);
    return null;
  } catch (err) {
    const zodError = err as { issues?: unknown };
    if (Array.isArray(zodError.issues)) return zodErrorMessage(err as never);
    throw err;
  }
}

// ── Proposta ────────────────────────────────────────────────────────────────

/** Gruppi di proposte ancora aperti (con almeno una voce in attesa) per autore nell'organizzazione. */
export const MAX_OPEN_PROPOSALS = 10;

export interface ProposeInput {
  method: string;
  path: string;
  body?: unknown;
  summary: string;
}

/**
 * Proposta di un membro (o del token `agent`, `agentToken`): una voce `catalog_change` per ogni admin dell'organizzazione,
 * con lo stesso `proposalGroup`. L'attore deve essere un membro (l'admin modifica direttamente); il percorso una route di
 * catalogo proponibile; l'oggetto visibile all'attore; il corpo valido per la route e senza segreti.
 */
export async function proposeCatalogChange(
  actor: OrgActor,
  input: ProposeInput,
  opts: { agentToken?: boolean } = {},
): Promise<{ ok: true; numbers: number[]; proposalGroup: string } | Fail> {
  if (actor.role === "admin") return fail(400, ORG_MESSAGES.proposalAdmin);
  const summary = input.summary.trim();
  if (summary.length < 1 || summary.length > 300 || /[\r\n]/.test(summary)) return fail(400, ORG_MESSAGES.proposalSummary);
  const method = input.method.toUpperCase();
  const path = normalizeProposalPath(input.path);
  if (!METHODS.includes(method as Method) || path === null) return fail(400, ORG_MESSAGES.proposalPathNotAllowed);
  const routes = await catalogProposalRoutes();
  const found = findRoute(routes, method, path);
  if (!found) {
    for (const [key, reason] of Object.entries(NOT_PROPOSABLE)) {
      const [m, pattern] = key.split(" ") as [string, string];
      if (m === method && matchPath(pattern, path)) return fail(400, ORG_MESSAGES.proposalNotProposable(reason));
    }
    return fail(400, ORG_MESSAGES.proposalPathNotAllowed);
  }
  const { route, params } = found;
  // Barbara resta esclusa dalle route già negate al suo token (configurazione delle App, eliminazioni…), anche come proposta
  if (opts.agentToken && AGENT_DENIED_ROUTES.some((r) => r.method === method && r.path.test(path))) return fail(403, TOKEN_MESSAGES.scope);
  const ctx: CatalogCtx = { actor, params, body: input.body ?? {} };
  const checked = await checkTarget(actor, route.target, ctx, "view");
  if (!checked.ok) return checked;
  const invalid = validationError(route, ctx);
  if (invalid) return fail(400, invalid);
  if (route.touchesSecrets && (await route.touchesSecrets(ctx))) return fail(400, ORG_MESSAGES.proposalSecrets);
  if (opts.agentToken && route.agentCheck) {
    const denied = await route.agentCheck(ctx);
    if (denied) return fail(403, denied);
  }

  // Al più MAX_OPEN_PROPOSALS gruppi aperti (con almeno una voce in attesa) per autore: le proposte riempiono le code degli admin
  const [open] = await db
    .select({ n: sql<number>`count(distinct ${pendingActionsTable.argsPublic} ->> 'proposalGroup')::int` })
    .from(pendingActionsTable)
    .where(
      and(
        eq(pendingActionsTable.kind, "catalog_change"),
        eq(pendingActionsTable.status, "pending"),
        eq(pendingActionsTable.organizationId, actor.organizationId),
        sql`(${pendingActionsTable.argsPublic} -> 'proposedBy' ->> 'userId') = ${String(actor.userId)}`,
      ),
    );
  if (Number(open?.n ?? 0) >= MAX_OPEN_PROPOSALS) return fail(409, ORG_MESSAGES.proposalTooManyOpen(MAX_OPEN_PROPOSALS));

  const admins = await db
    .select({ userId: organizationMembersTable.userId })
    .from(organizationMembersTable)
    .where(and(eq(organizationMembersTable.organizationId, actor.organizationId), eq(organizationMembersTable.role, "admin")))
    .orderBy(asc(organizationMembersTable.userId));
  const [proposer] = await db.select({ name: usersTable.name, email: usersTable.email }).from(usersTable).where(eq(usersTable.id, actor.userId)).limit(1);
  const proposalGroup = randomUUID();
  const request = { method, path, body: ctx.body };
  const detail = {
    ...request,
    proposalGroup,
    proposedBy: { userId: actor.userId, name: proposer?.name?.trim() || proposer?.email || null, viaAgent: opts.agentToken === true },
  };
  const numbers = await db.transaction(async (tx) => {
    const out: number[] = [];
    for (const { userId } of admins) {
      const queued = await enqueueCatalogChangeItem(
        { userId, organizationId: actor.organizationId, appId: checked.appId, recipient: `${method} ${path}`, summary, request, detail },
        tx,
      );
      // Coda di un admin piena: quell'admin non la riceve, gli altri sì
      if (queued.ok) out.push(queued.number);
    }
    return out;
  });
  if (admins.length === 0) return fail(409, ORG_MESSAGES.proposalNoAdmin);
  if (numbers.length === 0) return fail(409, TOO_MANY_PENDING_MESSAGE);
  logger.info({ organizationId: actor.organizationId, proposedBy: actor.userId, admins: numbers.length }, "Proposta di modifica del catalogo in coda");
  return { ok: true, numbers, proposalGroup };
}

// ── Esecuzione ──────────────────────────────────────────────────────────────

const failDecide = (status: 400 | 404 | 409 | 500, message: string): DecideResult => ({ ok: false, status, message });

async function finishAction(id: number, set: { status: "done" | "failed"; result?: string | null; errorMessage?: string | null }) {
  const [row] = await db.update(pendingActionsTable).set({ ...set, finishedAt: new Date() }).where(eq(pendingActionsTable.id, id)).returning();
  return row;
}

/**
 * Approvazione di una voce `catalog_change` da parte del suo admin (`approveAction`): l'admin deve esserlo ancora. La
 * prenotazione vale per tutto il gruppo, in una transazione: le voci del gruppo si bloccano (FOR UPDATE, per id), la propria
 * passa a `executing` solo se è ancora `pending` e le gemelle ancora in attesa (degli altri admin) diventano `rejected`
 * «proposta già decisa da un altro admin» PRIMA dell'esecuzione: due admin che approvano insieme non eseguono due volte (il
 * secondo riceve 409). Poi oggetto, permesso, validazione e assenza di segreti si ricontrollano con l'admin come attore e la
 * modifica si esegue con la funzione di servizio della route; un oggetto sparito o di un'altra organizzazione chiude la voce
 * `failed` col messaggio fisso (il gruppo resta chiuso: il membro ripropone). `channel` = canale da cui l'admin approva (le
 * regole delle route che distinguono la console dai token valgono anche qui).
 */
export async function approveCatalogChange(
  userId: number,
  action: PendingActionRow,
  channel: OrgActor["channel"] = "token",
): Promise<DecideResult> {
  const organizationId = action.organizationId;
  if (organizationId === null || (await membership(userId, organizationId)) !== "admin") return failDecide(409, ORG_MESSAGES.catalogAdminOnly);
  if (!(await claimGroup(userId, action))) return failDecide(409, "azione già decisa");
  const admin: OrgActor = { userId, organizationId, role: "admin", channel };
  let result: CatalogResult;
  try {
    const request = JSON.parse(decryptSecret(action.argsEnc)) as { method?: unknown; path?: unknown; body?: unknown };
    const routes = await catalogProposalRoutes();
    const path = typeof request.path === "string" ? normalizeProposalPath(request.path) : null;
    const found = path === null || typeof request.method !== "string" ? null : findRoute(routes, request.method, path);
    if (!found) return closeWith(action.id, "failed", ORG_MESSAGES.proposalNotExecutable);
    const ctx: CatalogCtx = { actor: admin, params: found.params, body: request.body ?? {} };
    const checked = await checkTarget(admin, found.route.target, ctx, "edit");
    if (!checked.ok) return closeWith(action.id, "failed", checked.status === 404 ? ORG_MESSAGES.proposalTargetGone : checked.message);
    const invalid = validationError(found.route, ctx);
    if (invalid) return closeWith(action.id, "failed", invalid);
    if (found.route.touchesSecrets && (await found.route.touchesSecrets(ctx))) return closeWith(action.id, "failed", ORG_MESSAGES.proposalSecrets);
    result = await found.route.execute(ctx);
  } catch (err) {
    if (err instanceof RequestValidationError) return closeWith(action.id, "failed", zodErrorMessage(err.zodError));
    logger.error({ actionId: action.id, errName: err instanceof Error ? err.name : "unknown" }, "Proposta di modifica del catalogo non eseguita");
    return closeWith(action.id, "failed", "errore interno nell'esecuzione dell'azione");
  }
  const okResult = result.status >= 200 && result.status < 300;
  return okResult
    ? closeWith(action.id, "done", ORG_MESSAGES.proposalDone(result.status))
    : closeWith(action.id, "failed", resultError(result) ?? `HTTP ${result.status}`);
}

async function closeWith(id: number, status: "done" | "failed", text: string): Promise<DecideResult> {
  const row = await finishAction(id, status === "done" ? { status, result: text } : { status, errorMessage: text });
  return row ? { ok: true, action: row } : failDecide(404, "azione non trovata");
}

/**
 * Prenotazione del gruppo della voce in una transazione: blocca le voci del gruppo in ordine di id, porta la propria da
 * `pending` a `executing` e le gemelle ancora `pending` a `rejected` (decise altrove). False se la propria non era più in
 * attesa (già approvata, rifiutata o chiusa da un altro admin che ha approvato prima).
 */
async function claimGroup(userId: number, action: PendingActionRow): Promise<boolean> {
  const group = (action.argsPublic as { proposalGroup?: unknown } | null)?.proposalGroup;
  return db.transaction(async (tx) => {
    const inGroup =
      typeof group === "string"
        ? and(eq(pendingActionsTable.kind, "catalog_change"), sql`${pendingActionsTable.argsPublic} ->> 'proposalGroup' = ${group}`)
        : eq(pendingActionsTable.id, action.id);
    const rows = await tx
      .select({ id: pendingActionsTable.id, status: pendingActionsTable.status })
      .from(pendingActionsTable)
      .where(inGroup)
      .orderBy(asc(pendingActionsTable.id))
      .for("update");
    if (rows.find((r) => r.id === action.id)?.status !== "pending") return false;
    const now = new Date();
    await tx
      .update(pendingActionsTable)
      .set({ status: "executing", decidedBy: userId, decidedAt: now })
      .where(and(eq(pendingActionsTable.id, action.id), eq(pendingActionsTable.status, "pending")));
    const siblings = rows.filter((r) => r.id !== action.id && r.status === "pending").map((r) => r.id);
    if (siblings.length > 0) {
      await tx
        .update(pendingActionsTable)
        .set({ status: "rejected", decidedAt: now, decisionNote: ORG_MESSAGES.proposalDecidedElsewhere })
        .where(and(inArray(pendingActionsTable.id, siblings), eq(pendingActionsTable.status, "pending")));
    }
    return true;
  });
}
