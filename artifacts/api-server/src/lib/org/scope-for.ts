import { and, eq, inArray, isNull, ne, or, sql, type SQL } from "drizzle-orm";
import {
  agentTriggersTable,
  agentsTable,
  analysesTable,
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
import type { OrgObjectType } from "./load";
import type { OrgActor } from "./types";

// Condizioni Drizzle per organizzazione di un attore già noto, senza lib/auth (che legge la configurazione del login
// all'import): le usano anche i moduli caricati fuori dalle route (stato degli agenti, flotta). `orgScope` di scope.ts
// le applica all'attore della richiesta.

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
 * Condizioni Drizzle per gli elenchi del tipo dato per l'attore: l'organizzazione e, per i membri, solo le righe proprie
 * dove `can()` nasconde quelle degli altri (squadre, run, voci da confermare, inneschi, segnalazioni dei bug). Allineato a
 * `can(…, "view", …)`: una riga è nell'elenco se e solo se l'attore la vede.
 */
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
    case "character_conversation":
      // Sempre solo le proprie, anche per l'admin (il filo di Alfred si legge da sé: subjects/alfred-thread.ts)
      return and(eq(characterConversationsTable.organizationId, org), eq(characterConversationsTable.userId, me))!;
    case "bug_report":
      return both(eq(bugReportsTable.organizationId, org), admin ? undefined : inArray(bugReportsTable.appId, bugTeamAppsGuidedBy(me, org)));
  }
}

