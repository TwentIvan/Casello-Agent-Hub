import { randomUUID } from "node:crypto";
import { Router, type IRouter } from "express";
import { asc, count, eq, inArray } from "drizzle-orm";
import {
  db,
  appsTable,
  agentsTable,
  agentTriggersTable,
  pendingActionsTable,
  teamInstancesTable,
  type App as AppRow,
} from "@workspace/db";
import {
  ListAppsResponse,
  CreateAppBody,
  CreateAppResponse,
  GetAppParams,
  GetAppResponse,
  UpdateAppParams,
  UpdateAppBody,
  UpdateAppResponse,
  UpdateAppPageActionsParams,
  UpdateAppPageActionsBody,
  UpdateAppPageActionsResponse,
  DeleteAppParams,
} from "@workspace/api-zod";
import { encryptSecret } from "../lib/secrets";
import { validatePageActions } from "../lib/apps/page-actions";
import { checkAppAddress, checkAppOpenapiAddress, parseAppBaseUrl } from "../lib/tools/app-network";
import { checkAuthHeaderName, checkExtraHeaders, normalizeExtraHeaders } from "../lib/tools/headers";
import type { AuthConfig, ExtraHeader } from "../lib/tools/types";
import { uniqueSlug, withSlugRetry } from "../lib/slug";
import { isValidGithubRepo } from "../lib/architect/sources";
import { checkStagingBranch, checkStagingUrl } from "../lib/teams/staging";
import { INSTALLATION_NOT_YOURS, REPO_NOT_VISIBLE, REPOS_NOT_VERIFIED, userHasInstallation, userRepoAccess } from "../lib/github/installations";
import { currentUserId, orgActor } from "../lib/auth";
import { can } from "../lib/org/permissions";
import { ORG_MESSAGES } from "../lib/org/messages";
import { orgScope } from "../lib/org/scope";
import { guarded as orgGuard, guardedOrg } from "../lib/org/route-guards";
import { done, failed, serve, type CatalogCtx, type CatalogResult } from "../lib/org/catalog-service";
import { GITHUB_MESSAGES, GithubError, repoInstallationId } from "../lib/github/app";
import { githubConfig } from "../lib/github/config";
import { toPublicApp } from "./serializers";
import { ModelChoiceError, type ModelChoice } from "../lib/ai/choice";
import { resolveAgentModel } from "../lib/ai/default-model";
import { isForeignKeyViolation } from "../lib/pg-errors";
import { botNameError } from "../lib/apps/bot-names";
import { parseRequest } from "../middlewares/error-handler";

const router: IRouter = Router();

interface ConnectionFields {
  baseUrl?: string;
  internalBaseUrl?: string | null;
  mcpUrl?: string | null;
  openapiUrl?: string | null;
  userAuth?: AuthConfig | null;
  serviceAuth?: AuthConfig | null;
}

/**
 * Collegamento all'app verificato al salvataggio con le stesse regole dell'esecutore: un
 * indirizzo o un header non validi farebbero fallire ogni chiamata dei tool. Ogni indirizzo passa
 * anche dal filtro di rete delle App (`checkAppAddress`: niente loopback, link-local, metadati o reti
 * private, salvo APP_INTERNAL_HOSTS). Controlla solo i campi presenti; restituisce il primo errore
 * ("<campo>: <motivo>") o null.
 */
function connectionError(body: ConnectionFields): string | null {
  for (const field of ["baseUrl", "internalBaseUrl", "mcpUrl"] as const) {
    const value = body[field];
    if (value === undefined || value === null) continue;
    const parsed = parseAppBaseUrl(value);
    if (!parsed.ok) return `${field}: ${parsed.error}`;
    const blocked = checkAppAddress(value);
    if (blocked) return `${field}: ${blocked}`;
  }
  // L'OpenAPI può avere una query (il formato lo controlla sourceError): il filtro guarda solo l'origine
  if (body.openapiUrl != null) {
    const blocked = checkAppOpenapiAddress(body.openapiUrl);
    if (blocked) return `openapiUrl: ${blocked}`;
  }
  for (const field of ["userAuth", "serviceAuth"] as const) {
    const config = body[field];
    if (!config) continue;
    const error = checkAuthHeaderName(config.header);
    if (error) return `${field}.header: ${error}`;
  }
  return null;
}

