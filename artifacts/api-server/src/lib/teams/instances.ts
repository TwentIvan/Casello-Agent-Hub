import { and, desc, eq, inArray, isNotNull, isNull, ne, sql, type SQL } from "drizzle-orm";
import {
  db,
  appsTable,
  pendingActionsTable,
  skillsTable,
  teamInstanceSkillsTable,
  teamInstancesTable,
  teamTasksTable,
  teamTemplatesTable,
  teamTurnsTable,
  teamWorksTable,
  type TeamInstanceRow,
} from "@workspace/db";
import { isExhausted } from "../budget";
import { BUG_MESSAGES } from "../bugs/messages";
import { isUniqueViolation } from "../pg-errors";
import { validateNodeWorkspace } from "./attachments";
import { patchPlan } from "./plan";
import { InstanceRoleSchema, type InstanceRole, type TemplateRole } from "./manifest";
import { TEAM_MESSAGES, TeamRuleError, validateRoles, type ValidateRolesInput } from "./rules";
import { SKILL_CODE, SKILL_MESSAGES, validateSkillContent, type Executor, type SkillKind } from "./skills";
import { teamSpend } from "./team-budget";
import { cycleForTeam } from "../evolution/cycle-team";
import { EVOLUTION_MESSAGES } from "../evolution/messages";
import { TEMPLATE_MESSAGES, TemplateError, checkLinks, describeRoles, getTemplateLinks, getTemplateVersion, type LocalSkillInfo, type RoleView } from "./templates";
import { pruneLinks, readLinks, type RoleLink } from "./links";
import { enqueueTurnReason, notifyTurnQueued } from "./turn-queue";
import { emitEvent } from "./events";
import { membership } from "../org/membership";
import { ORG_MESSAGES } from "../org/messages";
import { skillOfOrganization } from "./org-skills";
import { logger } from "../logger";

// Istanze di squadra: copia di un modello (o squadra da zero) legata a un lavoro, con le skill fissate a
// una versione e skill specializzate proprie. La validazione legge dal pool e si fa PRIMA di aprire la
// transazione di scrittura, mai dentro.

export const INSTANCE_MESSAGES = {
  notFound: "squadra non trovata",
  closed: TEAM_MESSAGES.teamClosed,
  refAppNotFound: "app di riferimento inesistente",
  rolesRequired: "senza modello i ruoli sono obbligatori",
  duplicateLocalSkill: (code: string) => `skill specializzata ${code} ripetuta`,
  invalidLocalCode: (code: string) => `codice della skill specializzata ${code} non valido`,
  tooManyLocalSkills: "troppe skill specializzate",
  useActivate: "usa Attiva per avviare la squadra",
  noRoleInstructions: "nessun ruolo ha istruzioni",
  noBackToDraft: "una squadra attiva non torna in bozza: chiudila",
  transferGone: "la squadra è cambiata nel frattempo: ricarica la squadra",
  transferredPlan: "squadra ceduta a un altro membro",
  pausedBulletin: "Squadra in pausa: la riprende l'admin o chi la guida.",
} as const;

/**
 * Chi guida la squadra (spec organizzazioni §6.2, stessa regola di `can()`): chi l'ha attivata (o a cui è stata ceduta) per le
 * squadre attive e chiuse, chi l'ha creata per le bozze e per le squadre chiuse senza essere mai state attivate.
 */
export function teamGuideId(instance: { status: string; activatedBy: number | null; createdBy: number | null }): number | null {
  if (instance.status === "draft") return instance.createdBy;
  return instance.activatedBy ?? (instance.status === "closed" ? instance.createdBy : null);
}

/**
 * Organizzazione in cui si cercano skill e strumenti dei ruoli di una squadra (`validateRoles`). Una squadra senza
 * organizzazione (prima dello script -post) non trova nulla: 0 non è l'id di nessuna organizzazione.
 */
export function teamOrganization(organizationId: number | null): number {
  return organizationId ?? 0;
}

const MAX_LOCAL_SKILLS = 100;

export class InstanceError extends Error {
  constructor(
    readonly status: 403 | 404 | 409,
    message: string,
  ) {
    super(message);
    this.name = "InstanceError";
  }
}

export type LocalSkillInput = { code: string; name: string; kind: SkillKind; content: string; toolHints?: string[] };
export type LocalSkillView = { code: string; name: string; kind: SkillKind; content: string; toolHints: string[] };

