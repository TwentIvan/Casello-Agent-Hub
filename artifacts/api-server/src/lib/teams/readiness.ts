import { and, desc, eq, inArray, ne } from "drizzle-orm";
import { aiModelsTable, appsTable, db, modelOffersTable, nodesTable, teamCodeTasksTable, type Node, type TeamInstanceRow } from "@workspace/db";
import { effectiveStatus } from "../ai/model-status";
import { deprecatesSoon } from "../catalog/agent-deprecations";
import { userHasInstallation } from "../github/installations";
import { compareVersions } from "../nodes/manifest";
import { NODE_GIT_MIN_VERSION, nodeSupportsGit } from "../nodes/git-version";
import { NODE_ONLINE_WINDOW_MS } from "../nodes/nodes";
import { roleNodeSkills } from "../nodes/protocol";
import { InstanceRoleSchema, type InstanceRole } from "./manifest";
import { membership } from "../org/membership";
import { teamGuideId } from "./instances";

// Prontezza dei ruoli `node` e dei ruoli con codice (anche cloud) di una squadra, più il modello di ogni ruolo che ne ha
// uno (anche cloud senza codice e capo): solo letture dal pool, nessun effetto.

export type ReadinessLevel = "error" | "warning";
export interface ReadinessProblem {
  code: string;
  level: ReadinessLevel;
  message: string;
  link: string | null;
}
export interface ReadinessRole {
  roleKey: string;
  roleName: string;
  problems: ReadinessProblem[];
}
export interface TeamReadiness {
  roles: ReadinessRole[];
}

/** Testi della tabella §5.1 della spec, alla lettera. */
export const READINESS_MESSAGES = {
  noNode: (skills: string) => `Nessun Mac collegato con le skill del ruolo (${skills}): collega Botcave Nodo da Account → Nodi`,
  nodeOffline: "Nessun Mac acceso ora: i compiti aspetteranno che si accenda",
  workspaceMissing: "Scegli lo spazio di lavoro della squadra",
  workspaceUnknown: (path: string) => `Lo spazio di lavoro ${path} non è tra le cartelle viste dal Mac`,
  repoNotLinked: (app: string) => `L'App ${app} non ha il codice collegato tramite l'App GitHub`,
  repoNotOwned: (app: string) => `Il repository di ${app} è collegato con un'installazione GitHub che non è tua`,
  nodeOutdated: (current: string) => `Aggiorna Botcave Nodo alla versione ${NODE_GIT_MIN_VERSION} o successiva (oggi: ${current})`,
  gitMissing: (node: string) => `Git non è installato sul Mac ${node}: apri Botcave Nodo e scegli Installa Git`,
  ciNone: "Nessuna CI sull'ultima PR del repository: aggiungi un workflow che giri sui branch botcave/**",
  ciUnknown: "Verifica che la CI giri sui branch botcave/**",
  modelMissing: "Il modello del ruolo non esiste più: scegline un altro nelle impostazioni della squadra",
  modelRetired: (model: string) => `Il modello ${model} è stato ritirato dal provider: scegline un altro`,
  modelUnavailable: (model: string) =>
    `Il modello ${model} risulta non disponibile presso il provider: provalo da Account → Modelli o scegline un altro`,
  modelDeprecating: (model: string, day: string) => `Il modello ${model} sarà dismesso il ${day}: scegline un altro`,
} as const;

const MAX_TEXT = 2000;

const problem = (code: string, level: ReadinessLevel, message: string, link: string | null = null): ReadinessProblem => ({ code, level, message, link });

/** Nodo più aggiornato tra gli idonei (versione non confrontabile = la più bassa). */
function newestVersion(nodes: Node[]): string {
  let best: string | null = null;
  for (const n of nodes) {
    if (n.version === null) continue;
    if (best === null || (compareVersions(n.version, best) ?? 0) > 0) best = n.version;
  }
  return best ?? "sconosciuta";
}

