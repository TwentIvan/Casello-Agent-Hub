import { eq, sql, type SQL } from "drizzle-orm";
import { skillsTable } from "@workspace/db";

// Skill del catalogo cercate per codice dentro l'organizzazione di una squadra (spec organizzazioni §4.4: `skills.code` è unico
// per organizzazione). Una skill con lo stesso codice in un'altra organizzazione non esiste per la squadra; una squadra senza
// organizzazione (prima dello script -post) non trova nessuna skill.

/** Condizione: la skill è dell'organizzazione della squadra `instanceId` (sottoquery, nessuna lettura in più). */
export function skillOfTeam(instanceId: number): SQL {
  return eq(skillsTable.organizationId, sql`(select organization_id from team_instances where id = ${instanceId})`);
}

/** Condizione: la skill è dell'organizzazione data; null = nessuna skill. */
export function skillOfOrganization(organizationId: number | null): SQL {
  return organizationId === null ? sql`false` : eq(skillsTable.organizationId, organizationId);
}
