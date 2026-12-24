// Autenticazione: login Google (OIDC, authorization code + PKCE), sessione su Postgres con cookie
// httpOnly e middleware che protegge /api. Chi entra lo decide l'appartenenza a un'organizzazione (`admitLogin` e
// `canEnter` in org/membership.ts); la sessione porta l'id dell'utente (userId), l'organizzazione attiva e i dati da mostrare.
// Ogni richiesta autenticata lavora in un'organizzazione con un ruolo (`req.auth`, `orgActor`), ricontrollati a ogni richiesta.

import { Router, type IRouter, type Request, type RequestHandler, type Response } from "express";
import session, { type SessionData } from "express-session";
import connectPgSimple from "connect-pg-simple";
import * as oidc from "openid-client";
import { eq } from "drizzle-orm";
import { db, pool, usersTable } from "@workspace/db";
import { GetAuthProvidersResponse, GetCurrentUserResponse } from "@workspace/api-zod";
import { githubConfig } from "./github/config";
import { githubAuthRouter } from "./github/oauth-routes";
import { logger } from "./logger";
import { recordAudit } from "./audit/record";
import { originOfEmbedClient } from "./embed/origins";
import { verifyAccessToken } from "./oauth/tokens";
import { tokenRateLimit } from "../middlewares/rate-limit";
import { FOREIGN_ORIGIN_MESSAGE, isForeignWrite } from "./request-origin";
import { TOKEN_MESSAGES, authenticateApiToken, bearerToken, type TokenScope } from "./api-tokens";
import { IdentityConflictError, ensureUserByEmail, listIdentities } from "./users";
import {
  CAN_ENTER_CACHE_MS,
  LoginDeniedError,
  admitLogin,
  chooseCurrentOrganization,
  ensureDevMembership,
  membership,
  membershipCached,
  rememberOrganization,
  resetCanEnterCache,
} from "./org/membership";
import { isPlatformAdmin } from "./org/platform";
import { ORG_MESSAGES } from "./org/messages";
import type { OrgActor, OrgRole } from "./org/types";
import { HOST_APP_NOT_FOUND, embedHostApp } from "./embed/host-app";
import { HttpError } from "./ai/node-account";

export interface SessionUser {
  email: string;
  name: string | null;
  picture: string | null;
}

declare module "express-session" {
  interface SessionData {
    /** Utente di Casello. Manca nelle sessioni della fase 1: si ricava da user.email alla prima richiesta. */
    userId?: number;
    /**
     * Ora del login (ms): la sessione vale al più SESSION_MAX_AGE_MS da qui, anche se usata ogni giorno. Manca nelle sessioni
     * aperte prima della revisione I2: alla prima richiesta vale come login di adesso (nessuno viene sloggato al deploy).
     */
    loginAt?: number;
    /** Dati da mostrare (email, nome, foto). */
    user?: SessionUser;
    /** Organizzazione attiva (spec organizzazioni §5): al login l'ultima usata o la prima; la cambia «activate». */
    currentOrganizationId?: number;
    oidc?: { state: string; nonce: string; codeVerifier: string; returnTo: string };
    /** Login o collegamento GitHub in corso (state e PKCE). */
    github?: { state: string; codeVerifier: string; mode: "login" | "link"; returnTo: string };
    /** Richiesta di autorizzazione OAuth (connettore) in attesa della decisione dell'utente. */
    oauthPending?: {
      params: {
        clientId: string;
        clientRowId: number;
        clientName: string;
        clientKind: "dcr" | "metadata" | "embed";
        displayHost: string;
        redirectUri: string;
        codeChallenge: string;
        state: string | null;
      };
      csrf: string;
    };
  }
}

/**
 * Come è autenticata una richiesta (spec organizzazioni §5 e §7): sessione e token portano sempre l'organizzazione su cui
 * lavorano e il ruolo che l'utente ha lì (sessione: quella attiva; token personale: quella della creazione; collegamento
 * OAuth: quella fissata al consenso; pannello incorporato: quella dell'App ospite). `platform` = sessione di un
 * amministratore della piattaforma senza organizzazioni, ammessa solo sulle route della piattaforma.
 */
export type RequestAuth =
  | { kind: "session"; organizationId: number; role: OrgRole }
  | { kind: "platform" }
  | {
      kind: "token";
      tokenId: number | null;
      scopes: TokenScope[];
      organizationId: number;
      role: OrgRole;
      /** App a cui è legato un token d'ambito `runs`. */
      appId?: number;
      grantId?: number;
      via?: "embed";
      /** Origine dell'app ospite del client `embed:<origine>` (solo con `via: "embed"`) */
      embedOrigin?: string;
    };

// Il Request di express-serve-static-core estende Express.Request: si aumenta questo, perché il
// pacchetto dei tipi non è una dipendenza diretta dell'API (pnpm non lo rende risolvibile)
declare global {
  namespace Express {
    interface Request {
      /** Impostato da requireAuth. */
      userId?: number;
      /** Come è autenticata la richiesta: impostato da requireAuth. */
      auth?: RequestAuth;
    }
  }
}