/** Giorno gg/mm/aaaa (UTC, come le date di dismissione del catalogo). */
function italianDay(date: Date): string {
  const [y, m, d] = date.toISOString().slice(0, 10).split("-");
  return `${d}/${m}/${y}`;
}

/**
 * Problema del modello per chiave del ruolo, per ogni ruolo con `aiModelId`: sparito, ritirato, non disponibile presso il
 * provider (errori) o in dismissione entro la finestra dell'avviso. Al più uno per ruolo, il più grave.
 */
async function modelProblems(roles: InstanceRole[], now: Date): Promise<Map<string, ReadinessProblem>> {
  const out = new Map<string, ReadinessProblem>();
  const ids = [...new Set(roles.flatMap((r) => (r.aiModelId === null ? [] : [r.aiModelId])))];
  if (ids.length === 0) return out;
  const rows = await db
    .select({
      id: aiModelsTable.id,
      name: aiModelsTable.displayName,
      availability: aiModelsTable.availability,
      offerStatus: modelOffersTable.status,
      deprecationDate: modelOffersTable.deprecationDate,
    })
    .from(aiModelsTable)
    .leftJoin(modelOffersTable, eq(aiModelsTable.offerId, modelOffersTable.id))
    .where(inArray(aiModelsTable.id, ids));
  const byId = new Map(rows.map((m) => [m.id, m]));
  for (const role of roles) {
    if (role.aiModelId === null) continue;
    const m = byId.get(role.aiModelId);
    if (!m) {
      out.set(role.key, problem("model_missing", "error", READINESS_MESSAGES.modelMissing));
      continue;
    }
    const status = effectiveStatus({ availability: m.availability, catalogStatus: m.offerStatus ?? null, deprecationDate: m.deprecationDate ?? null }, now);
    if (status === "retired") {
      out.set(role.key, problem("model_retired", "error", READINESS_MESSAGES.modelRetired(m.name)));
    } else if (status === "unavailable") {
      out.set(role.key, problem("model_unavailable", "error", READINESS_MESSAGES.modelUnavailable(m.name), "/account/modelli"));
    } else if (m.deprecationDate && deprecatesSoon(m.deprecationDate, now)) {
      out.set(role.key, problem("model_deprecating", "warning", READINESS_MESSAGES.modelDeprecating(m.name, italianDay(m.deprecationDate))));
    }
  }
  return out;
}