export type InstanceView = {
  id: number;
  name: string;
  status: "draft" | "active" | "closed";
  template: { id: number; name: string; version: number } | null;
  ref: { appId: number; appName: string; type: string; id: string; title: string };
  roles: RoleView[];
  /** Relazioni tra i ruoli (chi può contattare chi durante un compito) */
  links: RoleLink[];
  localSkills: LocalSkillView[];
  createdAt: Date;
  updatedAt: Date;
  closedAt: Date | null;
  activatedBy: number | null;
  monthlyBudgetUsd: number | null;
  lastTurnAt: Date | null;
  nodeWorkspace: string | null;
  /** Squadra per i bug dell'App di riferimento */
  bugTeam: boolean;
  /** Destinatario di una cessione in attesa (null = nessuna) */
  transferToUserId: number | null;
  /** Pausa decisa dall'admin o da chi la guida (null = non in pausa) */
  pausedAt: Date | null;
};

export type CreateInstanceInput = {
  templateId?: number;
  name: string;
  ref: { appId: number; type: string; id: string; title?: string };
  roles?: InstanceRole[];
  /** Solo senza modello: relazioni tra i ruoli (con un modello si copiano dalla sua versione corrente) */
  links?: RoleLink[];
};

export type SaveInstanceInput = {
  name: string;
  refTitle?: string;
  roles: InstanceRole[];
  localSkills: LocalSkillInput[];
  /** Relazioni tra i ruoli: omesso = quelle attuali, potate ai ruoli rimasti */
  links?: RoleLink[];
  status?: "draft" | "active";
  /** Spazio di lavoro sul nodo (relativo alla radice del nodo): omesso = invariato, null = tolto */
  nodeWorkspace?: string | null;
  /** Squadra per i bug dell'App di riferimento: omesso = invariato */
  bugTeam?: boolean;
};

export type InstanceFilter = { status?: "draft" | "active" | "closed"; appId?: number; refType?: string; refId?: string };

async function toView(row: TeamInstanceRow): Promise<InstanceView> {
  const roles = InstanceRoleSchema.array().parse(row.roles);
  const [app] = await db.select({ name: appsTable.name }).from(appsTable).where(eq(appsTable.id, row.refAppId)).limit(1);
  const [template] =
    row.templateId === null
      ? []
      : await db.select({ name: teamTemplatesTable.name }).from(teamTemplatesTable).where(eq(teamTemplatesTable.id, row.templateId)).limit(1);
  const local = await db
    .select()
    .from(teamInstanceSkillsTable)
    .where(eq(teamInstanceSkillsTable.instanceId, row.id))
    .orderBy(teamInstanceSkillsTable.code);
  const info: LocalSkillInfo = new Map(local.map((s) => [s.code, { name: s.name, kind: s.kind }]));
  return {
    id: row.id,
    name: row.name,
    status: row.status,
    template: row.templateId !== null && template && row.templateVersion !== null ? { id: row.templateId, name: template.name, version: row.templateVersion } : null,
    ref: { appId: row.refAppId, appName: app?.name ?? "", type: row.refType, id: row.refId, title: row.refTitle },
    roles: await describeRoles(roles, info, teamOrganization(row.organizationId)),
    links: readLinks(row.links),
    localSkills: local.map((s) => ({ code: s.code, name: s.name, kind: s.kind, content: s.content, toolHints: s.toolHints })),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    closedAt: row.closedAt,
    activatedBy: row.activatedBy,
    monthlyBudgetUsd: row.monthlyBudgetUsd === null ? null : Number(row.monthlyBudgetUsd),
    lastTurnAt: row.lastTurnAt,
    nodeWorkspace: row.nodeWorkspace,
    bugTeam: row.bugTeam,
    transferToUserId: row.transferToUserId,
    pausedAt: row.pausedAt,
  };
}

async function getRow(id: number): Promise<TeamInstanceRow> {
  const [row] = await db.select().from(teamInstancesTable).where(eq(teamInstancesTable.id, id)).limit(1);
  if (!row) throw new InstanceError(404, INSTANCE_MESSAGES.notFound);
  return row;
}

/** Copia i ruoli del modello fissando ogni skill (dell'organizzazione della squadra) alla sua versione corrente. */
async function pinSkills(roles: TemplateRole[], organizationId: number | null): Promise<InstanceRole[]> {
  const codes = [...new Set(roles.flatMap((r) => r.skills))];
  const skills = codes.length > 0 ? await db.select().from(skillsTable).where(and(inArray(skillsTable.code, codes), skillOfOrganization(organizationId))) : [];
  const versionByCode = new Map(skills.map((s) => [s.code, s.currentVersion]));
  return roles.map((role) => ({
    ...role,
    skills: role.skills.map((code) => {
      const version = versionByCode.get(code);
      if (version === undefined) throw new TeamRuleError(TEAM_MESSAGES.skillNotFound(code));
      return { code, version };
    }),
    localSkills: [],
  }));
}

