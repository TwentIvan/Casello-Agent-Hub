import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { db, pool, appsTable, teamInstancesTable, teamTasksTable, usersTable, type InstanceRoleData } from "@workspace/db";
import {
  LEAD_MESSAGES,
  LEAD_TOOLS,
  MAX_ENV_FAILURES_PER_HOUR,
  MAX_TASK_RUNS_PER_DAY,
  leadToolHandler,
  type LeadContext,
} from "./lead-tools";
import { getPlan, patchPlan, writePlanVersion } from "./plan";

// Freni del capo (revisione I22): esecuzioni d'ambiente per ora e totali per giorno di un compito del PLAN, tentativo
// concesso da un messaggio dell'utente, `aggiorna_piano` che non riporta un compito finito a `planned`. L'analista gira
// sul nodo: un compito assegnato resta `waiting_node` e nessun modello viene chiamato.

const HOUR = 60 * 60_000;
const ENV_OUTCOME = "accesso al repository non disponibile";

let userId: number;
let appId: number;

const role = (over: Partial<InstanceRoleData> = {}): InstanceRoleData => ({
  key: "analista",
  name: "Analista",
  task: "Analizza i work item.",
  isLead: false,
  runsOn: "node",
  aiModelId: null,
  tools: [],
  skills: [],
  localSkills: [],
  ...over,
});

type PlanTaskStatus = "planned" | "done" | "blocked" | "failed";

async function seedTeam(taskStatus: PlanTaskStatus = "blocked"): Promise<number> {
  const [row] = await db
    .insert(teamInstancesTable)
    .values({
      name: "Squadra WI",
      refAppId: appId,
      refType: "wi",
      refId: "1174",
      refTitle: "WI 1174",
      status: "active",
      roles: [role({ key: "capo", name: "Capo", isLead: true, runsOn: "cloud" }), role()],
      createdBy: userId,
      activatedBy: userId,
    })
    .returning();
  await writePlanVersion(
    row!.id,
    {
      objective: "Chiudere il WI 1174",
      constraints: [],
      openPoints: [],
      manualActions: [],
      tasks: [{ id: "t1", title: "Analisi del WI", roleKey: "analista", instructions: "Analizza", status: taskStatus, outcome: null }],
    },
    "approved",
  );
  return row!.id;
}

/** Esecuzione chiusa del compito t1, creata e finita `agoMs` fa. */
async function seedExecution(
  instanceId: number,
  over: { status?: "done" | "failed" | "blocked" | "cancelled"; outcome?: string | null; error?: string | null; agoMs?: number } = {},
): Promise<void> {
  const at = new Date(Date.now() - (over.agoMs ?? 60_000));
  await db.insert(teamTasksTable).values({
    instanceId,
    planTaskId: "t1",
    roleKey: "analista",
    instructions: "Analizza",
    status: over.status ?? "blocked",
    outcome: over.outcome === undefined ? ENV_OUTCOME : over.outcome,
    error: over.error ?? null,
    createdAt: at,
    startedAt: at,
    finishedAt: at,
  });
}

const tool = (name: string) => LEAD_TOOLS.find((t) => t.name === name)!;
const ctx = (instanceId: number, over: Partial<LeadContext> = {}): LeadContext => ({
  instanceId,
  userId,
  teamName: "Squadra WI",
  roleKeys: ["capo", "analista"],
  ...over,
});
const assign = (c: LeadContext) => leadToolHandler(c)(tool("assegna_compito"), { taskId: "t1" });
const executions = (instanceId: number) => db.select().from(teamTasksTable).where(eq(teamTasksTable.instanceId, instanceId));

beforeEach(async () => {
  await pool.query("TRUNCATE users, apps, team_instances RESTART IDENTITY CASCADE");
  const [u] = await db.insert(usersTable).values({ email: "capo@example.com", name: "Ivan" }).returning();
  userId = u!.id;
  const [app] = await db.insert(appsTable).values({ name: "The Hub Up", slug: "hub-up", baseUrl: "https://hub.example" }).returning();
  appId = app!.id;
});

afterAll(async () => {
  await pool.query("TRUNCATE users, apps, team_instances RESTART IDENTITY CASCADE");
});

describe("assegna_compito: esecuzioni fermate dall'ambiente", () => {
  it(`dopo ${MAX_ENV_FAILURES_PER_HOUR} fallimenti d'ambiente nell'ultima ora rifiuta con il messaggio fisso`, async () => {
    const id = await seedTeam();
    for (let i = 0; i < MAX_ENV_FAILURES_PER_HOUR; i++) await seedExecution(id);
    const result = await assign(ctx(id));
    expect(result).toEqual({ ok: false, content: LEAD_MESSAGES.tooManyEnvFailures });
    expect(await executions(id)).toHaveLength(MAX_ENV_FAILURES_PER_HOUR);
  });

  it("conta anche l'errore d'ambiente (non solo l'esito) e i compiti `failed`", async () => {
    const id = await seedTeam();
    await seedExecution(id, { status: "failed", outcome: null, error: "nodo non più raggiungibile" });
    await seedExecution(id, { status: "failed", outcome: "Claude Code non avviabile: manca il login" });
    await seedExecution(id);
    expect(await assign(ctx(id))).toEqual({ ok: false, content: LEAD_MESSAGES.tooManyEnvFailures });
  });

  it("i fallimenti d'ambiente di più di un'ora fa, quelli non d'ambiente e le esecuzioni annullate non contano", async () => {
    const id = await seedTeam();
    await seedExecution(id, { agoMs: 2 * HOUR });
    await seedExecution(id, { agoMs: 2 * HOUR });
    await seedExecution(id);
    await seedExecution(id, { status: "cancelled" });
    await seedExecution(id, { status: "done", outcome: "fatto" });
    const result = await assign(ctx(id));
    expect(result.ok).toBe(true);
    expect(result.content).toMatch(/^compito t1 assegnato/);
  });
});

