import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import {
  db,
  pool,
  agentsTable,
  analysesTable,
  appBootstrapsTable,
  appsTable,
  pendingActionsTable,
  runMessagesTable,
  runsTable,
  teamEventsTable,
  teamInstancesTable,
  teamTasksTable,
  teamTurnsTable,
  usersTable,
  type BootstrapStep,
  type InstanceRoleData,
} from "@workspace/db";
import {
  ACTION_STALE_MS,
  ANALYSIS_STALE_MS,
  BOOTSTRAP_STALE_MS,
  QUEUED_WITH_TOKEN_STALE_MS,
  RUN_STALE_MS,
  TEAM_TASK_STALE_MS,
  TEAM_TURN_STALE_MS,
  interruptedWorkFilters,
  sweepInterruptedWork,
} from "./interrupted-work";
import { liveWorkIds, trackLiveWork } from "./live-work";
import { RUN_INTERRUPTED_MESSAGE, USER_TOKEN_LOST, failInterruptedRuns } from "./run-executor";
import { clearUserToken, setUserToken } from "./user-tokens";
import { TASK_MESSAGES, failInterruptedTeamWork } from "./teams/task-runner";
import { getPlan, writePlanVersion } from "./teams/plan";
import { failInterruptedAnalyses } from "./architect/run-analysis";
import { ACTION_MESSAGES, failInterruptedActions } from "./actions/decide";
import { failInterruptedBootstraps } from "./app-bootstrap/service";
import { APP_BOOTSTRAP_MESSAGES } from "./app-bootstrap/messages";

const MINUTE = 60_000;
const ago = (ms: number) => new Date(Date.now() - ms);
/** Appena oltre la soglia (un minuto di margine) e ben sotto. */
const stale = (threshold: number) => ago(threshold + MINUTE);
const fresh = () => ago(MINUTE);
const NO_EXCLUDE = { exclude: [] as number[] };

let userId: number;
let appId: number;
let agentId: number;

const truncate = () => pool.query("TRUNCATE users, apps, ai_accounts, team_instances RESTART IDENTITY CASCADE");

beforeEach(async () => {
  await truncate();
  const [u] = await db.insert(usersTable).values({ email: "ivan@example.com", name: "Ivan" }).returning();
  userId = u!.id;
  const [a] = await db.insert(appsTable).values({ name: "The Hub Up", slug: "hub-up", baseUrl: "https://hub.example" }).returning();
  appId = a!.id;
  const [ag] = await db.insert(agentsTable).values({ appId, name: "Responsabile", role: "general", status: "active" }).returning();
  agentId = ag!.id;
});

afterAll(truncate);

const runRow = (id: number) => db.select().from(runsTable).where(eq(runsTable.id, id)).then((r) => r[0]!);

describe("run", () => {
  const insertRun = async (values: Partial<typeof runsTable.$inferInsert>) =>
    (await db.insert(runsTable).values({ agentId, input: "x", ...values }).returning())[0]!.id;

  it("chiude solo le run partite oltre la soglia e mai quelle di questo processo, una volta sola", async () => {
    const old = await insertRun({ status: "running", startedAt: stale(RUN_STALE_MS) });
    const young = await insertRun({ status: "running", startedAt: fresh() });
    const mine = await insertRun({ status: "running", startedAt: stale(RUN_STALE_MS) });
    // Partita da poco dopo una lunga coda: conta l'inizio dell'esecuzione, non la creazione
    const queuedLong = await insertRun({ status: "running", createdAt: ago(3 * RUN_STALE_MS), startedAt: fresh() });
    // Partita prima della colonna `started_at`: conta la creazione
    const legacy = await insertRun({ status: "running", createdAt: stale(RUN_STALE_MS) });
    const waiting = await insertRun({
      status: "awaiting_client",
      startedAt: stale(RUN_STALE_MS),
      clientAction: { id: "a1", tool: "naviga", action: "navigate", args: {}, requestedAt: new Date().toISOString() },
    });
    await db.insert(runMessagesTable).values({ runId: old, content: "istruzione" });

    const filter = { started: { olderThan: ago(RUN_STALE_MS), exclude: [mine] }, queuedWithToken: { olderThan: ago(QUEUED_WITH_TOKEN_STALE_MS), ...NO_EXCLUDE } };
    expect(await failInterruptedRuns(filter)).toEqual({ failed: 3, cancelled: 0, userTokenLost: 0 });

    for (const id of [old, legacy, waiting]) expect(await runRow(id)).toMatchObject({ status: "failed", errorMessage: RUN_INTERRUPTED_MESSAGE });
    expect((await runRow(waiting)).clientAction).toBeNull();
    for (const id of [young, mine, queuedLong]) expect((await runRow(id)).status).toBe("running");
    const [msg] = await db.select().from(runMessagesTable).where(eq(runMessagesTable.runId, old));
    expect(msg!.status).toBe("dropped");

    // Secondo giro: niente da chiudere (effetti una volta sola)
    expect(await failInterruptedRuns(filter)).toEqual({ failed: 0, cancelled: 0, userTokenLost: 0 });
  });

  it("run in coda con token utente: chiuse solo oltre la soglia e senza il token in questo processo", async () => {
    const orphan = await insertRun({ hasUserToken: true, createdAt: stale(QUEUED_WITH_TOKEN_STALE_MS) });
    const held = await insertRun({ hasUserToken: true, createdAt: stale(QUEUED_WITH_TOKEN_STALE_MS) });
    const young = await insertRun({ hasUserToken: true, createdAt: fresh() });
    const plain = await insertRun({ createdAt: ago(3 * QUEUED_WITH_TOKEN_STALE_MS) });
    setUserToken(held, "token");
    try {
      const filters = interruptedWorkFilters();
      expect(filters.runs.queuedWithToken.exclude).toContain(held);
      expect(await failInterruptedRuns(filters.runs)).toMatchObject({ userTokenLost: 1 });
    } finally {
      clearUserToken(held);
    }
    expect(await runRow(orphan)).toMatchObject({ status: "failed", errorMessage: USER_TOKEN_LOST });
    for (const id of [held, young, plain]) expect((await runRow(id)).status).toBe("pending");
  });
});

