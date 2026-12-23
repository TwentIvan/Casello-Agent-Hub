import { requireAuth } from "../auth";
import type { OrgAction } from "./types";
import type { OrgObjectType } from "./scope";

// Registro dei controlli per organizzazione delle route con un parametro nel percorso (spec 2026-12-21 §7): ogni route
// dichiara quale oggetto controlla e con quale azione (`guarded`) oppure perché ne è esente (`exempt`). Lo verifica
// test/org-route-coverage.test.ts sulle route registrate in Express.

export interface RouteGuard {
  type: OrgObjectType;
  action: OrgAction;
  /** Parametro del percorso con l'id dell'oggetto (default `id`). */
  param: string;
}

export interface RouteExempt {
  exempt: string;
}

export type RouteGuardEntry = RouteGuard | RouteExempt;

/** Controllo di una route: oggetto, azione e parametro del percorso con il suo id. */
export function guarded(type: OrgObjectType, action: OrgAction, param = "id"): RouteGuard {
  return { type, action, param };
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

/**
 * Metodo + percorso (come registrato in Express, rispetto a /api) → controllo o eccezione. Le voci `guarded` le
 * aggiungono le route man mano che passano da requireOrgObject.
 */
export const ROUTE_GUARDS: Readonly<Record<string, RouteGuardEntry>> = {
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
};

// --- Elenco delle route registrate in Express (per il test di copertura) ---

export interface RegisteredRoute {
  method: string;
  path: string;
  /** La route passa da requireAuth (globale, sul montaggio o sulla route stessa). */
  authenticated: boolean;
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
      const paths = Array.isArray(layer.route.path) ? layer.route.path : [layer.route.path];
      for (const p of paths) {
        for (const [method, on] of Object.entries(layer.route.methods)) {
          if (!on) continue;
          out.push({ method: method === "_all" ? "ALL" : method.toUpperCase(), path: joinPath(prefix, String(p)), authenticated: routeAuth });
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