const isProduction = process.env.NODE_ENV === "production";
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** Durata assoluta di una sessione dal login: oltre serve un nuovo login, anche se il cookie si rinnova a ogni richiesta. */
export const SESSION_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
/** Per quanto si tiene in memoria l'esito di `canEnter` per un utente (sessioni e token: stessa cache, org/membership.ts). */
export const SESSION_ALLOWED_CACHE_MS = CAN_ENTER_CACHE_MS;

/** Messaggi fissi delle sessioni rifiutate (401). */
export const SESSION_MESSAGES = {
  required: "Login richiesto",
  expired: "sessione scaduta: accedi di nuovo",
  notAllowed: "account non più abilitato: chiedi l'accesso all'amministratore",
} as const;

/** Solo per i test: svuota la cache delle appartenenze (la stessa di sessioni, token e collegamenti OAuth). */
export function resetSessionAllowedCache(): void {
  resetCanEnterCache();
}
const DEV_USER: SessionUser = { email: "dev@localhost", name: "Sviluppo locale", picture: null };

// Solo per lo sviluppo locale senza credenziali Google: mai in produzione.
const authDisabled = process.env.AUTH_DISABLED === "true";
if (authDisabled && isProduction) {
  throw new Error("AUTH_DISABLED=true non è ammesso con NODE_ENV=production.");
}

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`${name} è obbligatoria per il login (oppure, solo in sviluppo, AUTH_DISABLED=true).`);
  }
  return value;
}

interface AuthConfig {
  issuer: URL;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  publicAppUrl: string;
  sessionSecret: string;
}

function loadConfig(): AuthConfig | null {
  if (authDisabled) {
    logger.warn("AUTH_DISABLED=true: /api è accessibile senza login (solo sviluppo).");
    return null;
  }
  const publicAppUrl = requireEnv("PUBLIC_APP_URL").replace(/\/$/, "");
  return {
    issuer: new URL(process.env.OIDC_ISSUER ?? "https://accounts.google.com"),
    clientId: requireEnv("GOOGLE_CLIENT_ID"),
    clientSecret: requireEnv("GOOGLE_CLIENT_SECRET"),
    redirectUri: `${publicAppUrl}/api/auth/callback`,
    publicAppUrl,
    sessionSecret: requireEnv("SESSION_SECRET"),
  };
}

// Letta all'avvio: in produzione una configurazione mancante blocca il server invece di lasciarlo aperto.
const config = loadConfig();

let discovered: Promise<oidc.Configuration> | null = null;

function getOidcConfiguration(cfg: AuthConfig): Promise<oidc.Configuration> {
  // Discovery pigra e in cache; se fallisce si riprova alla richiesta successiva.
  discovered ??= oidc
    .discovery(
      cfg.issuer,
      cfg.clientId,
      cfg.clientSecret,
      undefined,
      // Un issuer http (provider finto nei test locali) è accettato solo fuori produzione.
      cfg.issuer.protocol === "http:" && !isProduction ? { execute: [oidc.allowInsecureRequests] } : undefined,
    )
    .catch((err: unknown) => {
      discovered = null;
      throw err;
    });
  return discovered;
}

const RETURN_TO_BASE = "http://casello.invalid";

/**
 * Accetta solo percorsi interni ("/runs/3"), mai URL esterni. Rifiutati "//host" e "/\\host" (i
 * browser trattano la barra rovesciata come "/"), qualsiasi barra rovesciata e i caratteri di
 * controllo (che i browser scartano, es. "/\t/host"). Per sicurezza il percorso, risolto su
 * un'origine fittizia, deve restare su quell'origine.
 */
export function safeReturnTo(value: unknown): string {
  // eslint-disable-next-line no-control-regex
  if (typeof value !== "string" || !/^\/(?![/\\])/.test(value) || /[\\\x00-\x1f\x7f]/.test(value)) return "/";
  try {
    const url = new URL(value, RETURN_TO_BASE);
    // Dopo la normalizzazione (`/..//evil.com`, `/.%2e//evil.com`) il percorso non deve iniziare con `//`
    if (url.origin !== RETURN_TO_BASE || url.pathname.startsWith("//")) return "/";
  } catch {
    return "/";
  }
  return value;
}

export function sessionMiddleware(): RequestHandler {
  const PgStore = connectPgSimple(session);
  return session({
    name: "casello.sid",
    store: new PgStore({ pool, tableName: "sessions" }),
    secret: config?.sessionSecret ?? "sviluppo-senza-login",
    resave: false,
    saveUninitialized: false,
    cookie: { httpOnly: true, sameSite: "lax", secure: isProduction, maxAge: SESSION_TTL_MS },
  });
}

/**
 * Id dell'utente della sessione. Una sessione della fase 1 (solo user.email) viene convertita: si
 * trova o crea l'utente da quell'email e si scrive userId nella sessione. Null senza utente.
 */
