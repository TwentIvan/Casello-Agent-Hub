import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { and, eq, isNotNull } from "drizzle-orm";
import {
  db,
  pool,
  nodeTurnsTable,
  agentsTable,
  analysesTable,
  appsTable,
  planConversationsTable,
  planMessagesTable,
  runsTable,
  teamEventsTable,
  teamInstancesTable,
  teamTasksTable,
  teamTurnsTable,
  usersTable,
  type InstanceRoleData,
} from "@workspace/db";
import {
  SHUTDOWN_TIMEOUT_MS,
  closeLiveWork,
  createShutdownHandler,
  emptyCounts,
  stopOnShutdown,
  stopRegisteredTimers,
  type ShutdownDeps,
} from "./shutdown";
import { isShuttingDown, markShuttingDown, resetShuttingDownForTests } from "./shutdown-state";
import { trackLiveWork } from "./live-work";
import { USER_TOKEN_LOST } from "./run-executor";
import { clearUserToken, setUserToken } from "./user-tokens";
import { TASK_MESSAGES, pumpTasks } from "./teams/task-runner";
import { getPlan, writePlanVersion } from "./teams/plan";
import { pumpTurn } from "./teams/turn-runner";
import { registerAnalysisAbort, releaseAnalysisAbort } from "./architect/abort";
import { trackTurn } from "./stale-turns";
import { INTERRUPTED_TURN_MESSAGE } from "./plan-chat/run-turn";
import { forgetPendingToken, waitTurn } from "./node-turns/queue";
import { queueSample, seedNodeTurnSetup } from "../../test/node-turn-fixture";

afterEach(() => resetShuttingDownForTests());

// ─── Sequenza (dipendenze finte) ─────────────────────────────────────────────

function fakeDeps(over: Partial<ShutdownDeps> = {}) {
  const calls: string[] = [];
  const exits: number[] = [];
  const deps: ShutdownDeps = {
    stopTimers: () => calls.push("timers"),
    closeServer: () => calls.push("server"),
    closeConnections: () => calls.push("connections"),
    closeLiveWork: async ({ bootstraps }) => {
      calls.push(bootstraps ? "live:final" : "live:first");
      return { ...emptyCounts(), runs: 1 };
    },
    externalWorkInFlight: () => 0,
    exit: (code) => {
      calls.push(`exit:${code}`);
      exits.push(code);
    },
    timeoutMs: 400,
    finalPassMs: 100,
    pollMs: 5,
    ...over,
  };
  return { deps, calls, exits };
}