/** App di riferimento: deve esistere; restituisce la sua organizzazione (la squadra ne prende la copia alla creazione). */
async function assertAppExists(appId: number): Promise<number | null> {
  const [app] = await db.select({ id: appsTable.id, organizationId: appsTable.organizationId }).from(appsTable).where(eq(appsTable.id, appId)).limit(1);
  if (!app) throw new TeamRuleError(INSTANCE_MESSAGES.refAppNotFound);
  return app.organizationId;
}

/** App di riferimento per i controlli sui ruoli con codice; letta dal pool, mai dentro una transazione di scrittura. */
export async function loadRefApp(appId: number): Promise<NonNullable<ValidateRolesInput["refApp"]>> {
  const [app] = await db
    .select({ sourceType: appsTable.sourceType, sourceRepo: appsTable.sourceRepo, sourceInstallationId: appsTable.sourceInstallationId })
    .from(appsTable)
    .where(eq(appsTable.id, appId))
    .limit(1);
  return app ?? { sourceType: null, sourceRepo: null, sourceInstallationId: null };
}

export async function createInstance(
  userId: number,
  input: CreateInstanceInput,
  executor: Executor = db,
  opts: { organizationId?: number } = {},
): Promise<InstanceView> {
  // Copia dell'organizzazione dell'App di riferimento, scritta alla creazione (spec organizzazioni §4.2). Con
  // `opts.organizationId` (richiesta di un utente) un'App di un'altra organizzazione vale come inesistente.
  const organizationId = await assertAppExists(input.ref.appId);
  if (opts.organizationId !== undefined && organizationId !== opts.organizationId) throw new TeamRuleError(INSTANCE_MESSAGES.refAppNotFound);

  let roles: InstanceRole[];
  // Ruoli del modello: le skill deprecate o gli strumenti non più usabili restano validi dove il modello già li ha
  let previous: TemplateRole[] | null = null;
  let templateVersion: number | null = null;
  let links: RoleLink[] = input.links ?? [];
  if (input.templateId !== undefined) {
    const [template] = await db.select().from(teamTemplatesTable).where(eq(teamTemplatesTable.id, input.templateId)).limit(1);
    // Modello di un'altra organizzazione: inesistente
    if (!template || template.organizationId !== organizationId) throw new TemplateError(404, TEMPLATE_MESSAGES.notFound);
    if (template.archived) throw new TemplateError(409, TEMPLATE_MESSAGES.archived);
    previous = await getTemplateVersion(template.id, template.version);
    roles = await pinSkills(previous, organizationId);
    templateVersion = template.version;
    links = await getTemplateLinks(template.id, template.version);
  } else {
    if (!input.roles) throw new TeamRuleError(INSTANCE_MESSAGES.rolesRequired);
    roles = input.roles;
  }
  await validateRoles({
    roles,
    mode: "instance",
    userId,
    previous,
    localSkillCodes: new Map(),
    refApp: await loadRefApp(input.ref.appId),
    organizationId: teamOrganization(organizationId),
  });
  checkLinks(roles, links);

  const [row] = await executor
    .insert(teamInstancesTable)
    .values({
      name: input.name,
      templateId: input.templateId ?? null,
      templateVersion,
      refAppId: input.ref.appId,
      refType: input.ref.type,
      refId: input.ref.id,
      refTitle: input.ref.title ?? `${input.ref.type} · ${input.ref.id}`,
      roles,
      links,
      createdBy: userId,
      organizationId,
    })
    .returning();
  return toView(row!);
}

function checkLocalSkills(skills: LocalSkillInput[]): Map<string, SkillKind> {
  if (skills.length > MAX_LOCAL_SKILLS) throw new TeamRuleError(INSTANCE_MESSAGES.tooManyLocalSkills);
  const kinds = new Map<string, SkillKind>();
  for (const skill of skills) {
    if (!SKILL_CODE.test(skill.code)) throw new TeamRuleError(INSTANCE_MESSAGES.invalidLocalCode(skill.code));
    if (kinds.has(skill.code)) throw new TeamRuleError(INSTANCE_MESSAGES.duplicateLocalSkill(skill.code));
    const error = validateSkillContent(skill.kind, skill.content);
    if (error) throw new TeamRuleError(error);
    if (skill.kind === "node" && (skill.toolHints ?? []).length > 0) throw new TeamRuleError(SKILL_MESSAGES.hintsOnlyCasello);
    kinds.set(skill.code, skill.kind);
  }
  return kinds;
}

/**
 * Il salvataggio non cambia lo stato: si attiva solo con `activateInstance` (chi attiva riceve le voci in coda e il
 * capo il primo turno) e una squadra attiva non torna in bozza. `status` uguale a quello attuale è ammesso.
 */