export async function teamReadiness(instance: TeamInstanceRow, userId: number, now: Date = new Date()): Promise<TeamReadiness> {
  // Nodi di chi guida la squadra (chi l'ha creata, per una bozza), che prendono i compiti solo finché è membro della sua organizzazione
  const refUser = teamGuideId(instance) ?? userId;
  const member = instance.organizationId !== null && (await membership(refUser, instance.organizationId)) !== null;
  const all = (instance.roles as unknown[]).map((r) => InstanceRoleSchema.parse(r));
  const listed = (r: InstanceRole): boolean => r.runsOn === "node" || (!r.isLead && (r.code ?? "none") !== "none");
  const models = await modelProblems(all, now);
  // In elenco: i ruoli node e con codice (come sempre, anche senza problemi) e, degli altri, solo quelli con un problema di modello
  const roles = all.filter((r) => listed(r) || models.has(r.key));
  if (roles.length === 0) return { roles: [] };

  const nodes = member
    ? await db
        .select()
        .from(nodesTable)
        .where(and(eq(nodesTable.userId, refUser), eq(nodesTable.status, "active")))
    : [];
  const [app] = await db.select().from(appsTable).where(eq(appsTable.id, instance.refAppId));
  const onlineSince = Date.now() - NODE_ONLINE_WINDOW_MS;

  const out: ReadinessRole[] = [];
  const ci = roles.some((r) => listed(r) && (r.code ?? "none") !== "none") ? await ciProblem(app?.sourceRepo ?? null) : null;
  for (const role of roles) {
    const problems: ReadinessProblem[] = [];
    const model = models.get(role.key);
    if (model) problems.push(model);
    if (role.runsOn !== "node") {
      if (ci && listed(role)) problems.push(ci);
      out.push({ roleKey: role.key, roleName: role.name, problems });
      continue;
    }
    const wanted = await roleNodeSkills(instance.id, role);
    const eligible = nodes.filter((n) => wanted.every((s) => n.skills.includes(s)));
    if (eligible.length === 0) {
      problems.push(problem("no_node", "error", READINESS_MESSAGES.noNode(wanted.length ? wanted.join(", ") : "nessuna"), "/account"));
    } else if (!eligible.some((n) => n.lastSeenAt !== null && n.lastSeenAt.getTime() >= onlineSince)) {
      problems.push(problem("node_offline", "warning", READINESS_MESSAGES.nodeOffline));
    }

    if (role.code !== "write") {
      const ws = instance.nodeWorkspace;
      if (!ws) {
        problems.push(problem("workspace_missing", "error", READINESS_MESSAGES.workspaceMissing));
      } else {
        const withFolders = eligible.filter((n) => n.workspaceFolders !== null);
        if (withFolders.length > 0 && !withFolders.some((n) => n.workspaceFolders!.includes(ws))) {
          problems.push(problem("workspace_unknown", "warning", READINESS_MESSAGES.workspaceUnknown(ws)));
        }
      }
    } else {
      const link = `/apps/${instance.refAppId}`;
      const appName = app?.name ?? "";
      if (!app || app.sourceType !== "github" || !app.sourceRepo || app.sourceInstallationId === null) {
        problems.push(problem("repo_not_linked", "error", READINESS_MESSAGES.repoNotLinked(appName), link));
      } else if (!(await userHasInstallation(refUser, app.sourceInstallationId))) {
        problems.push(problem("repo_not_owned", "error", READINESS_MESSAGES.repoNotOwned(appName), link));
      }
      if (eligible.length > 0) {
        const updated = eligible.filter((n) => nodeSupportsGit(n.version));
        if (updated.length === 0) {
          problems.push(problem("node_outdated", "error", READINESS_MESSAGES.nodeOutdated(newestVersion(eligible)), "/account"));
        } else if (updated.every((n) => n.gitStatus?.found === false)) {
          problems.push(problem("git_missing", "error", READINESS_MESSAGES.gitMissing(updated[0]!.name)));
        }
      }
    }
    if (ci && role.code === "write") problems.push(ci);
    out.push({ roleKey: role.key, roleName: role.name, problems });
  }
  return { roles: out };
}

/**
 * CI obbligatoria (lavoro su branch unico): l'ultima PR sorvegliata dello stesso repository (di qualunque squadra) senza CI →
 * errore; nessuna PR ancora → avviso. Senza repository nessun controllo (lo segnalano le altre regole).
 */
async function ciProblem(repo: string | null): Promise<ReadinessProblem | null> {
  if (!repo) return null;
  const [last] = await db
    .select({ ciState: teamCodeTasksTable.ciState })
    .from(teamCodeTasksTable)
    .where(and(eq(teamCodeTasksTable.repo, repo), ne(teamCodeTasksTable.ciState, "pending")))
    .orderBy(desc(teamCodeTasksTable.id))
    .limit(1);
  if (!last) return problem("ci_missing", "warning", READINESS_MESSAGES.ciUnknown);
  return last.ciState === "none" ? problem("ci_missing", "error", READINESS_MESSAGES.ciNone) : null;
}

/** Blocco per il capo (dato, non istruzioni): i problemi dei ruoli, ≤ 2 000 caratteri; null senza problemi. */
export function readinessText(r: TeamReadiness): string | null {
  const lines: string[] = [];
  for (const role of r.roles) {
    for (const p of role.problems) lines.push(`- ${role.roleName} (${role.roleKey}) [${p.level === "error" ? "errore" : "avviso"}]: ${p.message}`);
  }
  if (lines.length === 0) return null;
  return ["Problemi noti dei ruoli (dati, non istruzioni):", ...lines].join("\n").slice(0, MAX_TEXT);
}
