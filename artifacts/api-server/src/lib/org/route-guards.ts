import type { NextFunction, Request, RequestHandler, Response } from "express";
import { requireAuth } from "../auth";
import { ORG_MESSAGES } from "./messages";
import { requireOrgObject, requireOrgPermission, type LoadedOrgObject, type OrgObjectType } from "./scope";
import type { OrgAction } from "./types";

// Controlli per organizzazione delle route con un parametro nel percorso (spec 2026-12-21 §7). Ogni route sotto
// requireAuth monta `guarded(type, action, …)` prima del handler: il middleware carica l'oggetto, controlla `can()` e
// risponde 404/403, altrimenti mette l'oggetto in `res.locals.orgObject`. Le route che non caricano un oggetto di
// un'organizzazione dal percorso (pubbliche, parametri non d'oggetto…) stanno in ROUTE_GUARDS come `exempt(motivo)`.
// test/org-route-coverage.test.ts cerca il middleware nello stack di ogni route registrata in Express.

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Locals {
      /** Oggetto controllato da `guarded` (lib/org/route-guards.ts). */
      orgObject?: LoadedOrgObject;
    }
  }
}

/** Marca dei middleware di `guarded`: il test di copertura li riconosce nello stack delle route. */
export const ORG_GUARD: unique symbol = Symbol.for("botcave.orgGuard");

export interface OrgGuardInfo {
  type: OrgObjectType;
  action: OrgAction;
  /** Parametro del percorso con l'id (o, per le skill, il codice) dell'oggetto. */
  param: string;
  /** L'id si ricava con `resolve` (es. numero di una voce → id): `param` non si confronta con il percorso. */
  resolved: boolean;
}

export interface GuardOptions {
  /** Parametro del percorso con l'id (default `id`). */
  param?: string;
  /**
   * Conversione dell'id quando il percorso non lo porta così com'è (es. /pending-actions/:number → id della voce
   * dell'utente, /apps/:id/bugs/:number → id della segnalazione). null = oggetto inesistente (404).
   */
  resolve?: (req: Request) => Promise<number | string | null> | number | string | null;
}

export type GuardMiddleware = RequestHandler & { [ORG_GUARD]: OrgGuardInfo };

/**
 * Middleware del controllo per organizzazione di una route: id da `req.params[param]` (o da `resolve`), poi
 * `requireOrgObject`; se ha già risposto (404/403) non chiama `next`, altrimenti `res.locals.orgObject` = l'oggetto.
 */
export function guarded(type: OrgObjectType, action: OrgAction, opts: GuardOptions = {}): GuardMiddleware {
  const param = opts.param ?? "id";
  const resolve = opts.resolve;
  const middleware = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const raw = resolve ? await resolve(req) : req.params[param];
      if (raw === null || raw === undefined || (Array.isArray(raw) && raw.length === 0)) {
        res.status(404).json({ error: ORG_MESSAGES.notFound[type] });
        return;
      }
      const id = Array.isArray(raw) ? String(raw[0]) : raw;
      const object = await requireOrgObject(req, res, type, id, action);
      if (object === null) return;
      res.locals.orgObject = object;
      next();
    } catch (err) {
      next(err);
    }
  };
  return Object.assign(middleware, { [ORG_GUARD]: { type, action, param, resolved: resolve !== undefined } });
}

/**
 * Middleware del controllo per organizzazione di una route senza oggetto nel percorso (creazioni dei cataloghi): azione sul
 * tipo nell'organizzazione dell'attore (`requireOrgPermission`). Marcato come `guarded` (con `resolved`, nessun parametro).
 */
export function guardedOrg(type: OrgObjectType, action: OrgAction): GuardMiddleware {
  const middleware = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      if (await requireOrgPermission(req, res, type, action)) next();
    } catch (err) {
      next(err);
    }
  };
  return Object.assign(middleware, { [ORG_GUARD]: { type, action, param: "", resolved: true } });
}

