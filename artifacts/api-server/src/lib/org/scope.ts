import type { Request, Response } from "express";
import type { SQL } from "drizzle-orm";
import { HttpError } from "../ai/node-account";
import { orgActor } from "../auth";
import { can } from "./permissions";
import { checkOrgObject, forbiddenMessage } from "./check";
import type { LoadedOrgObject, OrgObjectType } from "./load";
import { scopeFor, type OrgScopeType } from "./scope-for";
import type { OrgAction, OrgActor } from "./types";

// Filtri per organizzazione degli elenchi (orgScope) e controllo dell'oggetto singolo (requireOrgObject), sopra can()
// (spec 2026-12-21-botcave-organizzazioni-design.md, §6 e §7). Una riga con organization_id null è invisibile a tutti:
// il confronto di uguaglianza la esclude da sola.

export { loadOrgObject, type LoadedOrgObject, type OrgObjectType } from "./load";
export { checkOrgObject, type OrgObjectCheck } from "./check";
export { scopeFor, type OrgScopeType } from "./scope-for";

/**
 * Condizioni Drizzle per gli elenchi del tipo dato: l'organizzazione dell'attore della richiesta e, per i membri, solo le
 * righe proprie dove `can()` nasconde quelle degli altri (`scopeFor`). Senza organizzazione (amministratore della
 * piattaforma) `HttpError` 403.
 */
export function orgScope(req: Request, type: OrgScopeType): SQL {
  return scopeFor(orgActor(req), type);
}

/** Tipi dei cataloghi (spec §6.2): li modifica solo l'admin, i membri propongono. */
export const CATALOG_TYPES: ReadonlySet<OrgObjectType> = new Set(["app", "agent", "tool", "skill", "team_template"]);

/**
 * Attore per un controllo sui cataloghi: il token d'ambito `agent` (Barbara) scrive sui cataloghi solo con una proposta,
 * come un membro, anche se l'utente del token è admin (spec §6.5). Per gli altri tipi e azioni l'attore resta com'è.
 */
export function actorFor(req: Request, type: OrgObjectType, action: OrgAction): OrgActor {
  const actor = orgActor(req);
  const auth = req.auth;
  const agentToken = auth?.kind === "token" && auth.scopes.includes("agent");
  if (agentToken && CATALOG_TYPES.has(type) && (action === "edit" || action === "edit_secrets")) return { ...actor, role: "member" };
  return actor;
}

/** `actorFor`, oppure la risposta 403 per una sessione senza organizzazione (amministratore della piattaforma) e null. */
function actorOrRespond(req: Request, res: Response, type: OrgObjectType, action: OrgAction): OrgActor | null {
  try {
    return actorFor(req, type, action);
  } catch (err) {
    if (err instanceof HttpError) {
      res.status(err.status).json({ error: err.message });
      return null;
    }
    throw err;
  }
}

/**
 * Permesso di un'azione sull'organizzazione dell'attore per un tipo, senza un oggetto da caricare: le creazioni dei cataloghi
 * (`POST /apps`, `/skills`, `/team-templates`…). Risponde 403 col messaggio fisso e restituisce false, altrimenti true.
 */
export async function requireOrgPermission(req: Request, res: Response, type: OrgObjectType, action: OrgAction): Promise<boolean> {
  const actor = actorOrRespond(req, res, type, action);
  if (actor === null) return false;
  const object = { type, organizationId: actor.organizationId, id: 0 } as LoadedOrgObject;
  if (can(actor, action, object) === "allow") return true;
  res.status(403).json({ error: await forbiddenMessage(actor, object, action) });
  return false;
}

/**
 * Carica l'oggetto e controlla organizzazione e `can()` per l'azione: risponde 404 (inesistente, di un'altra
 * organizzazione o non visibile all'attore: stesso messaggio) o 403 (visibile ma non permesso, messaggio fisso) e
 * restituisce null; altrimenti l'oggetto con il suo id. `id` come arriva dal percorso (per le skill una stringa è sempre il codice).
 */
export async function requireOrgObject(
  req: Request,
  res: Response,
  type: OrgObjectType,
  id: number | string,
  action: OrgAction,
): Promise<LoadedOrgObject | null> {
  const actor = actorOrRespond(req, res, type, action);
  if (actor === null) return null;
  const checked = await checkOrgObject(actor, type, id, action);
  if (!checked.ok) {
    res.status(checked.status).json({ error: checked.message });
    return null;
  }
  return checked.object;
}
