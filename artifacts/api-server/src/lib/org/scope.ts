import type { Request, Response } from "express";
import { and, eq, inArray, isNull, ne, or, sql, type SQL } from "drizzle-orm";
import {
  agentTriggersTable,
  agentsTable,
  analysesTable,
  appToolsTable,
  appsTable,
  bugReportsTable,
  db,
  organizationsTable,
  pendingActionsTable,
  runsTable,
  skillsTable,
  teamInstancesTable,
  teamTemplatesTable,
  usersTable,
} from "@workspace/db";
import { HttpError } from "../ai/node-account";
import { orgActor } from "../auth";
import { can } from "./permissions";
import { ORG_MESSAGES } from "./messages";
import { checkOrgObject, forbiddenMessage } from "./check";
import type { LoadedOrgObject, OrgObjectType } from "./load";
import type { OrgAction, OrgActor } from "./types";

// Filtri per organizzazione degli elenchi (orgScope) e controllo dell'oggetto singolo (requireOrgObject), sopra can()
// (spec 2026-12-21-botcave-organizzazioni-design.md, §6 e §7). Una riga con organization_id null è invisibile a tutti:
// il confronto di uguaglianza la esclude da sola.

export { loadOrgObject, type LoadedOrgObject, type OrgObjectType } from "./load";
export { checkOrgObject, type OrgObjectCheck } from "./check";
/** Tipi che si elencano: quelli dei permessi più le analisi (copia di organization_id, visibili a tutti i membri). */
export type OrgScopeType = OrgObjectType | "analysis";


/** Squadre designate per i bug (non chiuse) guidate dall'utente: App di riferimento, per le segnalazioni visibili a un membro. */
function bugTeamAppsGuidedBy(userId: number, organizationId: number) {
  return db
    .select({ appId: teamInstancesTable.refAppId })
    .from(teamInstancesTable)
    .where(
      and(
        eq(teamInstancesTable.bugTeam, true),
        ne(teamInstancesTable.status, "closed"),
        eq(teamInstancesTable.activatedBy, userId),
        eq(teamInstancesTable.organizationId, organizationId),
      ),
    );
}

function appsOf(organizationId: number) {
  return db.select({ id: appsTable.id }).from(appsTable).where(eq(appsTable.organizationId, organizationId));
}

/**
 * Condizioni Drizzle per gli elenchi del tipo dato: l'organizzazione dell'attore e, per i membri, solo le righe proprie
 * dove `can()` nasconde quelle degli altri (squadre, run, voci da confermare, inneschi, segnalazioni dei bug). Allineato a
 * `can(…, "view", …)`: una riga è nell'elenco se e solo se l'attore la vede. Senza organizzazione (amministratore della
 * piattaforma) `HttpError` 403.
 */
export function orgScope(req: Request, type: OrgScopeType): SQL {
  return scopeFor(orgActor(req), type);
}

export function scopeFor(actor: OrgActor, type: OrgScopeType): SQL {
  const org = actor.organizationId;
  const me = actor.userId;
  const admin = actor.role === "admin";
  const both = (a: SQL, b: SQL | undefined): SQL => (b === undefined ? a : and(a, b)!);

  switch (type) {
    case "app":
      return eq(appsTable.organizationId, org);
    case "agent":
      return inArray(agentsTable.appId, appsOf(org));
    case "tool":
      return inArray(appToolsTable.appId, appsOf(org));
    case "skill":
      return eq(skillsTable.organizationId, org);
    case "team_template":
      return eq(teamTemplatesTable.organizationId, org);
    case "analysis":
      return eq(analysesTable.organizationId, org);
    case "organization":
      return eq(organizationsTable.id, org);
    case "trigger":
      return both(eq(agentTriggersTable.organizationId, org), admin ? undefined : eq(agentTriggersTable.createdBy, me));
    case "team":
      return both(
        eq(teamInstancesTable.organizationId, org),
        admin
          ? undefined
          : or(
              and(eq(teamInstancesTable.status, "draft"), eq(teamInstancesTable.createdBy, me)),
              and(ne(teamInstancesTable.status, "draft"), eq(teamInstancesTable.activatedBy, me)),
              // Chiusa senza essere mai stata attivata: resta di chi l'ha creata
              and(eq(teamInstancesTable.status, "closed"), isNull(teamInstancesTable.activatedBy), eq(teamInstancesTable.createdBy, me)),
              // Destinatario di una cessione in attesa (can(): la vede per decidere)
              and(eq(teamInstancesTable.status, "active"), eq(teamInstancesTable.transferToUserId, me)),
            ),
      );
    case "run":
      return both(
        eq(runsTable.organizationId, org),
        admin
          ? undefined
          : or(
              eq(runsTable.startedByUserId, me),
              and(
                sql`${runsTable.startedByUserId} is null`,
                inArray(runsTable.triggerId, db.select({ id: agentTriggersTable.id }).from(agentTriggersTable).where(eq(agentTriggersTable.createdBy, me))),
              ),
            ),
      );
    case "pending_action":
      return both(eq(pendingActionsTable.organizationId, org), admin ? undefined : eq(pendingActionsTable.userId, me));
    case "bug_report":
      return both(eq(bugReportsTable.organizationId, org), admin ? undefined : inArray(bugReportsTable.appId, bugTeamAppsGuidedBy(me, org)));
  }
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
