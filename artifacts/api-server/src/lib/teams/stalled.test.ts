import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { asc, eq } from "drizzle-orm";
import {
  db,
  pool,
  aiAccountsTable,
  aiModelsTable,
  appsTable,
  evolutionCyclesTable,
  teamCodeTasksTable,
  teamInstancesTable,
  teamTasksTable,
  teamTurnStepsTable,
  teamTurnsTable,
  teamWorksTable,
  usersTable,
  type InstanceRoleData,
  type TeamTurnReason,
} from "@workspace/db";
import { encryptSecret } from "../secrets";
import { enqueuePlanItem } from "../actions/queue";
import { PROVIDER_MESSAGES } from "../ai/discovery";
import { NODE_TURN_MESSAGES } from "../node-turns/messages";
import { allowTestLoopback, startFakeProvider, type FakeChatReply, type FakeProvider } from "../../../test/fake-provider";
import { listEvents } from "./events";
import { writePlanVersion } from "./plan";
import { TASK_MESSAGES, settleTaskExecutions } from "./task-runner";
import { enqueueTurnReason, setOnTurnQueued } from "./turn-queue";
import { NUDGE_REASON_MESSAGE, RETRY_REASON_MESSAGE, pumpTurnInBackground, sendToLead, settleTurnExecutions } from "./turn-runner";
import { MODEL_CALL_ERROR_PREFIX } from "./turn-retry";
import { STALL_AFTER_MS, checkTeam, startTeamStallWatcher, watchTeamsOnce } from "./stalled";
import { createOrg } from "../../../test/org-fixtures";

// Controllo periodico delle squadre con il DB in memoria e un finto provider che recita il capo: ritento dei turni
// falliti per un errore temporaneo (I9a) e sollecito alle squadre ferme (I9b).

const MIN = 60_000;
const RATE_ERROR = `${MODEL_CALL_ERROR_PREFIX}${PROVIDER_MESSAGES.rate}`;

let fake: FakeProvider;
let leadScript: FakeChatReply[];
let restoreLoopback: () => void;
let userId: number;
let modelId: number;
let appId: number;

const text = (content: string): FakeChatReply => ({ content, toolCalls: [], usage: { prompt_tokens: 10, completion_tokens: 5 } });
const call = (name: string, args: Record<string, unknown>): FakeChatReply => ({
  content: null,
  toolCalls: [{ id: `c_${name}`, name, arguments: JSON.stringify(args) }],
  usage: { prompt_tokens: 10, completion_tokens: 5 },
});

type ChatBody = { messages: { role: string; content: string | null }[] };
const chatBodies = () => fake.requests.filter((r) => r.path === "/v1/chat/completions").map((r) => r.body as ChatBody);
const userMessages = (body: ChatBody) => body.messages.filter((m) => m.role === "user").map((m) => m.content ?? "");
const chatCount = () => chatBodies().length;

const role = (over: Partial<InstanceRoleData> = {}): InstanceRoleData => ({
  key: "analista",
  name: "Analista",
  task: "Analizza i work item.",
  isLead: false,
  runsOn: "cloud",
  aiModelId: modelId,
  tools: [],
  skills: [],
  localSkills: [],
  ...over,
});

type PlanTaskStatus = "planned" | "running" | "waiting_node" | "done" | "blocked" | "failed";

/** Squadra attiva con il PLAN approvato: t1 dell'analista nello stato indicato (default `planned`). */
async function seedActiveApproved(over: { taskStatus?: PlanTaskStatus; monthlyBudgetUsd?: string; refType?: string } = {}): Promise<number> {
  const [row] = await db
    .insert(teamInstancesTable)
    .values({
      name: "Squadra WI",
      refAppId: appId,
      refType: over.refType ?? "wi",
      refId: "1174",
      refTitle: "WI 1174",
      status: "active",
      roles: [role({ key: "capo", name: "Capo", isLead: true }), role()],
      createdBy: userId,
      activatedBy: userId,
      ...(over.monthlyBudgetUsd ? { monthlyBudgetUsd: over.monthlyBudgetUsd } : {}),
    })
    .returning();
  await writePlanVersion(
    row!.id,
    {
      objective: "Chiudere il WI 1174",
      constraints: [],
      openPoints: [],
      manualActions: [],
      tasks: [{ id: "t1", title: "Analisi del WI", roleKey: "analista", instructions: "Analizza", status: over.taskStatus ?? "planned", outcome: null }],
    },
    "approved",
  );
  return row!.id;
}

