import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { appsTable, db, pool, teamEventsTable, teamInstancesTable, teamTasksTable, teamTurnsTable, usersTable } from "@workspace/db";
import { getPlan, writePlanVersion, type PlanTask } from "./plan";
import { RECONCILE_AFTER_MS, reconcileStuckTasks } from "./task-reconcile";

// Riconciliatore: compito chiuso in `team_tasks` ma rimasto `running` o `waiting_node` nel PLAN (PGlite, orologio esplicito)

const T0 = new Date("2026-12-20T10:00:00Z");
const at = (ms: number) => new Date(T0.getTime() + ms);
const MIN = 60_000;
let instanceId: number;

const planTask = (id: string, status: PlanTask["status"]): PlanTask => ({ id, title: `Compito ${id}`, roleKey: "dev", instructions: "", status, outcome: null });

async function seedPlan(tasks: PlanTask[]): Promise<void> {
  await writePlanVersion(instanceId, { objective: "o", constraints: [], openPoints: [], manualActions: [], tasks }, "approved");
}

async function execution(planTaskId: string, over: Partial<typeof teamTasksTable.$inferInsert> = {}): Promise<number> {
  const [row] = await db
    .insert(teamTasksTable)
    .values({ instanceId, planTaskId, roleKey: "dev", instructions: "", status: "done", outcome: "fatto", finishedAt: T0, ...over })
    .returning();
  return row!.id;
}

const events = async () => (await db.select().from(teamEventsTable).where(eq(teamEventsTable.instanceId, instanceId))).sort((a, b) => a.id - b.id);
const reasons = async () => (await db.select().from(teamTurnsTable).where(eq(teamTurnsTable.instanceId, instanceId))).flatMap((t) => t.reasons);
const planOf = async (id: string) => (await getPlan(instanceId)).tasks.find((t) => t.id === id)!;

afterAll(async () => {
  await pool.query("TRUNCATE users, apps, team_instances RESTART IDENTITY CASCADE");
});

beforeEach(async () => {
  await pool.query("TRUNCATE users, apps, team_instances RESTART IDENTITY CASCADE");
  const [u] = await db.insert(usersTable).values({ email: "capo@example.com", name: "Ivan" }).returning();
  const [app] = await db.insert(appsTable).values({ name: "Mister", slug: "mister", baseUrl: "https://mister.example" }).returning();
  const [inst] = await db
    .insert(teamInstancesTable)
    .values({ name: "Squadra", refAppId: app!.id, refType: "wi", refId: "1", refTitle: "WI 1", status: "active", roles: [], createdBy: u!.id, activatedBy: u!.id })
    .returning();
  instanceId = inst!.id;
});

describe("riconciliatore dei compiti chiusi", () => {
  it("PLAN running e ultima esecuzione done da oltre 2 minuti: PLAN done con l'esito, evento e turno del capo, una volta sola", async () => {
    await seedPlan([planTask("t1", "running"), planTask("t2", "planned")]);
    const taskId = await execution("t1");

    expect(await reconcileStuckTasks(at(RECONCILE_AFTER_MS + 1000))).toBe(1);
    expect(await reconcileStuckTasks(at(10 * MIN))).toBe(0);

    expect(await planOf("t1")).toMatchObject({ status: "done", outcome: "fatto" });
    expect(await planOf("t2")).toMatchObject({ status: "planned" });
    const ev = await events();
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ type: "compito_finito", taskId, bulletin: "Compito t1 (dev) fatto: fatto" });
    expect(await reasons()).toEqual([{ type: "task_finished", taskId }]);
  });

  it("esecuzione chiusa da meno di 2 minuti: la chiusura normale è forse ancora in corso, nulla", async () => {
    await seedPlan([planTask("t1", "running")]);
    await execution("t1");
    expect(await reconcileStuckTasks(at(RECONCILE_AFTER_MS - 1000))).toBe(0);
    expect(await planOf("t1")).toMatchObject({ status: "running" });
    expect(await events()).toHaveLength(0);
    expect(await reasons()).toEqual([]);
  });

  it("un'esecuzione ancora attiva (in coda, in corso o in attesa del nodo): nulla", async () => {
    await seedPlan([planTask("t1", "running"), planTask("t2", "waiting_node"), planTask("t3", "running")]);
    await execution("t1");
    await execution("t1", { status: "running", outcome: null, finishedAt: null });
    await execution("t2", { status: "waiting_node", outcome: null, finishedAt: null });
    await execution("t3");
    await execution("t3", { status: "queued", outcome: null, finishedAt: null });
    expect(await reconcileStuckTasks(at(10 * MIN))).toBe(0);
    expect(await events()).toHaveLength(0);
  });

  it("vale l'ultima esecuzione: blocked e failed restano tali, cancelled diventa failed, anche da waiting_node", async () => {
    await seedPlan([planTask("t1", "running"), planTask("t2", "waiting_node"), planTask("t3", "running")]);
    await execution("t1", { status: "failed", outcome: "primo tentativo", error: "primo tentativo" });
    const blocked = await execution("t1", { status: "blocked", outcome: "manca un dato", error: null });
    const cancelled = await execution("t2", { status: "cancelled", outcome: "annullato" });
    const failed = await execution("t3", { status: "failed", outcome: "errore del modello", error: "errore del modello" });

    expect(await reconcileStuckTasks(at(10 * MIN))).toBe(3);

    expect(await planOf("t1")).toMatchObject({ status: "blocked", outcome: "manca un dato" });
    expect(await planOf("t2")).toMatchObject({ status: "failed", outcome: "annullato" });
    expect(await planOf("t3")).toMatchObject({ status: "failed", outcome: "errore del modello" });
    const ev = await events();
    expect(ev.map((e) => [e.type, e.taskId])).toEqual([
      ["bloccato", blocked],
      ["bloccato", cancelled],
      ["bloccato", failed],
    ]);
    expect(ev[2]!.detail).toBe("errore del modello");
    expect(await reasons()).toEqual([
      { type: "task_finished", taskId: blocked },
      { type: "task_finished", taskId: cancelled },
      { type: "task_finished", taskId: failed },
    ]);
  });

  it("compito senza esecuzioni, compito non più in corso nel PLAN, squadra non attiva: nulla", async () => {
    await seedPlan([planTask("t1", "running"), planTask("t2", "planned"), planTask("t3", "blocked")]);
    await execution("t2");
    await execution("t3");
    expect(await reconcileStuckTasks(at(10 * MIN))).toBe(0);

    await execution("t1");
    await db.update(teamInstancesTable).set({ status: "closed" }).where(eq(teamInstancesTable.id, instanceId));
    expect(await reconcileStuckTasks(at(10 * MIN))).toBe(0);
    expect(await planOf("t1")).toMatchObject({ status: "running" });
    expect(await events()).toHaveLength(0);
  });
});