describe("assegna_compito: esecuzioni nelle ultime 24 ore", () => {
  it(`dopo ${MAX_TASK_RUNS_PER_DAY} esecuzioni in 24 ore, qualunque esito, rifiuta con il messaggio fisso`, async () => {
    const id = await seedTeam();
    for (let i = 0; i < MAX_TASK_RUNS_PER_DAY; i++) await seedExecution(id, { status: i % 2 === 0 ? "done" : "blocked", outcome: "esito", agoMs: 3 * HOUR });
    expect(await assign(ctx(id))).toEqual({ ok: false, content: LEAD_MESSAGES.tooManyRuns });
  });

  it("le esecuzioni annullate e quelle di più di 24 ore fa non contano", async () => {
    const id = await seedTeam();
    for (let i = 0; i < MAX_TASK_RUNS_PER_DAY - 1; i++) await seedExecution(id, { status: "done", outcome: "esito", agoMs: 3 * HOUR });
    await seedExecution(id, { status: "cancelled", outcome: null, agoMs: 3 * HOUR });
    await seedExecution(id, { status: "done", outcome: "esito", agoMs: 25 * HOUR });
    expect((await assign(ctx(id))).ok).toBe(true);
  });
});

describe("assegna_compito: un messaggio dell'utente concede un tentativo", () => {
  it("nel turno dell'utente il compito si riassegna una volta, poi i freni tornano a valere; il turno dopo ne concede un altro", async () => {
    const id = await seedTeam();
    for (let i = 0; i < MAX_TASK_RUNS_PER_DAY; i++) await seedExecution(id, { agoMs: 30 * 60_000 });
    // Un handler per turno, come in turn-runner
    const turn = leadToolHandler(ctx(id, { userRequested: true }));
    const first = await turn(tool("assegna_compito"), { taskId: "t1" });
    expect(first.ok).toBe(true);
    // L'esecuzione concessa finisce subito per l'ambiente, ancora dentro lo stesso turno: niente secondo tentativo
    const closeWaiting = async () => {
      await db.update(teamTasksTable).set({ status: "blocked", outcome: ENV_OUTCOME, finishedAt: new Date() }).where(eq(teamTasksTable.status, "waiting_node"));
      await patchPlan(id, { tasks: [{ id: "t1", status: "blocked", outcome: ENV_OUTCOME }] });
    };
    await closeWaiting();
    expect(await turn(tool("assegna_compito"), { taskId: "t1" })).toEqual({ ok: false, content: LEAD_MESSAGES.tooManyEnvFailures });
    expect(await executions(id)).toHaveLength(MAX_TASK_RUNS_PER_DAY + 1);

    // Turno automatico dopo: i freni valgono
    expect(await assign(ctx(id))).toEqual({ ok: false, content: LEAD_MESSAGES.tooManyEnvFailures });
    // Un nuovo messaggio dell'utente è un nuovo turno: un altro tentativo
    expect((await assign(ctx(id, { userRequested: true }))).ok).toBe(true);
    await closeWaiting();
    expect(await executions(id)).toHaveLength(MAX_TASK_RUNS_PER_DAY + 2);
  });

  it("senza messaggio dell'utente il tetto delle 24 ore vale", async () => {
    const id = await seedTeam();
    for (let i = 0; i < MAX_TASK_RUNS_PER_DAY; i++) await seedExecution(id, { status: "done", outcome: "esito", agoMs: 3 * HOUR });
    expect(await assign(ctx(id))).toEqual({ ok: false, content: LEAD_MESSAGES.tooManyRuns });
    expect((await assign(ctx(id, { userRequested: true }))).ok).toBe(true);
  });
});

describe("aggiorna_piano", () => {
  it.each(["planned", "blocked", "failed"] as const)("un compito finito non torna `%s`: messaggio fisso e PLAN invariato", async (status) => {
    const id = await seedTeam("done");
    const result = await leadToolHandler(ctx(id))(tool("aggiorna_piano"), { tasks: [{ id: "t1", status }] });
    expect(result).toEqual({ ok: false, content: LEAD_MESSAGES.taskAlreadyDone("t1") });
    expect((await getPlan(id)).tasks[0]).toMatchObject({ id: "t1", status: "done" });
  });

  it("su un compito finito si cambia l'esito; gli altri cambi di stato restano ammessi", async () => {
    const done = await seedTeam("done");
    expect((await leadToolHandler(ctx(done))(tool("aggiorna_piano"), { tasks: [{ id: "t1", status: "done", outcome: "rivisto" }] })).ok).toBe(true);
    expect((await getPlan(done)).tasks[0]).toMatchObject({ status: "done", outcome: "rivisto" });
    const blocked = await seedTeam("blocked");
    expect((await leadToolHandler(ctx(blocked))(tool("aggiorna_piano"), { tasks: [{ id: "t1", status: "planned" }] })).ok).toBe(true);
    expect((await leadToolHandler(ctx(blocked))(tool("aggiorna_piano"), { tasks: [{ id: "t1", status: "done", outcome: "fatto a mano" }] })).ok).toBe(true);
    expect((await getPlan(blocked)).tasks[0]).toMatchObject({ status: "done" });
  });
});