function checkStatusChange(current: "draft" | "active" | "closed", requested: "draft" | "active" | undefined): void {
  if (requested === undefined || requested === current) return;
  if (requested === "active") throw new TeamRuleError(INSTANCE_MESSAGES.useActivate);
  throw new InstanceError(409, INSTANCE_MESSAGES.noBackToDraft);
}

/** Controllo aggiuntivo nella transazione di `saveInstance`, con la riga della squadra già bloccata: se lancia non si salva nulla. */
export type SaveInstanceGuard = (tx: Executor, locked: TeamInstanceRow) => Promise<void>;

/**
 * Tutto o niente: valida (fuori dalla transazione) e poi sostituisce ruoli e skill specializzate. Le skill
 * del catalogo già presenti nei ruoli precedenti restano ammesse anche se nel frattempo deprecate.
 */
export async function saveInstance(
  userId: number,
  id: number,
  input: SaveInstanceInput,
  executor: Executor = db,
  guard?: SaveInstanceGuard,
): Promise<InstanceView> {
  const current = await getRow(id);
  if (current.status === "closed") throw new InstanceError(409, INSTANCE_MESSAGES.closed);
  checkStatusChange(current.status, input.status);
  const localSkillCodes = checkLocalSkills(input.localSkills);
  if (input.nodeWorkspace !== undefined) {
    const invalid = validateNodeWorkspace(input.nodeWorkspace);
    if (invalid) throw new TeamRuleError(invalid);
  }
  const previous = InstanceRoleSchema.array().parse(current.roles);
  await validateRoles({
    roles: input.roles,
    mode: "instance",
    userId,
    previous,
    localSkillCodes,
    refApp: await loadRefApp(current.refAppId),
    organizationId: teamOrganization(current.organizationId),
    // Stessa squadra: i modelli già nei ruoli salvati restano (dopo una cessione sono della guida precedente)
    keepSavedModels: true,
  });
  const links = input.links ?? pruneLinks(input.roles, readLinks(current.links));
  checkLinks(input.roles, links);

  try {
    await saveLocked(id, { ...input, links }, executor, guard);
  } catch (err) {
    // Due designazioni concorrenti sfuggite al lock dell'App: l'indice unico decide, il messaggio dice chi ha vinto
    if (!isUniqueViolation(err, BUG_TEAM_INDEX)) throw err;
    throw new InstanceError(409, BUG_MESSAGES.bugTeamTaken(await otherBugTeamName(db, current.refAppId, id)));
  }
  return getInstance(id);
}

const BUG_TEAM_INDEX = "team_instances_bug_team_uidx";

async function otherBugTeamName(tx: Executor, appId: number, id: number): Promise<string> {
  const [other] = await tx
    .select({ name: teamInstancesTable.name })
    .from(teamInstancesTable)
    .where(and(eq(teamInstancesTable.refAppId, appId), eq(teamInstancesTable.bugTeam, true), ne(teamInstancesTable.status, "closed"), ne(teamInstancesTable.id, id)))
    .limit(1);
  return other?.name ?? "";
}

async function saveLocked(id: number, input: SaveInstanceInput, executor: Executor, guard?: SaveInstanceGuard): Promise<void> {
  await executor.transaction(async (tx) => {
    const [locked] = await tx.select().from(teamInstancesTable).where(eq(teamInstancesTable.id, id)).limit(1).for("update");
    if (!locked) throw new InstanceError(404, INSTANCE_MESSAGES.notFound);
    if (locked.status === "closed") throw new InstanceError(409, INSTANCE_MESSAGES.closed);
    checkStatusChange(locked.status, input.status);
    if (guard) await guard(tx, locked);
    if (input.bugTeam === true && !locked.bugTeam) {
      // Lock della riga dell'App: due designazioni per la stessa App si serializzano
      await tx.select({ id: appsTable.id }).from(appsTable).where(eq(appsTable.id, locked.refAppId)).for("update");
      const other = await otherBugTeamName(tx, locked.refAppId, id);
      if (other) throw new InstanceError(409, BUG_MESSAGES.bugTeamTaken(other));
    }
    await tx.delete(teamInstanceSkillsTable).where(eq(teamInstanceSkillsTable.instanceId, id));
    if (input.localSkills.length > 0) {
      await tx.insert(teamInstanceSkillsTable).values(
        input.localSkills.map((s) => ({
          instanceId: id,
          code: s.code,
          name: s.name,
          kind: s.kind,
          content: s.content,
          toolHints: s.toolHints ?? [],
        })),
      );
    }
    await tx
      .update(teamInstancesTable)
      .set({
        name: input.name,
        refTitle: input.refTitle ?? locked.refTitle,
        roles: input.roles,
        ...(input.links !== undefined ? { links: input.links } : {}),
        nodeWorkspace: input.nodeWorkspace === undefined ? locked.nodeWorkspace : input.nodeWorkspace,
        bugTeam: input.bugTeam === undefined ? locked.bugTeam : input.bugTeam,
        updatedAt: new Date(),
      })
      .where(eq(teamInstancesTable.id, id));
  });
}