export function guardInfo(handle: unknown): OrgGuardInfo | null {
  return typeof handle === "function" && ORG_GUARD in handle ? (handle as GuardMiddleware)[ORG_GUARD] : null;
}

export interface RouteExempt {
  exempt: string;
}

/** Eccezione motivata: la route non carica un oggetto di un'organizzazione dal percorso (o non ha un attore). */
export function exempt(reason: string): RouteExempt {
  return { exempt: reason };
}

// Motivi delle eccezioni ricorrenti
const NODE = "protocollo dei nodi: solo token d'ambito node (requireNodeToken), il nodo vede solo il lavoro del suo utente e della sua lease";
const COLLAUDO = "runner di collaudo: codice monouso o token ctk_ di un solo collaudo (requireCollaudoToken), fuori da requireAuth";
const HOOKS = "webhook degli inneschi: pubblico, segreto nel percorso confrontato con l'hash dell'innesco";
const EMBED_BUGS = "segnalazioni dal plugin: visitatore senza account, accesso per App, origine e chiave del browser o identità (lib/bugs/embed-access.ts)";
const BOOTSTRAP =
  "richiesta personale di una nuova app da zero: il handler la cerca per id e user_id (altrui → 404); l'App nasce nell'organizzazione della voce approvata";

const INSTRUCTIONS =
  "istruzioni personali di un personaggio: il percorso porta il personaggio (alfred|lucius) e la versione, non un oggetto; versioni lette e scritte per user_id";
const INSTRUCTION_PROPOSAL =
  "scheda delle istruzioni personali: dato personale dell'utente (istruzioni di sistema sue, non di un'organizzazione), cercata per id e user_id (altrui → 404)";
const CHAT_ATTACHMENT =
  "allegato di una chat: file personale dell'utente, cercato per id e user_id (altrui → 404); si manda solo nelle conversazioni che la route del messaggio controlla per organizzazione";
const MEMORY = "memoria dei personaggi (appunti e storico): dato personale, cercato per id, user_id e personaggio (altrui → 404)";
const AI_ACCOUNT =
  "account AI personale (tappa 1: gli account sono dell'utente, spec §6.2): cercato per id e user_id (altrui → 404), solo con il login per le scritture";
const AI_MODEL = "modello di un account AI personale: cercato per id con l'account dell'utente (user_id; altrui → 404)";
const CATALOG = "catalogo pubblico dei modelli e dei provider: dati globali di Botcave, nessun oggetto d'organizzazione (le offerte si segnano solo sugli account dell'utente)";
const API_TOKEN = "token personale: revocato per id e user_id (altrui → 404); l'organizzazione del token la fissa la creazione";
const NODE_ACCOUNT = "nodo (Mac) personale: cercato per id e user_id (altrui → 404), solo con il login";
const NODE_PAIRING =
  "abbinamento di un nodo: il percorso porta il codice monouso dell'abbinamento (non un oggetto d'organizzazione); il nodo nasce personale (user_id), solo con il login";
const OAUTH_GRANT = "collegamento OAuth personale (app Claude, pannello): revocato per id e user_id (altrui → 404), solo con il login";
const ALFRED_SESSION =
  "sessione vocale di Alfred: personale, cercata per id, user_id e stato attivo (altrui → 404); gli strumenti lavorano con l'attore della richiesta (orgActor)";
const ORG_SELF =
  "organizzazioni dell'utente: attiva solo un'organizzazione di cui è membro (listMemberships, altrimenti 404), solo con il login";
const ORG_MEMBERS =
  "membri e inviti dell'organizzazione attiva: il handler controlla can(manage_members) sull'organizzazione della richiesta (actorFor, Task 3) e cerca membro o invito solo lì";
const PLATFORM = "piattaforma: solo amministratori della piattaforma (platformAdminOnly e sessionOnly montati su /platform, Task 3), fuori dalle organizzazioni";

