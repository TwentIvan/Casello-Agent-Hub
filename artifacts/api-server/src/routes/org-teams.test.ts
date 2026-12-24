import http from "node:http";
import type { AddressInfo } from "node:net";
import express, { type RequestHandler } from "express";
import type { Session, SessionData } from "express-session";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { and, eq, inArray } from "drizzle-orm";
import {
  aiAccountsTable,
  aiModelsTable,
  appsTable,
  db,
  nodesTable,
  organizationMembersTable,
  organizationsTable,
  pendingActionsTable,
  skillVersionsTable,
  skillsTable,
  teamEventsTable,
  teamInstancesTable,
  teamTasksTable,
  teamTurnsTable,
  teamWorksTable,
  releaseTestsTable,
  teamTemplatesTable,
  teamTemplateVersionsTable,
  appToolsTable,
  aiModelsTable as modelsTable,
  usersTable,
  type InstanceRoleData,
} from "@workspace/db";
import { ORG_MESSAGES } from "../lib/org/messages";
import { encryptSecret } from "../lib/secrets";
import { errorHandler } from "../middlewares/error-handler";
import { writePlanVersion } from "../lib/teams/plan";
import { moveReleaseItem } from "../lib/teams/instances";
import type { OrgActor } from "../lib/org/types";

// Squadre per organizzazione (spec organizzazioni §6.2, Task 7): una squadra la vedono chi la guida e l'admin della sua
// organizzazione; l'admin la chiude e la mette in pausa ma non scrive dentro; chi la guida la cede a un altro membro che
// accetta. Sessioni finte per più utenti e il vero requireAuth; le route delle squadre e della chat di squadra sono quelle vere.

const ENV: Record<string, string> = {
  PUBLIC_APP_URL: "http://casello.test",
  GOOGLE_CLIENT_ID: "client-id",
  GOOGLE_CLIENT_SECRET: "client-secret",
  SESSION_SECRET: "segreto-sessione",
  ALLOWED_EMAILS: "",
  CASELLO_SECRET_KEY: "b".repeat(64),
};
const ENV_KEYS = [...Object.keys(ENV), "AUTH_DISABLED"];
const saved: Record<string, string | undefined> = {};