export const CLOSE_MESSAGES = {
  teamClosed: "squadra chiusa",
  taskCancelled: "annullato: squadra chiusa",
} as const;

/**
 * Chiude la squadra: non si riapre e non si salva più. Nella stessa transazione i compiti `queued` e `waiting_node`
 * (in attesa di un nodo) diventano `cancelled`, come quelli `running` presi da un nodo (lease tolta: il nodo smette di
 * lavorarci), le voci `plan`/`plan_change` ancora in coda `rejected` («squadra chiusa») e i turni in coda `failed`.
 * Nessun turno per i compiti annullati. Compiti cloud e turni `running` finiscono da soli, ma non fanno partire altri
 * turni (la squadra non è più attiva).
 */
export async function closeInstance(id: number): Promise<InstanceView> {
  await getRow(id);
  const cancelled = await db.transaction(async (tx) => {
    const now = new Date();
    const updated = await tx
      .update(teamInstancesTable)
      .set({ status: "closed", closedAt: now, updatedAt: now })
      .where(and(eq(teamInstancesTable.id, id), inArray(teamInstancesTable.status, ["draft", "active"])))
      .returning({ id: teamInstancesTable.id });
    if (updated.length === 0) throw new InstanceError(409, INSTANCE_MESSAGES.closed);
    const tasks = await tx
      .update(teamTasksTable)
      .set({ status: "cancelled", outcome: CLOSE_MESSAGES.taskCancelled, finishedAt: now })
      .where(and(eq(teamTasksTable.instanceId, id), inArray(teamTasksTable.status, ["queued", "waiting_node"])))
      .returning({ planTaskId: teamTasksTable.planTaskId });
    // Compiti presi da un nodo: annullati e senza lease (ping e report del nodo → 409, che interrompe il lavoro)
    const leased = await tx
      .update(teamTasksTable)
      .set({ status: "cancelled", outcome: CLOSE_MESSAGES.taskCancelled, finishedAt: now, leaseToken: null, leaseExpiresAt: null })
      .where(and(eq(teamTasksTable.instanceId, id), eq(teamTasksTable.status, "running"), isNotNull(teamTasksTable.leaseToken)))
      .returning({ planTaskId: teamTasksTable.planTaskId });
    await tx
      .update(pendingActionsTable)
      .set({ status: "rejected", decisionNote: CLOSE_MESSAGES.teamClosed, decidedAt: now, finishedAt: now })
      .where(
        and(
          eq(pendingActionsTable.teamInstanceId, id),
          inArray(pendingActionsTable.kind, ["plan", "plan_change", "merge"]),
          eq(pendingActionsTable.status, "pending"),
        ),
      );
    await tx
      .update(teamTurnsTable)
      .set({ status: "failed", error: CLOSE_MESSAGES.teamClosed, finishedAt: now })
      .where(and(eq(teamTurnsTable.instanceId, id), eq(teamTurnsTable.status, "queued")));
    return [...tasks, ...leased].map((t) => t.planTaskId);
  });
  // Dopo il commit (la transazione non tocca la riga del PLAN): i compiti annullati non restano «in corso» nel PLAN
  if (cancelled.length > 0) {
    await patchPlan(id, { tasks: cancelled.map((taskId) => ({ id: taskId, status: "failed" as const, outcome: CLOSE_MESSAGES.taskCancelled })) });
  }
  // Squadra chiusa: i collaudi aperti dei suoi lavori non servono più (import dinamico: il collaudo importa le squadre)
  await (await import("../collaudo/service")).cancelReleaseTestsQuietly(id);
  return getInstance(id);
}

export const BUDGET_RESUME_REQUEST = "Il tetto di spesa della squadra è stato aggiornato: riprendi il lavoro";

/**
 * Tetto mensile della squadra in USD (null = nessuno). Squadra chiusa → 409. Se la squadra è attiva e il nuovo tetto
 * lascia margine (nessun tetto o sopra la spesa del mese), il capo riceve un turno `request` per riprendere il lavoro.
 */