describe("squadre", () => {
  const role = (key: string, isLead: boolean): InstanceRoleData => ({
    key,
    name: key,
    task: "",
    isLead,
    runsOn: "cloud",
    aiModelId: null,
    tools: [],
    skills: [],
    localSkills: [],
  });

  async function seedTeam(): Promise<number> {
    const [row] = await db
      .insert(teamInstancesTable)
      .values({
        name: "Squadra",
        refAppId: appId,
        refType: "wi",
        refId: "1",
        refTitle: "WI 1",
        status: "active",
        roles: [role("capo", true), role("analista", false)],
        createdBy: userId,
        activatedBy: userId,
      })
      .returning();
    await writePlanVersion(
      row!.id,
      {
        objective: "Obiettivo",
        constraints: [],
        openPoints: [],
        manualActions: [],
        tasks: ["t1", "t2", "t3"].map((id) => ({ id, title: id, roleKey: "analista", instructions: "", status: "running" as const, outcome: null })),
      },
      "approved",
    );
    return row!.id;
  }

  const insertTask = async (instanceId: number, planTaskId: string, values: Partial<typeof teamTasksTable.$inferInsert>) =>
    (await db.insert(teamTasksTable).values({ instanceId, planTaskId, roleKey: "analista", instructions: "", status: "running", ...values }).returning())[0]!.id;
  const insertTurn = async (instanceId: number, values: Partial<typeof teamTurnsTable.$inferInsert>) =>
    (await db.insert(teamTurnsTable).values({ instanceId, status: "running", ...values }).returning())[0]!.id;

  it("chiude compiti e turni oltre la soglia con eventi, PLAN e turno restart, una volta sola", async () => {
    const instanceId = await seedTeam();
    const oldTask = await insertTask(instanceId, "t1", { startedAt: stale(TEAM_TASK_STALE_MS) });
    const youngTask = await insertTask(instanceId, "t2", { startedAt: fresh() });
    // Compito di un nodo: lo chiude la lease, mai questa pulizia
    const nodeTask = await insertTask(instanceId, "t3", { startedAt: ago(10 * TEAM_TASK_STALE_MS), leaseToken: "lease" });
    const oldTurn = await insertTurn(instanceId, { startedAt: stale(TEAM_TURN_STALE_MS) });

    const filter = {
      turns: { olderThan: ago(TEAM_TURN_STALE_MS), ...NO_EXCLUDE },
      tasks: { olderThan: ago(TEAM_TASK_STALE_MS), ...NO_EXCLUDE },
    };
    expect(await failInterruptedTeamWork(filter)).toEqual({ tasks: 1, turns: 1 });

    const task = async (id: number) => (await db.select().from(teamTasksTable).where(eq(teamTasksTable.id, id)))[0]!;
    expect(await task(oldTask)).toMatchObject({ status: "failed", error: TASK_MESSAGES.interrupted });
    expect((await task(youngTask)).status).toBe("running");
    expect((await task(nodeTask)).status).toBe("running");
    const turns = await db.select().from(teamTurnsTable).where(eq(teamTurnsTable.instanceId, instanceId)).orderBy(teamTurnsTable.id);
    expect(turns.find((t) => t.id === oldTurn)).toMatchObject({ status: "failed", error: TASK_MESSAGES.interrupted });
    expect(turns.filter((t) => t.status === "queued").map((t) => t.reasons)).toEqual([[{ type: "restart" }]]);
    expect((await getPlan(instanceId)).tasks.find((t) => t.id === "t1")).toMatchObject({ status: "failed", outcome: TASK_MESSAGES.interrupted });

    // Secondo giro: nessun evento in più
    expect(await failInterruptedTeamWork(filter)).toEqual({ tasks: 0, turns: 0 });
    const events = await db.select().from(teamEventsTable).where(eq(teamEventsTable.instanceId, instanceId));
    expect(events.map((e) => e.type)).toEqual(["interrotto", "interrotto"]);
  });

  it("il turno e il compito in esecuzione in questo processo non si toccano", async () => {
    const instanceId = await seedTeam();
    const task = await insertTask(instanceId, "t1", { startedAt: ago(5 * TEAM_TASK_STALE_MS) });
    const turn = await insertTurn(instanceId, { startedAt: ago(5 * TEAM_TURN_STALE_MS) });
    let release!: () => void;
    const busy = new Promise<void>((r) => (release = r));
    const runningTurn = trackLiveWork("teamTurn", turn, () => busy);
    const runningTask = trackLiveWork("teamTask", task, () => busy);
    try {
      expect(liveWorkIds("teamTurn")).toContain(turn);
      const counts = await sweepInterruptedWork();
      expect(counts).toMatchObject({ teamTasks: 0, teamTurns: 0 });
    } finally {
      release();
      await Promise.all([runningTurn, runningTask]);
    }
    expect(liveWorkIds("teamTurn")).not.toContain(turn);
    expect(liveWorkIds("teamTask")).not.toContain(task);
    // Finito il lavoro qui, il giro dopo lo chiude
    expect(await sweepInterruptedWork()).toMatchObject({ teamTasks: 1, teamTurns: 1 });
  });
});

