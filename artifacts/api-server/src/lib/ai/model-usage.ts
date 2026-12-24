import { and, eq, inArray, isNotNull, ne, or, type SQL } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import {
  db,
  agentsTable,
  aiAccountsTable,
  aiModelsTable,
  appsTable,
  evolutionCyclesTable,
  teamInstancesTable,
  teamTemplateVersionsTable,
  teamTemplatesTable,
  usersTable,
} from "@workspace/db";
import type { Tx } from "./accounts";

// Usi di un modello (`ai_models.id`) in tutte le sedi che lo salvano: agenti, ruoli delle squadre non chiuse, ruoli
// della versione corrente dei modelli di squadra non archiviati, impostazioni dell'utente, ciclo di evoluzione e
// ripiego degli account nodo. Una funzione sola per gli avvisi di dismissione, l'eliminazione dell'account e la
// prontezza delle squadre. Solo letture.

/** Nell'ordine in cui si elencano gli usi. */
export const MODEL_USE_KINDS = [
  "agent",
  "team_role",
  "template_role",
  "default_model",
  "centralino",
  "alfred_voice",
  "alfred_chat",
  "lucius",
  "lucius_search",
  "evolution_cycle",
  "account_fallback",
] as const;
export type ModelUseKind = (typeof MODEL_USE_KINDS)[number];

export interface ModelUse {
  kind: ModelUseKind;
  aiModelId: number;
  /** Testo per l'utente: nome dell'agente, «<squadra> · <ruolo>», «Modello predefinito», «Evoluzione di <app>»… */
  label: string;
  /** Nome dell'oggetto senza il ruolo (agente, squadra, modello di squadra, App del ciclo, account); per le sedi dell'utente è `label`. */
  refName: string;
  /** Percorso della console dove si cambia il modello. */
  link: string;
  /** Utente a cui appartiene l'impostazione (sedi per utente; ciclo: chi l'ha attivato; ripiego: proprietario dell'account); null per gli oggetti condivisi. */
  userId: number | null;
  /** Id dell'oggetto (agente, squadra, modello di squadra, utente, ciclo, account). */
  refId: number;
  roleKey: string | null;
  /** Solo `team_role`: stato della squadra. */
  teamStatus: "draft" | "active" | null;
}

/** Sedi dell'utente: colonna di `users`, testo e sottopagina di Account dove si cambia. */
const USER_SITES = [
  { kind: "default_model", column: usersTable.defaultAiModelId, field: "defaultAiModelId", label: "Modello predefinito", link: "/account/modelli" },
  { kind: "centralino", column: usersTable.centralinoAiModelId, field: "centralinoAiModelId", label: "Modello del centralino", link: "/account/modelli" },
  { kind: "alfred_voice", column: usersTable.alfredAiModelId, field: "alfredAiModelId", label: "Alfred (voce)", link: "/account/personaggi" },
  { kind: "alfred_chat", column: usersTable.alfredChatAiModelId, field: "alfredChatAiModelId", label: "Alfred (scritto)", link: "/account/personaggi" },
  { kind: "lucius", column: usersTable.luciusAiModelId, field: "luciusAiModelId", label: "Lucius", link: "/account/personaggi" },
  {
    kind: "lucius_search",
    column: usersTable.luciusSearchAiModelId,
    field: "luciusSearchAiModelId",
    label: "Lucius (ricerca delle best practice)",
    link: "/account/personaggi",
  },
] as const;

/** Ruoli con un modello dentro un manifesto jsonb, letto con prudenza (i manifesti vecchi non si validano qui). */
function rolesWithModel(manifest: unknown): { key: string; name: string; aiModelId: number }[] {
  if (!Array.isArray(manifest)) return [];
  const out: { key: string; name: string; aiModelId: number }[] = [];
  for (const raw of manifest) {
    if (raw === null || typeof raw !== "object") continue;
    const r = raw as { key?: unknown; name?: unknown; aiModelId?: unknown };
    if (typeof r.aiModelId !== "number" || typeof r.key !== "string") continue;
    out.push({ key: r.key, name: typeof r.name === "string" ? r.name : r.key, aiModelId: r.aiModelId });
  }
  return out;
}

/**
 * Usi dei modelli. `aiModelIds` limita a quei modelli, `accountId` ai modelli di quell'account (con entrambi: i
 * modelli chiesti che sono di quell'account); senza filtri tutti gli usi. Con `organizationId` gli oggetti condivisi
 * (agenti, squadre, modelli di squadra, cicli) solo di quell'organizzazione, le impostazioni personali restano; senza, tutte
 * le organizzazioni: lo usa l'eliminazione di un account AI personale, che va bloccata da un uso in qualunque organizzazione.
 * Ordine stabile: tipo (nell'ordine di `MODEL_USE_KINDS`), testo, id dell'oggetto, ruolo.
 */
