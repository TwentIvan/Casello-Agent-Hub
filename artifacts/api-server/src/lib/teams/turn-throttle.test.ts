import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { asc, eq } from "drizzle-orm";
import { db, pool, appsTable, teamInstancesTable, teamTurnsTable, usersTable, type InstanceRoleData, type TeamTurnReason } from "@workspace/db";
import { listEvents } from "./events";
import { resumeDeferredTurns } from "./stalled";
import { enqueueTurnReason, setOnTurnQueued } from "./turn-queue";
import { pumpTurn, settleTurnExecutions } from "./turn-runner";
import { AUTO_TURN_THROTTLE_BULLETIN, AUTO_TURN_WINDOW_MS, MAX_AUTO_TURNS_PER_HOUR, isAutomaticTurn } from "./turn-throttle";

// Tetto orario dei turni automatici del capo (revisione I22): oltre il tetto il turno resta in coda, un evento una volta per
// finestra, un messaggio dell'utente lo fa partire subito, il giro periodico lo riprende quando la finestra si libera. Il capo
// non ha un modello: un turno avviato fallisce subito («scegli un modello»), senza chiamare provider.

let userId: number;
let appId: number;

const role = (over: Partial<InstanceRoleData> = {}): InstanceRoleData => ({
  key: "capo",
  name: "Capo",
  task: "Coordina.",
  isLead: true,
  runsOn: "cloud",
  aiModelId: null,
  tools: [],
  skills: [],
  localSkills: [],
  ...over,
});

async function seedTeam(): Promise<number> {
  const [row] = await db
    .insert(teamInstancesTable)
    .values({ name: "Squadra WI", refAppId: appId, refType: "wi", refId: "1174", refTitle: "WI 1174", status: "active", roles: [role()], createdBy: userId, activatedBy: userId })
    .returning();
  return row!.id;
}

/** `n` turni conclusi con i motivi indicati, avviati `agoMs` fa. */
async function seedStartedTurns(instanceId: number, n: number, reasons: TeamTurnReason[], agoMs = 10 * 60_000): Promise<void> {
  const at = new Date(Date.now() - agoMs);
  for (let i = 0; i < n; i++) {
    await db.insert(teamTurnsTable).values({ instanceId, reasons, status: "done", startedAt: at, finishedAt: at, promptTokens: 10, completionTokens: 5 });
  }
}

const turns = (instanceId: number) => db.select().from(teamTurnsTable).where(eq(teamTurnsTable.instanceId, instanceId)).orderBy(asc(teamTurnsTable.id));
const queued = async (instanceId: number) => (await turns(instanceId)).filter((t) => t.status === "queued");
const throttleEvents = async (instanceId: number) => (await listEvents(instanceId)).filter((e) => e.type === "bloccato" && e.bulletin === AUTO_TURN_THROTTLE_BULLETIN);

beforeEach(async () => {
  // I turni partono solo quando il test chiama pumpTurn
  setOnTurnQueued(() => {});
  await pool.query("TRUNCATE users, apps, team_instances RESTART IDENTITY CASCADE");
  const [u] = await db.insert(usersTable).values({ email: "capo@example.com", name: "Ivan" }).returning();
  userId = u!.id;
  const [app] = await db.insert(appsTable).values({ name: "The Hub Up", slug: "hub-up", baseUrl: "https://hub.example" }).returning();
  appId = app!.id;
});

afterEach(async () => {
  await settleTurnExecutions();
});

afterAll(async () => {
  await pool.query("TRUNCATE users, apps, team_instances RESTART IDENTITY CASCADE");
});

describe("isAutomaticTurn", () => {
  it("automatico: nessun messaggio dell'utente né decisione (sollecito e ritento compresi)", () => {
    expect(isAutomaticTurn([{ type: "task_finished", taskId: 1 }])).toBe(true);
    expect(isAutomaticTurn([{ type: "nudge" }, { type: "retry" }])).toBe(true);
    expect(isAutomaticTurn([{ type: "ci_finished", taskCodeId: 1, outcome: "failure" }, { type: "restart" }])).toBe(true);
  });

  it("non automatico: un messaggio dell'utente o una sua decisione tra i motivi", () => {
    expect(isAutomaticTurn([{ type: "nudge" }, { type: "request", text: "vai", source: "user" }])).toBe(false);
    expect(isAutomaticTurn([{ type: "decision", number: 3, outcome: "approved", note: null }])).toBe(false);
    expect(isAutomaticTurn([{ type: "request", text: "Il piano è stato modificato", source: "system" }])).toBe(false);
    // Turni salvati prima del campo `source`: si trattano come messaggi dell'utente
    expect(isAutomaticTurn([{ type: "request", text: "vai" }])).toBe(false);
  });
});

