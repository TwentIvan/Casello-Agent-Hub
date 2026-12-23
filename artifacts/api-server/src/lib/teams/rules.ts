import { and, eq, inArray } from "drizzle-orm";
import { db, appToolsTable, appsTable, skillsTable, skillVersionsTable } from "@workspace/db";
import { effectiveLevel } from "../tools/levels";
import { ModelChoiceError, MODEL_UNAVAILABLE, NODE_MODEL_NOT_ALLOWED, NODE_MODEL_REQUIRED, checkKeptModel, chooseCloudModel, chooseNodeModel, chooseOwnModel } from "../ai/choice";
import {
  InstanceRoleSchema,
  MAX_ROLES,
  MAX_SKILLS_PER_ROLE,
  TemplateRoleSchema,
  type InstanceRole,
  type TemplateRole,
} from "./manifest";
import type { SkillKind } from "./skills";

// Regole applicate a ogni salvataggio di un modello o di un'istanza di squadra (spec §3). Si lancia
// `TeamRuleError` (400) alla prima violazione; le letture dal DB sono a lotti, non per elemento.

export const TEAM_MESSAGES = {
  oneLead: "una squadra ha esattamente un capo",
  modelUnavailable: MODEL_UNAVAILABLE,
  nodeModelNotAllowed: NODE_MODEL_NOT_ALLOWED,
  teamClosed: "squadra chiusa",
  duplicateName: "ruoli con lo stesso nome",
  duplicateKey: "ruoli con la stessa chiave",
  tooManyRoles: "troppi ruoli",
  invalidRoles: "ruoli non validi",
  repeatedTools: (role: string) => `strumenti ripetuti nel ruolo ${role}`,
  repeatedSkills: (role: string) => `skill ripetute nel ruolo ${role}`,
  tooManySkills: (role: string) => `troppe skill nel ruolo ${role}`,
  skillNotFound: (code: string) => `skill ${code} inesistente`,
  skillDeprecated: (code: string) => `skill ${code} deprecata`,
  skillVersionNotFound: (version: number, code: string) => `versione ${version} della skill ${code} inesistente`,
  localSkillNotFound: (code: string) => `skill specializzata ${code} inesistente`,
  skillNodeOnly: (code: string) => `la skill ${code} gira solo sul nodo locale`,
  toolNotUsable: (name: string) => `lo strumento ${name} non può essere usato da una squadra`,
  nodeRoleHasModel: NODE_MODEL_REQUIRED,
  leadOnNode: "il capo gira in Botcave: per farlo lavorare sul Mac scegli per lui un modello Claude Code (nodo)",
  codeUnavailable: "l'app di riferimento non ha il codice collegato tramite l'App GitHub",
  nodeCodeRead: "un ruolo node non usa la lettura del codice: scegli Nessuno o Scrittura",
  nodeCodeMerge: "un ruolo sul nodo non può unire le PR: usa un ruolo cloud o il capo",
} as const;

export class TeamRuleError extends Error {
  readonly status = 400 as const;
  constructor(message: string) {
    super(message);
    this.name = "TeamRuleError";
  }
}

type Role = TemplateRole | InstanceRole;

export interface ValidateRolesInput {
  roles: Role[];
  mode: "template" | "instance";
  userId: number;
  /** Ruoli della versione precedente (per `key`): ammettono skill deprecate e strumenti non più usabili già presenti. */
  previous: Role[] | null;
  /** Solo istanze: skill specializzate dell'istanza, per codice, con il loro tipo. */
  localSkillCodes?: Map<string, SkillKind>;
  /**
   * Organizzazione del modello o della squadra: skill (codice unico per organizzazione) e strumenti si cercano solo lì, così
   * uno strumento o una skill di un'altra organizzazione vale come inesistente. Senza, la ricerca è su tutto il catalogo.
   */
  organizationId?: number;
  /**
   * Solo salvataggi della stessa squadra (`saveInstance`, aggiornamenti proposti applicati alla squadra): un modello AI già nello
   * stesso ruolo della versione salvata (`previous`) resta ammesso anche se non è degli account di chi salva (dopo una cessione è
   * della guida precedente); esistenza e disponibilità si controllano comunque. Mai copiando da un modello di squadra né creando
   * una squadra: lì `previous` sono i ruoli del modello e ogni modello deve essere di chi crea.
   */
  keepSavedModels?: boolean;
  /** Solo istanze: App di riferimento, letta dal chiamante fuori dalle transazioni. Serve a controllare i ruoli con `code`. */
  refApp?: { sourceType: string | null; sourceRepo: string | null; sourceInstallationId: number | null };
}

