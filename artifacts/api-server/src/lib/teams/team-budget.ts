import { eq } from "drizzle-orm";
import { db, evolutionCyclesTable, teamInstancesTable } from "@workspace/db";
import { isExhausted, userBudgetBlock } from "../budget";
import { cycleSpend } from "../evolution/spend";
import { EVOLUTION_MESSAGES } from "../evolution/messages";
import { EVOLUTION_REF_TYPE, teamSpend } from "./team-spend";

// Tetto di spesa di una squadra: spesa del mese di compiti e turni dell'istanza (con qualsiasi modello). Prima di
// ogni compito o turno si controlla il tetto della squadra, poi quelli del modello, dell'account e dell'utente.
// La squadra di un ciclo di evoluzione usa il tetto del ciclo, che somma analisi, turni e compiti (spec §15.8).

export { teamSpend } from "./team-spend";

export const TEAM_BUDGET_REACHED = "tetto di spesa della squadra raggiunto";

/**
 * Tetto della squadra: `active` se ce n'è uno (il suo, o quello del ciclo di evoluzione per la squadra di un ciclo),
 * `block` con il motivo se è raggiunto.
 */
export async function teamCapState(instanceId: number): Promise<{ active: boolean; block: string | null }> {
  const [row] = await db
    .select({ cap: teamInstancesTable.monthlyBudgetUsd, refType: teamInstancesTable.refType, appId: teamInstancesTable.refAppId })
    .from(teamInstancesTable)
    .where(eq(teamInstancesTable.id, instanceId))
    .limit(1);
  if (!row) return { active: false, block: null };
  if (row.refType === EVOLUTION_REF_TYPE) {
    const [cycle] = await db
      .select({ cap: evolutionCyclesTable.monthlyBudgetUsd, teamInstanceId: evolutionCyclesTable.teamInstanceId })
      .from(evolutionCyclesTable)
      .where(eq(evolutionCyclesTable.appId, row.appId))
      .limit(1);
    if (cycle) {
      const { spentUsd } = await cycleSpend(row.appId);
      return { active: true, block: isExhausted(spentUsd, Number(cycle.cap)) ? EVOLUTION_MESSAGES.budgetReached : null };
    }
  }
  if (row.cap != null) {
    const { spentUsd } = await teamSpend(instanceId);
    return { active: true, block: isExhausted(spentUsd, Number(row.cap)) ? TEAM_BUDGET_REACHED : null };
  }
  return { active: false, block: null };
}

/** Motivo del blocco per il tetto della squadra (o del suo ciclo) raggiunto; null altrimenti. */
export async function teamCapBlock(instanceId: number): Promise<string | null> {
  return (await teamCapState(instanceId)).block;
}

/** Motivo del blocco di un compito o turno: prima il tetto della squadra, poi quelli di chi paga il modello. */
export async function teamBudgetBlock(instanceId: number, aiModelId: number | null): Promise<string | null> {
  const cap = await teamCapState(instanceId);
  return cap.block ?? userBudgetBlock(aiModelId, { capActive: cap.active });
}