/**
 * Eccezioni: metodo + percorso (come registrato in Express, rispetto a /api) → motivo. Le route controllate non stanno
 * qui: montano `guarded` e il test lo verifica sullo stack.
 */
export const ROUTE_GUARDS: Readonly<Record<string, RouteExempt>> = {
  // Fuori da requireAuth
  "POST /node/tasks/:id/ping": exempt(NODE),
  "GET /node/tasks/:id/attachments/:attachmentId": exempt(NODE),
  "POST /node/tasks/:id/report": exempt(NODE),
  "POST /node/tasks/:id/git-token": exempt(NODE),
  "POST /node/turns/:id/ping": exempt(NODE),
  "POST /node/turns/:id/report": exempt(NODE),
  "POST /collaudo/results/:commandId": exempt(COLLAUDO),
  "POST /hooks/:triggerId/:secret": exempt(HOOKS),
  "GET /embed/bugs/:id": exempt(EMBED_BUGS),
  "POST /embed/bugs/:id/messages": exempt(EMBED_BUGS),
  // Richieste personali (user_id)
  "GET /app-bootstraps/:id": exempt(BOOTSTRAP),
  "POST /app-bootstraps/:id/retry": exempt(BOOTSTRAP),
  "PUT /app-bootstraps/:id/checklist/:item": exempt(BOOTSTRAP),
  "POST /app-bootstraps/:id/health-check": exempt(BOOTSTRAP),
  // Dati personali dell'utente (user_id)
  "GET /account/character-instructions/:character": exempt(INSTRUCTIONS),
  "GET /account/character-instructions/:character/versions": exempt(INSTRUCTIONS),
  "GET /account/character-instructions/:character/versions/:version": exempt(INSTRUCTIONS),
  "PUT /account/character-instructions/:character": exempt(INSTRUCTIONS),
  "POST /account/character-instructions/:character/restore": exempt(INSTRUCTIONS),
  "POST /character-instruction-proposals/:id/decision": exempt(INSTRUCTION_PROPOSAL),
  "GET /chat-attachments/:id": exempt(CHAT_ATTACHMENT),
  "DELETE /chat-attachments/:id": exempt(CHAT_ATTACHMENT),
  "PATCH /memories/notes/:id": exempt(MEMORY),
  "DELETE /memories/notes/:id": exempt(MEMORY),
  "DELETE /memories/history/:id": exempt(MEMORY),
  "PATCH /ai/accounts/:id": exempt(AI_ACCOUNT),
  "DELETE /ai/accounts/:id": exempt(AI_ACCOUNT),
  "POST /ai/accounts/:id/verify": exempt(AI_ACCOUNT),
  "POST /ai/accounts/:id/default": exempt(AI_ACCOUNT),
  "GET /ai/accounts/:id/models": exempt(AI_ACCOUNT),
  "POST /ai/accounts/:id/models": exempt(AI_ACCOUNT),
  "PATCH /ai/models/:id": exempt(AI_MODEL),
  "POST /ai/models/:id/probe": exempt(AI_MODEL),
  "GET /catalog/models/:id/offers": exempt(CATALOG),
  "GET /catalog/providers/:slug/issue": exempt(CATALOG),
  "DELETE /account/tokens/:id": exempt(API_TOKEN),
  "GET /account/nodes/:id/folders": exempt(NODE_ACCOUNT),
  "PUT /account/nodes/:id/settings": exempt(NODE_ACCOUNT),
  "POST /account/nodes/:id/diagnostics-request": exempt(NODE_ACCOUNT),
  "GET /account/nodes/:id/diagnostics": exempt(NODE_ACCOUNT),
  "POST /account/nodes/:id/uninstall-request": exempt(NODE_ACCOUNT),
  "POST /account/nodes/:id/disable": exempt(NODE_ACCOUNT),
  "POST /account/nodes/:id/token": exempt(NODE_ACCOUNT),
  "DELETE /account/nodes/:id": exempt(NODE_ACCOUNT),
  "GET /account/node-pairings/:code": exempt(NODE_PAIRING),
  "POST /account/node-pairings/:code/approve": exempt(NODE_PAIRING),
  "POST /account/node-pairings/:code/deny": exempt(NODE_PAIRING),
  "DELETE /account/oauth-grants/:id": exempt(OAUTH_GRANT),
  "POST /alfred/sessions/:id/renew": exempt(ALFRED_SESSION),
  "POST /alfred/sessions/:id/usage": exempt(ALFRED_SESSION),
  "POST /alfred/sessions/:id/tools/:name": exempt(ALFRED_SESSION),
  "GET /alfred/sessions/:id/notifications": exempt(ALFRED_SESSION),
  "POST /alfred/sessions/:id/close": exempt(ALFRED_SESSION),
  // Organizzazioni e piattaforma: controlli propri (Task 3)
  "POST /account/organizations/:id/activate": exempt(ORG_SELF),
  "PATCH /organizations/current/members/:userId": exempt(ORG_MEMBERS),
  "DELETE /organizations/current/members/:userId": exempt(ORG_MEMBERS),
  "DELETE /organizations/current/invites/:id": exempt(ORG_MEMBERS),
  "DELETE /platform/admins/invites/:id": exempt(PLATFORM),
  "DELETE /platform/admins/:userId": exempt(PLATFORM),
};