const tag = `t${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
const orgIds: number[] = [];
const userIds: number[] = [];

let server: http.Server;
let base: string;
let auth: typeof import("../lib/auth");
const sessions = new Map<string, Partial<SessionData>>();

function sessionFor(userId: number): Partial<SessionData> {
  const key = String(userId);
  let s = sessions.get(key);
  if (!s) {
    s = { userId, loginAt: Date.now() };
    Object.assign(s, { destroy: (cb: (err?: unknown) => void) => cb() });
    sessions.set(key, s);
  }
  return s;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function call(who: number, method: string, path: string, body?: unknown): Promise<{ status: number; json: any }> {
  const headers: Record<string, string> = { "x-test-user": String(who) };
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(`${base}/api${path}`, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : undefined };
}

async function makeOrg(name: string): Promise<number> {
  const [org] = await db.insert(organizationsTable).values({ name, slug: `${name.toLowerCase()}-${tag}`.slice(0, 40) }).returning();
  orgIds.push(org!.id);
  return org!.id;
}

async function makeUser(name: string, organizationId: number, role: "admin" | "member"): Promise<number> {
  const [u] = await db.insert(usersTable).values({ email: `${name}.${tag}@example.test`, name }).returning();
  userIds.push(u!.id);
  await db.insert(organizationMembersTable).values({ organizationId, userId: u!.id, role });
  return u!.id;
}

async function makeApp(organizationId: number, name: string) {
  const [app] = await db
    .insert(appsTable)
    .values({ name, slug: `${name.toLowerCase()}-${tag}`, baseUrl: "https://app.example.test", organizationId })
    .returning();
  return app!;
}

async function modelOf(userId: number): Promise<number> {
  const [account] = await db
    .insert(aiAccountsTable)
    .values({ userId, name: `Account ${userId}`, provider: "custom", baseUrl: "https://llm.example.com/v1", apiKeyEnc: encryptSecret("sk-test"), status: "ok" })
    .returning();
  const [model] = await db.insert(aiModelsTable).values({ accountId: account!.id, modelId: "m1", displayName: "M1" }).returning();
  return model!.id;
}

const leadRole = (aiModelId: number): InstanceRoleData => ({
  key: "capo",
  name: "Capo",
  task: "Coordina.",
  isLead: true,
  runsOn: "cloud",
  aiModelId,
  tools: [],
  skills: [],
  localSkills: [],
});

const nodeRole: InstanceRoleData = {
  key: "operaio",
  name: "Operaio",
  task: "Lavora sul Mac.",
  isLead: false,
  runsOn: "node",
  aiModelId: null,
  tools: [],
  skills: [],
  localSkills: [],
};

/** Squadra guidata da `guide` (attiva di default), con un PLAN approvato e un compito per il nodo. */
async function makeTeam(guide: number, organizationId: number, appId: number, status: "draft" | "active" = "active") {
  const [row] = await db
    .insert(teamInstancesTable)
    .values({
      name: `Squadra ${guide}`,
      refAppId: appId,
      refType: "wi",
      refId: "1",
      refTitle: "WI 1",
      status,
      roles: [leadRole(await modelOf(guide)), nodeRole],
      createdBy: guide,
      activatedBy: status === "active" ? guide : null,
      nodeWorkspace: "lavoro",
      organizationId,
    })
    .returning();
  await writePlanVersion(
    row!.id,
    {
      objective: "Chiudere il WI",
      constraints: [],
      openPoints: [],
      manualActions: [],
      tasks: [{ id: "t1", title: "Compito", roleKey: "operaio", instructions: "Fai", status: "planned", outcome: null }],
    },
    "approved",
  );
  return row!;
}

async function waitingTask(instanceId: number) {
  const [task] = await db
    .insert(teamTasksTable)
    .values({ instanceId, planTaskId: "t1", roleKey: "operaio", instructions: "Fai", status: "waiting_node", waitingSince: new Date() })
    .returning();
  return task!;
}

beforeAll(async () => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  delete process.env.AUTH_DISABLED;
  Object.assign(process.env, ENV);
  auth = await import("../lib/auth");
  const { default: teamInstancesRouter } = await import("./team-instances");
  const { createTeamChatRouter } = await import("./team-chat");
  const { createReleaseTestsRouter } = await import("./release-tests");
  const app = express();
  app.use(express.json());
  const inject: RequestHandler = (req, _res, next) => {
    const id = req.headers["x-test-user"];
    req.session = (typeof id === "string" ? sessionFor(Number(id)) : {}) as Session & Partial<SessionData>;
    next();
  };
  app.use("/api", inject, auth.requireAuth, teamInstancesRouter, createTeamChatRouter(), createReleaseTestsRouter());
  app.use(errorHandler);
  server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

// Organizzazione A: un admin e due membri (A guida la squadra, B no); organizzazione B: un admin
let orgA: number;
let orgB: number;
let admin: number;
let memberA: number;
let memberB: number;
let adminB: number;
let appA: number;
let appB: number;

beforeEach(async () => {
  orgA = await makeOrg("Alfa");
  orgB = await makeOrg("Beta");
  admin = await makeUser("admin", orgA, "admin");
  memberA = await makeUser("anna", orgA, "member");
  memberB = await makeUser("bruno", orgA, "member");
  adminB = await makeUser("adminb", orgB, "admin");
  appA = (await makeApp(orgA, "Alfa")).id;
  appB = (await makeApp(orgB, "Beta")).id;
});

afterEach(async () => {
  sessions.clear();
  auth.resetSessionAllowedCache();
  if (orgIds.length > 0) {
    const teams = await db.select({ id: teamInstancesTable.id }).from(teamInstancesTable).where(inArray(teamInstancesTable.organizationId, orgIds));
    if (teams.length > 0) {
      const ids = teams.map((t) => t.id);
      await db.delete(pendingActionsTable).where(inArray(pendingActionsTable.teamInstanceId, ids));
      await db.delete(teamInstancesTable).where(inArray(teamInstancesTable.id, ids));
    }
    await db.delete(skillsTable).where(inArray(skillsTable.organizationId, orgIds));
    await db.delete(teamTemplatesTable).where(inArray(teamTemplatesTable.organizationId, orgIds));
    await db.delete(appsTable).where(inArray(appsTable.organizationId, orgIds));
    await db.update(usersTable).set({ lastOrganizationId: null }).where(inArray(usersTable.id, userIds));
    await db.delete(organizationsTable).where(inArray(organizationsTable.id, orgIds));
    orgIds.length = 0;
  }
  if (userIds.length > 0) {
    await db.delete(nodesTable).where(inArray(nodesTable.userId, userIds));
    await db.delete(aiAccountsTable).where(inArray(aiAccountsTable.userId, userIds));
    await db.delete(usersTable).where(inArray(usersTable.id, userIds));
    userIds.length = 0;
  }
});

const ids = (list: Array<{ id: number }>) => list.map((x) => x.id);

describe("visibilità delle squadre", () => {
  it("un membro non vede la squadra di un collega; l'admin la vede; un'altra organizzazione no", async () => {
    const team = await makeTeam(memberA, orgA, appA);
    const draft = await makeTeam(memberA, orgA, appA, "draft");

    expect(ids((await call(memberA, "GET", "/team-instances")).json).sort()).toEqual([team.id, draft.id].sort());
    expect(ids((await call(memberB, "GET", "/team-instances")).json)).toEqual([]);
    expect(ids((await call(admin, "GET", "/team-instances")).json).sort()).toEqual([team.id, draft.id].sort());
    expect(ids((await call(adminB, "GET", "/team-instances")).json)).toEqual([]);

    for (const path of [`/team-instances/${team.id}`, `/team-instances/${team.id}/plan`, `/team-instances/${team.id}/events`, `/team-instances/${team.id}/tasks`]) {
      expect(await call(memberB, "GET", path)).toEqual({ status: 404, json: { error: ORG_MESSAGES.notFound.team } });
      expect((await call(adminB, "GET", path)).status).toBe(404);
      expect((await call(admin, "GET", path)).status).toBe(200);
    }
    expect((await call(memberB, "GET", `/team-instances/${draft.id}`)).status).toBe(404);
    expect((await call(admin, "GET", `/team-instances/${draft.id}`)).status).toBe(200);
  });

  it("l'admin chiude e mette in pausa ma non scrive dentro la squadra di un membro", async () => {
    const team = await makeTeam(memberA, orgA, appA);
    const guideMessage = ORG_MESSAGES.teamGuide("anna");

    const plan = await call(memberA, "GET", `/team-instances/${team.id}/plan`);
    const { objective, constraints, openPoints, tasks, manualActions } = plan.json;
    const put = await call(admin, "PUT", `/team-instances/${team.id}/plan`, { objective, constraints, openPoints, tasks, manualActions });
    expect(put).toEqual({ status: 403, json: { error: guideMessage } });
    expect(await call(admin, "POST", `/team-instances/${team.id}/messages`, { text: "ciao" })).toEqual({ status: 403, json: { error: guideMessage } });
    expect((await call(admin, "PUT", `/team-instances/${team.id}/budget`, { monthlyBudgetUsd: 5 })).status).toBe(403);

    const paused = await call(admin, "POST", `/team-instances/${team.id}/pause`);
    expect(paused.status).toBe(200);
    expect(paused.json.pausedAt).not.toBeNull();
    expect((await call(admin, "POST", `/team-instances/${team.id}/pause`)).status).toBe(409);
    const resumed = await call(memberA, "POST", `/team-instances/${team.id}/resume`);
    expect(resumed.status).toBe(200);
    expect(resumed.json.pausedAt).toBeNull();

    const closed = await call(admin, "POST", `/team-instances/${team.id}/close`);
    expect(closed.status).toBe(200);
    expect(closed.json.status).toBe("closed");
  });

  it("la pausa annulla i compiti in coda e in attesa del nodo, lascia in coda i turni del capo e non chiude la squadra", async () => {
    const team = await makeTeam(memberA, orgA, appA);
    const task = await waitingTask(team.id);
    const res = await call(admin, "POST", `/team-instances/${team.id}/pause`);
    expect(res.status).toBe(200);
    expect(res.json.status).toBe("active");
    const [after] = await db.select().from(teamTasksTable).where(eq(teamTasksTable.id, task.id));
    expect(after!.status).toBe("cancelled");
    // Un messaggio del capo durante la pausa resta in coda
    expect((await call(memberA, "POST", `/team-instances/${team.id}/messages`, { text: "riprendi" })).status).toBe(202);
    const { pumpTurn } = await import("../lib/teams/turn-runner");
    await pumpTurn(team.id);
    const turns = await db.select().from(teamTurnsTable).where(eq(teamTurnsTable.instanceId, team.id));
    expect(turns.map((t) => t.status)).toEqual(["queued"]);
    // Un membro che non la guida non la mette in pausa (non la vede)
    expect((await call(memberB, "POST", `/team-instances/${team.id}/resume`)).status).toBe(404);
  });

  it("gli eventi della squadra li vedono chi la guida e l'admin; il bollettino è di chi la guida", async () => {
    const team = await makeTeam(memberA, orgA, appA);
    await db.insert(teamEventsTable).values({ instanceId: team.id, type: "bloccato", bulletin: "Compito t1 bloccato" });
    expect((await call(memberA, "GET", "/team-events")).json.map((e: { instanceId: number }) => e.instanceId)).toEqual([team.id]);
    expect((await call(memberB, "GET", "/team-events")).json).toEqual([]);
    expect((await call(memberB, "GET", `/team-instances/${team.id}/events`)).status).toBe(404);
    expect((await call(admin, "GET", `/team-instances/${team.id}/events`)).json).toHaveLength(1);
    // B non segna letti gli eventi della squadra di A
    const [event] = await db.select().from(teamEventsTable).where(eq(teamEventsTable.instanceId, team.id));
    expect((await call(memberB, "POST", "/team-events/read", { ids: [event!.id] })).json).toEqual({ updated: 0 });
  });

  it("la chat di Lucius sulla squadra segue la visibilità della squadra", async () => {
    const team = await makeTeam(memberA, orgA, appA);
    expect((await call(memberB, "GET", `/team-instances/${team.id}/team-chat-conversations`)).status).toBe(404);
    expect((await call(memberB, "POST", `/team-instances/${team.id}/team-chat-conversations`, {})).status).toBe(404);
    const created = await call(memberA, "POST", `/team-instances/${team.id}/team-chat-conversations`, {});
    expect(created.status).toBe(201);
    expect((await call(memberA, "GET", `/team-chat-conversations/${created.json.id}`)).status).toBe(200);
    expect((await call(memberB, "GET", `/team-chat-conversations/${created.json.id}`)).status).toBe(404);
  });
});

describe("creazione e salvataggio dentro l'organizzazione", () => {
  it("una squadra nuova nasce nell'organizzazione dell'App; App, skill e strumenti di un'altra organizzazione non esistono", async () => {
    const model = await modelOf(memberA);
    const roles = [leadRole(model)];
    const created = await call(memberA, "POST", "/team-instances", { name: "Nuova", ref: { appId: appA, type: "wi", id: "2" }, roles });
    expect(created.status).toBe(201);
    const [row] = await db.select().from(teamInstancesTable).where(eq(teamInstancesTable.id, created.json.id));
    expect(row!.organizationId).toBe(orgA);
    expect(row!.createdBy).toBe(memberA);

    // App di un'altra organizzazione: come un'App inesistente
    expect(await call(memberA, "POST", "/team-instances", { name: "Fuori", ref: { appId: appB, type: "wi", id: "3" }, roles })).toEqual({
      status: 400,
      json: { error: "app di riferimento inesistente" },
    });

    // Skill con lo stesso codice solo nell'altra organizzazione: inesistente
    const [skill] = await db.insert(skillsTable).values({ code: `sb-${tag}`, name: "B", kind: "casello", organizationId: orgB }).returning();
    await db.insert(skillVersionsTable).values({ skillId: skill!.id, version: 1, content: "x" });
    const withSkill = await call(memberA, "PUT", `/team-instances/${created.json.id}`, {
      name: "Nuova",
      roles: [{ ...leadRole(model), skills: [{ code: `sb-${tag}`, version: 1 }] }],
      localSkills: [],
    });
    expect(withSkill.status).toBe(400);
  });

  it("una squadra nuova da un modello di squadra non tiene il modello AI di un altro utente (400 «modello non disponibile»)", async () => {
    const modelOfA = await modelOf(memberA);
    const [template] = await db.insert(teamTemplatesTable).values({ name: `Modello ${tag}`, organizationId: orgA }).returning();
    await db.insert(teamTemplateVersionsTable).values({
      templateId: template!.id,
      version: 1,
      manifest: [{ key: "capo", name: "Capo", task: "Coordina.", isLead: true, runsOn: "cloud", aiModelId: modelOfA, tools: [], skills: [] }],
      links: [],
    });
    const created = await call(memberB, "POST", "/team-instances", { name: "Da modello", templateId: template!.id, ref: { appId: appA, type: "wi", id: "9" } });
    expect(created).toEqual({ status: 400, json: { error: "modello non disponibile" } });
    // Con il suo modello la crea chi ha scelto quel modello
    expect((await call(memberA, "POST", "/team-instances", { name: "Da modello", templateId: template!.id, ref: { appId: appA, type: "wi", id: "9" } })).status).toBe(201);
  });

  it("un membro non modifica né attiva la bozza di un collega; l'admin la modifica ma non la attiva; il creatore la attiva", async () => {
    const draft = await makeTeam(memberA, orgA, appA, "draft");
    expect((await call(memberB, "POST", `/team-instances/${draft.id}/activate`)).status).toBe(404);
    expect((await call(memberB, "PUT", `/team-instances/${draft.id}/budget`, { monthlyBudgetUsd: 3 })).status).toBe(404);
    expect((await call(admin, "PUT", `/team-instances/${draft.id}/budget`, { monthlyBudgetUsd: 3 })).status).toBe(200);
    // Attivare decide chi guida e paga: solo chi ha creato la bozza
    expect(await call(admin, "POST", `/team-instances/${draft.id}/activate`)).toEqual({ status: 403, json: { error: ORG_MESSAGES.teamGuide("anna") } });
    const activated = await call(memberA, "POST", `/team-instances/${draft.id}/activate`);
    expect(activated.status).toBe(200);
    expect(activated.json.activatedBy).toBe(memberA);
  });
});

describe("cessione della squadra", () => {
  it("chi la guida la cede, il destinatario accetta: guida lui, scrive al capo, il precedente non la vede più", async () => {
    const team = await makeTeam(memberA, orgA, appA);
    const offered = await call(memberA, "POST", `/team-instances/${team.id}/transfer`, { userId: memberB });
    expect(offered.status).toBe(200);
    expect(offered.json.transferToUserId).toBe(memberB);
    // Il destinatario la vede per decidere, ma non la guida ancora
    expect((await call(memberB, "GET", `/team-instances/${team.id}`)).status).toBe(200);
    expect((await call(memberB, "POST", `/team-instances/${team.id}/messages`, { text: "ciao" })).status).toBe(403);
    // Solo il destinatario accetta
    expect((await call(admin, "POST", `/team-instances/${team.id}/transfer/accept`)).status).toBe(403);

    const accepted = await call(memberB, "POST", `/team-instances/${team.id}/transfer/accept`);
    expect(accepted.status).toBe(200);
    expect(accepted.json.activatedBy).toBe(memberB);
    expect(accepted.json.transferToUserId).toBeNull();
    expect((await call(memberB, "POST", `/team-instances/${team.id}/messages`, { text: "ciao" })).status).toBe(202);
    expect((await call(memberA, "GET", `/team-instances/${team.id}`)).status).toBe(404);
    expect((await call(memberA, "POST", `/team-instances/${team.id}/transfer/accept`)).status).toBe(404);

    // La nuova guida salva i ruoli con i modelli già scelti dalla guida precedente; un modello nuovo deve essere suo
    const roles = team.roles as InstanceRoleData[];
    const saved = await call(memberB, "PUT", `/team-instances/${team.id}`, { name: "Rinominata", roles, localSkills: [] });
    expect(saved.status).toBe(200);
    expect(saved.json.name).toBe("Rinominata");
    const otherModelOfA = await modelOf(memberA);
    const changed = await call(memberB, "PUT", `/team-instances/${team.id}`, {
      name: "Rinominata",
      roles: [{ ...roles[0]!, aiModelId: otherModelOfA }, roles[1]!],
      localSkills: [],
    });
    expect(changed.status).toBe(400);
    // Un modello invariato ma eliminato non passa: si salta solo il controllo di proprietà
    await db.delete(modelsTable).where(eq(modelsTable.id, roles[0]!.aiModelId!));
    expect((await call(memberB, "PUT", `/team-instances/${team.id}`, { name: "Rinominata", roles, localSkills: [] })).status).toBe(400);
    const own = await modelOf(memberB);
    expect((await call(memberB, "PUT", `/team-instances/${team.id}`, { name: "Rinominata", roles: [{ ...roles[0]!, aiModelId: own }, roles[1]!], localSkills: [] })).status).toBe(200);
  });

  it("una cessione scritta dopo che la squadra è passata a un'altra guida non vale (gara cessione/accettazione)", async () => {
    const { transferInstance } = await import("../lib/teams/instances");
    const team = await makeTeam(memberA, orgA, appA);
    // A ha controllato il permesso quando guidava; nel frattempo la squadra è passata a B
    await db.update(teamInstancesTable).set({ activatedBy: memberB }).where(eq(teamInstancesTable.id, team.id));
    await expect(transferInstance(team.id, admin, { expectedGuide: memberA })).rejects.toMatchObject({ status: 409 });
    const [row] = await db.select().from(teamInstancesTable).where(eq(teamInstancesTable.id, team.id));
    expect(row!.transferToUserId).toBeNull();
  });

  it("accettando, la proposta di piano ancora in coda di chi guidava si rifiuta e il PLAN torna alla versione approvata", async () => {
    const { getPlan } = await import("../lib/teams/plan");
    const team = await makeTeam(memberA, orgA, appA);
    const proposed = await writePlanVersion(
      team.id,
      { objective: "Obiettivo nuovo", constraints: [], openPoints: [], manualActions: [], tasks: [] },
      "proposed",
    );
    const [item] = await db
      .insert(pendingActionsTable)
      .values({ userId: memberA, number: 1, kind: "plan_change", teamInstanceId: team.id, planVersion: proposed.version, argsEnc: "x", argsPublic: {}, recipient: "r", summary: "Modifica del piano" })
      .returning();
    expect((await call(memberA, "POST", `/team-instances/${team.id}/transfer`, { userId: memberB })).status).toBe(200);
    expect((await call(memberB, "POST", `/team-instances/${team.id}/transfer/accept`)).status).toBe(200);
    const [after] = await db.select().from(pendingActionsTable).where(eq(pendingActionsTable.id, item!.id));
    // Ritirata per la cessione, non rifiutata dall'utente: nessun decided_by
    expect(after).toMatchObject({ status: "rejected", decidedBy: null });
    const plan = await getPlan(team.id);
    expect(plan.status).toBe("approved");
    expect(plan.objective).toBe("Chiudere il WI");

    // Il capo ripropone lo stesso contenuto: niente «uguale a una già rifiutata», la voce va alla nuova guida
    const { LEAD_TOOLS, leadToolHandler } = await import("../lib/teams/lead-tools");
    const tool = LEAD_TOOLS.find((t) => t.name === "proponi_piano")!;
    const result = await leadToolHandler({ instanceId: team.id, userId: memberB, teamName: "Squadra", roleKeys: ["capo", "operaio"] })(tool, {
      objective: "Obiettivo nuovo",
      constraints: [],
      openPoints: [],
      tasks: [],
    });
    expect(result.ok).toBe(true);
    const queued = await db.select().from(pendingActionsTable).where(and(eq(pendingActionsTable.teamInstanceId, team.id), eq(pendingActionsTable.status, "pending")));
    expect(queued.map((q) => q.userId)).toEqual([memberB]);
  });

  it("accettando, le voci «Porta in produzione» aperte passano alla nuova guida; le azioni restano a chi le ha generate", async () => {
    const team = await makeTeam(memberA, orgA, appA);
    // Numeri già usati dalla nuova guida: la voce passata prende il numero successivo della sua coda
    await db.insert(pendingActionsTable).values({ userId: memberB, number: 1, kind: "plan", argsEnc: "x", argsPublic: {}, recipient: "r", summary: "Altra voce", status: "done" });
    const [release] = await db
      .insert(pendingActionsTable)
      .values({ userId: memberA, number: 1, kind: "release", teamInstanceId: team.id, argsEnc: "x", argsPublic: {}, recipient: "ivan/alfa", summary: "Porta in produzione il lavoro 1" })
      .returning();
    const [tool] = await db
      .insert(appToolsTable)
      .values({ appId: appA, name: "scrivi", kind: "http", identity: "service", level: "L2", status: "active", definition: { method: "POST", path: "/x" } })
      .returning();
    const [action] = await db
      .insert(pendingActionsTable)
      .values({ userId: memberA, number: 2, kind: "action", appId: appA, toolId: tool!.id, teamInstanceId: team.id, argsEnc: "x", argsPublic: {}, recipient: "r", summary: "Azione L2" })
      .returning();
    expect((await call(memberA, "POST", `/team-instances/${team.id}/transfer`, { userId: memberB })).status).toBe(200);
    expect((await call(memberB, "POST", `/team-instances/${team.id}/transfer/accept`)).status).toBe(200);
    const [moved] = await db.select().from(pendingActionsTable).where(eq(pendingActionsTable.id, release!.id));
    expect(moved).toMatchObject({ userId: memberB, number: 2, status: "pending" });
    const [kept] = await db.select().from(pendingActionsTable).where(eq(pendingActionsTable.id, action!.id));
    expect(kept).toMatchObject({ userId: memberA, number: 2, status: "pending" });
  });

  it("una voce «Porta in produzione» decisa nel frattempo dalla vecchia guida non passa alla nuova", async () => {
    const team = await makeTeam(memberA, orgA, appA);
    const [release] = await db
      .insert(pendingActionsTable)
      .values({ userId: memberA, number: 1, kind: "release", teamInstanceId: team.id, argsEnc: "x", argsPublic: {}, recipient: "ivan/alfa", summary: "Porta in produzione il lavoro 1", status: "executing" })
      .returning();
    expect(await db.transaction((tx) => moveReleaseItem(tx, release!.id, memberB))).toBe(false);
    const [row] = await db.select().from(pendingActionsTable).where(eq(pendingActionsTable.id, release!.id));
    expect(row).toMatchObject({ userId: memberA, number: 1, status: "executing" });
  });

  it("anche l'admin cede; una nuova cessione sostituisce la precedente", async () => {
    const team = await makeTeam(memberA, orgA, appA);
    expect((await call(memberA, "POST", `/team-instances/${team.id}/transfer`, { userId: memberB })).status).toBe(200);
    const again = await call(admin, "POST", `/team-instances/${team.id}/transfer`, { userId: admin });
    expect(again.status).toBe(200);
    expect(again.json.transferToUserId).toBe(admin);
    expect((await call(memberB, "POST", `/team-instances/${team.id}/transfer/accept`)).status).toBe(404);
    const accepted = await call(admin, "POST", `/team-instances/${team.id}/transfer/accept`);
    expect(accepted.json.activatedBy).toBe(admin);
  });

  it("si cede solo una squadra attiva e solo a un membro della stessa organizzazione", async () => {
    const team = await makeTeam(memberA, orgA, appA);
    expect(await call(memberA, "POST", `/team-instances/${team.id}/transfer`, { userId: adminB })).toEqual({
      status: 404,
      json: { error: ORG_MESSAGES.memberNotFound },
    });
    expect((await call(memberA, "POST", `/team-instances/${team.id}/transfer`, { userId: 999_999_999 })).status).toBe(404);
    expect(await call(memberA, "POST", `/team-instances/${team.id}/transfer`, { userId: memberA })).toEqual({
      status: 409,
      json: { error: ORG_MESSAGES.transferSelf },
    });
    const draft = await makeTeam(memberA, orgA, appA, "draft");
    expect(await call(memberA, "POST", `/team-instances/${draft.id}/transfer`, { userId: memberB })).toEqual({
      status: 409,
      json: { error: ORG_MESSAGES.transferActiveOnly },
    });
    // Un membro che non la guida non la cede (non la vede)
    expect((await call(memberB, "POST", `/team-instances/${team.id}/transfer`, { userId: memberB })).status).toBe(404);
  });
});

describe("collaudi dei lavori", () => {
  async function seedTest(teamId: number) {
    const [work] = await db
      .insert(teamWorksTable)
      .values({ instanceId: teamId, number: 1, repo: "ivan/alfa", branch: `botcave/lavoro-${teamId}-1`, baseBranch: "main", baseSha: "abc1234" })
      .returning();
    const [test] = await db.insert(releaseTestsTable).values({ appId: appA, workId: work!.id, instanceId: teamId, sha: "def5678", status: "done", outcome: "ok", report: "Resoconto" }).returning();
    return test!.id;
  }

  it("seguono la visibilità della squadra del lavoro: la guida e l'admin sì, un altro membro no", async () => {
    const team = await makeTeam(memberA, orgA, appA);
    const testId = await seedTest(team.id);
    expect((await call(memberA, "GET", `/release-tests/${testId}`)).status).toBe(200);
    expect((await call(admin, "GET", `/release-tests/${testId}`)).status).toBe(200);
    expect(await call(memberB, "GET", `/release-tests/${testId}`)).toEqual({ status: 404, json: { error: ORG_MESSAGES.notFound.team } });
    expect((await call(memberB, "GET", `/release-tests/${testId}/files/1`)).status).toBe(404);
    expect((await call(memberB, "POST", `/release-tests/${testId}/relight`)).status).toBe(404);
    expect((await call(adminB, "GET", `/release-tests/${testId}`)).status).toBe(404);
    // Elenchi: solo i collaudi delle squadre visibili
    expect((await call(memberB, "GET", `/release-tests?appId=${appA}`)).json).toEqual([]);
    expect((await call(memberA, "GET", `/release-tests?appId=${appA}`)).json.map((t: { id: number }) => t.id)).toEqual([testId]);
    expect((await call(admin, "GET", `/release-tests?appId=${appA}`)).json.map((t: { id: number }) => t.id)).toEqual([testId]);
  });
});

describe("nodi e centralino", () => {
  const caps = { version: "0.5.1", executor: "claude-code", skills: [], workspaceRoot: "/tmp", maxConcurrent: 1 };

  it("il nodo di un membro non prende i compiti della squadra di un collega, né di un'organizzazione da cui è uscito", async () => {
    const { createNode } = await import("../lib/nodes/nodes");
    const { heartbeat, claimTask } = await import("../lib/nodes/protocol");
    const team = await makeTeam(memberA, orgA, appA);
    await waitingTask(team.id);

    const nodeB = (await createNode(memberB, `Mac B ${tag}`)).node;
    expect((await heartbeat(nodeB.id, caps)).pending).toBe(0);
    expect(await claimTask(nodeB.id)).toBeNull();

    const nodeA = (await createNode(memberA, `Mac A ${tag}`)).node;
    expect((await heartbeat(nodeA.id, caps)).pending).toBe(1);
    // Squadra in pausa: il nodo non prende compiti nuovi finché non riprende
    await db.update(teamInstancesTable).set({ pausedAt: new Date() }).where(eq(teamInstancesTable.id, team.id));
    expect((await heartbeat(nodeA.id, caps)).pending).toBe(0);
    await db.update(teamInstancesTable).set({ pausedAt: null }).where(eq(teamInstancesTable.id, team.id));
    expect((await heartbeat(nodeA.id, caps)).pending).toBe(1);
    // A esce dall'organizzazione: il suo nodo non prende più i compiti della squadra che guidava
    await db.delete(organizationMembersTable).where(eq(organizationMembersTable.userId, memberA));
    expect((await heartbeat(nodeA.id, caps)).pending).toBe(0);
    expect(await claimTask(nodeA.id)).toBeNull();
  });

  it("il centralino mostra a un membro solo le squadre che guida e all'admin tutte quelle dell'organizzazione", async () => {
    const { teamsStatus, teamDetail, messageToLead, readBulletin } = await import("../lib/teams/centralino");
    const team = await makeTeam(memberA, orgA, appA);
    await db.insert(teamEventsTable).values({ instanceId: team.id, type: "bloccato", bulletin: "Fermo" });
    const actor = (userId: number, organizationId: number, role: "admin" | "member"): OrgActor => ({ userId, organizationId, role, channel: "token" });

    expect((await teamsStatus(actor(memberB, orgA, "member"), { summarize: false })).teams).toBe(0);
    expect((await teamsStatus(actor(memberA, orgA, "member"), { summarize: false })).teams).toBe(1);
    expect((await teamsStatus(actor(admin, orgA, "admin"), { summarize: false })).teams).toBe(1);
    expect((await teamsStatus(actor(adminB, orgB, "admin"), { summarize: false })).teams).toBe(0);

    await expect(teamDetail(actor(memberB, orgA, "member"), team.id)).rejects.toMatchObject({ status: 404 });
    await expect(teamDetail(actor(adminB, orgB, "admin"), team.id)).rejects.toMatchObject({ status: 404 });
    expect((await teamDetail(actor(admin, orgA, "admin"), team.id)).id).toBe(team.id);
    await expect(messageToLead(actor(admin, orgA, "admin"), team.id, "ciao")).rejects.toMatchObject({ status: 403 });
    await expect(messageToLead(actor(memberB, orgA, "member"), team.id, "ciao")).rejects.toMatchObject({ status: 404 });

    expect((await readBulletin(actor(memberB, orgA, "member"))).events).toEqual([]);
    expect((await readBulletin(actor(memberA, orgA, "member"))).events.map((e) => e.teamId)).toEqual([team.id]);
  });
});