/** Turno già concluso, finito `agoMs` fa (default: adesso). */
async function seedTurn(
  instanceId: number,
  reasons: TeamTurnReason[],
  over: { status?: "done" | "failed"; error?: string | null; tokens?: number | null; agoMs?: number } = {},
): Promise<number> {
  const finishedAt = new Date(Date.now() - (over.agoMs ?? 0));
  const tokens = over.tokens === undefined ? 10 : over.tokens;
  const [row] = await db
    .insert(teamTurnsTable)
    .values({ instanceId, reasons, status: over.status ?? "done", error: over.error ?? null, promptTokens: tokens, completionTokens: tokens === null ? null : 0, finishedAt })
    .returning();
  await db.update(teamInstancesTable).set({ lastTurnAt: finishedAt }).where(eq(teamInstancesTable.id, instanceId));
  return row!.id;
}

async function settleAll(): Promise<void> {
  for (let i = 0; i < 4; i++) {
    await settleTurnExecutions();
    await settleTaskExecutions();
  }
}

const turns = (instanceId: number) => db.select().from(teamTurnsTable).where(eq(teamTurnsTable.instanceId, instanceId)).orderBy(asc(teamTurnsTable.id));
const bulletins = async (instanceId: number) => (await listEvents(instanceId)).map((e) => e.bulletin);
/** Un momento `ms` dopo adesso: le attese si contano dalla fine (vera) dell'ultimo turno. */
const later = (ms: number) => new Date(Date.now() + ms);

async function pauseCycle(instanceId: number): Promise<void> {
  await db.insert(evolutionCyclesTable).values({ appId, status: "paused", pausedReason: "fermato dall'utente", teamInstanceId: instanceId, monthlyBudgetUsd: "50.00" });
}

beforeAll(() => {
  restoreLoopback = allowTestLoopback();
  setOnTurnQueued(pumpTurnInBackground);
});
afterAll(async () => {
  setOnTurnQueued(() => {});
  restoreLoopback();
  await pool.query("TRUNCATE users, apps, ai_accounts, team_instances RESTART IDENTITY CASCADE");
});

const savedKey = process.env["CASELLO_SECRET_KEY"];

beforeEach(async () => {
  process.env["CASELLO_SECRET_KEY"] = "a".repeat(64);
  vi.spyOn(console, "log").mockImplementation(() => {});
  leadScript = [];
  fake = await startFakeProvider({ chatReply: () => leadScript.shift() ?? text("fine turno") });
  await pool.query("TRUNCATE users, apps, ai_accounts, team_instances RESTART IDENTITY CASCADE");
  const [u] = await db.insert(usersTable).values({ email: "capo@example.com", name: "Ivan" }).returning();
  userId = u!.id;
  const [account] = await db
    .insert(aiAccountsTable)
    .values({ userId, name: "Account", provider: "custom", baseUrl: fake.baseUrl, allowPrivateNetwork: true, apiKeyEnc: encryptSecret("sk-test"), status: "ok" })
    .returning();
  const [model] = await db
    .insert(aiModelsTable)
    .values({ accountId: account!.id, modelId: "fake-model", displayName: "Fake", priceInputPerMtok: "1000", priceOutputPerMtok: "2000" })
    .returning();
  modelId = model!.id;
  const [app] = await db.insert(appsTable).values({ organizationId: await createOrg(), name: "The Hub Up", slug: "hub-up", baseUrl: "https://hub.example" }).returning();
  appId = app!.id;
});

afterEach(async () => {
  await settleAll();
  vi.restoreAllMocks();
  await fake.close();
  if (savedKey === undefined) delete process.env["CASELLO_SECRET_KEY"];
  else process.env["CASELLO_SECRET_KEY"] = savedKey;
});