export async function resolveSessionUserId(session: Partial<Pick<SessionData, "userId" | "user">>): Promise<number | null> {
  if (session.userId !== undefined) return session.userId;
  const legacy = session.user;
  if (!legacy?.email) return null;
  const user = await ensureUserByEmail(legacy.email, legacy.name, legacy.picture);
  session.userId = user.id;
  return user.id;
}

/**
 * Utente di sviluppo (AUTH_DISABLED), creato al bisogno, admin dell'organizzazione iniziale (creata se manca). Nessuna cache:
 * i test svuotano le tabelle e un id in memoria potrebbe puntare a una riga sparita; in sviluppo qualche query in più non pesa.
 */
async function devUserId(): Promise<number> {
  const id = (await ensureUserByEmail(DEV_USER.email, DEV_USER.name, DEV_USER.picture)).id;
  await ensureDevMembership(id);
  return id;
}

/**
 * Id dell'utente della richiesta senza rispondere 401 (route pubbliche come la callback GitHub):
 * utente di sviluppo con AUTH_DISABLED, altrimenti quello della sessione; null senza utente.
 */
export async function sessionUserId(req: Request): Promise<number | null> {
  return authDisabled ? devUserId() : resolveSessionUserId(req.session);
}

/**
 * Organizzazione su cui lavora la sessione e ruolo dell'utente lì: quella attiva (`currentOrganizationId`) se l'utente ne è
 * ancora membro (ruolo in cache per 60 s, chiave utente e organizzazione); altrimenti l'ultima usata o la prima delle sue,
 * che diventa quella attiva e l'ultima usata; null se non è membro di nessuna. Con AUTH_DISABLED la scelta di ripiego non
 * si scrive (né in sessione né come ultima usata: si ricalcola a ogni richiesta), ma un'organizzazione resa attiva con
 * «activate» vale.
 */
export async function resolveSessionOrganization(req: Request, userId: number): Promise<{ organizationId: number; role: OrgRole } | null> {
  const current = req.session?.currentOrganizationId;
  if (current !== undefined) {
    const role = await membershipCached(userId, current);
    if (role !== null) return { organizationId: current, role };
  }
  const chosen = await chooseCurrentOrganization(userId);
  const role = chosen === null ? null : await membership(userId, chosen);
  if (chosen === null || role === null) {
    if (current !== undefined && !authDisabled) delete req.session.currentOrganizationId;
    return null;
  }
  // Diventa quella attiva e l'ultima usata (anche dopo essere stato tolto da quella attiva): un invito accettato dopo
  // non cambia da solo l'organizzazione su cui si lavora. Una volta per sessione: poi vale `currentOrganizationId`.
  if (!authDisabled && req.session) {
    req.session.currentOrganizationId = chosen;
    await rememberOrganization(userId, chosen);
  }
  return { organizationId: chosen, role };
}

/**
 * Route ammesse alla sessione di un amministratore della piattaforma senza organizzazioni (spec §5: entra solo nella pagina
 * «Piattaforma»): chi è, i suoi accessi (collegare e scollegare GitHub: dati dell'account, non di un'organizzazione), le sue
 * organizzazioni (dove si accettano gli inviti arrivati) e la piattaforma. Le altre → 403.
 */
export const PLATFORM_SESSION_ROUTES: ReadonlyArray<{ method?: "GET"; path: RegExp }> = [
  { method: "GET", path: /^\/auth\/me\/?$/i },
  { path: /^\/auth\/github(\/link)?\/?$/i },
  { method: "GET", path: /^\/account\/organizations\/?$/i },
  { path: /^\/platform(\/|$)/i },
];

function platformRouteAllowed(method: string, path: string): boolean {
  return PLATFORM_SESSION_ROUTES.some((r) => (r.method === undefined || r.method === method || (r.method === "GET" && method === "HEAD")) && r.path.test(path));
}

/**
 * Attore della richiesta per i permessi (`can()`): utente, organizzazione, ruolo e canale da `req.auth`. Una sessione senza
 * organizzazione (amministratore della piattaforma) non ne ha uno: `HttpError` 403.
 */
export function orgActor(req: Request): OrgActor {
  const auth = req.auth;
  const userId = currentUserId(req);
  if (!auth || auth.kind === "platform") throw new HttpError(403, ORG_MESSAGES.noOrganization);
  const channel = auth.kind === "session" ? "session" : auth.via === "embed" ? "embed" : "token";
  return { userId, organizationId: auth.organizationId, role: auth.role, channel };
}

/** Risposte fisse per le richieste con un token personale (definite in api-tokens, usate anche dal server MCP). */
export { TOKEN_MESSAGES };

/**
 * Route di /api aperte all'ambito `runs` (avvio e lettura delle run per le app ospiti), come metodo + percorso rispetto al
 * punto di montaggio di `requireAuth` (`req.path`, senza il prefisso /api). L'ambito è chiuso a queste route; dentro, il token
 * avvia run solo sugli agenti della sua App e legge solo le run che ha avviato (`runsTokenRestriction`, applicata dalle route).
 */