// --- Elenco delle route registrate in Express (per il test di copertura) ---

export interface RegisteredRoute {
  method: string;
  path: string;
  /** La route passa da requireAuth (globale, sul montaggio o sulla route stessa). */
  authenticated: boolean;
  /** Middleware di `guarded` montati sulla route prima dell'ultimo handler (quelli dopo non contano). */
  guards: OrgGuardInfo[];
  /** Percorso non stringa (RegExp): trattato come con parametri, così il controllo fallisce chiuso. */
  pattern: boolean;
}

/**
 * Prefissi con cui routes/index.ts monta i sotto-router (`router.use("/node", …)`). Express 5 non conserva il percorso
 * di montaggio sul livello: lo si ritrova provando questi prefissi. Un montaggio nuovo va aggiunto qui, altrimenti
 * `listApiRoutes` si ferma con un errore.
 */
export const MOUNT_PREFIXES: readonly string[] = ["/collaudo/setup", "/collaudo", "/node"];

interface ExpressLayer {
  route?: { path: unknown; methods: Record<string, boolean>; stack: ExpressLayer[] };
  handle: unknown;
  slash?: boolean;
  matchers?: Array<(path: string) => false | { path: string }>;
}

function mountOf(layer: ExpressLayer): string {
  if (layer.slash) return "";
  const match = layer.matchers?.[0];
  if (match) {
    for (const p of [...MOUNT_PREFIXES].sort((a, b) => b.length - a.length)) {
      const m = match(p);
      if (m && m.path === p) return p;
    }
  }
  throw new Error("listApiRoutes: montaggio con un prefisso sconosciuto, aggiungilo a MOUNT_PREFIXES");
}

function stackOf(handle: unknown): ExpressLayer[] | null {
  const stack = (handle as { stack?: unknown } | null)?.stack;
  return Array.isArray(stack) ? (stack as ExpressLayer[]) : null;
}

/** Prefisso di montaggio + percorso della route: «/collaudo/setup» + «/» → «/collaudo/setup». */
function joinPath(prefix: string, path: string): string {
  if (prefix === "") return path;
  return path === "/" ? prefix : prefix + path;
}