describe("sequenza di spegnimento", () => {
  it("smette di prendere lavoro, chiude quello in volo due volte, poi le connessioni ed esce con 0", async () => {
    const { deps, calls } = fakeDeps();
    const handler = createShutdownHandler(deps);
    expect(isShuttingDown()).toBe(false);
    await handler("SIGTERM");
    expect(isShuttingDown()).toBe(true);
    expect(calls).toEqual(["timers", "server", "live:first", "live:final", "connections", "exit:0"]);
  });

  it("aspetta le voci in esecuzione prima della seconda passata", async () => {
    let inFlight = 1;
    setTimeout(() => (inFlight = 0), 60);
    const { deps, calls } = fakeDeps({ externalWorkInFlight: () => inFlight });
    const t0 = Date.now();
    await createShutdownHandler(deps)("SIGTERM");
    expect(Date.now() - t0).toBeGreaterThanOrEqual(50);
    expect(calls.at(-1)).toBe("exit:0");
  });

  it("voci che non finiscono: smette di aspettare in tempo per la seconda passata", async () => {
    const { deps, calls } = fakeDeps({ externalWorkInFlight: () => 1 });
    const t0 = Date.now();
    await createShutdownHandler(deps)("SIGTERM");
    const elapsed = Date.now() - t0;
    expect(elapsed).toBeGreaterThanOrEqual(290);
    expect(elapsed).toBeLessThan(400);
    expect(calls).toEqual(["timers", "server", "live:first", "live:final", "connections", "exit:0"]);
  });

  it("un secondo segnale esce subito con 1", async () => {
    let release!: () => void;
    const { deps, exits } = fakeDeps({
      closeLiveWork: () => new Promise((resolve) => (release = () => resolve(emptyCounts()))),
      timeoutMs: 10_000,
    });
    const handler = createShutdownHandler(deps);
    const first = handler("SIGTERM");
    await handler("SIGINT");
    expect(exits).toEqual([1]);
    release();
    await first;
    // Già uscito: la sequenza non esce una seconda volta
    expect(exits).toEqual([1]);
  });

  it("un DB che non risponde non tiene acceso il processo oltre il tempo massimo", async () => {
    const { deps, calls, exits } = fakeDeps({ closeLiveWork: () => new Promise(() => {}), timeoutMs: 80 });
    void createShutdownHandler(deps)("SIGTERM");
    await new Promise((r) => setTimeout(r, 150));
    expect(exits).toEqual([0]);
    expect(calls).toContain("connections");
  });

  it("un passo che lancia non ferma gli altri", async () => {
    const { deps, calls } = fakeDeps({
      stopTimers: () => {
        throw new Error("x");
      },
      closeLiveWork: async () => Promise.reject(new Error("db")),
    });
    await createShutdownHandler(deps)("SIGTERM");
    expect(calls).toEqual(["server", "connections", "exit:0"]);
  });

  it("il tempo massimo sta sotto i 10 s di grazia di Docker", () => {
    expect(SHUTDOWN_TIMEOUT_MS).toBeLessThan(10_000);
  });
});

describe("giri periodici", () => {
  it("si fermano allo spegnimento; uno registrato dopo si ferma subito", () => {
    const stopped: string[] = [];
    stopOnShutdown(() => stopped.push("a"));
    stopOnShutdown(() => {
      throw new Error("x");
    });
    stopOnShutdown(() => stopped.push("b"));
    stopRegisteredTimers();
    expect(stopped).toEqual(["a", "b"]);
    stopRegisteredTimers();
    expect(stopped).toEqual(["a", "b"]);
  });
});

// ─── Lavoro in volo (DB) ─────────────────────────────────────────────────────

let userId: number;
let appId: number;
let agentId: number;

const truncate = () => pool.query("TRUNCATE users, apps, ai_accounts, team_instances RESTART IDENTITY CASCADE");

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

/** Esecuzione finta registrata come viva in questo processo: aspetta l'interruzione. */
function holdLive(kind: "teamTurn" | "teamTask", id: number) {
  let aborted!: Promise<boolean>;
  const done = trackLiveWork(kind, id, (signal) => {
    aborted = new Promise((resolve) => signal.addEventListener("abort", () => resolve(true), { once: true }));
    return aborted;
  });
  return { aborted: () => aborted, done };
}