export async function setInstanceBudget(id: number, monthlyBudgetUsd: number | null): Promise<InstanceView> {
  // La squadra di un ciclo di evoluzione usa il tetto del ciclo (spec §15.8)
  if (await cycleForTeam(id)) throw new InstanceError(409, EVOLUTION_MESSAGES.teamBudgetFromCycle);
  const updated = await db
    .update(teamInstancesTable)
    .set({ monthlyBudgetUsd: monthlyBudgetUsd === null ? null : String(monthlyBudgetUsd), updatedAt: new Date() })
    .where(and(eq(teamInstancesTable.id, id), inArray(teamInstancesTable.status, ["draft", "active"])))
    .returning({ id: teamInstancesTable.id, status: teamInstancesTable.status });
  if (updated.length === 0) {
    await getRow(id);
    throw new InstanceError(409, INSTANCE_MESSAGES.closed);
  }
  if (updated[0]!.status === "active") {
    const room = monthlyBudgetUsd === null || !isExhausted((await teamSpend(id)).spentUsd, monthlyBudgetUsd);
    if (room) await enqueueTurnReason(id, { type: "request", text: BUDGET_RESUME_REQUEST, source: "system" });
  }
  return getInstance(id);
}

export async function getInstance(id: number): Promise<InstanceView> {
  return toView(await getRow(id));
}

/** Squadre col filtro dato; `scope` = condizione per organizzazione dell'attore (`orgScope(req, "team")`). */
export async function listInstances(filter: InstanceFilter = {}, scope?: SQL): Promise<InstanceView[]> {
  const conditions: SQL[] = scope ? [scope] : [];
  if (filter.status) conditions.push(eq(teamInstancesTable.status, filter.status));
  if (filter.appId !== undefined) conditions.push(eq(teamInstancesTable.refAppId, filter.appId));
  if (filter.refType !== undefined) conditions.push(eq(teamInstancesTable.refType, filter.refType));
  if (filter.refId !== undefined) conditions.push(eq(teamInstancesTable.refId, filter.refId));
  const rows = await db
    .select()
    .from(teamInstancesTable)
    .where(conditions.length > 0 ? and(...conditions) : undefined)
    .orderBy(desc(teamInstancesTable.updatedAt), desc(teamInstancesTable.id));
  return Promise.all(rows.map(toView));
}

// ─── Cessione e pausa (spec organizzazioni §6.2) ─────────────────────────────

/**
 * Cede una squadra attiva a un altro membro della sua organizzazione: la cessione resta in attesa finché il destinatario
 * non la accetta (`acceptTransfer`); una nuova cessione sostituisce la precedente. Squadra non attiva → 409; destinatario che
 * non è membro dell'organizzazione della squadra → 404 come un utente inesistente; chi la guida già → 409.
 */
export async function transferInstance(id: number, toUserId: number, opts: { expectedGuide?: number | null } = {}): Promise<InstanceView> {
  const row = await getRow(id);
  if (row.status !== "active") throw new InstanceError(409, ORG_MESSAGES.transferActiveOnly);
  if (row.activatedBy === toUserId) throw new InstanceError(409, ORG_MESSAGES.transferSelf);
  if (opts.expectedGuide !== undefined && row.activatedBy !== opts.expectedGuide) throw new InstanceError(409, INSTANCE_MESSAGES.transferGone);
  if (row.organizationId === null || !Number.isSafeInteger(toUserId) || toUserId < 1 || (await membership(toUserId, row.organizationId)) === null) {
    throw new InstanceError(404, ORG_MESSAGES.memberNotFound);
  }
  // Con `expectedGuide` (chi guidava quando si è controllato il permesso) la cessione vale solo se la guida non è cambiata nel
  // frattempo: una cessione partita prima di un'accettazione e scritta dopo non tocca la squadra della nuova guida
  const expected = opts.expectedGuide === undefined ? row.activatedBy : opts.expectedGuide;
  const updated = await db
    .update(teamInstancesTable)
    .set({ transferToUserId: toUserId, updatedAt: new Date() })
    .where(
      and(
        eq(teamInstancesTable.id, id),
        eq(teamInstancesTable.status, "active"),
        expected === null ? isNull(teamInstancesTable.activatedBy) : eq(teamInstancesTable.activatedBy, expected),
      ),
    )
    .returning({ id: teamInstancesTable.id });
  if (updated.length === 0) throw new InstanceError(409, INSTANCE_MESSAGES.transferGone);
  return getInstance(id);
}

/**
 * Il destinatario accetta la cessione: da ora guida la squadra (`activated_by`) e riceve le voci in coda. Tutto in una
 * transazione (ordine dei lock: squadra, PLAN, voci in coda):
 * - le proposte di piano e i merge ancora in coda di chi guidava si ritirano: `rejected` con la nota «squadra ceduta…» e
 *   senza `decided_by`, perché non sono un rifiuto dell'utente (il capo può riproporre lo stesso contenuto); se il PLAN era
 *   ancora quello proposto torna alla versione approvata (o alla bozza), come per un rifiuto;
 * - le voci «Porta in produzione» aperte della squadra passano alla nuova guida, con il numero successivo della sua coda (le
 *   decide lei, con «Riaccendi» e «Rimanda alla squadra»); le voci `action` restano a chi le ha generate;
 * - il capo riceve un turno che glielo dice.
 * Cessione nel frattempo ritirata o sostituita → 409.
 */
