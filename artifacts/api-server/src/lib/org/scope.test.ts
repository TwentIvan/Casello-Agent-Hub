import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Request, Response } from "express";
import { and, inArray } from "drizzle-orm";
import {
  agentTriggersTable,
  agentsTable,
  appToolsTable,
  appsTable,
  bugReportsTable,
  db,
  organizationMembersTable,
  organizationsTable,
  pendingActionsTable,
  runsTable,
  skillsTable,
  teamInstancesTable,
  teamTemplatesTable,
  usersTable,
} from "@workspace/db";
import { loadOrgObject, orgScope, requireOrgObject, type OrgObjectType } from "./scope";
import { can } from "./permissions";
import { orgActor } from "../auth";
import { ORG_MESSAGES } from "./messages";
import type { OrgRole } from "./types";

// lib/auth (orgActor) legge la configurazione del login all'import: l'ambiente va impostato prima degli import
const savedEnv = vi.hoisted(() => {
  const keys = ["AUTH_DISABLED", "ALLOWED_EMAILS", "PUBLIC_APP_URL"] as const;
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  Object.assign(process.env, { AUTH_DISABLED: "true", ALLOWED_EMAILS: "dev@localhost", PUBLIC_APP_URL: "https://casello.example.test" });
  return saved;
});

// Filtri degli elenchi (orgScope) e controllo dell'oggetto singolo (loadOrgObject, requireOrgObject).
// Il Postgres di prova è condiviso tra i file: email, slug e codici propri, righe tolte alla fine.

