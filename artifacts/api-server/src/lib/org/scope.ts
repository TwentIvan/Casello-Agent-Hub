import type { Request, Response } from "express";
import { and, eq, inArray, ne, or, sql, type SQL } from "drizzle-orm";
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
import type { OrgAction, OrgActor, OrgObject } from "./types";

// Filtri per organizzazione degli elenchi (orgScope) e controllo dell'oggetto singolo (requireOrgObject), sopra can()
// (spec 2026-12-21-botcave-organizzazioni-design.md, §6 e §7). Una riga con organization_id null è invisibile a tutti:
// il confronto di uguaglianza la esclude da sola.

export type OrgObjectType = OrgObject["type"];
export type LoadedOrgObject = OrgObject & { id: number };
/** Tipi che si elencano: quelli dei permessi più le analisi (copia di organization_id, visibili a tutti i membri). */
export type OrgScopeType = OrgObjectType | "analysis";

// Il più grande id di una colonna integer: oltre, la query fallirebbe (e un id così non esiste)
const MAX_ID = 2_147_483_647;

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

/**
 * Carica un oggetto con i campi che usa `can()`; null se non esiste o non ha organizzazione. `id` numerico per tutti i
 * tipi; per le skill anche il codice (unico per organizzazione), con `organizationId` obbligatorio.
 */
export async function loadOrgObject(type: OrgObjectType, id: number | string, organizationId?: number): Promise<LoadedOrgObject | null> {
  if (typeof id === "string") {
    if (type !== "skill" || organizationId === undefined) return null;
    const [row] = await db
      .select({ id: skillsTable.id, organizationId: skillsTable.organizationId })
      .from(skillsTable)
      .where(and(eq(skillsTable.code, id), eq(skillsTable.organizationId, organizationId)));
    return row?.organizationId != null ? { type, id: row.id, organizationId: row.organizationId } : null;
  }
  if (!Number.isSafeInteger(id) || id < 1 || id > MAX_ID) return null;

  switch (type) {
    case "app": {
      const [row] = await db.select({ organizationId: appsTable.organizationId }).from(appsTable).where(eq(appsTable.id, id));
      return row?.organizationId != null ? { type, id, organizationId: row.organizationId } : null;
    }
    case "agent": {
      const [row] = await db
        .select({ organizationId: appsTable.organizationId })
        .from(agentsTable)
        .innerJoin(appsTable, eq(appsTable.id, agentsTable.appId))
        .where(eq(agentsTable.id, id));
      return row?.organizationId != null ? { type, id, organizationId: row.organizationId } : null;
    }
    case "tool": {
      const [row] = await db
        .select({ organizationId: appsTable.organizationId })
        .from(appToolsTable)
        .innerJoin(appsTable, eq(appsTable.id, appToolsTable.appId))
        .where(eq(appToolsTable.id, id));
      return row?.organizationId != null ? { type, id, organizationId: row.organizationId } : null;
    }
    case "skill": {
      const [row] = await db.select({ organizationId: skillsTable.organizationId }).from(skillsTable).where(eq(skillsTable.id, id));
      return row?.organizationId != null ? { type, id, organizationId: row.organizationId } : null;
    }
    case "team_template": {
      const [row] = await db.select({ organizationId: teamTemplatesTable.organizationId }).from(teamTemplatesTable).where(eq(teamTemplatesTable.id, id));
      return row?.organizationId != null ? { type, id, organizationId: row.organizationId } : null;
    }
    case "trigger": {
      const [row] = await db
        .select({ organizationId: agentTriggersTable.organizationId, createdBy: agentTriggersTable.createdBy })
        .from(agentTriggersTable)
        .where(eq(agentTriggersTable.id, id));
      return row?.organizationId != null ? { type, id, organizationId: row.organizationId, createdBy: row.createdBy } : null;
    }
    case "team": {
      const [row] = await db
        .select({
          organizationId: teamInstancesTable.organizationId,
          createdBy: teamInstancesTable.createdBy,
          activatedBy: teamInstancesTable.activatedBy,
          status: teamInstancesTable.status,
        })
        .from(teamInstancesTable)
        .where(eq(teamInstancesTable.id, id));
      return row?.organizationId != null
        ? { type, id, organizationId: row.organizationId, createdBy: row.createdBy, activatedBy: row.activatedBy, status: row.status }
        : null;
    }
    case "run": {
      const [row] = await db
        .select({ organizationId: runsTable.organizationId, startedByUserId: runsTable.startedByUserId, triggerCreatedBy: agentTriggersTable.createdBy })
        .from(runsTable)
        .leftJoin(agentTriggersTable, eq(agentTriggersTable.id, runsTable.triggerId))
        .where(eq(runsTable.id, id));
      return row?.organizationId != null
        ? { type, id, organizationId: row.organizationId, startedByUserId: row.startedByUserId, triggerCreatedBy: row.triggerCreatedBy ?? null }
        : null;
    }
    case "pending_action": {
      const [row] = await db
        .select({ organizationId: pendingActionsTable.organizationId, userId: pendingActionsTable.userId })
        .from(pendingActionsTable)
        .where(eq(pendingActionsTable.id, id));
      return row?.organizationId != null ? { type, id, organizationId: row.organizationId, userId: row.userId } : null;
    }
    case "bug_report": {
      const [row] = await db
        .select({ organizationId: bugReportsTable.organizationId, appId: bugReportsTable.appId })
        .from(bugReportsTable)
        .where(eq(bugReportsTable.id, id));
      if (row?.organizationId == null) return null;
      // Chi guida la squadra designata per i bug dell'App (al più una non chiusa: team_instances_bug_team_uidx)
      const [guide] = await db
        .select({ activatedBy: teamInstancesTable.activatedBy })
        .from(teamInstancesTable)
        .where(
          and(
            eq(teamInstancesTable.refAppId, row.appId),
            eq(teamInstancesTable.bugTeam, true),
            ne(teamInstancesTable.status, "closed"),
            eq(teamInstancesTable.organizationId, row.organizationId),
          ),
        )
        .limit(1);
      return { type, id, organizationId: row.organizationId, teamGuideId: guide?.activatedBy ?? null };
    }
    case "organization": {
      const [row] = await db.select({ id: organizationsTable.id }).from(organizationsTable).where(eq(organizationsTable.id, id));
      return row ? { type, id, organizationId: id } : null;
    }
  }
}