export async function acceptTransfer(id: number, userId: number): Promise<InstanceView> {
  // Ultime esecuzioni dei compiti lette dal pool prima della transazione (servono solo a rimettere il PLAN approvato)
  const { lastExecutions, restoreApprovedPlan, getPlanForUpdate } = await import("./plan");
  const executions = await lastExecutions(id);
  const accepted = await db.transaction(async (tx) => {
    const now = new Date();
    const [row] = await tx
      .update(teamInstancesTable)
      .set({ activatedBy: userId, transferToUserId: null, updatedAt: now })
      .where(and(eq(teamInstancesTable.id, id), eq(teamInstancesTable.status, "active"), eq(teamInstancesTable.transferToUserId, userId)))
      .returning({ id: teamInstancesTable.id });
    if (!row) return false;
    const plan = await getPlanForUpdate(id, tx);
    const withdrawn = await tx
      .update(pendingActionsTable)
      .set({ status: "rejected", decidedBy: null, decisionNote: INSTANCE_MESSAGES.transferredPlan, decidedAt: now, finishedAt: now })
      .where(
        and(
          eq(pendingActionsTable.teamInstanceId, id),
          inArray(pendingActionsTable.kind, ["plan", "plan_change", "merge"]),
          eq(pendingActionsTable.status, "pending"),
        ),
      )
      .returning({ kind: pendingActionsTable.kind, planVersion: pendingActionsTable.planVersion });
    const proposalWithdrawn = withdrawn.some((w) => w.kind !== "merge" && w.planVersion === plan.version);
    if (proposalWithdrawn && plan.status === "proposed") await restoreApprovedPlan(id, plan, executions, tx);
    await moveReleaseItems(tx, id, userId);
    await enqueueTurnReason(
      id,
      { type: "request", text: "La squadra ha una nuova guida: le proposte di piano in attesa sono state ritirate, riproponile se servono.", source: "system" },
      tx,
    );
    return true;
  });
  if (!accepted) throw new InstanceError(409, INSTANCE_MESSAGES.transferGone);
  notifyTurnQueued(id);
  return getInstance(id);
}

/** Tentativi di numerazione di una voce passata alla nuova guida (due numerazioni concorrenti violano l'unico e si riprova). */
const MOVE_NUMBER_ATTEMPTS = 5;

/**
 * Le voci `release` aperte della squadra passano a `userId` con il numero successivo della sua coda; ogni tentativo è un
 * savepoint, così una violazione dell'unico (user_id, number) non annulla la transazione del chiamante.
 */
async function moveReleaseItems(tx: Executor, instanceId: number, userId: number): Promise<void> {
  const items = await tx
    .select({ id: pendingActionsTable.id })
    .from(pendingActionsTable)
    .where(and(eq(pendingActionsTable.teamInstanceId, instanceId), eq(pendingActionsTable.kind, "release"), eq(pendingActionsTable.status, "pending")));
  for (const item of items) await moveReleaseItem(tx, item.id, userId);
}

/**
 * Passa una voce `release` a `userId` (numero successivo della sua coda) solo se è ancora `pending`: una voce che la vecchia
 * guida ha deciso tra la lettura e l'aggiornamento resta sua. Restituisce se la voce è passata. Esportata per i test.
 */
export async function moveReleaseItem(tx: Executor, itemId: number, userId: number): Promise<boolean> {
  for (let attempt = 1; ; attempt++) {
    try {
      const moved = await tx.transaction((sp) =>
        sp
          .update(pendingActionsTable)
          .set({
            userId,
            number: sql`(select coalesce(max(p.number), 0) + 1 from pending_actions p where p.user_id = ${userId})`,
          })
          .where(and(eq(pendingActionsTable.id, itemId), eq(pendingActionsTable.status, "pending")))
          .returning({ id: pendingActionsTable.id }),
      );
      return moved.length > 0;
    } catch (err) {
      if (attempt < MOVE_NUMBER_ATTEMPTS && isUniqueViolation(err)) continue;
      throw err;
    }
  }
}

/**
 * Pausa decisa dall'admin (o da chi la guida) senza chiudere la squadra, come «Ferma» del ciclo di evoluzione: nella stessa
 * transazione i compiti in coda e in attesa del nodo diventano `cancelled` con l'esito d'ambiente «squadra in pausa» (non conta
 * nei freni del capo); i turni del capo restano in coda e partono alla ripresa; compiti e turni in corso finiscono da soli.
 * Finché è in pausa niente turni, compiti, consultazioni né merge automatici (`teamPaused`). Squadra non attiva o già in pausa → 409.
 */