function walk(stack: ExpressLayer[], prefix: string, authed: boolean, out: RegisteredRoute[]): void {
  let globalAuth = authed;
  const authedMounts = new Set<string>();
  for (const layer of stack) {
    if (layer.route) {
      const routeAuth = globalAuth || layer.route.stack.some((l) => l.handle === requireAuth);
      // Conta solo un guarded montato prima dell'ultimo handler: uno dopo arriverebbe quando la risposta è già partita
      const routeStack = layer.route.stack;
      const guards = routeStack
        .slice(0, Math.max(0, routeStack.length - 1))
        .map((l) => guardInfo(l.handle))
        .filter((g): g is OrgGuardInfo => g !== null);
      const paths = Array.isArray(layer.route.path) ? layer.route.path : [layer.route.path];
      for (const p of paths) {
        for (const [method, on] of Object.entries(layer.route.methods)) {
          if (!on) continue;
          out.push({
            method: method === "_all" ? "ALL" : method.toUpperCase(),
            path: joinPath(prefix, String(p)),
            authenticated: routeAuth,
            guards,
            pattern: typeof p !== "string",
          });
        }
      }
      continue;
    }
    if (layer.handle === requireAuth) {
      const mount = mountOf(layer);
      if (mount === "") globalAuth = true;
      else authedMounts.add(mount);
      continue;
    }
    const child = stackOf(layer.handle);
    if (!child) continue;
    const mount = mountOf(layer);
    walk(child, prefix + mount, globalAuth || authedMounts.has(mount), out);
  }
}

/** Route registrate nei router dati, con il prefisso di montaggio, i metodi e se passano da requireAuth. */
export function listApiRoutes(roots: Array<{ router: unknown; prefix: string }>): RegisteredRoute[] {
  const out: RegisteredRoute[] = [];
  for (const { router, prefix } of roots) {
    const stack = stackOf(router);
    if (!stack) throw new Error("listApiRoutes: non è un router di Express");
    walk(stack, prefix, false, out);
  }
  return out;
}

export const routeKey = (r: { method: string; path: string }): string => `${r.method} ${r.path}`;

/** Il percorso ha un parametro (`:id`, `:number`, `:code`…, o un jolly `*nome`). */
export const routeHasParams = (path: string): boolean => /[:*][A-Za-z_]/.test(path);

export interface GuardCheck {
  /** Route con parametri sotto requireAuth senza `guarded` né eccezione. */
  uncovered: string[];
  /** `guarded` senza `resolve` il cui parametro non è nel percorso. */
  wrongParam: string[];
  /** Route fuori da requireAuth con `guarded` (non c'è un attore per can()): vanno tra le eccezioni. */
  unauthenticated: string[];
  /** Route con parametri fuori da requireAuth senza eccezione. */
  publicWithoutExempt: string[];
  /** Eccezioni per route che non esistono più o senza motivo. */
  badExempt: string[];
}

/** Il percorso contiene il parametro `:nome` intero (non `:nomeAltro`). */
function pathHasParam(path: string, param: string): boolean {
  return new RegExp(`:${param.replace(/[^A-Za-z0-9_]/g, "")}(?![A-Za-z0-9_])`).test(path);
}

/** Confronta le route registrate con i middleware `guarded` montati e con le eccezioni. */
export function checkRouteGuards(routes: RegisteredRoute[], exemptions: Readonly<Record<string, RouteExempt>> = ROUTE_GUARDS): GuardCheck {
  const out: GuardCheck = { uncovered: [], wrongParam: [], unauthenticated: [], publicWithoutExempt: [], badExempt: [] };
  for (const r of routes) {
    const key = routeKey(r);
    const withParams = r.pattern || routeHasParams(r.path);
    const exempted = key in exemptions;
    if (!r.authenticated) {
      if (r.guards.length > 0) out.unauthenticated.push(key);
      else if (withParams && !exempted) out.publicWithoutExempt.push(key);
      continue;
    }
    for (const g of r.guards) {
      if (!g.resolved && !pathHasParam(r.path, g.param)) out.wrongParam.push(`${key} (param «${g.param}»)`);
    }
    if (withParams && r.guards.length === 0 && !exempted) out.uncovered.push(key);
  }
  const existing = new Set(routes.map(routeKey));
  for (const [k, e] of Object.entries(exemptions)) {
    if (!existing.has(k) || e.exempt.trim().length <= 10) out.badExempt.push(k);
  }
  return out;
}