describe("ritento dei turni falliti per un errore temporaneo", () => {
  it("429 del provider: dopo 2 minuti un turno retry, che riceve anche il messaggio dell'utente rimasto senza risposta", async () => {
    const id = await seedActiveApproved();
    fake.statusFor.chat = 429;
    await sendToLead(userId, id, "come va t1?");
    await settleAll();
    const [first] = await turns(id);
    expect(first).toMatchObject({ status: "failed", error: RATE_ERROR, promptTokens: 0, completionTokens: 0 });

    // Attesa non ancora passata: nulla
    expect(await checkTeam(id, later(1 * MIN))).toBeNull();
    expect(await turns(id)).toHaveLength(1);

    delete fake.statusFor.chat;
    leadScript.push(text("t1 è pronto: lo assegno."));
    expect(await checkTeam(id, later(2 * MIN + 1000))).toBe("retry");
    await settleAll();

    const all = await turns(id);
    expect(all.map((t) => t.status)).toEqual(["failed", "done"]);
    expect(all[1]!.reasons).toEqual([{ type: "retry" }]);
    const messages = userMessages(chatBodies().at(-1)!);
    expect(messages).toContain("Messaggio dell'utente:\ncome va t1?");
    expect(messages).toContain(RETRY_REASON_MESSAGE);
    // La risposta arriva all'utente anche se il turno è un ritento
    expect((await listEvents(id)).some((e) => e.type === "risposta_capo" && e.turnId === all[1]!.id)).toBe(true);

    // Riuscito: nessun altro ritento
    expect(await checkTeam(id, later(3 * MIN))).toBeNull();
    expect(await turns(id)).toHaveLength(2);
  });

  it("tre ritenti con attese crescenti, poi un evento bloccato una volta sola e nessun altro turno", async () => {
    const id = await seedActiveApproved();
    fake.statusFor.chat = 429;
    await sendToLead(userId, id, "vai avanti");
    await settleAll();

    expect(await checkTeam(id, later(2 * MIN + 1000))).toBe("retry");
    await settleAll();
    // Secondo ritento: 5 minuti dalla fine del primo ritento
    expect(await checkTeam(id, later(4 * MIN))).toBeNull();
    expect(await checkTeam(id, later(5 * MIN + 1000))).toBe("retry");
    await settleAll();
    // Terzo ritento: 15 minuti
    expect(await checkTeam(id, later(14 * MIN))).toBeNull();
    expect(await checkTeam(id, later(15 * MIN + 1000))).toBe("retry");
    await settleAll();

    const all = await turns(id);
    expect(all.map((t) => [t.status, t.reasons.map((r) => r.type).join()])).toEqual([
      ["failed", "request"],
      ["failed", "retry"],
      ["failed", "retry"],
      ["failed", "retry"],
    ]);

    // Ritenti esauriti: evento una volta sola, nessun turno nuovo
    expect(await checkTeam(id, later(60 * MIN))).toBe("retry_gave_up");
    expect(await checkTeam(id, later(120 * MIN))).toBeNull();
    expect(await turns(id)).toHaveLength(4);
    const gaveUp = (await listEvents(id)).filter((e) => e.bulletin.startsWith("Il capo non riesce a partire"));
    expect(gaveUp).toHaveLength(1);
    expect(gaveUp[0]).toMatchObject({
      type: "bloccato",
      turnId: all[3]!.id,
      bulletin: `Il capo non riesce a partire: ${PROVIDER_MESSAGES.rate}. Scrivigli quando il problema è risolto.`,
    });
  }, 30_000);

  it("errore non temporaneo (tetto della squadra): nessun ritento", async () => {
    const id = await seedActiveApproved({ monthlyBudgetUsd: "1.00" });
    await db.insert(teamTasksTable).values({ instanceId: id, planTaskId: "t0", roleKey: "analista", instructions: "", status: "done", costUsd: "1.500000", aiModelId: modelId });
    await sendToLead(userId, id, "vai avanti");
    await settleAll();
    expect((await turns(id)).map((t) => t.status)).toEqual(["failed"]);

    expect(await checkTeam(id, later(60 * MIN))).toBeNull();
    expect(await turns(id)).toHaveLength(1);
    expect(chatCount()).toBe(0);
  });

  it("ciclo di evoluzione della squadra in pausa: nessun ritento", async () => {
    const id = await seedActiveApproved();
    await seedTurn(id, [{ type: "task_finished", taskId: 1 }], { status: "failed", error: RATE_ERROR, tokens: 0 });
    await pauseCycle(id);
    expect(await checkTeam(id, later(60 * MIN))).toBeNull();
    expect(await turns(id)).toHaveLength(1);
  });

  it("turno interrotto dal riavvio rimasto senza turno di ripresa: ritento che riporta il messaggio dell'utente", async () => {
    const id = await seedActiveApproved();
    await seedTurn(id, [{ type: "request", text: "scrivi il report", source: "user" }], { status: "failed", error: TASK_MESSAGES.interrupted, tokens: null });
    leadScript.push(text("Fatto."));
    expect(await checkTeam(id, later(2 * MIN + 1000))).toBe("retry");
    await settleAll();
    const carried = userMessages(chatBodies().at(-1)!).find((m) => m.includes("scrivi il report"));
    expect(carried).toContain("potresti averlo già letto");
  });

  it("Claude Code scaduto dopo aver chiamato strumenti (0 token riferiti): il capo ha già agito, niente ritento", async () => {
    const id = await seedActiveApproved({ taskStatus: "done" });
    const turnId = await seedTurn(id, [{ type: "task_finished", taskId: 1 }], { status: "failed", error: NODE_TURN_MESSAGES.timeout, tokens: 0 });
    await db.insert(teamTurnStepsTable).values({ turnId, position: 1, type: "tool", toolName: "leggi_piano", ok: true });
    expect(await checkTeam(id, later(60 * MIN))).toBeNull();
    expect(await turns(id)).toHaveLength(1);
  });

  it("un turno già in coda o in corso: il controllo non fa nulla", async () => {
    const id = await seedActiveApproved();
    await seedTurn(id, [{ type: "task_finished", taskId: 1 }], { status: "failed", error: RATE_ERROR, tokens: 0 });
    await db.insert(teamTurnsTable).values({ instanceId: id, reasons: [{ type: "restart" }], status: "running", startedAt: new Date() });
    expect(await checkTeam(id, later(60 * MIN))).toBeNull();
    expect(await turns(id)).toHaveLength(2);
    await db.update(teamTurnsTable).set({ status: "done", finishedAt: new Date(), promptTokens: 1, completionTokens: 1 }).where(eq(teamTurnsTable.status, "running"));
  });
});