describe("analisi, azioni, nuove app", () => {
  const insertAnalysis = async (values: Partial<typeof analysesTable.$inferInsert>) =>
    (
      await db
        .insert(analysesTable)
        .values({ appId, model: "m", sources: { code: null, openapi: null, mcp: false, description: false } as never, maxTokens: 1000, ...values })
        .returning()
    )[0]!.id;

  it("analisi cloud: solo oltre la soglia, non quelle di questo processo né le locali", async () => {
    const old = await insertAnalysis({ status: "running", executor: "cloud", createdAt: stale(ANALYSIS_STALE_MS) });
    const mine = await insertAnalysis({ status: "completed", executor: "cloud" });
    const young = await insertAnalysis({ status: "completed", executor: "cloud" });
    const local = await insertAnalysis({ status: "completed", executor: "local" });
    // Un'analisi aperta per App: le altre si aprono una alla volta (indice unico parziale)
    const flip = async (id: number, values: Partial<typeof analysesTable.$inferInsert>) => {
      await db.update(analysesTable).set({ status: "interrupted" }).where(eq(analysesTable.status, "running"));
      await db.update(analysesTable).set(values).where(eq(analysesTable.id, id));
    };
    const status = async (id: number) => (await db.select().from(analysesTable).where(eq(analysesTable.id, id)))[0]!.status;

    expect(await failInterruptedAnalyses({ olderThan: ago(ANALYSIS_STALE_MS), ...NO_EXCLUDE })).toBe(1);
    expect(await status(old)).toBe("interrupted");

    await flip(mine, { status: "running", createdAt: stale(ANALYSIS_STALE_MS) });
    expect(await failInterruptedAnalyses({ olderThan: ago(ANALYSIS_STALE_MS), exclude: [mine] })).toBe(0);
    await flip(young, { status: "running", createdAt: fresh() });
    expect(await failInterruptedAnalyses({ olderThan: ago(ANALYSIS_STALE_MS), ...NO_EXCLUDE })).toBe(0);
    await flip(local, { status: "running", createdAt: stale(ANALYSIS_STALE_MS) });
    expect(await failInterruptedAnalyses({ olderThan: ago(ANALYSIS_STALE_MS), ...NO_EXCLUDE })).toBe(0);
    expect(await status(local)).toBe("running");
  });

  const insertAction = async (number: number, values: Partial<typeof pendingActionsTable.$inferInsert>) =>
    (
      await db
        .insert(pendingActionsTable)
        .values({ userId, number, kind: "merge", argsEnc: "x", argsPublic: {}, recipient: "repo", summary: "merge", status: "executing", ...values })
        .returning()
    )[0]!.id;
  const actionRow = async (id: number) => (await db.select().from(pendingActionsTable).where(eq(pendingActionsTable.id, id)))[0]!;

  it("voci in esecuzione: solo oltre la soglia da decided_at e non quelle di questo processo, una volta sola", async () => {
    const old = await insertAction(1, { decidedAt: stale(ACTION_STALE_MS) });
    const young = await insertAction(2, { decidedAt: fresh() });
    const mine = await insertAction(3, { decidedAt: stale(ACTION_STALE_MS) });
    const release = await insertAction(4, { kind: "release", decidedAt: ago(10 * ACTION_STALE_MS) });

    const filter = { olderThan: ago(ACTION_STALE_MS), exclude: [mine] };
    expect(await failInterruptedActions(filter)).toBe(1);
    expect(await actionRow(old)).toMatchObject({ status: "failed", errorMessage: ACTION_MESSAGES.uncertain });
    for (const id of [young, mine, release]) expect((await actionRow(id)).status).toBe("executing");
    expect(await failInterruptedActions(filter)).toBe(0);
  });

  it("nuove app da zero: chiuse solo senza progressi oltre la soglia, con la loro voce", async () => {
    const action = await insertAction(1, { kind: "app_bootstrap", decidedAt: ago(10 * BOOTSTRAP_STALE_MS) });
    const steps: BootstrapStep[] = [
      { key: "verify", status: "done", message: null, at: null },
      { key: "personalize", status: "pending", message: null, at: null },
    ];
    const base = { userId, name: "App", domain: "app.example", installationId: 1, brief: "b", status: "running" as const, steps };
    const [old] = await db
      .insert(appBootstrapsTable)
      .values({ ...base, slug: "vecchia", repo: "o/vecchia", pendingActionId: action, updatedAt: stale(BOOTSTRAP_STALE_MS) })
      .returning();
    const [young] = await db.insert(appBootstrapsTable).values({ ...base, slug: "giovane", repo: "o/giovane", updatedAt: fresh() }).returning();
    const [mine] = await db
      .insert(appBootstrapsTable)
      .values({ ...base, slug: "mia", repo: "o/mia", updatedAt: stale(BOOTSTRAP_STALE_MS) })
      .returning();

    const filter = { olderThan: ago(BOOTSTRAP_STALE_MS), exclude: [mine!.id] };
    expect(await failInterruptedBootstraps(filter)).toBe(1);
    const row = async (id: number) => (await db.select().from(appBootstrapsTable).where(eq(appBootstrapsTable.id, id)))[0]!;
    const closed = await row(old!.id);
    expect(closed.status).toBe("failed");
    expect(closed.steps[1]).toMatchObject({ status: "failed", message: APP_BOOTSTRAP_MESSAGES.interrupted });
    expect(await actionRow(action)).toMatchObject({ status: "failed", errorMessage: `passo personalize: ${APP_BOOTSTRAP_MESSAGES.interrupted}` });
    expect((await row(young!.id)).status).toBe("running");
    expect((await row(mine!.id)).status).toBe("running");
    expect(await failInterruptedBootstraps(filter)).toBe(0);
  });
});