const skillCodesOf = (role: Role): string[] =>
  role.skills.map((s) => (typeof s === "string" ? s : s.code));

const localCodesOf = (role: Role): string[] => ("localSkills" in role ? role.localSkills : []);

function fail(message: string): never {
  throw new TeamRuleError(message);
}

export async function validateRoles(input: ValidateRolesInput): Promise<void> {
  const { roles, mode, userId, previous, localSkillCodes, refApp, organizationId, keepSavedModels } = input;

  // Forma del manifesto: è la stessa che si rilegge a ogni lettura, quindi un ruolo che non la rispetta
  // (es. strumenti o skill ripetuti) non deve mai essere salvato
  const shape = (mode === "template" ? TemplateRoleSchema : InstanceRoleSchema).array().safeParse(roles);
  if (!shape.success) {
    const issue = shape.error.issues[0];
    const role = issue && typeof issue.path[0] === "number" ? roles[issue.path[0]] : undefined;
    const field = issue?.path[1];
    if (role && issue?.message === "strumenti ripetuti") fail(TEAM_MESSAGES.repeatedTools(role.name));
    if (role && issue?.message === "skill ripetute" && (field === "skills" || field === "localSkills")) {
      fail(TEAM_MESSAGES.repeatedSkills(role.name));
    }
    fail(TEAM_MESSAGES.invalidRoles);
  }

  // Struttura: capo, numero di ruoli, chiavi e nomi unici, numero di skill
  if (roles.filter((r) => r.isLead).length !== 1) fail(TEAM_MESSAGES.oneLead);
  // I turni del capo girano solo nell'API: un capo sul nodo non lavorerebbe mai
  if (roles.some((r) => r.isLead && r.runsOn === "node")) fail(TEAM_MESSAGES.leadOnNode);
  if (roles.length < 1 || roles.length > MAX_ROLES) fail(TEAM_MESSAGES.tooManyRoles);
  if (new Set(roles.map((r) => r.key)).size !== roles.length) fail(TEAM_MESSAGES.duplicateKey);
  if (new Set(roles.map((r) => r.name)).size !== roles.length) fail(TEAM_MESSAGES.duplicateName);
  for (const role of roles) {
    if (skillCodesOf(role).length + localCodesOf(role).length > MAX_SKILLS_PER_ROLE) {
      fail(TEAM_MESSAGES.tooManySkills(role.name));
    }
  }

  // Codice: i ruoli node non leggono; sull'istanza serve un'App con il codice su GitHub tramite installazione
  for (const role of roles) {
    if (role.runsOn === "node" && role.code === "read") fail(TEAM_MESSAGES.nodeCodeRead);
    if (role.runsOn === "node" && role.code === "merge") fail(TEAM_MESSAGES.nodeCodeMerge);
  }
  if (mode === "instance" && roles.some((r) => r.code !== "none")) {
    const ok = refApp && refApp.sourceType === "github" && !!refApp.sourceRepo && refApp.sourceInstallationId != null;
    if (!ok) fail(TEAM_MESSAGES.codeUnavailable);
  }

  // Luogo e modello
  const checkedModels = new Set<string>();
  const previousRoles = new Map((keepSavedModels ? (previous ?? []) : []).map((r) => [r.key, r]));
  for (const role of roles) {
    // Ruolo sul Mac: il modello è facoltativo (senza, Claude Code usa il suo predefinito) e deve essere di un account
    // Claude Code (nodo): il nodo lo passa a `claude --model`.
    if (role.runsOn === "node" && role.aiModelId === null) continue;
    if (role.aiModelId === null) fail(TEAM_MESSAGES.modelUnavailable);
    // I compiti `cloud` girano nell'API: un modello Claude Code (nodo) non ha esecutore lì. Il capo invece sì: i suoi
    // turni si delegano al nodo dell'account (vedi turn-runner.ts), con gli strumenti del capo su /mcp/turn.
    const kind = role.runsOn === "node" ? "node" : role.isLead ? "lead" : "cloud";
    // Modello già nello stesso ruolo della versione salvata della squadra (stessa key, stesso luogo e stesso capo): si salta solo
    // il controllo di proprietà, come per strumenti e skill. Serve a chi riceve una squadra ceduta o all'admin che modifica la
    // bozza di un membro; un modello nuovo o cambiato deve essere di chi salva.
    const kept = previousRoles.get(role.key);
    const keep = kept !== undefined && kept.aiModelId === role.aiModelId && kept.runsOn === role.runsOn && kept.isLead === role.isLead;
    const checkKey = `${role.aiModelId}:${kind}:${keep ? "kept" : "own"}`;
    if (checkedModels.has(checkKey)) continue;
    try {
      if (keep) await checkKeptModel(role.aiModelId, kind === "lead" ? "any" : kind);
      else await (kind === "node" ? chooseNodeModel : kind === "lead" ? chooseOwnModel : chooseCloudModel)(role.aiModelId, userId);
    } catch (err) {
      if (err instanceof ModelChoiceError) {
        if (err.message === NODE_MODEL_NOT_ALLOWED) fail(TEAM_MESSAGES.nodeModelNotAllowed);
        if (err.message === NODE_MODEL_REQUIRED) fail(TEAM_MESSAGES.nodeRoleHasModel);
        fail(TEAM_MESSAGES.modelUnavailable);
      }
      throw err;
    }
    checkedModels.add(checkKey);
  }

  // Skill del catalogo: una sola lettura per tutti i codici
  const codes = [...new Set(roles.flatMap(skillCodesOf))];
  const skills =
    codes.length > 0
      ? await db
          .select()
          .from(skillsTable)
          .where(and(inArray(skillsTable.code, codes), organizationId !== undefined ? eq(skillsTable.organizationId, organizationId) : undefined))
      : [];
  const skillByCode = new Map(skills.map((s) => [s.code, s]));

  for (const role of roles) {
    if (role.runsOn === "node") continue;
    for (const code of skillCodesOf(role)) {
      if (skillByCode.get(code)?.kind === "node") fail(TEAM_MESSAGES.skillNodeOnly(code));
    }
  }
  const previousByKey = new Map((previous ?? []).map((r) => [r.key, r]));
  for (const role of roles) {
    const before = previousByKey.get(role.key);
    const beforeCodes = new Set(before ? skillCodesOf(before) : []);
    for (const code of skillCodesOf(role)) {
      const skill = skillByCode.get(code);
      if (!skill) fail(TEAM_MESSAGES.skillNotFound(code));
      if (skill.deprecated && !beforeCodes.has(code)) fail(TEAM_MESSAGES.skillDeprecated(code));
    }
  }

  // Istanze: versioni fissate esistenti e skill specializzate
  if (mode === "instance") {
    const ids = [...new Set(skills.map((s) => s.id))];
    const versions =
      ids.length > 0 ? await db.select().from(skillVersionsTable).where(inArray(skillVersionsTable.skillId, ids)) : [];
    const existing = new Set(versions.map((v) => `${v.skillId}:${v.version}`));
    for (const role of roles) {
      for (const item of role.skills) {
        if (typeof item === "string") continue;
        const skill = skillByCode.get(item.code)!;
        if (!existing.has(`${skill.id}:${item.version}`)) {
          fail(TEAM_MESSAGES.skillVersionNotFound(item.version, item.code));
        }
      }
    }
    for (const role of roles) {
      for (const code of localCodesOf(role)) {
        const kind = localSkillCodes?.get(code);
        if (kind === undefined) fail(TEAM_MESSAGES.localSkillNotFound(code));
        if (kind === "node" && role.runsOn === "cloud") fail(TEAM_MESSAGES.skillNodeOnly(code));
      }
    }
  }

  // Strumenti: una sola lettura per tutti gli id
  const toolIds = [...new Set(roles.flatMap((r) => r.tools))];
  const tools =
    toolIds.length > 0
      ? await db
          .select({ tool: appToolsTable })
          .from(appToolsTable)
          .innerJoin(appsTable, eq(appsTable.id, appToolsTable.appId))
          .where(and(inArray(appToolsTable.id, toolIds), organizationId !== undefined ? eq(appsTable.organizationId, organizationId) : undefined))
          .then((rows) => rows.map((r) => r.tool))
      : [];
  const toolById = new Map(tools.map((t) => [t.id, t]));
  for (const role of roles) {
    const beforeTools = new Set(previousByKey.get(role.key)?.tools ?? []);
    for (const id of role.tools) {
      if (beforeTools.has(id)) continue;
      const tool = toolById.get(id);
      if (!tool || tool.status !== "active" || effectiveLevel(tool) === "L3") {
        fail(TEAM_MESSAGES.toolNotUsable(tool?.name ?? `#${id}`));
      }
    }
  }
}
