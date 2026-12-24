import { eq } from "drizzle-orm";
import { db, agentTriggersTable, aiAccountsTable, aiModelsTable, runsTable, teamInstancesTable } from "@workspace/db";
import { membership } from "./membership";
import type { OrgActor, OrgRole } from "./types";

// Contesto d'organizzazione del lavoro che parte senza una richiesta HTTP (spec organizzazioni §7, «Lavoro in background»):
// scheduler e giri leggono righe di tutte le organizzazioni, ma ogni lavoro gira con l'organizzazione della SUA riga e con
// l'utente per conto del quale gira, mai con permessi globali. Strumenti, code e servizi ricevono questo contesto.

/** Organizzazione, utente per conto del quale gira il lavoro e suo ruolo lì (ricontrollato alla lettura). */
export interface OrgContext {
  organizationId: number;
  userId: number;
  role: OrgRole;
}

/** Attore per `can()` e per gli strumenti del centralino a partire da un contesto (canale: lavoro di Botcave). */
export function actorFromContext(ctx: OrgContext, channel: OrgActor["channel"] = "run"): OrgActor {
  return { userId: ctx.userId, organizationId: ctx.organizationId, role: ctx.role, channel };
}

/**
 * Contesto per un utente in un'organizzazione: il suo ruolo lì. Un utente che non ne è (più) membro lavora come membro
 * senza nulla di proprio (`member`): vede solo i cataloghi dell'organizzazione della riga, mai gli oggetti di altri.
 * Null senza organizzazione o senza utente: il lavoro non vede nulla.
 */
export async function orgContextFor(userId: number | null, organizationId: number | null): Promise<OrgContext | null> {
  if (userId === null || organizationId === null) return null;
  const role = await membership(userId, organizationId);
  return { organizationId, userId, role: role ?? "member" };
}

/**
 * Contesto per un utente che deve essere ancora membro dell'organizzazione (conversazioni personali su oggetti
 * dell'organizzazione: si aprono solo finché l'utente la vede, spec §4.2). Null se non ne è membro.
 */
export async function memberContext(userId: number, organizationId: number | null): Promise<OrgContext | null> {
  if (organizationId === null) return null;
  const role = await membership(userId, organizationId);
  return role === null ? null : { organizationId, userId, role };
}

/** Contesto che non vede nulla: nessuna organizzazione ha id 0 (una conversazione senza organizzazione o di un ex membro). */
export function noOrgContext(userId: number): OrgContext {
  return { organizationId: 0, userId, role: "member" };
}

/**
 * Contesto di una run: l'organizzazione della run (copia scritta alla creazione) e l'utente per conto del quale gira: chi
 * l'ha avviata, altrimenti chi ha creato l'innesco, altrimenti chi possiede l'account AI del modello (vaglio dei bug,
 * segnalazioni al Responsabile). Null per una run senza organizzazione o senza nessuno di questi.
 */
export async function orgContextForRun(runId: number): Promise<OrgContext | null> {
  const [row] = await db
    .select({
      organizationId: runsTable.organizationId,
      startedBy: runsTable.startedByUserId,
      triggerCreatedBy: agentTriggersTable.createdBy,
      modelOwner: aiAccountsTable.userId,
    })
    .from(runsTable)
    .leftJoin(agentTriggersTable, eq(agentTriggersTable.id, runsTable.triggerId))
    .leftJoin(aiModelsTable, eq(aiModelsTable.id, runsTable.aiModelId))
    .leftJoin(aiAccountsTable, eq(aiAccountsTable.id, aiModelsTable.accountId))
    .where(eq(runsTable.id, runId))
    .limit(1);
  if (!row) return null;
  return orgContextFor(row.startedBy ?? row.triggerCreatedBy ?? row.modelOwner ?? null, row.organizationId);
}

/**
 * Contesto di una squadra: la sua organizzazione e chi la guida (chi l'ha attivata o a cui è stata ceduta; per una bozza chi
 * l'ha creata). Null per una squadra senza organizzazione o senza guida.
 */
export async function orgContextForTeam(instanceId: number): Promise<OrgContext | null> {
  const [row] = await db
    .select({ organizationId: teamInstancesTable.organizationId, activatedBy: teamInstancesTable.activatedBy, createdBy: teamInstancesTable.createdBy })
    .from(teamInstancesTable)
    .where(eq(teamInstancesTable.id, instanceId))
    .limit(1);
  if (!row) return null;
  return orgContextFor(row.activatedBy ?? row.createdBy ?? null, row.organizationId);
}