/**
 * Header fissi nello stato risultante (`current` = valori già salvati, per la PATCH): si ricontrollano anche quando
 * cambia solo un header di autenticazione, che non deve coincidere con un header fisso. "extraHeaders: <motivo>" o null.
 */
function extraHeadersError(
  body: { extraHeaders?: ExtraHeader[]; userAuth?: AuthConfig | null; serviceAuth?: AuthConfig | null },
  current?: { extraHeaders: ExtraHeader[]; userAuth: AuthConfig | null; serviceAuth: AuthConfig | null },
): string | null {
  if (body.extraHeaders === undefined && body.userAuth === undefined && body.serviceAuth === undefined) return null;
  const headers = body.extraHeaders ?? current?.extraHeaders ?? [];
  const userAuth = body.userAuth !== undefined ? body.userAuth : (current?.userAuth ?? null);
  const serviceAuth = body.serviceAuth !== undefined ? body.serviceAuth : (current?.serviceAuth ?? null);
  const error = checkExtraHeaders(headers, {
    userAuthHeader: userAuth?.header ?? null,
    serviceAuthHeader: serviceAuth?.header ?? null,
  });
  return error ? `extraHeaders: ${error}` : null;
}

/** Header fissi senza spazi ai bordi; assenti restano assenti (nella PATCH = invariati). */
function normalizeHeaders<T extends { extraHeaders?: ExtraHeader[] }>(body: T): T {
  return body.extraHeaders === undefined ? body : { ...body, extraHeaders: normalizeExtraHeaders(body.extraHeaders) };
}

// ── Sorgenti dell'architetto ────────────────────────────────────────────────

/** Tetto della descrizione funzionale: finisce intera nel prompt dell'architetto. */
const MAX_FUNCTIONAL_DESCRIPTION = 20_000;

interface SourceFields {
  sourceType?: "github" | "zip" | "none";
  sourceRepo?: string | null;
  sourceBranch?: string | null;
  openapiUrl?: string | null;
  functionalDescription?: string | null;
}