describe("avvio", () => {
  it("i filtri dell'avvio lasciano al container vecchio il lavoro giovane; il giro periodico lo chiude quando invecchia", async () => {
    const [run] = await db.insert(runsTable).values({ agentId, status: "running", startedAt: ago(5 * MINUTE) }).returning();
    // Avvio del container nuovo: la run del vecchio è giovane e resta
    expect(await failInterruptedRuns(interruptedWorkFilters().runs)).toMatchObject({ failed: 0 });
    expect((await runRow(run!.id)).status).toBe("running");
    // Il vecchio si spegne senza chiuderla: il giro dopo la soglia la chiude
    expect(await sweepInterruptedWork(Date.now() + RUN_STALE_MS)).toMatchObject({ runs: 1 });
    expect((await runRow(run!.id)).status).toBe("failed");
  });

  it("soglie oltre il tempo massimo del lavoro", () => {
    const filters = interruptedWorkFilters(1_000_000_000_000);
    expect(1_000_000_000_000 - filters.runs.started.olderThan.getTime()).toBe(RUN_STALE_MS);
    expect(RUN_STALE_MS).toBeGreaterThanOrEqual(30 * MINUTE);
    expect(TEAM_TURN_STALE_MS).toBeGreaterThanOrEqual(30 * MINUTE);
    expect(TEAM_TASK_STALE_MS).toBeGreaterThanOrEqual(20 * MINUTE);
    expect(ANALYSIS_STALE_MS).toBeGreaterThan(30 * MINUTE);
  });
});