/** Messaggio fisso del 403 per un oggetto visibile su cui l'azione non è permessa. Mai nomi di altre organizzazioni. */
async function forbiddenMessage(actor: OrgActor, object: LoadedOrgObject, action: OrgAction): Promise<string> {
  switch (object.type) {
    case "app":
    case "agent":
    case "tool":
    case "skill":
    case "team_template":
      if (action === "edit_secrets") return ORG_MESSAGES.secretsConsoleOnly;
      if (action === "edit") return ORG_MESSAGES.catalogAdminOnly;
      return ORG_MESSAGES.forbidden;
    case "trigger":
      return action === "edit_secrets" ? ORG_MESSAGES.secretsSessionOnly : ORG_MESSAGES.forbidden;
    case "team": {
      const guide = object.activatedBy;
      if (object.status === "draft" || guide === null || guide === actor.userId) return ORG_MESSAGES.forbidden;
      if (action !== "edit" && action !== "guide") return ORG_MESSAGES.forbidden;
      // Chi la guida è della stessa organizzazione (la squadra è visibile all'attore)
      const [u] = await db.select({ name: usersTable.name, email: usersTable.email }).from(usersTable).where(eq(usersTable.id, guide));
      return u ? ORG_MESSAGES.teamGuide(u.name?.trim() || u.email) : ORG_MESSAGES.forbidden;
    }
    case "pending_action":
      return action === "decide" ? ORG_MESSAGES.decideOwnOnly : ORG_MESSAGES.forbidden;
    case "organization":
      return action === "manage_members" ? ORG_MESSAGES.membersAdminOnly : ORG_MESSAGES.forbidden;
    case "run":
    case "bug_report":
      return ORG_MESSAGES.forbidden;
  }
}

/**
 * id dal percorso: intero positivo. Per le skill una stringa è sempre il codice (le route sono /skills/:code e un codice
 * può essere fatto di sole cifre: leggerlo come id controllerebbe un'altra skill); un numero resta l'id. Altro → null (404).
 */
function parseId(type: OrgObjectType, id: number | string): number | string | null {
  if (typeof id === "number") return id;
  if (type === "skill") return id.length > 0 ? id : null;
  return /^\d{1,10}$/.test(id) ? Number(id) : null;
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
  let actor: OrgActor;
  try {
    actor = orgActor(req);
  } catch (err) {
    if (err instanceof HttpError) {
      res.status(err.status).json({ error: err.message });
      return null;
    }
    throw err;
  }
  const parsed = parseId(type, id);
  const object = parsed === null ? null : await loadOrgObject(type, parsed, actor.organizationId);
  const decision = object === null ? "hidden" : can(actor, action, object);
  if (decision === "hidden" || object === null) {
    res.status(404).json({ error: ORG_MESSAGES.notFound[type] });
    return null;
  }
  if (decision === "forbidden") {
    res.status(403).json({ error: await forbiddenMessage(actor, object, action) });
    return null;
  }
  return object;
}