export async function listModelUses(
  filter: { aiModelIds?: number[]; accountId?: number; organizationId?: number } = {},
  executor: Tx | typeof db = db,
): Promise<ModelUse[]> {
  let ids: Set<number> | null = filter.aiModelIds ? new Set(filter.aiModelIds) : null;
  if (filter.accountId !== undefined) {
    const rows = await executor.select({ id: aiModelsTable.id }).from(aiModelsTable).where(eq(aiModelsTable.accountId, filter.accountId));
    const requested = ids;
    ids = new Set(rows.map((r) => r.id).filter((id) => requested === null || requested.has(id)));
  }
  if (ids !== null && ids.size === 0) return [];
  const idList = ids === null ? null : [...ids];
  const uses = (column: AnyPgColumn): SQL => (idList === null ? isNotNull(column) : inArray(column, idList));
  const wanted = (id: number): boolean => ids === null || ids.has(id);
  const out: ModelUse[] = [];
  const org = filter.organizationId;
  const appsOfOrg = org === undefined ? undefined : inArray(agentsTable.appId, executor.select({ id: appsTable.id }).from(appsTable).where(eq(appsTable.organizationId, org)));

  const agents = await executor
    .select({ id: agentsTable.id, name: agentsTable.name, aiModelId: agentsTable.aiModelId })
    .from(agentsTable)
    .where(and(uses(agentsTable.aiModelId), appsOfOrg));
  for (const a of agents) {
    out.push({ kind: "agent", aiModelId: a.aiModelId!, label: a.name, refName: a.name, link: `/agents/${a.id}`, userId: null, refId: a.id, roleKey: null, teamStatus: null });
  }

  // I ruoli stanno in un jsonb: si leggono le squadre non chiuse e si filtra qui
  const teams = await executor
    .select({ id: teamInstancesTable.id, name: teamInstancesTable.name, status: teamInstancesTable.status, roles: teamInstancesTable.roles })
    .from(teamInstancesTable)
    .where(and(ne(teamInstancesTable.status, "closed"), org === undefined ? undefined : eq(teamInstancesTable.organizationId, org)));
  for (const t of teams) {
    if (t.status === "closed") continue;
    for (const r of rolesWithModel(t.roles)) {
      if (!wanted(r.aiModelId)) continue;
      out.push({
        kind: "team_role",
        aiModelId: r.aiModelId,
        label: `${t.name} · ${r.name}`,
        refName: t.name,
        link: `/teams/${t.id}`,
        userId: null,
        refId: t.id,
        roleKey: r.key,
        teamStatus: t.status,
      });
    }
  }

  // Solo la versione corrente dei modelli di squadra non archiviati
  const templates = await executor
    .select({ id: teamTemplatesTable.id, name: teamTemplatesTable.name, manifest: teamTemplateVersionsTable.manifest })
    .from(teamTemplatesTable)
    .innerJoin(
      teamTemplateVersionsTable,
      and(eq(teamTemplateVersionsTable.templateId, teamTemplatesTable.id), eq(teamTemplateVersionsTable.version, teamTemplatesTable.version)),
    )
    .where(and(eq(teamTemplatesTable.archived, false), org === undefined ? undefined : eq(teamTemplatesTable.organizationId, org)));
  for (const t of templates) {
    for (const r of rolesWithModel(t.manifest)) {
      if (!wanted(r.aiModelId)) continue;
      out.push({
        kind: "template_role",
        aiModelId: r.aiModelId,
        label: `${t.name} · ${r.name}`,
        refName: t.name,
        link: `/team-templates/${t.id}`,
        userId: null,
        refId: t.id,
        roleKey: r.key,
        teamStatus: null,
      });
    }
  }

  const users = await executor
    .select({
      id: usersTable.id,
      defaultAiModelId: usersTable.defaultAiModelId,
      centralinoAiModelId: usersTable.centralinoAiModelId,
      alfredAiModelId: usersTable.alfredAiModelId,
      alfredChatAiModelId: usersTable.alfredChatAiModelId,
      luciusAiModelId: usersTable.luciusAiModelId,
      luciusSearchAiModelId: usersTable.luciusSearchAiModelId,
    })
    .from(usersTable)
    .where(or(...USER_SITES.map((s) => uses(s.column))));
  for (const u of users) {
    for (const site of USER_SITES) {
      const aiModelId = u[site.field];
      if (aiModelId === null || !wanted(aiModelId)) continue;
      out.push({ kind: site.kind, aiModelId, label: site.label, refName: site.label, link: site.link, userId: u.id, refId: u.id, roleKey: null, teamStatus: null });
    }
  }

  const cycles = await executor
    .select({
      id: evolutionCyclesTable.id,
      appId: evolutionCyclesTable.appId,
      appName: appsTable.name,
      aiModelId: evolutionCyclesTable.analysisAiModelId,
      activatedBy: evolutionCyclesTable.activatedBy,
    })
    .from(evolutionCyclesTable)
    .innerJoin(appsTable, eq(evolutionCyclesTable.appId, appsTable.id))
    .where(and(uses(evolutionCyclesTable.analysisAiModelId), org === undefined ? undefined : eq(appsTable.organizationId, org)));
  for (const c of cycles) {
    out.push({
      kind: "evolution_cycle",
      aiModelId: c.aiModelId!,
      label: `Evoluzione di ${c.appName}`,
      refName: c.appName,
      link: `/apps/${c.appId}?scheda=evoluzione`,
      userId: c.activatedBy,
      refId: c.id,
      roleKey: null,
      teamStatus: null,
    });
  }

  const fallbacks = await executor
    .select({ id: aiAccountsTable.id, name: aiAccountsTable.name, userId: aiAccountsTable.userId, aiModelId: aiAccountsTable.fallbackAiModelId })
    .from(aiAccountsTable)
    .where(uses(aiAccountsTable.fallbackAiModelId));
  for (const a of fallbacks) {
    out.push({
      kind: "account_fallback",
      aiModelId: a.aiModelId!,
      label: `Ripiego di ${a.name}`,
      refName: a.name,
      link: "/account/modelli",
      userId: a.userId,
      refId: a.id,
      roleKey: null,
      teamStatus: null,
    });
  }

  const rank = new Map<ModelUseKind, number>(MODEL_USE_KINDS.map((k, i) => [k, i]));
  return out.sort(
    (a, b) =>
      rank.get(a.kind)! - rank.get(b.kind)! ||
      a.label.localeCompare(b.label, "it") ||
      a.refId - b.refId ||
      (a.roleKey ?? "").localeCompare(b.roleKey ?? ""),
  );
}