describe("squadra ferma", () => {
  it("compiti pronti e nessuno al lavoro: dopo 10 minuti un sollecito; ancora ferma, un evento una volta sola e nessun altro turno", async () => {
    const id = await seedActiveApproved();
    await seedTurn(id, [{ type: "decision", number: 1, outcome: "approved", note: null }]);

    expect(STALL_AFTER_MS).toBe(10 * MIN);
    expect(await checkTeam(id, later(9 * MIN))).toBeNull();
    expect(await turns(id)).toHaveLength(1);

    // Il capo riceve il sollecito e non fa nulla
    leadScript.push(text("Aspetto."));
    expect(await checkTeam(id, later(10 * MIN + 1000))).toBe("nudge");
    await settleAll();
    const all = await turns(id);
    expect(all.map((t) => t.status)).toEqual(["done", "done"]);
    expect(all[1]!.reasons).toEqual([{ type: "nudge" }]);
    expect(userMessages(chatBodies().at(-1)!)).toContain(NUDGE_REASON_MESSAGE);
    expect((await listEvents(id)).filter((e) => e.type === "risposta_capo")).toHaveLength(0);

    // Dieci minuti dopo il sollecito è ancora ferma: evento, una volta sola
    expect(await checkTeam(id, later(5 * MIN))).toBeNull();
    expect(await checkTeam(id, later(10 * MIN + 1000))).toBe("stalled_event");
    expect(await checkTeam(id, later(30 * MIN))).toBeNull();
    expect(await checkTeam(id, later(600 * MIN))).toBeNull();
    expect(await turns(id)).toHaveLength(2);
    const events = (await listEvents(id)).filter((e) => e.bulletin.startsWith("Squadra ferma"));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: "bloccato",
      turnId: all[1]!.id,
      bulletin: "Squadra ferma: 1 compito pronto e nessuno al lavoro. Scrivi al capo o controlla il piano.",
    });
    expect(chatCount()).toBe(1);
  });

  it("il capo sollecitato assegna il compito: la squadra non è più ferma", async () => {
    const id = await seedActiveApproved();
    await seedTurn(id, [{ type: "decision", number: 1, outcome: "approved", note: null }], { agoMs: 11 * MIN });
    leadScript.push(call("assegna_compito", { taskId: "t1" }), text("Assegnato."));
    expect(await checkTeam(id)).toBe("nudge");
    await settleAll();
    expect(await db.select().from(teamTasksTable).where(eq(teamTasksTable.instanceId, id))).not.toHaveLength(0);
    expect(await checkTeam(id, later(60 * MIN))).toBeNull();
    expect((await bulletins(id)).some((b) => b.startsWith("Squadra ferma"))).toBe(false);
  });

  it("il capo sollecitato dice all'utente che cosa aspetta con segnala: nessun evento «Squadra ferma»", async () => {
    const id = await seedActiveApproved();
    await seedTurn(id, [{ type: "decision", number: 1, outcome: "approved", note: null }], { agoMs: 11 * MIN });
    leadScript.push(call("segnala", { type: "decisione_richiesta", bulletin: "Aspetto le credenziali di prova" }), text("Segnalato."));
    expect(await checkTeam(id)).toBe("nudge");
    await settleAll();
    expect((await turns(id)).at(-1)).toMatchObject({ status: "done" });
    expect(await checkTeam(id, later(60 * MIN))).toBeNull();
    expect((await bulletins(id)).some((b) => b.startsWith("Squadra ferma"))).toBe(false);
    expect(await turns(id)).toHaveLength(2);
  });

  it("l'ultimo turno ha già segnalato all'utente: la squadra aspetta lui, nessun sollecito", async () => {
    const id = await seedActiveApproved();
    const turnId = await seedTurn(id, [{ type: "task_finished", taskId: 1 }], { agoMs: 30 * MIN });
    await db.insert(teamTurnStepsTable).values({ turnId, position: 1, type: "tool", toolName: "segnala", ok: true });
    expect(await checkTeam(id)).toBeNull();
    expect(await turns(id)).toHaveLength(1);
  });

  it("niente sollecito con un compito attivo, una voce in coda, il tetto raggiunto, il ciclo in pausa o senza PLAN approvato", async () => {
    // Compito in attesa del nodo
    const withTask = await seedActiveApproved();
    await seedTurn(withTask, [{ type: "restart" }], { agoMs: 30 * MIN });
    await db.insert(teamTasksTable).values({ instanceId: withTask, planTaskId: "t9", roleKey: "analista", instructions: "", status: "waiting_node" });
    expect(await checkTeam(withTask)).toBeNull();

    // Voce in «Da confermare» della squadra
    const withItem = await seedActiveApproved();
    await seedTurn(withItem, [{ type: "restart" }], { agoMs: 30 * MIN });
    const queued = await enqueuePlanItem({ userId, instanceId: withItem, kind: "plan_change", planVersion: 1, recipient: "Squadra WI", summary: "modifica", detail: {} });
    expect(queued.ok).toBe(true);
    expect(await checkTeam(withItem)).toBeNull();

    // Tetto della squadra raggiunto
    const capped = await seedActiveApproved({ monthlyBudgetUsd: "1.00" });
    await seedTurn(capped, [{ type: "restart" }], { agoMs: 30 * MIN });
    await db.insert(teamTasksTable).values({ instanceId: capped, planTaskId: "t0", roleKey: "analista", instructions: "", status: "done", costUsd: "1.500000", aiModelId: modelId });
    expect(await checkTeam(capped)).toBeNull();

    // Ciclo di evoluzione in pausa
    const paused = await seedActiveApproved();
    await seedTurn(paused, [{ type: "restart" }], { agoMs: 30 * MIN });
    await pauseCycle(paused);
    expect(await checkTeam(paused)).toBeNull();

    // PLAN mai approvato
    const [draft] = await db
      .insert(teamInstancesTable)
      .values({ name: "Bozza", refAppId: appId, refType: "wi", refId: "1", refTitle: "WI 1", status: "active", roles: [role({ key: "capo", name: "Capo", isLead: true })], createdBy: userId, activatedBy: userId })
      .returning();
    await seedTurn(draft!.id, [{ type: "activation" }], { agoMs: 30 * MIN });
    expect(await checkTeam(draft!.id)).toBeNull();

    // Nessun compito pronto e nessun lavoro aperto
    const idle = await seedActiveApproved({ taskStatus: "done" });
    await seedTurn(idle, [{ type: "restart" }], { agoMs: 30 * MIN });
    expect(await checkTeam(idle)).toBeNull();

    expect(await db.select().from(teamTurnsTable).where(eq(teamTurnsTable.status, "queued"))).toHaveLength(0);
    expect(chatCount()).toBe(0);
  });

  it("lavoro aperto senza PR da unire e nessun compito pronto: sollecito, poi l'evento del lavoro; con una PR aperta nulla", async () => {
    const id = await seedActiveApproved({ taskStatus: "done" });
    await seedTurn(id, [{ type: "pr_closed", taskCodeId: 1, merged: true }], { agoMs: 30 * MIN });
    const [work] = await db
      .insert(teamWorksTable)
      .values({ instanceId: id, number: 2, status: "open", repo: "acme/hub", branch: `botcave/lavoro-${id}-2`, baseBranch: "main", baseSha: "a".repeat(40) })
      .returning();
    const [code] = await db
      .insert(teamCodeTasksTable)
      .values({ instanceId: id, planTaskId: "t1", repo: "acme/hub", branch: `botcave/${id}-t1`, baseBranch: work!.branch, prNumber: 7, prState: "open", workId: work!.id })
      .returning();
    expect(await checkTeam(id)).toBeNull();

    await db.update(teamCodeTasksTable).set({ prState: "merged" }).where(eq(teamCodeTasksTable.id, code!.id));
    leadScript.push(text("Ci penso."));
    expect(await checkTeam(id)).toBe("nudge");
    await settleAll();
    expect(await checkTeam(id, later(11 * MIN))).toBe("stalled_event");
    expect(await bulletins(id)).toContain("Squadra ferma: il lavoro 2 è aperto senza PR da unire e nessuno sta lavorando. Scrivi al capo o controlla il piano.");
    expect(await checkTeam(id, later(60 * MIN))).toBeNull();
  });

  it("compito pronto ma una PR aperta che Botcave sta ancora seguendo (CI in corso, o verde nel lavoro): la squadra aspetta, niente sollecito; con la CI rossa sì", async () => {
    const id = await seedActiveApproved();
    await seedTurn(id, [{ type: "task_finished", taskId: 1 }], { agoMs: 30 * MIN });
    const [work] = await db
      .insert(teamWorksTable)
      .values({ instanceId: id, number: 1, status: "open", repo: "acme/hub", branch: `botcave/lavoro-${id}-1`, baseBranch: "main", baseSha: "a".repeat(40) })
      .returning();
    const [code] = await db
      .insert(teamCodeTasksTable)
      .values({ instanceId: id, planTaskId: "t0", repo: "acme/hub", branch: `botcave/${id}-t0`, baseBranch: work!.branch, prNumber: 7, prState: "open", workId: work!.id })
      .returning();
    const setCi = (ciState: "pending" | "success" | "failure" | "none" | null) => db.update(teamCodeTasksTable).set({ ciState }).where(eq(teamCodeTasksTable.id, code!.id));

    // CI non ancora letta, in corso o verde (la PR del lavoro la unisce Botcave): arriverà un turno ci_finished o pr_closed
    expect(await checkTeam(id)).toBeNull();
    await setCi("pending");
    expect(await checkTeam(id)).toBeNull();
    await setCi("success");
    expect(await checkTeam(id)).toBeNull();
    expect(await turns(id)).toHaveLength(1);

    // CI rossa: il capo lo sa già e non ha fatto nulla
    await setCi("failure");
    leadScript.push(text("Riassegno."));
    expect(await checkTeam(id)).toBe("nudge");
    await settleAll();
  });

  it("turno fallito prima del modello per un errore non temporaneo: né ritento né sollecito", async () => {
    const id = await seedActiveApproved();
    await seedTurn(id, [{ type: "restart" }], { status: "failed", error: TASK_MESSAGES.noModel, tokens: 0, agoMs: 30 * MIN });
    expect(await checkTeam(id)).toBeNull();
    expect(await turns(id)).toHaveLength(1);
  });

  it("turno fallito a metà (token registrati) con compiti pronti: sollecito", async () => {
    const id = await seedActiveApproved();
    await seedTurn(id, [{ type: "restart" }], { status: "failed", error: "tempo massimo del turno superato", tokens: 500, agoMs: 30 * MIN });
    leadScript.push(text("Riprendo."));
    expect(await checkTeam(id)).toBe("nudge");
    await settleAll();
    expect((await turns(id)).map((t) => t.status)).toEqual(["failed", "done"]);
  });

  it("il sollecito fallito per un errore temporaneo si ritenta, e il ritento conta come sollecito già dato", async () => {
    const id = await seedActiveApproved();
    await seedTurn(id, [{ type: "restart" }], { agoMs: 30 * MIN });
    fake.statusFor.chat = 429;
    expect(await checkTeam(id)).toBe("nudge");
    await settleAll();
    delete fake.statusFor.chat;
    leadScript.push(text("Aspetto."));
    expect(await checkTeam(id, later(2 * MIN + 1000))).toBe("retry");
    await settleAll();
    expect((await turns(id)).map((t) => [t.status, t.reasons.map((r) => r.type).join()])).toEqual([
      ["done", "restart"],
      ["failed", "nudge"],
      ["done", "retry"],
    ]);
    // Ancora ferma: evento, non un secondo sollecito
    expect(await checkTeam(id, later(11 * MIN))).toBe("stalled_event");
    expect(await turns(id)).toHaveLength(3);
  });
});

