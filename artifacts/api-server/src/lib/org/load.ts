import { and, eq, ne } from "drizzle-orm";
import {
  agentTriggersTable,
  agentsTable,
  appToolsTable,
  appsTable,
  bugReportsTable,
  characterConversationsTable,
  db,
  organizationsTable,
  pendingActionsTable,
  runsTable,
  skillsTable,
  teamInstancesTable,
  teamTemplatesTable,
} from "@workspace/db";
import type { OrgObject } from "./types";

// Caricamento di un oggetto con i campi che usa `can()` (senza lib/auth: lo usano anche moduli caricati fuori dalle route).

export type OrgObjectType = OrgObject["type"];
export type LoadedOrgObject = OrgObject & { id: number };

// Il più grande id di una colonna integer: oltre, la query fallirebbe (e un id così non esiste)
const MAX_ID = 2_147_483_647;

/**
 * Carica un oggetto con i campi che usa `can()`; null se non esiste o non ha organizzazione. `id` numerico per tutti i
 * tipi; per le skill anche il codice (unico per organizzazione), con `organizationId` obbligatorio. `organizationId` è
 * quella dell'attore: serve alle skill per codice e al filo di Alfred, che segue l'utente.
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
          transferToUserId: teamInstancesTable.transferToUserId,
        })
        .from(teamInstancesTable)
        .where(eq(teamInstancesTable.id, id));
      return row?.organizationId != null
        ? {
            type,
            id,
            organizationId: row.organizationId,
            createdBy: row.createdBy,
            activatedBy: row.activatedBy,
            status: row.status,
            transferToUserId: row.transferToUserId,
          }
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
    case "character_conversation": {
      const [row] = await db
        .select({
          organizationId: characterConversationsTable.organizationId,
          userId: characterConversationsTable.userId,
          subjectType: characterConversationsTable.subjectType,
        })
        .from(characterConversationsTable)
        .where(eq(characterConversationsTable.id, id));
      if (!row) return null;
      // Il filo di Alfred è uno per utente e prende l'organizzazione da cui l'utente scrive solo quando scrive: da ogni sua
      // organizzazione si legge (can() controlla che sia suo); le altre conversazioni restano della loro organizzazione
      const org = row.subjectType === "alfred_thread" ? (organizationId ?? row.organizationId) : row.organizationId;
      return org != null ? { type, id, organizationId: org, userId: row.userId } : null;
    }
    case "organization": {
      const [row] = await db.select({ id: organizationsTable.id }).from(organizationsTable).where(eq(organizationsTable.id, id));
      return row ? { type, id, organizationId: id } : null;
    }
  }
}