describe("tetto orario dei turni automatici", () => {
  it(`oltre ${MAX_AUTO_TURNS_PER_HOUR} turni automatici nell'ultima ora il turno resta in coda, con un solo evento`, async () => {
    const id = await seedTeam();
    await seedStartedTurns(id, MAX_AUTO_TURNS_PER_HOUR, [{ type: "task_finished", taskId: 1 }]);
    await enqueueTurnReason(id, { type: "nudge" });
    expect(await pumpTurn(id)).toBeNull();
    expect(await queued(id)).toHaveLength(1);
    expect(await throttleEvents(id)).toHaveLength(1);
    // Un altro tentativo (giro periodico, motivo nuovo) nella stessa finestra: niente turno, niente secondo evento
    await enqueueTurnReason(id, { type: "retry" });
    expect(await pumpTurn(id)).toBeNull();
    expect(await queued(id)).toHaveLength(1);
    expect(await throttleEvents(id)).toHaveLength(1);
  });

  it("i turni dell'utente non contano e sotto il tetto il turno automatico parte", async () => {
    const id = await seedTeam();
    await seedStartedTurns(id, MAX_AUTO_TURNS_PER_HOUR - 1, [{ type: "task_finished", taskId: 1 }]);
    await seedStartedTurns(id, 5, [{ type: "request", text: "vai", source: "user" }]);
    await seedStartedTurns(id, 5, [{ type: "decision", number: 1, outcome: "approved", note: null }]);
    await enqueueTurnReason(id, { type: "nudge" });
    expect(await pumpTurn(id)).not.toBeNull();
    await settleTurnExecutions();
    expect(await queued(id)).toHaveLength(0);
    expect(await throttleEvents(id)).toHaveLength(0);
  });

  it("i turni avviati più di un'ora fa non contano", async () => {
    const id = await seedTeam();
    await seedStartedTurns(id, MAX_AUTO_TURNS_PER_HOUR, [{ type: "task_finished", taskId: 1 }], AUTO_TURN_WINDOW_MS + 60_000);
    await enqueueTurnReason(id, { type: "nudge" });
    expect(await pumpTurn(id)).not.toBeNull();
  });

  it("un messaggio dell'utente aggiunto al turno rimandato lo fa partire subito", async () => {
    const id = await seedTeam();
    await seedStartedTurns(id, MAX_AUTO_TURNS_PER_HOUR, [{ type: "task_finished", taskId: 1 }]);
    await enqueueTurnReason(id, { type: "nudge" });
    expect(await pumpTurn(id)).toBeNull();
    await enqueueTurnReason(id, { type: "request", text: "riparti", source: "user" });
    const started = await pumpTurn(id);
    expect(started?.reasons).toEqual([{ type: "nudge" }, { type: "request", text: "riparti", source: "user" }]);
    await settleTurnExecutions();
    expect(await queued(id)).toHaveLength(0);
  });

  it("con un turno in corso il turno in coda aspetta senza evento (resta un solo queued e un solo running)", async () => {
    const id = await seedTeam();
    await seedStartedTurns(id, MAX_AUTO_TURNS_PER_HOUR, [{ type: "task_finished", taskId: 1 }]);
    await db.insert(teamTurnsTable).values({ instanceId: id, reasons: [{ type: "restart" }], status: "running", startedAt: new Date() });
    await enqueueTurnReason(id, { type: "nudge" });
    expect(await pumpTurn(id)).toBeNull();
    expect(await throttleEvents(id)).toHaveLength(0);
    expect((await turns(id)).filter((t) => t.status === "running")).toHaveLength(1);
    expect(await queued(id)).toHaveLength(1);
  });

  it("il giro periodico riprende il turno rimandato quando la finestra si libera", async () => {
    const id = await seedTeam();
    await seedStartedTurns(id, MAX_AUTO_TURNS_PER_HOUR, [{ type: "task_finished", taskId: 1 }]);
    await enqueueTurnReason(id, { type: "nudge" });
    expect(await resumeDeferredTurns()).toBe(0);
    expect(await queued(id)).toHaveLength(1);
    // Passata l'ora (turni avviati più di un'ora fa): il giro lo fa partire senza l'utente
    await db.update(teamTurnsTable).set({ startedAt: new Date(Date.now() - AUTO_TURN_WINDOW_MS - 60_000) }).where(eq(teamTurnsTable.status, "done"));
    expect(await resumeDeferredTurns()).toBe(1);
    await settleTurnExecutions();
    expect(await queued(id)).toHaveLength(0);
    expect(await throttleEvents(id)).toHaveLength(1);
  });
});