describe("giro periodico", () => {
  it("watchTeamsOnce: controlla le squadre attive senza turni aperti; squadre chiuse, in bozza o con un turno in coda restano fuori", async () => {
    const stalled = await seedActiveApproved();
    await seedTurn(stalled, [{ type: "restart" }], { agoMs: 30 * MIN });
    const closed = await seedActiveApproved();
    await seedTurn(closed, [{ type: "restart" }], { agoMs: 30 * MIN });
    await db.update(teamInstancesTable).set({ status: "closed" }).where(eq(teamInstancesTable.id, closed));
    const busy = await seedActiveApproved();
    await seedTurn(busy, [{ type: "restart" }], { agoMs: 30 * MIN });
    // In coda senza avvio: il turno non parte da solo
    setOnTurnQueued(() => {});
    await enqueueTurnReason(busy, { type: "request", text: "x", source: "user" });
    setOnTurnQueued(pumpTurnInBackground);

    leadScript.push(text("Aspetto."));
    const results = await watchTeamsOnce();
    await settleAll();
    expect(results).toEqual([{ instanceId: stalled, outcome: "nudge" }]);
    expect((await turns(closed)).map((t) => t.reasons[0]!.type)).toEqual(["restart"]);
    expect((await turns(busy)).map((t) => t.status)).toEqual(["done", "queued"]);
    await db.update(teamTurnsTable).set({ status: "failed", finishedAt: new Date() }).where(eq(teamTurnsTable.status, "queued"));
  });

  it("startTeamStallWatcher: restituisce la funzione che lo ferma", () => {
    const stop = startTeamStallWatcher();
    expect(typeof stop).toBe("function");
    stop();
  });
});