describe("chiusura del lavoro in volo", () => {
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

  it("turni e compiti di questo processo: chiusi come dopo un riavvio e interrotti; quelli altrui restano; nulla riparte qui", async () => {
    const mine = await seedTeam();
    const other = await seedTeam();
    const insertTask = async (instanceId: number, planTaskId: string) =>
      (await db.insert(teamTasksTable).values({ instanceId, planTaskId, roleKey: "analista", instructions: "", status: "running", startedAt: new Date() }).returning())[0]!.id;
    const insertTurn = async (instanceId: number) =>
      (await db.insert(teamTurnsTable).values({ instanceId, status: "running", startedAt: new Date() }).returning())[0]!.id;
    const myTask = await insertTask(mine, "t1");
    const myTurn = await insertTurn(mine);
    // Compito in coda della stessa squadra: non deve partire in questo processo
    await db.insert(teamTasksTable).values({ instanceId: mine, planTaskId: "t2", roleKey: "analista", instructions: "", status: "queued" });
    const otherTask = await insertTask(other, "t1");
    const otherTurn = await insertTurn(other);

    const task = holdLive("teamTask", myTask);
    const turn = holdLive("teamTurn", myTurn);
    // Lo stato di spegnimento lo accende il gestore: qui a mano, come farebbe lui prima della chiusura
    markShuttingDown();

    const counts = await closeLiveWork({ bootstraps: false });
    expect(counts).toMatchObject({ teamTasks: 1, teamTurns: 1 });
    expect(await task.aborted()).toBe(true);
    expect(await turn.aborted()).toBe(true);
    await Promise.all([task.done, turn.done]);

    const taskRow = async (id: number) => (await db.select().from(teamTasksTable).where(eq(teamTasksTable.id, id)))[0]!;
    const turnRow = async (id: number) => (await db.select().from(teamTurnsTable).where(eq(teamTurnsTable.id, id)))[0]!;
    expect(await taskRow(myTask)).toMatchObject({ status: "failed", error: TASK_MESSAGES.interrupted });
    expect(await turnRow(myTurn)).toMatchObject({ status: "failed", error: TASK_MESSAGES.interrupted });
    expect((await taskRow(otherTask)).status).toBe("running");
    expect((await turnRow(otherTurn)).status).toBe("running");
    expect((await getPlan(mine)).tasks.find((t) => t.id === "t1")).toMatchObject({ status: "failed", outcome: TASK_MESSAGES.interrupted });
    const events = await db.select().from(teamEventsTable).where(eq(teamEventsTable.instanceId, mine));
    expect(events.map((e) => e.type)).toEqual(["interrotto", "interrotto"]);

    // Il turno `restart` resta in coda per il container nuovo, e così il compito in coda
    expect(await pumpTurn(mine)).toBeNull();
    expect(await pumpTasks(mine)).toEqual([]);
    const queuedTurns = await db.select().from(teamTurnsTable).where(and(eq(teamTurnsTable.instanceId, mine), eq(teamTurnsTable.status, "queued")));
    expect(queuedTurns.map((t) => t.reasons)).toEqual([[{ type: "restart" }]]);
    const queuedTasks = await db.select().from(teamTasksTable).where(and(eq(teamTasksTable.instanceId, mine), eq(teamTasksTable.status, "queued")));
    expect(queuedTasks).toHaveLength(1);

    // Seconda passata: niente di nuovo da chiudere
    expect(await closeLiveWork({ bootstraps: true })).toEqual(emptyCounts());
  });

  it("run in coda con il token utente tenuto qui: fallite subito; le altre restano in coda", async () => {
    const insertRun = async (values: Partial<typeof runsTable.$inferInsert>) =>
      (await db.insert(runsTable).values({ agentId, input: "x", ...values }).returning())[0]!.id;
    const held = await insertRun({ hasUserToken: true });
    const plain = await insertRun({});
    setUserToken(held, "token");
    try {
      const counts = await closeLiveWork({ bootstraps: false });
      expect(counts.runsUserTokenLost).toBe(1);
    } finally {
      clearUserToken(held);
    }
    const run = async (id: number) => (await db.select().from(runsTable).where(eq(runsTable.id, id)))[0]!;
    expect(await run(held)).toMatchObject({ status: "failed", errorMessage: USER_TOKEN_LOST });
    expect((await run(plain)).status).toBe("pending");
  });

  it("analisi e turno di chat di questo processo: chiusi e interrotti; il messaggio in coda resta", async () => {
    const insertAnalysis = async () =>
      (
        await db
          .insert(analysesTable)
          .values({ appId, model: "m", sources: { code: null, openapi: null, mcp: false, description: false } as never, maxTokens: 1000, executor: "cloud", status: "running" })
          .returning()
      )[0]!.id;
    const mineAnalysis = await insertAnalysis();
    const signal = registerAnalysisAbort(mineAnalysis);
    const [conv] = await db
      .insert(planConversationsTable)
      .values({ appId, analysisId: mineAnalysis, userId, title: "t", turnStatus: "running" })
      .returning();
    await db.insert(planMessagesTable).values({ conversationId: conv!.id, role: "user", content: "domanda" });
    await db.insert(planMessagesTable).values({ conversationId: conv!.id, role: "assistant", content: "" });
    await db.insert(planMessagesTable).values({ conversationId: conv!.id, role: "user", content: "dopo", queuedAt: new Date() });

    markShuttingDown();
    let chatAborted = false;
    let counts = emptyCounts();
    try {
      await trackTurn("plan", conv!.id, async (chatSignal) => {
        counts = await closeLiveWork({ bootstraps: false });
        chatAborted = chatSignal.aborted;
      });
    } finally {
      releaseAnalysisAbort(mineAnalysis);
    }
    expect(counts).toMatchObject({ analyses: 1, chatTurns: 1 });
    expect(signal.aborted).toBe(true);
    expect(chatAborted).toBe(true);

    const [analysis] = await db.select().from(analysesTable).where(eq(analysesTable.id, mineAnalysis));
    expect(analysis!.status).toBe("interrupted");
    const [c] = await db.select().from(planConversationsTable).where(eq(planConversationsTable.id, conv!.id));
    expect(c!.turnStatus).toBe("idle");
    const messages = await db.select().from(planMessagesTable).where(eq(planMessagesTable.conversationId, conv!.id)).orderBy(planMessagesTable.id);
    expect(messages.find((m) => m.role === "assistant")).toMatchObject({ content: INTERRUPTED_TURN_MESSAGE, error: true });
    // Il messaggio accodato non parte in un processo che si spegne
    const queued = await db.select().from(planMessagesTable).where(and(eq(planMessagesTable.conversationId, conv!.id), isNotNull(planMessagesTable.queuedAt)));
    expect(queued).toHaveLength(1);
  });

  it("turni del nodo di questo processo: annullati dopo la chiusura di chi li aspetta, che non li scambia per un ripiego", async () => {
    const setup = await seedNodeTurnSetup("dev@localhost");
    const instanceId = await seedTeam();
    const [turnRow] = await db.insert(teamTurnsTable).values({ instanceId, status: "running", startedAt: new Date() }).returning();
    const own = await queueSample(setup);
    const foreign = await queueSample(setup);
    // Turno accodato dall'altro processo: qui non c'è il suo token
    forgetPendingToken(foreign.turnId);

    // Il turno del capo aspetta il turno del nodo; all'esito chiude la propria riga (scrittura condizionata a `running`)
    let seen: string | null = null;
    const done = trackLiveWork("teamTurn", turnRow!.id, async (signal) => {
      const result = await waitTurn(own.turnId, signal);
      seen = result.status;
      await db
        .update(teamTurnsTable)
        .set({ status: "failed", error: "esito del nodo" })
        .where(and(eq(teamTurnsTable.id, turnRow!.id), eq(teamTurnsTable.status, "running")));
    });
    markShuttingDown();
    const counts = await closeLiveWork({ bootstraps: false });
    await done;

    expect(counts).toMatchObject({ teamTurns: 1, nodeTurns: 1 });
    expect(seen).toBe("cancelled");
    const nodeTurn = async (id: number) => (await db.select().from(nodeTurnsTable).where(eq(nodeTurnsTable.id, id)))[0]!;
    expect((await nodeTurn(own.turnId)).status).toBe("cancelled");
    expect((await nodeTurn(foreign.turnId)).status).toBe("queued");
    // La riga l'ha chiusa lo spegnimento, con il messaggio del riavvio: l'esito del nodo arrivato dopo non la cambia
    const [closed] = await db.select().from(teamTurnsTable).where(eq(teamTurnsTable.id, turnRow!.id));
    expect(closed).toMatchObject({ status: "failed", error: TASK_MESSAGES.interrupted });
  });
});