/** Stringa vuota o di soli spazi → null, il resto senza spazi ai lati; assente resta assente. */
function blankToNull(value: string | null | undefined): string | null | undefined {
  if (value === undefined || value === null) return value;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

/** Repo, branch e URL dell'OpenAPI ripuliti: un campo lasciato vuoto nel modulo vale null. */
function normalizeSources<T extends SourceFields>(body: T): T {
  const result = { ...body };
  if (body.sourceRepo !== undefined) result.sourceRepo = blankToNull(body.sourceRepo);
  if (body.sourceBranch !== undefined) result.sourceBranch = blankToNull(body.sourceBranch);
  if (body.openapiUrl !== undefined) result.openapiUrl = blankToNull(body.openapiUrl);
  return result;
}

/**
 * Sorgenti dell'architetto: repo nel formato proprietario/nome, OpenAPI solo http(s), descrizione
 * entro il tetto e, con la sorgente `github`, un repo nello stato risultante (`current` = valori
 * già salvati, per la PATCH). Restituisce il primo errore ("<campo>: <motivo>") o null.
 */
/**
 * Branch e indirizzo di prova (lavoro su branch unico): il branch lo riscrive Botcave a ogni lavoro, quindi mai il base
 * dell'App (quello della richiesta, se cambia insieme), `main`/`master` o un branch di Botcave. Null = valido o assente.
 */
function stagingError(
  body: { stagingBranch?: string | null; stagingUrl?: string | null; sourceBranch?: string | null },
  currentBase: string | null,
): string | null {
  const base = body.sourceBranch !== undefined ? body.sourceBranch : currentBase;
  if (typeof body.stagingBranch === "string") {
    const bad = checkStagingBranch(body.stagingBranch, base);
    if (bad) return bad;
  }
  if (typeof body.stagingUrl === "string") return checkStagingUrl(body.stagingUrl);
  return null;
}

function sourceError(body: SourceFields, current?: { sourceType: string; sourceRepo: string | null }): string | null {
  if (body.sourceRepo != null && !isValidGithubRepo(body.sourceRepo)) {
    return "sourceRepo: repo GitHub non valido, atteso il formato proprietario/nome";
  }
  if (body.openapiUrl != null) {
    let url: URL | null = null;
    try {
      url = new URL(body.openapiUrl);
    } catch {
      url = null;
    }
    if (!url || (url.protocol !== "http:" && url.protocol !== "https:")) {
      return "openapiUrl: indirizzo non valido, sono ammessi solo http e https";
    }
  }
  if (body.functionalDescription != null && body.functionalDescription.length > MAX_FUNCTIONAL_DESCRIPTION) {
    return `functionalDescription: testo troppo lungo (massimo ${MAX_FUNCTIONAL_DESCRIPTION} caratteri)`;
  }
  const type = body.sourceType ?? current?.sourceType ?? "none";
  const repo = body.sourceRepo !== undefined ? body.sourceRepo : (current?.sourceRepo ?? null);
  if (type === "github" && !repo) {
    return "sourceRepo: obbligatorio con la sorgente github (formato proprietario/nome)";
  }
  return null;
}

/**
 * Token GitHub, senza spazi ai bordi (un a capo incollato renderebbe il token inutilizzabile):
 * stringa vuota, solo spazi o assente → invariato (alla creazione: nessun token), null →
 * cancellato, altrimenti cifrato. Il modulo della console lascia il campo vuoto per non cambiarlo.
 */
function sourceTokenChange(token: string | null | undefined): { sourceTokenEnc?: string | null } {
  if (token === null) return { sourceTokenEnc: null };
  const trimmed = token?.trim();
  if (!trimmed) return {};
  return { sourceTokenEnc: encryptSecret(trimmed) };
}

interface InstallationState {
  sourceType: string;
  sourceRepo: string | null;
  sourceInstallationId: number;
}

/**
 * Sorgente tramite l'installazione della GitHub App, sullo stato risultante: GitHub configurato,
 * sorgente `github` con un repo, installazione collegata dall'utente e che vede quel repo (chiesto a
 * GitHub con il JWT dell'App), repo che l'utente stesso vede su GitHub (letto con il suo token alla
 * callback: altrimenti 403). Restituisce stato HTTP ed errore, o null se va bene.
 */
async function installationError(userId: number, state: InstallationState): Promise<{ status: 400 | 403 | 502; error: string } | null> {
  const cfg = githubConfig();
  if (!cfg) return { status: 400, error: GITHUB_MESSAGES.notConfigured };
  const id = state.sourceInstallationId;
  if (!Number.isSafeInteger(id) || id <= 0 || state.sourceType !== "github" || !state.sourceRepo) {
    return { status: 400, error: INSTALLATION_NOT_YOURS };
  }
  if (!(await userHasInstallation(userId, id))) return { status: 400, error: INSTALLATION_NOT_YOURS };
  try {
    if ((await repoInstallationId(cfg, state.sourceRepo)) !== id) return { status: 400, error: INSTALLATION_NOT_YOURS };
  } catch (err) {
    if (!(err instanceof GithubError)) throw err;
    if (err.message === GITHUB_MESSAGES.unavailable) return { status: 502, error: GITHUB_MESSAGES.unavailable };
    if (err.message === GITHUB_MESSAGES.notConfigured) return { status: 400, error: GITHUB_MESSAGES.notConfigured };
    return { status: 400, error: INSTALLATION_NOT_YOURS };
  }
  const access = await userRepoAccess(userId, id, state.sourceRepo);
  if (access === "not_verified") return { status: 403, error: REPOS_NOT_VERIFIED };
  if (access !== "ok") return { status: 403, error: REPO_NOT_VISIBLE };
  return null;
}

router.get("/apps", async (req, res) => {
  const apps = await db.select().from(appsTable).where(orgScope(req, "app")).orderBy(asc(appsTable.id));
  res.json(ListAppsResponse.parse(apps.map(toPublicApp)));
});

// Creazione dell'app e del suo agente generale in un'unica transazione. Lo slug segue la regola
// della migrazione, che in caso di collisione usa l'id: si inserisce con uno slug provvisorio
// univoco e lo si sostituisce appena noto l'id. Se una creazione concorrente prende lo stesso slug,
// la transazione fallisce sulla unique e si riprova da capo (withSlugRetry). Indirizzi, autenticazione e
// segreti: solo l'admin dalla console (edit_secrets); l'App nasce nell'organizzazione dell'attore.
router.post("/apps", guardedOrg("app", "edit_secrets"), async (req, res) => {
  const { serviceSecret, sourceToken, generalAgentAiModelId, ...parsed } = parseRequest(CreateAppBody, req.body);
  const body = normalizeHeaders(normalizeSources(parsed));
  const invalid = connectionError(body) ?? extraHeadersError(body) ?? sourceError(body);
  if (invalid) {
    res.status(400).json({ error: invalid });
    return;
  }
  const { organizationId } = orgActor(req);
  // Modello dell'agente generale: scelto, poi il predefinito dell'utente, poi nessuno
  let generalModel: ModelChoice;
  try {
    generalModel = await resolveAgentModel(currentUserId(req), generalAgentAiModelId);
  } catch (err) {
    if (!(err instanceof ModelChoiceError)) throw err;
    res.status(400).json({ error: err.message });
    return;
  }
  if (body.sourceInstallationId != null) {
    const failure = await installationError(currentUserId(req), {
      sourceType: body.sourceType ?? "none",
      sourceRepo: body.sourceRepo ?? null,
      sourceInstallationId: body.sourceInstallationId,
    });
    if (failure) {
      res.status(failure.status).json({ error: failure.error });
      return;
    }
  }
  const serviceSecretEnc = serviceSecret !== undefined ? encryptSecret(serviceSecret) : null;
  const sourceTokenEnc = sourceTokenChange(sourceToken).sourceTokenEnc ?? null;

  const app = await withSlugRetry(() => db.transaction(async (tx) => {
    const [inserted] = await tx
      .insert(appsTable)
      .values({ ...body, slug: `tmp-${randomUUID()}`, serviceSecretEnc, sourceTokenEnc, organizationId })
      .returning();
    // Lo slug è unico in tutto Botcave (indirizzi del plugin e del connettore): si confronta con tutte le App
    const slug = await uniqueSlug(body.name, inserted!.id, async (candidate) => {
      const [row] = await tx
        .select({ id: appsTable.id })
        .from(appsTable)
        .where(eq(appsTable.slug, candidate))
        .limit(1);
      return !!row;
    });
    const [created] = await tx.update(appsTable).set({ slug }).where(eq(appsTable.id, inserted!.id)).returning();
    await tx.insert(agentsTable).values({
      appId: created!.id,
      name: `${created!.name} – generale`,
      role: "general",
      status: "draft",
      ...generalModel,
    });
    return created!;
  }));

  res.status(201).json(CreateAppResponse.parse(toPublicApp(app)));
});

router.get("/apps/:id", orgGuard("app", "view"), async (req, res) => {
  const { id } = parseRequest(GetAppParams, req.params);
  const [app] = await db.select().from(appsTable).where(eq(appsTable.id, id)).limit(1);
  if (!app) {
    res.status(404).json({ error: "App non trovata" });
    return;
  }
  res.json(GetAppResponse.parse(toPublicApp(app)));
});

const BOT_NAME_KEYS = ["alfredName", "luciusName", "leadName"] as const;

/** Toglie gli spazi ai nomi dei bot prima di validarli e salvarli. */
function trimBotNames<T extends { [K in (typeof BOT_NAME_KEYS)[number]]?: string | null }>(body: T): T {
  const out = { ...body };
  for (const k of BOT_NAME_KEYS) if (typeof out[k] === "string") out[k] = (out[k] as string).trim() as T[typeof k];
  return out;
}

function botNamesError(body: { [K in (typeof BOT_NAME_KEYS)[number]]?: string | null }): string | null {
  for (const k of BOT_NAME_KEYS) {
    const e = botNameError(body[k]);
    if (e) return e;
  }
  return null;
}

/**
 * Campi dell'App che toccano indirizzi, autenticazione, header, segreti e sorgente GitHub (spec §6.4): si cambiano solo
 * con `edit_secrets` (admin, sessione) e non si propongono. Un campo conta come cambiato solo se il valore è diverso da
 * quello salvato (il modulo della console manda anche i campi invariati).
 */
export const APP_SECRET_FIELDS = [
  "baseUrl",
  "internalBaseUrl",
  "mcpUrl",
  "userAuth",
  "serviceAuth",
  "extraHeaders",
  "serviceSecret",
  "sourceToken",
  "sourceRepo",
  "sourceInstallationId",
  // Lasciare la sorgente github azzera repository e installazione
  "sourceType",
] as const;

const sameJson = (a: unknown, b: unknown): boolean => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** Campi segreti che il corpo cambia davvero rispetto all'App salvata (vuoto = nessuno). */
export function appSecretChanges(body: unknown, current: AppRow): string[] {
  if (body === null || typeof body !== "object") return [];
  const b = body as Record<string, unknown>;
  const changed: string[] = [];
  for (const field of APP_SECRET_FIELDS) {
    if (!(field in b) || b[field] === undefined) continue;
    const value = b[field];
    if (field === "serviceSecret") changed.push(field);
    // Token vuoto o di soli spazi = invariato (sourceTokenChange)
    else if (field === "sourceToken") {
      if (value === null || (typeof value === "string" && value.trim() !== "")) changed.push(field);
    } else if (field === "sourceRepo") {
      const next = typeof value === "string" ? blankToNull(value) : value;
      if (!sameJson(next, current.sourceRepo)) changed.push(field);
    } else if (!sameJson(value, (current as unknown as Record<string, unknown>)[field])) changed.push(field);
  }
  return changed;
}

/**
 * Origine di un indirizzo (schema, host in minuscolo, porta effettiva) o null se assente; un indirizzo non leggibile vale
 * come sé stesso (lo rifiuta poi la validazione).
 */
function addressOrigin(value: unknown): string | null {
  if (typeof value !== "string" || value.trim() === "") return null;
  try {
    // URL normalizza già host e porta predefinita (https://h:443 → https://h)
    return new URL(value.trim()).origin.toLowerCase();
  } catch {
    return value.trim();
  }
}

const ADDRESS_FIELDS = ["baseUrl", "internalBaseUrl", "mcpUrl"] as const;

/**
 * Il segreto di servizio salvato va cancellato (spec organizzazioni §6.4): un indirizzo cambia origine (anche da null a un
 * valore o viceversa) o cambia l'header di servizio (senza maiuscole; togliere l'autenticazione conta come cambio), e il
 * corpo non porta un segreto (nuovo o null). Così il segreto non parte verso un host che non è quello per cui era stato dato.
 */
export function serviceSecretResetNeeded(body: unknown, current: AppRow): boolean {
  if (body === null || typeof body !== "object") return false;
  const b = body as Record<string, unknown>;
  if (b["serviceSecret"] !== undefined) return false;
  for (const field of ADDRESS_FIELDS) {
    if (b[field] === undefined) continue;
    if (addressOrigin(b[field]) !== addressOrigin(current[field])) return true;
  }
  if (b["serviceAuth"] !== undefined) {
    const next = (b["serviceAuth"] as AuthConfig | null)?.header?.toLowerCase() ?? null;
    const saved = current.serviceAuth?.header?.toLowerCase() ?? null;
    if (next !== saved) return true;
  }
  return false;
}

/** Il token GitHub manuale va cancellato: cambia il repository e il corpo non porta un token non vuoto. */
export function sourceTokenResetNeeded(body: unknown, current: AppRow): boolean {
  if (body === null || typeof body !== "object") return false;
  const b = body as Record<string, unknown>;
  if (b["sourceRepo"] === undefined) return false;
  const token = b["sourceToken"];
  if (typeof token === "string" && token.trim() !== "") return false;
  const next = typeof b["sourceRepo"] === "string" ? (blankToNull(b["sourceRepo"]) ?? null) : null;
  return next !== current.sourceRepo;
}

/** PATCH /apps/:id: dati dell'App. I campi segreti cambiati vogliono `edit_secrets` (admin dalla console). */
export async function updateAppService(ctx: CatalogCtx): Promise<CatalogResult> {
  const { id } = parseRequest(UpdateAppParams, ctx.params);
  const { serviceSecret, sourceToken, ...parsed } = parseRequest(UpdateAppBody, ctx.body);
  const body = trimBotNames(normalizeHeaders(normalizeSources(parsed)));
  const [current] = await db.select().from(appsTable).where(eq(appsTable.id, id)).limit(1);
  if (!current || current.organizationId !== ctx.actor.organizationId) return failed(404, ORG_MESSAGES.notFound.app);
  if (appSecretChanges(ctx.body, current).length > 0 && can(ctx.actor, "edit_secrets", { type: "app", organizationId: current.organizationId }) !== "allow") {
    return failed(403, ORG_MESSAGES.secretsConsoleOnly);
  }
  const invalid =
    connectionError(body) ?? botNamesError(body) ?? extraHeadersError(body, current) ?? sourceError(body, current) ?? stagingError(body, current.sourceBranch);
  if (invalid) return failed(400, invalid);
  // Installazione nello stato risultante: lasciando github si azzera da sola. Si ricontrolla con
  // GitHub solo se cambia tipo, repo o installazione (una PATCH del nome non chiama GitHub).
  const type = body.sourceType ?? current.sourceType;
  const repo = body.sourceRepo !== undefined ? body.sourceRepo : current.sourceRepo;
  const installationId =
    body.sourceInstallationId !== undefined
      ? body.sourceInstallationId
      : type === "github"
        ? current.sourceInstallationId
        : null;
  const sourceChanged =
    type !== current.sourceType || repo !== current.sourceRepo || installationId !== current.sourceInstallationId;
  if (installationId != null && sourceChanged) {
    const failure = await installationError(ctx.actor.userId, { sourceType: type, sourceRepo: repo, sourceInstallationId: installationId });
    if (failure) return failed(failure.status, failure.error);
  }
  // serviceSecret: stringa → cifrato e salvato; null → cancellato; assente → invariato
  const secretChange =
    serviceSecret === undefined
      ? {}
      : { serviceSecretEnc: serviceSecret === null ? null : encryptSecret(serviceSecret) };
  const tokenChange = sourceTokenChange(sourceToken);
  // Indirizzo, header di servizio o repository cambiati senza un segreto nuovo: quello salvato si cancella nella stessa UPDATE
  const resetSecret = serviceSecretResetNeeded({ ...body, serviceSecret }, current);
  const resetToken = sourceTokenResetNeeded({ ...body, sourceToken }, current);
  const resets = { ...(resetSecret ? { serviceSecretEnc: null } : {}), ...(resetToken ? { sourceTokenEnc: null } : {}) };
  const [app] = await db
    .update(appsTable)
    .set({ ...body, sourceInstallationId: installationId, ...secretChange, ...tokenChange, ...resets, updatedAt: new Date() })
    .where(eq(appsTable.id, id))
    .returning();
  if (!app) return failed(404, ORG_MESSAGES.notFound.app);
  // Nel registro solo i booleani, e solo se c'era davvero qualcosa da cancellare
  const audit = {
    ...(resetSecret && current.serviceSecretEnc !== null ? { serviceSecretCleared: true } : {}),
    ...(resetToken && current.sourceTokenEnc !== null ? { sourceTokenCleared: true } : {}),
  };
  return { ...done(UpdateAppResponse.parse(toPublicApp(app))), ...(Object.keys(audit).length > 0 ? { audit } : {}) };
}

router.patch("/apps/:id", orgGuard("app", "edit"), serve(updateAppService));

/** PUT /apps/:id/page-actions: azioni della pagina del plugin (sostituisce l'elenco). */
export async function updateAppPageActionsService(ctx: CatalogCtx): Promise<CatalogResult> {
  const { id } = parseRequest(UpdateAppPageActionsParams, ctx.params);
  const { actions } = parseRequest(UpdateAppPageActionsBody, ctx.body);
  const checked = validatePageActions(actions);
  if (!checked.ok) return failed(400, checked.error);
  const [app] = await db.update(appsTable).set({ pageActions: checked.actions, updatedAt: new Date() }).where(eq(appsTable.id, id)).returning();
  if (!app) return failed(404, ORG_MESSAGES.notFound.app);
  return done(UpdateAppPageActionsResponse.parse(toPublicApp(app)));
}

router.put("/apps/:id/page-actions", orgGuard("app", "edit"), serve(updateAppPageActionsService));

/** DELETE /apps/:id: l'App con agenti, tool, storico della coda e inneschi. */
export async function deleteAppService(ctx: CatalogCtx): Promise<CatalogResult> {
  const { id } = parseRequest(DeleteAppParams, ctx.params);
  // Un'app che è il lavoro di riferimento di una squadra non si elimina (`team_instances.ref_app_id` è RESTRICT)
  const teamsMessage = (n: number) => `l'app è il lavoro di riferimento di ${n} squadre`;
  const [{ n: teams } = { n: 0 }] = await db.select({ n: count() }).from(teamInstancesTable).where(eq(teamInstancesTable.refAppId, id));
  if (teams > 0) return failed(409, teamsMessage(teams));
  // Lo storico della coda e gli inneschi degli agenti seguono l'app: vanno tolti prima, perché `pending_actions.tool_id`
  // e `agent_triggers.tool_id` sono RESTRICT e, secondo l'ordine delle cascate, bloccherebbero quella dell'app verso i suoi tool
  let app;
  try {
    app = await db.transaction(async (tx) => {
      await tx.delete(pendingActionsTable).where(eq(pendingActionsTable.appId, id));
      const appAgents = tx.select({ id: agentsTable.id }).from(agentsTable).where(eq(agentsTable.appId, id));
      await tx.delete(agentTriggersTable).where(inArray(agentTriggersTable.agentId, appAgents));
      const [deleted] = await tx.delete(appsTable).where(eq(appsTable.id, id)).returning();
      return deleted;
    });
  } catch (err) {
    // Una squadra creata tra il controllo e la cancellazione: stessa risposta
    if (!isForeignKeyViolation(err)) throw err;
    const [{ n: now } = { n: 0 }] = await db.select({ n: count() }).from(teamInstancesTable).where(eq(teamInstancesTable.refAppId, id));
    return failed(409, teamsMessage(now));
  }
  if (!app) return failed(404, ORG_MESSAGES.notFound.app);
  return { status: 204 };
}

router.delete("/apps/:id", orgGuard("app", "edit"), serve(deleteAppService));

export default router;