export const RUNS_SCOPE_ROUTES: ReadonlyArray<{ method: "GET" | "POST"; path: RegExp }> = [
  { method: "POST", path: /^\/agents\/\d+\/runs$/ },
  { method: "GET", path: /^\/runs\/\d+$/ },
  { method: "GET", path: /^\/runs\/\d+\/steps$/ },
  // Esito dei tool ui eseguiti dall'app ospite (lib/client-actions.ts)
  { method: "POST", path: /^\/runs\/\d+\/client-result$/ },
];

/**
 * Route che l'ambito `agent` non può usare: le decisioni dell'utente (coda delle conferme, schede dei personaggi, revisione
 * dell'architetto, correzione del PLAN), la configurazione delle app (creazione e modifica: indirizzi e segreti; con un tool
 * riprogrammato l'agente potrebbe dirottare il segreto di servizio di un'altra app) e ogni eliminazione (regola sul metodo:
 * le eliminazioni restano alla sessione dell'utente). Metodo + percorso rispetto a `requireAuth`, con segmenti `[^/]+`, barra
 * finale facoltativa e senza distinguere le maiuscole (i router di Express non le distinguono).
 */
export const AGENT_DENIED_ROUTES: ReadonlyArray<{ method: "POST" | "PUT" | "PATCH" | "DELETE"; path: RegExp }> = [
  { method: "POST", path: /^\/pending-actions\/[^/]+\/(approve|reject)\/?$/i },
  { method: "POST", path: /^\/(plan-proposals|team-chat-proposals|character-proposals)\/[^/]+\/decision\/?$/i },
  { method: "PATCH", path: /^\/analysis-items\/[^/]+\/?$/i },
  { method: "POST", path: /^\/team-instances\/[^/]+\/plan\/manual-actions\/[^/]+\/done\/?$/i },
  { method: "PUT", path: /^\/team-instances\/[^/]+\/plan\/?$/i },
  { method: "POST", path: /^\/apps\/?$/i },
  { method: "PATCH", path: /^\/apps\/[^/]+\/?$/i },
  // Azioni della pagina: richieste che il pannello manda al Responsabile, le configura solo l'utente
  { method: "PUT", path: /^\/apps\/[^/]+\/page-actions\/?$/i },
  // Generazione a pagamento della sintesi dell'architettura: la avvia solo l'utente
  { method: "POST", path: /^\/apps\/[^/]+\/architecture\/refresh\/?$/i },
  // Ciclo di evoluzione: lo configura, lo ferma e lo fa girare solo l'utente (DELETE è già negato)
  { method: "PUT", path: /^\/apps\/[^/]+\/evolution\/?$/i },
  { method: "POST", path: /^\/apps\/[^/]+\/evolution\/(stop|resume|run-now)\/?$/i },
  // Segnalazioni dei bug: l'agente le legge ma non le chiude, non scrive al segnalante né cambia le impostazioni
  { method: "POST", path: /^\/apps\/[^/]+\/bugs\/[^/]+\/(close|messages)\/?$/i },
  { method: "PATCH", path: /^\/apps\/[^/]+\/bug-settings\/?$/i },
  // Nascita di un'App da zero: la chiede, la riprova e ne segna la lista guidata solo l'utente
  { method: "POST", path: /^\/app-bootstraps\/?$/i },
  { method: "POST", path: /^\/app-bootstraps\/[^/]+\/(retry|health-check)\/?$/i },
  { method: "PUT", path: /^\/app-bootstraps\/[^/]+\/checklist\/[^/]+\/?$/i },
  // Collaudo dei lavori: «Riaccendi», «Rimanda alla squadra» e la ricetta di avvio le decide solo l'utente
  { method: "POST", path: /^\/release-tests\/[^/]+\/(relight|send-back)\/?$/i },
  { method: "PUT", path: /^\/apps\/[^/]+\/test-recipe\/?$/i },
  { method: "DELETE", path: /^\// },
];

/** Percorso relativo a `requireAuth` con segmenti `[^/]+`, barra finale facoltativa, senza distinguere le maiuscole. */
const agentRoute = (path: string) => new RegExp(`^${path.replace(/:[a-z]+/gi, "[^/]+")}/?$`, "i");

/**
 * Scritture ammesse all'ambito `agent` (elenco di permessi, revisione I1): una per ogni strumento HTTP attivo che non legge del
 * catalogo dell'App 4 (`docs/botcave-self/catalogo-tool.json`, il Responsabile di Botcave), con il nome dei tool che la usano.
 * L'elenco sta nel codice (il file non si legge a runtime); `test/botcave-self-catalog.test.ts` controlla che ogni tool attivo
 * del catalogo sia coperto e che ogni permesso nomini un tool vero. Un tool aggiunto all'App 4 a mano o da un agente fuori dal
 * catalogo non può quindi scrivere altrove. Regole ulteriori nelle route: livello dei tool (`app-tools.ts`), conferma delle
 * scritture e tetto degli agenti (`agents.ts`), solo inneschi di sorveglianza (`triggers.ts`), merge dei ruoli (`merge-guard.ts`).
 */
export const AGENT_ALLOWED_WRITES: ReadonlyArray<{ method: "POST" | "PUT" | "PATCH"; path: RegExp; tools: readonly string[] }> = [
  // Agenti e run
  { method: "POST", path: agentRoute("/agents"), tools: ["create_area_agent"] },
  { method: "PATCH", path: agentRoute("/agents/:id"), tools: ["update_agent"] },
  { method: "PUT", path: agentRoute("/agents/:id/tools"), tools: ["set_agent_tools"] },
  { method: "POST", path: agentRoute("/agents/:id/runs"), tools: ["trigger_run"] },
  { method: "POST", path: agentRoute("/runs/:id/cancel"), tools: ["cancel_run"] },
  // Catalogo dei tool delle app
  { method: "POST", path: agentRoute("/apps/:id/tools"), tools: ["create_app_tool"] },
  { method: "PATCH", path: agentRoute("/apps/:id/tools/:toolId"), tools: ["update_app_tool"] },
  { method: "POST", path: agentRoute("/apps/:id/mcp-tools/refresh"), tools: ["refresh_mcp_tools"] },
  // Inneschi (solo sorveglianza: la creazione di un webhook è negata nella route)
  { method: "POST", path: agentRoute("/agents/:id/triggers"), tools: ["create_trigger"] },
  { method: "POST", path: agentRoute("/triggers/:id/pause"), tools: ["pause_trigger"] },
  { method: "POST", path: agentRoute("/triggers/:id/resume"), tools: ["resume_trigger"] },
  { method: "POST", path: agentRoute("/triggers/:id/test"), tools: ["test_trigger"] },
  // Architetto e piano
  { method: "POST", path: agentRoute("/apps/:id/analyses"), tools: ["start_analysis"] },
  { method: "POST", path: agentRoute("/analyses/:id/cancel"), tools: ["cancel_analysis"] },
  { method: "POST", path: agentRoute("/apps/:id/plan/issues"), tools: ["create_plan_issues"] },
  // Skill e modelli di squadra
  { method: "POST", path: agentRoute("/skills"), tools: ["create_skill"] },
  { method: "PATCH", path: agentRoute("/skills/:code"), tools: ["update_skill"] },
  { method: "POST", path: agentRoute("/skills/:code/deprecate"), tools: ["deprecate_skill"] },
  { method: "POST", path: agentRoute("/team-templates"), tools: ["create_team_template"] },
  { method: "PUT", path: agentRoute("/team-templates/:id"), tools: ["update_team_template"] },
  // Squadre
  { method: "POST", path: agentRoute("/team-instances"), tools: ["create_team_instance"] },
  { method: "PUT", path: agentRoute("/team-instances/:id"), tools: ["update_team_instance"] },
  { method: "POST", path: agentRoute("/team-instances/:id/updates/apply"), tools: ["apply_team_updates"] },
  { method: "POST", path: agentRoute("/team-instances/:id/activate"), tools: ["activate_team"] },
  { method: "POST", path: agentRoute("/team-instances/:id/close"), tools: ["close_team"] },
  { method: "POST", path: agentRoute("/team-instances/:id/messages"), tools: ["send_message_to_lead"] },
  { method: "PUT", path: agentRoute("/team-instances/:id/budget"), tools: ["set_team_budget"] },
  // Catalogo dei modelli
  { method: "POST", path: agentRoute("/catalog/refresh"), tools: ["refresh_model_catalog"] },
  // Proposte sui cataloghi (spec organizzazioni §6.5): le scritture dirette sui cataloghi rispondono 403 al token agent
  { method: "POST", path: agentRoute("/catalog-proposals"), tools: ["propose_catalog_change"] },
];

/** Token `runs` senza App (creati prima delle organizzazioni) già segnalati nel log da questo processo. */
const legacyRunsTokensWarned = new Set<number>();

/**
 * Restrizione del token d'ambito `runs` (spec organizzazioni §6.5) per la richiesta: vale quando la richiesta passa solo grazie
 * a `runs` (il token non ha `api:read`/`api:write` per il metodo). Il token avvia run solo sugli agenti della sua App (`appId`)
 * e legge solo le run che ha avviato. I vecchi token `runs` senza App (`appId` null) valgono in tutta la loro organizzazione,
 * sempre solo sulle run che hanno avviato, con un avviso nel log al primo uso per processo. Null = nessuna restrizione.
 */
export function runsTokenRestriction(req: Request): { tokenId: number; appId: number | null } | null {
  const auth = req.auth;
  if (auth?.kind !== "token" || auth.tokenId === null || !auth.scopes.includes("runs")) return null;
  const read = req.method === "GET" || req.method === "HEAD";
  if (auth.scopes.includes("api:write") || (read && auth.scopes.includes("api:read"))) return null;
  const appId = auth.appId ?? null;
  if (appId === null && !legacyRunsTokensWarned.has(auth.tokenId)) {
    legacyRunsTokensWarned.add(auth.tokenId);
    logger.warn({ tokenId: auth.tokenId }, "Token runs senza App: vale nella sua organizzazione, rigeneralo legandolo a un'App");
  }
  return { tokenId: auth.tokenId, appId };
}

/**
 * GET e HEAD leggono (api:read o api:write); gli altri metodi scrivono (solo api:write); `agent` legge tutto (le route
 * `sessionOnly` restano 403) e scrive solo sulle route di AGENT_ALLOWED_WRITES, mai su quelle di AGENT_DENIED_ROUTES, che
 * prevalgono; `runs` solo sulle route di RUNS_SCOPE_ROUTES.
 */
export function hasScopeFor(method: string, path: string, scopes: TokenScope[]): boolean {
  if (scopes.includes("agent")) {
    if (method === "GET" || method === "HEAD") return true;
    if (AGENT_DENIED_ROUTES.some((r) => r.method === method && r.path.test(path))) return false;
    return AGENT_ALLOWED_WRITES.some((r) => r.method === method && r.path.test(path));
  }
  const base = method === "GET" || method === "HEAD" ? scopes.includes("api:read") || scopes.includes("api:write") : scopes.includes("api:write");
  if (base) return true;
  return scopes.includes("runs") && RUNS_SCOPE_ROUTES.some((r) => r.method === method && r.path.test(path));
}

/**
 * Protegge /api (o una singola route): imposta req.userId e req.auth (con organizzazione e ruolo, `RequestAuth`) oppure
 * risponde 401/403/404/429. Con l'header Authorization presente conta solo il token (mai il cookie, nemmeno con AUTH_DISABLED):
 * - `Bearer cao_…` vale solo se è il token d'accesso del pannello incorporato (ambito `embed`): lettura e scrittura,
 *   `req.auth.via = "embed"`, limite per collegamento (`grantId`); un `cao_…` del connettore (`mcp`), scaduto o revocato → 401;
 *   organizzazione = quella dell'App ospite, uguale a quella del collegamento e con l'utente membro, altrimenti 404;
 * - `Bearer cas_…` (token personale): sconosciuto, revocato, scaduto o con l'utente non più membro della sua organizzazione
 *   → 401, token di nodo → 403; poi il limite per token e l'ambito richiesto dal metodo (`agent`: tutto tranne
 *   AGENT_DENIED_ROUTES); `req.auth.appId` per l'ambito `runs`;
 * - qualunque altro header → 401.
 * Senza header vale la sessione (`resolveSessionOrganization`); senza organizzazioni passa solo l'amministratore della
 * piattaforma sulle PLATFORM_SESSION_ROUTES (altrove 403), gli altri → 401; una scrittura con la sessione partita da
 * un'altra origine → 403 (`isForeignWrite`).
 */
export const requireAuth: RequestHandler = async (req, res, next) => {
  try {
    if (req.headers.authorization !== undefined) {
      const raw = bearerToken(req);
      // Token d'accesso OAuth `cao_…`: su /api vale solo quello del pannello incorporato (ambito embed), come lettura e scrittura
      if (raw !== null && raw.startsWith("cao_")) {
        let access: Awaited<ReturnType<typeof verifyAccessToken>>;
        try {
          access = await verifyAccessToken(raw);
        } catch (err) {
          logger.error({ errName: err instanceof Error ? err.name : "unknown" }, "Verifica del token d'accesso non riuscita");
          res.status(500).json({ error: "errore interno" });
          return;
        }
        const embedOrigin = access ? originOfEmbedClient(access.clientId) : null;
        if (!access || !access.scopes.includes("embed") || embedOrigin === null) {
          res.status(401).json({ error: TOKEN_MESSAGES.invalid });
          return;
        }
        // Organizzazione del pannello: quella fissata al consenso; l'utente deve esserne ancora membro e l'App ospite si cerca
        // solo lì (un'App con la stessa origine in un'altra organizzazione non conta); App sparita o utente non più
        // membro → 404, come un'App che non c'è
        const host = access.role === null ? null : await embedHostApp(embedOrigin, access.organizationId);
        if (!host || access.role === null) {
          res.status(404).json({ error: HOST_APP_NOT_FOUND });
          return;
        }
        req.userId = access.userId;
        req.auth = {
          kind: "token",
          tokenId: null,
          grantId: access.grantId,
          scopes: ["api:read", "api:write"],
          via: "embed",
          embedOrigin,
          organizationId: access.organizationId,
          role: access.role,
        };
        tokenRateLimit(req, res, next);
        return;
      }
      let found: Awaited<ReturnType<typeof authenticateApiToken>>;
      try {
        found = raw === null ? null : await authenticateApiToken(raw);
      } catch (err) {
        // Mai l'errore intero: un errore del DB riporta i parametri della query, cioè l'hash del token
        logger.error({ errName: err instanceof Error ? err.name : "unknown" }, "Verifica del token personale non riuscita");
        res.status(500).json({ error: "errore interno" });
        return;
      }
      if (!found) {
        res.status(401).json({ error: TOKEN_MESSAGES.invalid });
        return;
      }
      // Il token di un nodo vale solo su /api/node (requireNodeToken): qui mai, nemmeno con altri ambiti
      if (found.nodeId !== null || found.scopes.includes("node")) {
        res.status(403).json({ error: TOKEN_MESSAGES.scope });
        return;
      }
      req.userId = found.userId;
      req.auth = { kind: "token", tokenId: found.tokenId, scopes: found.scopes, organizationId: found.organizationId, role: found.role };
      if (found.appId !== null) req.auth.appId = found.appId;
      // Il limite conta ogni richiesta autenticata con il token, anche quelle senza l'ambito
      tokenRateLimit(req, res, () => {
        if (!hasScopeFor(req.method, req.path, found.scopes)) {
          res.status(403).json({ error: TOKEN_MESSAGES.scope });
          return;
        }
        next();
      });
      return;
    }
    // Sessione (cookie): le scritture valgono solo dalla console, mai da un'altra origine (difesa CSRF)
    if (isForeignWrite(req)) {
      res.status(403).json({ error: FOREIGN_ORIGIN_MESSAGE });
      return;
    }
    const userId = await sessionUserId(req);
    if (userId === null) {
      res.status(401).json({ error: SESSION_MESSAGES.required });
      return;
    }
    // Sessione vera (non l'utente di sviluppo): durata assoluta dal login
    if (!authDisabled) {
      const now = Date.now();
      if (typeof req.session.loginAt !== "number") req.session.loginAt = now;
      if (now - req.session.loginAt > SESSION_MAX_AGE_MS) {
        endSession(req, res, SESSION_MESSAGES.expired);
        return;
      }
    }
    // Ancora membro dell'organizzazione attiva (I2: cache di 60 s), altrimenti di un'altra sua; senza organizzazioni
    // resta solo l'amministratore della piattaforma, sulle sue route
    const org = await resolveSessionOrganization(req, userId);
    req.userId = userId;
    if (org !== null) {
      req.auth = { kind: "session", organizationId: org.organizationId, role: org.role };
      next();
      return;
    }
    if (!(await isPlatformAdmin(userId))) {
      endSession(req, res, SESSION_MESSAGES.notAllowed);
      return;
    }
    if (!platformRouteAllowed(req.method, req.path)) {
      res.status(403).json({ error: ORG_MESSAGES.noOrganization });
      return;
    }
    req.auth = { kind: "platform" };
    next();
  } catch (err) {
    next(err);
  }
};

/** Chiude la sessione (store e cookie) e risponde 401 con il messaggio fisso: la console torna alla pagina di login. */
function endSession(req: Request, res: Response, message: string): void {
  const reply = () => {
    res.clearCookie("casello.sid");
    res.status(401).json({ error: message });
  };
  req.session.destroy((err: unknown) => {
    // La sessione resta comunque rifiutata a ogni richiesta: basta registrare il nome dell'errore
    if (err) logger.error({ errName: err instanceof Error ? err.name : "unknown" }, "Chiusura della sessione non riuscita");
    reply();
  });
}

/** Operazioni solo con il login (chiavi, tetti, token, account collegati): con un token → 403. */
export const sessionOnly: RequestHandler = (req, res, next) => {
  if (req.auth?.kind === "token") {
    res.status(403).json({ error: TOKEN_MESSAGES.sessionOnly });
    return;
  }
  next();
};

/** Come `sessionOnly`, ma ammette anche il token del pannello incorporato (sessioni vocali di Alfred): gli altri token → 403. */
export const sessionOrEmbed: RequestHandler = (req, res, next) => {
  if (req.auth?.kind === "token" && req.auth.via !== "embed") {
    res.status(403).json({ error: TOKEN_MESSAGES.sessionOnly });
    return;
  }
  next();
};

/** Id dell'utente impostato da requireAuth; lancia se la route non è protetta. */
export function currentUserId(req: Request): number {
  if (req.userId === undefined) throw new Error("req.userId assente: la route non passa da requireAuth");
  return req.userId;
}

export function authRouter(): IRouter {
  const router: IRouter = Router();

  // Stesse regole di /api (token o sessione): requireAuth converte anche una sessione della fase 1,
  // perché questa è la prima richiesta della UI
  router.get("/auth/me", requireAuth, async (req, res) => {
    const [user] = await db.select().from(usersTable).where(eq(usersTable.id, currentUserId(req)));
    if (!user) {
      res.status(401).json({ error: "Login richiesto" });
      return;
    }
    res.json(
      GetCurrentUserResponse.parse({
        email: user.email,
        name: user.name,
        picture: user.picture,
        identities: await listIdentities(user.id),
        githubEnabled: githubConfig() !== null,
        auth: req.auth?.kind === "token" ? { kind: "token", scopes: req.auth.scopes } : { kind: "session" },
      }),
    );
  });

  // Pubblica: la pagina di login la chiama prima che esista una sessione
  router.get("/auth/providers", (_req, res) => {
    res.json(GetAuthProvidersResponse.parse({ google: true, github: githubConfig() !== null }));
  });

  router.post("/auth/logout", (req, res, next) => {
    if (isForeignWrite(req)) {
      res.status(403).json({ error: FOREIGN_ORIGIN_MESSAGE });
      return;
    }
    req.session.destroy((err) => {
      if (err) {
        next(err);
        return;
      }
      res.clearCookie("casello.sid");
      res.status(204).end();
    });
  });

  // Login e collegamento GitHub solo se l'App è configurata. Con AUTH_DISABLED non c'è la config
  // del login: l'origine della UI si prende da PUBLIC_APP_URL o dal Vite locale.
  const github = githubConfig();
  if (github) {
    const publicAppUrl = config?.publicAppUrl ?? (process.env.PUBLIC_APP_URL ?? "http://localhost:5173").replace(/\/$/, "");
    router.use(githubAuthRouter(github, { publicAppUrl }));
  }

  if (!config) return router;
  const cfg = config;

  router.get("/auth/login", async (req, res, next) => {
    try {
      const oidcConfig = await getOidcConfiguration(cfg);
      const codeVerifier = oidc.randomPKCECodeVerifier();
      const state = oidc.randomState();
      const nonce = oidc.randomNonce();
      req.session.oidc = { state, nonce, codeVerifier, returnTo: safeReturnTo(req.query.returnTo) };

      const url = oidc.buildAuthorizationUrl(oidcConfig, {
        redirect_uri: cfg.redirectUri,
        scope: "openid email profile",
        code_challenge: await oidc.calculatePKCECodeChallenge(codeVerifier),
        code_challenge_method: "S256",
        state,
        nonce,
        prompt: "select_account",
      });
      req.session.save((err) => (err ? next(err) : res.redirect(url.href)));
    } catch (err) {
      next(err);
    }
  });

  router.get("/auth/callback", async (req, res) => {
    const pending = req.session.oidc;
    delete req.session.oidc;
    if (!pending) {
      res.redirect("/?auth=error");
      return;
    }
    try {
      const oidcConfig = await getOidcConfiguration(cfg);
      const currentUrl = new URL(req.originalUrl, cfg.publicAppUrl);
      const tokens = await oidc.authorizationCodeGrant(oidcConfig, currentUrl, {
        pkceCodeVerifier: pending.codeVerifier,
        expectedState: pending.state,
        expectedNonce: pending.nonce,
        idTokenExpected: true,
      });
      const claims = tokens.claims();
      const email = typeof claims?.email === "string" ? claims.email.toLowerCase() : null;

      if (!email || claims?.email_verified !== true) {
        logger.warn("Login Google rifiutato: email mancante o non verificata");
        res.redirect("/?auth=denied");
        return;
      }

      const name = typeof claims?.name === "string" ? claims.name : null;
      const picture = typeof claims?.picture === "string" ? claims.picture : null;
      // Identità Google → utente (esistente, trovato per email o nuovo), inviti accettati; senza appartenenza né invito
      // LoginDeniedError e nessun utente creato
      const dbUser = await admitLogin(
        { provider: "google", providerUserId: claims!.sub, emails: [email], primaryEmail: email, username: null, name, picture },
        req.ip ?? null,
      );
      const currentOrganizationId = await chooseCurrentOrganization(dbUser.id);
      const user: SessionUser = { email: dbUser.email, name: dbUser.name, picture: dbUser.picture };
      // Nuovo id di sessione al login (contro la session fixation).
      req.session.regenerate((err) => {
        if (err) {
          logger.error({ err }, "Rigenerazione della sessione fallita");
          res.redirect("/?auth=error");
          return;
        }
        req.session.userId = dbUser.id;
        req.session.user = user;
        req.session.loginAt = Date.now();
        if (currentOrganizationId !== null) req.session.currentOrganizationId = currentOrganizationId;
        void recordAudit({ userId: dbUser.id, action: "auth.login", objectType: null, detail: { provider: "google" }, via: "session", ip: req.ip ?? null });
        req.session.save(() => res.redirect(pending.returnTo));
      });
    } catch (err) {
      if (err instanceof LoginDeniedError) {
        logger.warn("Login Google rifiutato: account non abilitato (nessuna organizzazione né invito)");
        res.redirect("/?auth=denied");
        return;
      }
      if (err instanceof IdentityConflictError) {
        logger.warn({ reason: err.message }, "Login Google rifiutato: conflitto di identità");
      } else {
        logger.error({ err }, "Callback OIDC fallita");
      }
      res.redirect("/?auth=error");
    }
  });

  return router;
}