export async function pauseInstance(id: number, userId: number): Promise<InstanceView> {
  const row = await getRow(id);
  if (row.status !== "active") throw new InstanceError(409, ORG_MESSAGES.pauseActiveOnly);
  const cancelled = await db.transaction(async (tx) => {
    const now = new Date();
    const [paused] = await tx
      .update(teamInstancesTable)
      .set({ pausedAt: now, pausedBy: userId, updatedAt: now })
      .where(and(eq(teamInstancesTable.id, id), eq(teamInstancesTable.status, "active"), isNull(teamInstancesTable.pausedAt)))
      .returning({ id: teamInstancesTable.id });
    if (!paused) return null;
    const tasks = await tx
      .update(teamTasksTable)
      .set({ status: "cancelled", outcome: ORG_MESSAGES.teamPaused, finishedAt: now })
      .where(and(eq(teamTasksTable.instanceId, id), inArray(teamTasksTable.status, ["queued", "waiting_node"])))
      .returning({ planTaskId: teamTasksTable.planTaskId });
    await emitEvent({ instanceId: id, type: "bloccato", bulletin: INSTANCE_MESSAGES.pausedBulletin }, tx);
    return tasks.map((t) => t.planTaskId);
  });
  if (cancelled === null) {
    const now = await getRow(id);
    throw new InstanceError(409, now.status !== "active" ? ORG_MESSAGES.pauseActiveOnly : ORG_MESSAGES.alreadyPaused);
  }
  // Dopo il commit, come nella chiusura: i compiti annullati non restano «in corso» nel PLAN
  if (cancelled.length > 0) {
    await patchPlan(id, { tasks: cancelled.map((taskId) => ({ id: taskId, status: "failed" as const, outcome: ORG_MESSAGES.teamPaused })) });
  }
  // Come «Ferma» del ciclo: i collaudi aperti dei lavori della squadra si chiudono (import dinamico: il collaudo importa le squadre);
  // finché è in pausa lo scheduler non ne avvia altri e il controllo periodico chiude quelli che arrivano
  await (await import("../collaudo/service")).cancelReleaseTestsQuietly(id);
  return getInstance(id);
}

/**
 * La pausa chiude i collaudi aperti: alla ripresa, per ogni lavoro in attesa di «Porta in produzione» con la voce ancora da
 * decidere, si richiede di nuovo il collaudo (come fa `ensureReleaseItem`). Un errore si registra e non ferma la ripresa.
 */
async function requestTestsForPendingReleases(instanceId: number): Promise<void> {
  try {
    const works = await db
      .select({ id: teamWorksTable.id })
      .from(teamWorksTable)
      .innerJoin(pendingActionsTable, eq(pendingActionsTable.id, teamWorksTable.pendingActionId))
      .where(
        and(
          eq(teamWorksTable.instanceId, instanceId),
          eq(teamWorksTable.status, "awaiting_release"),
          eq(pendingActionsTable.kind, "release"),
          eq(pendingActionsTable.status, "pending"),
        ),
      );
    if (works.length === 0) return;
    // Import dinamico: il collaudo importa le squadre
    const { requestReleaseTest } = await import("../collaudo/service");
    for (const work of works) await requestReleaseTest(work.id);
  } catch (err) {
    logger.error({ instanceId, errName: err instanceof Error ? err.name : "Error" }, "Collaudo non richiesto alla ripresa della squadra");
  }
}

/** Riprende una squadra in pausa: il capo riceve «riprendi il lavoro» (con i motivi accumulati) e ripartono i compiti in coda. */
export async function resumeInstance(id: number): Promise<InstanceView> {
  const resumed = await db.transaction(async (tx) => {
    const [row] = await tx
      .update(teamInstancesTable)
      .set({ pausedAt: null, pausedBy: null, updatedAt: new Date() })
      .where(and(eq(teamInstancesTable.id, id), eq(teamInstancesTable.status, "active"), isNotNull(teamInstancesTable.pausedAt)))
      .returning({ id: teamInstancesTable.id });
    if (!row) return false;
    await enqueueTurnReason(id, { type: "request", text: ORG_MESSAGES.teamResumed, source: "system" }, tx);
    return true;
  });
  if (!resumed) {
    const now = await getRow(id);
    throw new InstanceError(409, now.status !== "active" ? ORG_MESSAGES.pauseActiveOnly : ORG_MESSAGES.notPaused);
  }
  notifyTurnQueued(id);
  await requestTestsForPendingReleases(id);
  // Import dinamico: il motore dei compiti importa le squadre
  const { pumpTasks } = await import("./task-runner");
  void pumpTasks(id).catch((err: unknown) =>
    logger.error({ instanceId: id, errName: err instanceof Error ? err.name : "unknown" }, "Ripresa dei compiti della squadra non riuscita"),
  );
  return getInstance(id);
}