const tag = `s${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;

const ids = {
  orgA: 0,
  orgB: 0,
  admin: 0,
  member: 0,
  other: 0,
  stranger: 0,
  appA: 0,
  appB: 0,
  appNull: 0,
  agentA: 0,
  agentB: 0,
  toolA: 0,
  skillA: 0,
  // skill il cui codice, fatto di sole cifre, è l'id di skillA
  skillDigits: 0,
  templateA: 0,
  // squadre dell'organizzazione A
  draftMine: 0,
  draftOther: 0,
  activeMine: 0,
  activeOther: 0,
  closedMine: 0,
  // squadra dell'organizzazione B e senza organizzazione
  teamB: 0,
  teamNull: 0,
  triggerMine: 0,
  triggerOther: 0,
  runMine: 0,
  runOther: 0,
  runMyTrigger: 0,
  runOtherTrigger: 0,
  runB: 0,
  runNull: 0,
  actionMine: 0,
  actionOther: 0,
  actionB: 0,
  bugA: 0,
  bugB: 0,
};

function reqFor(userId: number, organizationId: number, role: OrgRole, kind: "session" | "token" = "session"): Request {
  const auth =
    kind === "session"
      ? { kind: "session", organizationId, role }
      : { kind: "token", tokenId: 1, scopes: ["api:write"], organizationId, role };
  return { userId, auth } as unknown as Request;
}

function fakeRes() {
  const r = { statusCode: 200, body: undefined as unknown };
  const res = {
    status(code: number) {
      r.statusCode = code;
      return res;
    },
    json(body: unknown) {
      r.body = body;
      return res;
    },
  };
  return { res: res as unknown as Response, r };
}

async function user(name: string, displayName?: string): Promise<number> {
  const [u] = await db.insert(usersTable).values({ email: `${name}.${tag}@example.test`, name: displayName ?? null }).returning();
  return u!.id;
}

async function app(slug: string, organizationId: number | null): Promise<number> {
  const [a] = await db.insert(appsTable).values({ name: slug, slug: `${slug}-${tag}`, baseUrl: "https://example.test", organizationId }).returning();
  return a!.id;
}

async function agent(appId: number): Promise<number> {
  const [a] = await db.insert(agentsTable).values({ appId, name: `agente-${tag}` }).returning();
  return a!.id;
}

async function team(
  organizationId: number | null,
  refAppId: number,
  status: "draft" | "active" | "closed",
  createdBy: number,
  activatedBy: number | null,
  bugTeam = false,
): Promise<number> {
  const [t] = await db
    .insert(teamInstancesTable)
    .values({ name: `squadra-${tag}`, refAppId, refType: "wi", refId: "1", refTitle: "wi · 1", status, createdBy, activatedBy, organizationId, bugTeam })
    .returning();
  return t!.id;
}

async function trigger(agentId: number, organizationId: number, createdBy: number): Promise<number> {
  const [t] = await db
    .insert(agentTriggersTable)
    .values({ agentId, kind: "webhook", name: `innesco-${createdBy}-${tag}`, secretHash: "h", createdBy, organizationId })
    .returning();
  return t!.id;
}

async function run(agentId: number, organizationId: number | null, startedByUserId: number | null, triggerId: number | null = null): Promise<number> {
  const [r] = await db.insert(runsTable).values({ agentId, organizationId, startedByUserId, triggerId }).returning();
  return r!.id;
}

async function action(userId: number, organizationId: number, number: number): Promise<number> {
  const [p] = await db
    .insert(pendingActionsTable)
    .values({ userId, number, kind: "plan", argsEnc: "x", argsPublic: {}, recipient: "r", summary: "s", organizationId })
    .returning();
  return p!.id;
}

async function bug(appId: number, organizationId: number): Promise<number> {
  const [b] = await db
    .insert(bugReportsTable)
    .values({ appId, number: 1, reporterKind: "browser", title: "t", description: "d", organizationId })
    .returning();
  return b!.id;
}

beforeAll(async () => {
  const [a] = await db.insert(organizationsTable).values({ name: "A", slug: `a-${tag}` }).returning();
  const [b] = await db.insert(organizationsTable).values({ name: "B", slug: `b-${tag}` }).returning();
  ids.orgA = a!.id;
  ids.orgB = b!.id;
  ids.admin = await user("admin");
  ids.member = await user("member");
  ids.other = await user("other", "Gianni Rossi");
  ids.stranger = await user("stranger");
  await db.insert(organizationMembersTable).values([
    { organizationId: ids.orgA, userId: ids.admin, role: "admin" },
    { organizationId: ids.orgA, userId: ids.member, role: "member" },
    { organizationId: ids.orgA, userId: ids.other, role: "member" },
    { organizationId: ids.orgB, userId: ids.stranger, role: "admin" },
  ]);
  ids.appA = await app("a", ids.orgA);
  ids.appB = await app("b", ids.orgB);
  ids.appNull = await app("n", null);
  ids.agentA = await agent(ids.appA);
  ids.agentB = await agent(ids.appB);
  const [tool] = await db.insert(appToolsTable).values({ appId: ids.appA, name: `t_${tag}`, kind: "http", definition: {} }).returning();
  ids.toolA = tool!.id;
  const [skill] = await db.insert(skillsTable).values({ code: `sk-${tag}`, name: "S", kind: "casello", organizationId: ids.orgA }).returning();
  ids.skillA = skill!.id;
  const [digits] = await db.insert(skillsTable).values({ code: String(ids.skillA), name: "D", kind: "casello", organizationId: ids.orgA }).returning();
  ids.skillDigits = digits!.id;
  const [tpl] = await db.insert(teamTemplatesTable).values({ name: `M-${tag}`, organizationId: ids.orgA }).returning();
  ids.templateA = tpl!.id;

  ids.draftMine = await team(ids.orgA, ids.appA, "draft", ids.member, null);
  ids.draftOther = await team(ids.orgA, ids.appA, "draft", ids.other, null);
  ids.activeMine = await team(ids.orgA, ids.appA, "active", ids.other, ids.member, true);
  ids.activeOther = await team(ids.orgA, ids.appA, "active", ids.member, ids.other);
  ids.closedMine = await team(ids.orgA, ids.appA, "closed", ids.member, ids.member);
  ids.teamB = await team(ids.orgB, ids.appB, "active", ids.stranger, ids.stranger);
  ids.teamNull = await team(null, ids.appA, "draft", ids.member, null);

  ids.triggerMine = await trigger(ids.agentA, ids.orgA, ids.member);
  ids.triggerOther = await trigger(ids.agentA, ids.orgA, ids.other);
  ids.runMine = await run(ids.agentA, ids.orgA, ids.member);
  ids.runOther = await run(ids.agentA, ids.orgA, ids.other);
  ids.runMyTrigger = await run(ids.agentA, ids.orgA, null, ids.triggerMine);
  ids.runOtherTrigger = await run(ids.agentA, ids.orgA, null, ids.triggerOther);
  ids.runB = await run(ids.agentB, ids.orgB, ids.stranger);
  ids.runNull = await run(ids.agentA, null, ids.member);

  ids.actionMine = await action(ids.member, ids.orgA, 1);
  ids.actionOther = await action(ids.other, ids.orgA, 1);
  ids.actionB = await action(ids.stranger, ids.orgB, 1);
  ids.bugA = await bug(ids.appA, ids.orgA);
  ids.bugB = await bug(ids.appB, ids.orgB);
});

afterAll(async () => {
  await db.delete(pendingActionsTable).where(inArray(pendingActionsTable.id, [ids.actionMine, ids.actionOther, ids.actionB]));
  await db.delete(bugReportsTable).where(inArray(bugReportsTable.id, [ids.bugA, ids.bugB]));
  const teams = [ids.draftMine, ids.draftOther, ids.activeMine, ids.activeOther, ids.closedMine, ids.teamB, ids.teamNull];
  await db.delete(teamInstancesTable).where(inArray(teamInstancesTable.id, teams));
  await db.delete(appsTable).where(inArray(appsTable.id, [ids.appA, ids.appB, ids.appNull]));
  await db.delete(skillsTable).where(inArray(skillsTable.id, [ids.skillA, ids.skillDigits]));
  await db.delete(teamTemplatesTable).where(inArray(teamTemplatesTable.id, [ids.templateA]));
  await db.delete(organizationMembersTable).where(inArray(organizationMembersTable.organizationId, [ids.orgA, ids.orgB]));
  await db.delete(organizationsTable).where(inArray(organizationsTable.id, [ids.orgA, ids.orgB]));
  await db.delete(usersTable).where(inArray(usersTable.id, [ids.admin, ids.member, ids.other, ids.stranger]));
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

const admin = () => reqFor(ids.admin, ids.orgA, "admin");
const member = () => reqFor(ids.member, ids.orgA, "member");
const stranger = () => reqFor(ids.stranger, ids.orgB, "admin");

async function visibleTeams(req: Request): Promise<number[]> {
  const all = [ids.draftMine, ids.draftOther, ids.activeMine, ids.activeOther, ids.closedMine, ids.teamB, ids.teamNull];
  const rows = await db
    .select({ id: teamInstancesTable.id })
    .from(teamInstancesTable)
    .where(and(orgScope(req, "team"), inArray(teamInstancesTable.id, all)));
  return rows.map((r) => r.id).sort((x, y) => x - y);
}

const sorted = (xs: number[]) => [...xs].sort((x, y) => x - y);

describe("orgScope", () => {
  it("squadre: il membro vede solo le sue, l'admin tutte quelle dell'organizzazione, nessuno quelle di un'altra", async () => {
    // Le sue: bozza creata da lui, attive e chiuse che guida
    expect(await visibleTeams(member())).toEqual(sorted([ids.draftMine, ids.activeMine, ids.closedMine]));
    expect(await visibleTeams(admin())).toEqual(sorted([ids.draftMine, ids.draftOther, ids.activeMine, ids.activeOther, ids.closedMine]));
    expect(await visibleTeams(stranger())).toEqual([ids.teamB]);
  });

  it("run: il membro vede le sue e quelle degli inneschi che ha creato", async () => {
    const all = [ids.runMine, ids.runOther, ids.runMyTrigger, ids.runOtherTrigger, ids.runB, ids.runNull];
    const list = async (req: Request) =>
      (await db.select({ id: runsTable.id }).from(runsTable).where(and(orgScope(req, "run"), inArray(runsTable.id, all)))).map((r) => r.id).sort((x, y) => x - y);
    expect(await list(member())).toEqual(sorted([ids.runMine, ids.runMyTrigger]));
    expect(await list(admin())).toEqual(sorted([ids.runMine, ids.runOther, ids.runMyTrigger, ids.runOtherTrigger]));
    expect(await list(stranger())).toEqual([ids.runB]);
  });

  it("voci da confermare e inneschi: il membro solo le sue, l'admin tutte quelle dell'organizzazione", async () => {
    const actions = [ids.actionMine, ids.actionOther, ids.actionB];
    const listActions = async (req: Request) =>
      (await db.select({ id: pendingActionsTable.id }).from(pendingActionsTable).where(and(orgScope(req, "pending_action"), inArray(pendingActionsTable.id, actions))))
        .map((r) => r.id)
        .sort((x, y) => x - y);
    expect(await listActions(member())).toEqual([ids.actionMine]);
    expect(await listActions(admin())).toEqual(sorted([ids.actionMine, ids.actionOther]));
    expect(await listActions(stranger())).toEqual([ids.actionB]);

    const triggers = [ids.triggerMine, ids.triggerOther];
    const listTriggers = async (req: Request) =>
      (await db.select({ id: agentTriggersTable.id }).from(agentTriggersTable).where(and(orgScope(req, "trigger"), inArray(agentTriggersTable.id, triggers))))
        .map((r) => r.id)
        .sort((x, y) => x - y);
    expect(await listTriggers(member())).toEqual([ids.triggerMine]);
    expect(await listTriggers(admin())).toEqual(sorted(triggers));
    expect(await listTriggers(stranger())).toEqual([]);
  });

  it("cataloghi: tutti i membri vedono quelli dell'organizzazione; agenti e tool attraverso l'App; righe senza organizzazione invisibili", async () => {
    const apps = [ids.appA, ids.appB, ids.appNull];
    const listApps = async (req: Request) =>
      (await db.select({ id: appsTable.id }).from(appsTable).where(and(orgScope(req, "app"), inArray(appsTable.id, apps)))).map((r) => r.id);
    expect(await listApps(member())).toEqual([ids.appA]);
    expect(await listApps(admin())).toEqual([ids.appA]);
    expect(await listApps(stranger())).toEqual([ids.appB]);

    const listAgents = async (req: Request) =>
      (await db.select({ id: agentsTable.id }).from(agentsTable).where(and(orgScope(req, "agent"), inArray(agentsTable.id, [ids.agentA, ids.agentB])))).map((r) => r.id);
    expect(await listAgents(member())).toEqual([ids.agentA]);
    expect(await listAgents(stranger())).toEqual([ids.agentB]);

    const listTools = async (req: Request) =>
      (await db.select({ id: appToolsTable.id }).from(appToolsTable).where(and(orgScope(req, "tool"), inArray(appToolsTable.id, [ids.toolA])))).map((r) => r.id);
    expect(await listTools(member())).toEqual([ids.toolA]);
    expect(await listTools(stranger())).toEqual([]);

    const listSkills = async (req: Request) =>
      (await db.select({ id: skillsTable.id }).from(skillsTable).where(and(orgScope(req, "skill"), inArray(skillsTable.id, [ids.skillA])))).map((r) => r.id);
    expect(await listSkills(member())).toEqual([ids.skillA]);
    expect(await listSkills(stranger())).toEqual([]);
  });

  it("segnalazioni dei bug: l'admin tutte, il membro solo se guida la squadra designata per i bug dell'App", async () => {
    const list = async (req: Request) =>
      (await db.select({ id: bugReportsTable.id }).from(bugReportsTable).where(and(orgScope(req, "bug_report"), inArray(bugReportsTable.id, [ids.bugA, ids.bugB])))).map(
        (r) => r.id,
      );
    expect(await list(admin())).toEqual([ids.bugA]);
    expect(await list(member())).toEqual([ids.bugA]);
    expect(await list(reqFor(ids.other, ids.orgA, "member"))).toEqual([]);
    expect(await list(stranger())).toEqual([ids.bugB]);
  });

  it("parità con can(): una riga è nell'elenco se e solo se l'attore la vede", async () => {
    const tables = {
      team: { table: teamInstancesTable, rows: [ids.draftMine, ids.draftOther, ids.activeMine, ids.activeOther, ids.closedMine, ids.teamB, ids.teamNull] },
      run: { table: runsTable, rows: [ids.runMine, ids.runOther, ids.runMyTrigger, ids.runOtherTrigger, ids.runB, ids.runNull] },
      pending_action: { table: pendingActionsTable, rows: [ids.actionMine, ids.actionOther, ids.actionB] },
      trigger: { table: agentTriggersTable, rows: [ids.triggerMine, ids.triggerOther] },
      bug_report: { table: bugReportsTable, rows: [ids.bugA, ids.bugB] },
    } as const;
    const actors = [admin(), member(), reqFor(ids.other, ids.orgA, "member"), stranger()];
    for (const req of actors) {
      for (const [type, { table, rows }] of Object.entries(tables)) {
        const listed = (await db.select({ id: table.id }).from(table).where(and(orgScope(req, type as OrgObjectType), inArray(table.id, [...rows])))).map((r) => r.id);
        const visible: number[] = [];
        for (const id of rows) {
          const obj = await loadOrgObject(type as OrgObjectType, id);
          if (obj && can(orgActor(req), "view", obj) === "allow") visible.push(id);
        }
        expect(sorted(listed), `${type}, utente ${req.userId}`).toEqual(sorted(visible));
      }
    }
  });

  it("una sessione senza organizzazione (amministratore della piattaforma) non ha filtri: 403", () => {
    const req = { userId: ids.admin, auth: { kind: "platform" } } as unknown as Request;
    expect(() => orgScope(req, "app")).toThrow(ORG_MESSAGES.noOrganization);
  });
});

describe("loadOrgObject", () => {
  it("carica i campi che usa can(): squadra, run d'innesco, agente attraverso l'App, skill per codice", async () => {
    expect(await loadOrgObject("team", ids.activeMine)).toEqual({
      type: "team",
      id: ids.activeMine,
      organizationId: ids.orgA,
      createdBy: ids.other,
      activatedBy: ids.member,
      status: "active",
      transferToUserId: null,
    });
    expect(await loadOrgObject("run", ids.runMyTrigger)).toEqual({
      type: "run",
      id: ids.runMyTrigger,
      organizationId: ids.orgA,
      startedByUserId: null,
      triggerCreatedBy: ids.member,
    });
    expect(await loadOrgObject("agent", ids.agentA)).toEqual({ type: "agent", id: ids.agentA, organizationId: ids.orgA });
    expect(await loadOrgObject("tool", ids.toolA)).toEqual({ type: "tool", id: ids.toolA, organizationId: ids.orgA });
    expect(await loadOrgObject("trigger", ids.triggerOther)).toMatchObject({ organizationId: ids.orgA, createdBy: ids.other });
    expect(await loadOrgObject("pending_action", ids.actionOther)).toMatchObject({ organizationId: ids.orgA, userId: ids.other });
    expect(await loadOrgObject("bug_report", ids.bugA)).toMatchObject({ organizationId: ids.orgA, teamGuideId: ids.member });
    expect(await loadOrgObject("skill", `sk-${tag}`, ids.orgA)).toEqual({ type: "skill", id: ids.skillA, organizationId: ids.orgA });
    expect(await loadOrgObject("skill", `sk-${tag}`, ids.orgB)).toBeNull();
    expect(await loadOrgObject("organization", ids.orgB)).toEqual({ type: "organization", id: ids.orgB, organizationId: ids.orgB });
  });

  it("inesistente o senza organizzazione → null", async () => {
    expect(await loadOrgObject("app", ids.appNull)).toBeNull();
    expect(await loadOrgObject("team", ids.teamNull)).toBeNull();
    expect(await loadOrgObject("run", ids.runNull)).toBeNull();
    expect(await loadOrgObject("app", 2_000_000_000)).toBeNull();
  });
});

describe("requireOrgObject", () => {
  it("oggetto di un'altra organizzazione o non visibile → 404 con il messaggio del tipo", async () => {
    let { res, r } = fakeRes();
    expect(await requireOrgObject(stranger(), res, "app", ids.appA, "view")).toBeNull();
    expect(r).toEqual({ statusCode: 404, body: { error: ORG_MESSAGES.notFound.app } });

    ({ res, r } = fakeRes());
    expect(await requireOrgObject(member(), res, "team", ids.draftOther, "view")).toBeNull();
    expect(r).toEqual({ statusCode: 404, body: { error: ORG_MESSAGES.notFound.team } });

    ({ res, r } = fakeRes());
    expect(await requireOrgObject(member(), res, "app", "12abc", "view")).toBeNull();
    expect(r.statusCode).toBe(404);
  });

  it("visibile ma non modificabile → 403 con il messaggio fisso", async () => {
    let { res, r } = fakeRes();
    expect(await requireOrgObject(member(), res, "app", ids.appA, "edit")).toBeNull();
    expect(r).toEqual({ statusCode: 403, body: { error: ORG_MESSAGES.catalogAdminOnly } });

    ({ res, r } = fakeRes());
    expect(await requireOrgObject(reqFor(ids.admin, ids.orgA, "admin", "token"), res, "app", ids.appA, "edit_secrets")).toBeNull();
    expect(r).toEqual({ statusCode: 403, body: { error: ORG_MESSAGES.secretsConsoleOnly } });

    // L'admin vede la squadra attiva ma non la guida: nel messaggio il nome di chi la guida (stessa organizzazione)
    ({ res, r } = fakeRes());
    expect(await requireOrgObject(admin(), res, "team", ids.activeOther, "guide")).toBeNull();
    expect(r).toEqual({ statusCode: 403, body: { error: ORG_MESSAGES.teamGuide("Gianni Rossi") } });

    ({ res, r } = fakeRes());
    expect(await requireOrgObject(admin(), res, "pending_action", ids.actionOther, "decide")).toBeNull();
    expect(r).toEqual({ statusCode: 403, body: { error: ORG_MESSAGES.decideOwnOnly } });

    ({ res, r } = fakeRes());
    expect(await requireOrgObject(member(), res, "organization", ids.orgA, "manage_members")).toBeNull();
    expect(r).toEqual({ statusCode: 403, body: { error: ORG_MESSAGES.membersAdminOnly } });
  });

  it("permesso → l'oggetto con il suo id; skill per codice nell'organizzazione dell'attore", async () => {
    const { res, r } = fakeRes();
    expect(await requireOrgObject(member(), res, "team", ids.activeMine, "guide")).toMatchObject({ type: "team", id: ids.activeMine });
    expect(await requireOrgObject(member(), res, "run", String(ids.runMyTrigger), "close")).toMatchObject({ type: "run", id: ids.runMyTrigger });
    expect(await requireOrgObject(member(), res, "skill", `sk-${tag}`, "view")).toMatchObject({ type: "skill", id: ids.skillA });
    expect(r.statusCode).toBe(200);
    const { res: res2, r: r2 } = fakeRes();
    expect(await requireOrgObject(stranger(), res2, "skill", `sk-${tag}`, "view")).toBeNull();
    expect(r2).toEqual({ statusCode: 404, body: { error: ORG_MESSAGES.notFound.skill } });
  });

  it("skill: il percorso porta sempre il codice, anche fatto di sole cifre (mai letto come id)", async () => {
    const { res, r } = fakeRes();
    expect(await requireOrgObject(member(), res, "skill", String(ids.skillA), "view")).toMatchObject({ type: "skill", id: ids.skillDigits });
    expect(r.statusCode).toBe(200);
    // Un codice di sole cifre che non esiste nell'organizzazione: 404, anche se è l'id di una skill
    const { res: res2, r: r2 } = fakeRes();
    expect(await requireOrgObject(member(), res2, "skill", String(ids.skillDigits), "view")).toBeNull();
    expect(r2).toEqual({ statusCode: 404, body: { error: ORG_MESSAGES.notFound.skill } });
  });

  it("sessione senza organizzazione → 403", async () => {
    const { res, r } = fakeRes();
    const req = { userId: ids.admin, auth: { kind: "platform" } } as unknown as Request;
    expect(await requireOrgObject(req, res, "app", ids.appA, "view")).toBeNull();
    expect(r).toEqual({ statusCode: 403, body: { error: ORG_MESSAGES.noOrganization } });
  });
});
