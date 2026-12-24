import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import {
  db,
  pool,
  agentTriggersTable,
  agentsTable,
  aiAccountsTable,
  aiModelsTable,
  appArchitectureTable,
  appsTable,
  bugReportsTable,
  pendingActionsTable,
  runStepsTable,
  runsTable,
  usersTable,
} from "@workspace/db";
import { encryptSecret } from "../secrets";
import { queueTriggerRun } from "../triggers/queue-run";
import { createBugReport } from "../bugs/reports";
import { PRODUCT_LEAD_MESSAGES, askProductLead, listLeadApps, readLeadRun } from "../product-leads";
import { handleReadArchitecture } from "../architecture/tool";
import { CodeToolRunner } from "../code-reader/tools";
import { approvePending, readProposal, rejectPending } from "../teams/centralino";
import { alfredNotifications } from "../alfred/notifications";
import { embedStatus } from "../embed/status";
import { findSubject } from "../characters/registry";
import type { TurnContext } from "../characters/types";
import "../characters/subjects/index";
import { startRun } from "../run-executor";
import { actorFromContext, orgContextFor, orgContextForRun, orgContextForTeam, type OrgContext } from "./context";
import { addMember, createOrgWithMember } from "../../../test/org-fixtures";
import { allowTestLoopback, startFakeProvider, type FakeProvider } from "../../../test/fake-provider";

// Lavoro in background e strumenti dei personaggi dentro l'organizzazione della riga (spec organizzazioni §7): due
// organizzazioni, A e B, ognuna con una sua App e il suo Responsabile. Nessuno strumento né lavoro di A legge oggetti di B.

// Le run messe in coda dal vaglio e dalle richieste ai Responsabili non partono da sole: i test le avviano a mano
vi.mock("../run-queue", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../run-queue")>();
  return { ...actual, scheduleRuns: async () => {} };
});

const savedKey = process.env["CASELLO_SECRET_KEY"];
process.env["CASELLO_SECRET_KEY"] = "a".repeat(64);

let provider: FakeProvider;
let restoreLoopback: () => void;

type Side = { org: number; user: number; ctx: OrgContext; modelId: number; appId: number; slug: string; leadId: number };
let A: Side;
let B: Side;
let seq = 0;

async function seedSide(label: string): Promise<Side> {
  const { organizationId: org, userId: user } = await createOrgWithMember("admin", { email: `${label}-${++seq}@example.com` });
  const [account] = await db
    .insert(aiAccountsTable)
    .values({ userId: user, name: `Account ${label}`, provider: "custom", baseUrl: provider.baseUrl, allowPrivateNetwork: true, apiKeyEnc: encryptSecret("sk-test"), status: "ok" })
    .returning();
  const [model] = await db.insert(aiModelsTable).values({ accountId: account!.id, modelId: "fake-model", displayName: "Fake" }).returning();
  const slug = `app-${label}-${seq}`;
  const [app] = await db
    .insert(appsTable)
    .values({ name: `App ${label.toUpperCase()}`, slug, baseUrl: `http://${slug}.example`, organizationId: org, bugReportsEnabled: true })
    .returning();
  const [lead] = await db
    .insert(agentsTable)
    .values({ appId: app!.id, name: `Responsabile ${label}`, role: "general", status: "active", aiModelId: model!.id })
    .returning();
  await db.insert(agentsTable).values({ appId: app!.id, name: `Agente segreto ${label}`, role: "area", status: "active", aiModelId: model!.id });
  await db.insert(appArchitectureTable).values({ appId: app!.id, sha: "a".repeat(40), summary: `SINTESI-${label.toUpperCase()}`, repoMap: "mappa", generatedAt: new Date() });
  return { org, user, ctx: { organizationId: org, userId: user, role: "admin" }, modelId: model!.id, appId: app!.id, slug, leadId: lead!.id };
}

beforeAll(async () => {
  restoreLoopback = allowTestLoopback();
  provider = await startFakeProvider();
});

afterAll(async () => {
  await provider.close();
  restoreLoopback();
  await pool.query("TRUNCATE apps, ai_accounts, users CASCADE");
  if (savedKey === undefined) delete process.env["CASELLO_SECRET_KEY"];
  else process.env["CASELLO_SECRET_KEY"] = savedKey;
});

beforeEach(async () => {
  await pool.query("TRUNCATE apps, ai_accounts, users CASCADE");
  provider.chatReply = { content: "ok", toolCalls: [], usage: { prompt_tokens: 10, completion_tokens: 5 } };
  A = await seedSide("a");
  B = await seedSide("b");
});

const luciusCtx = (org: OrgContext): TurnContext => ({ userId: org.userId, org, conversationId: 0, messageId: 0, subjectId: null, page: null, proposalsLeft: () => 10 });

describe("contesto d'organizzazione", () => {
  it("orgContextForRun e orgContextForTeam danno l'organizzazione della riga", async () => {
    const [run] = await db.insert(runsTable).values({ agentId: A.leadId, aiModelId: A.modelId, status: "succeeded", organizationId: A.org }).returning();
    expect(await orgContextForRun(run!.id)).toEqual({ organizationId: A.org, userId: A.user, role: "admin" });
    const { teamInstancesTable } = await import("@workspace/db");
    const [team] = await db
      .insert(teamInstancesTable)
      .values({ name: "S", refAppId: B.appId, refType: "wi", refId: "1", refTitle: "L", status: "active", activatedBy: B.user, createdBy: B.user, organizationId: B.org })
      .returning();
    expect(await orgContextForTeam(team!.id)).toEqual({ organizationId: B.org, userId: B.user, role: "admin" });
    // Un utente che non è membro lavora senza ruolo di admin
    expect(await orgContextFor(A.user, B.org)).toEqual({ organizationId: B.org, userId: A.user, role: "member" });
  });
});

describe("righe create senza richiesta", () => {
  it("un innesco di A crea run con l'organizzazione A", async () => {
    const [trigger] = await db
      .insert(agentTriggersTable)
      .values({ agentId: A.leadId, kind: "schedule", name: "I", instructions: "x", cron: "0 9 * * *", nextPollAt: new Date(), createdBy: A.user, status: "active", organizationId: A.org })
      .returning();
    const [agent] = await db.select().from(agentsTable).where(eq(agentsTable.id, A.leadId));
    const runId = await db.transaction((tx) => queueTriggerRun(tx, { trigger: trigger!, agent: agent!, key: "k1", runInput: "x" }));
    const [run] = await db.select().from(runsTable).where(eq(runsTable.id, runId!));
    expect(run!.organizationId).toBe(A.org);
    expect((await orgContextForRun(runId!))?.userId).toBe(A.user);
  });

  it("una segnalazione di un'App di A e il suo vaglio hanno A", async () => {
    const [app] = await db.select().from(appsTable).where(eq(appsTable.id, A.appId));
    const report = await createBugReport(app!, { kind: "browser", keyHash: "h".repeat(64) }, { title: "Rotto", description: "Non va" }, null);
    expect(report.organizationId).toBe(A.org);
    const [fresh] = await db.select().from(bugReportsTable).where(eq(bugReportsTable.id, report.id));
    expect(fresh!.triageRunId).not.toBeNull();
    const [run] = await db.select().from(runsTable).where(eq(runsTable.id, fresh!.triageRunId!));
    expect(run!.organizationId).toBe(A.org);
  });
});

describe("Responsabili di prodotto", () => {
  it("elenca_app per un utente di A non elenca le App di B", async () => {
    const list = await listLeadApps(A.ctx);
    expect(list.map((a) => a.app)).toEqual([A.slug]);
  });

  it("chiedi_al_responsabile con lo slug di un'App di B → «app non trovata»", async () => {
    await expect(askProductLead(A.ctx, { richiesta: "ciao", app: B.slug }, { waitMs: 0 })).rejects.toThrow(PRODUCT_LEAD_MESSAGES.appNotFound(B.slug));
    // Anche per nome
    await expect(askProductLead(A.ctx, { richiesta: "ciao", app: "App B" }, { waitMs: 0 })).rejects.toThrow("non trovata");
  });

  it("leggi_run non legge una run di un'altra organizzazione", async () => {
    // Run di B il cui modello è di un account dell'utente di A (stesso utente in due organizzazioni)
    await addMember(B.org, A.user, "member");
    const [run] = await db.insert(runsTable).values({ agentId: B.leadId, aiModelId: A.modelId, status: "succeeded", organizationId: B.org, output: "SEGRETO-B" }).returning();
    expect(await readLeadRun(A.ctx, run!.id)).toBeNull();
    expect((await readLeadRun({ ...A.ctx, organizationId: B.org, role: "member" }, run!.id))?.output).toBe("SEGRETO-B");
  });
});

describe("leggi_architettura e lettura del codice", () => {
  it("lo slug di un'App di B → «app non trovata»", async () => {
    const [appA] = await db.select().from(appsTable).where(eq(appsTable.id, A.appId));
    const r = await handleReadArchitecture(appA!, { app: B.slug }, { organizationId: A.org });
    expect(r).toEqual({ ok: false, content: "app non trovata" });
    const own = await handleReadArchitecture(appA!, {}, { organizationId: A.org });
    expect(own.content).toContain("SINTESI-A");
  });

  it("il lettore del codice non risolve lo slug di un'App di B", async () => {
    const runner = new CodeToolRunner(A.user, A.appId, A.org);
    const out = await runner.run({ id: "c", name: "elenca_cartella", arguments: JSON.stringify({ app: B.slug, percorso: "" }) });
    expect(out).toContain("Errore:");
    expect(out).toContain(B.slug);
    expect(out).not.toContain("App B");
  });

  it("una run del Responsabile di A non legge l'architettura di un'App di B", async () => {
    let call = 0;
    provider.chatReply = () =>
      ++call === 1
        ? { content: null, toolCalls: [{ id: "t1", name: "leggi_architettura", arguments: JSON.stringify({ app: B.slug }) }], usage: { prompt_tokens: 10, completion_tokens: 5 } }
        : { content: "fatto", toolCalls: [], usage: { prompt_tokens: 10, completion_tokens: 5 } };
    const [run] = await db.insert(runsTable).values({ agentId: A.leadId, aiModelId: A.modelId, status: "pending", organizationId: A.org, startedByUserId: A.user, input: "leggi" }).returning();
    await startRun(run!.id);
    const steps = await db.select().from(runStepsTable).where(eq(runStepsTable.runId, run!.id));
    const tool = steps.find((s) => s.type === "tool" && s.toolName === "leggi_architettura");
    expect(tool).toBeDefined();
    expect(JSON.stringify(tool)).toContain("app non trovata");
    expect(JSON.stringify(steps)).not.toContain("SINTESI-B");
  });
});

describe("Lucius", () => {
  it("elenca_agenti in A non vede gli agenti di B", async () => {
    const out = JSON.parse(await findSubject("area_agents")!.runTool({ id: "c", name: "elenca_agenti", arguments: "{}" }, luciusCtx(A.ctx)));
    expect(out.ok).toBe(true);
    const names = out.result.agents.map((a: { name: string }) => a.name);
    expect(names).toContain("Agente segreto a");
    expect(names).not.toContain("Agente segreto b");
  });

  it("l'argomento di un agente di B non si risolve in A", async () => {
    const [agentB] = await db.select().from(agentsTable).where(eq(agentsTable.appId, B.appId));
    expect(await findSubject("agent")!.resolve(A.ctx, String(agentB!.id))).toBeNull();
    expect(await findSubject("agent")!.resolve(B.ctx, String(agentB!.id))).not.toBeNull();
  });

  it("leggi_strumenti_app con l'App di B → «app non trovata»", async () => {
    const out = JSON.parse(await findSubject("area_agents")!.runTool({ id: "c", name: "leggi_strumenti_app", arguments: JSON.stringify({ appId: B.appId }) }, luciusCtx(A.ctx)));
    expect(out).toEqual({ ok: false, error: "app non trovata" });
  });
});

describe("centralino e voce", () => {
  it("approva, rifiuta e leggi_proposta cercano la voce nell'organizzazione dell'attore", async () => {
    await addMember(B.org, A.user, "member");
    // Voce n. 1 dell'utente di A, ma nell'organizzazione B
    await db.insert(pendingActionsTable).values({ userId: A.user, number: 1, kind: "proposal", organizationId: B.org, argsEnc: "x", argsPublic: { title: "T" }, recipient: "r", summary: "Proposta B" });
    const inA = actorFromContext(A.ctx, "token");
    await expect(readProposal(inA, 1)).rejects.toThrow("proposta non trovata");
    await expect(approvePending(inA, 1)).rejects.toThrow("non trovata");
    await expect(rejectPending(inA, 1)).rejects.toThrow("non trovata");
    const inB = actorFromContext({ organizationId: B.org, userId: A.user, role: "member" }, "token");
    expect((await readProposal(inB, 1)).titolo).toBe("T");
    const out = await rejectPending(inB, 1, "no");
    expect(out.status).toBe("rejected");
    const { auditEventsTable } = await import("@workspace/db");
    const events = await db.select().from(auditEventsTable).where(eq(auditEventsTable.userId, A.user));
    expect(events.find((e) => e.action === "pending_action.reject")?.organizationId).toBe(B.org);
  });

  it("le novità di Alfred sono solo dell'organizzazione della sessione", async () => {
    await addMember(B.org, A.user, "member");
    const since = new Date(Date.now() - 60_000);
    await db.insert(pendingActionsTable).values([
      { userId: A.user, number: 1, kind: "plan", organizationId: A.org, argsEnc: "x", argsPublic: {}, recipient: "r", summary: "Voce A", createdAt: new Date(Date.now() - 10_000) },
      { userId: A.user, number: 2, kind: "plan", organizationId: B.org, argsEnc: "x", argsPublic: {}, recipient: "r", summary: "Voce B", createdAt: new Date(Date.now() - 10_000) },
    ]);
    const out = await alfredNotifications(A.user, A.org, since, new Date());
    const texts = JSON.stringify(out.events);
    expect(texts).toContain("Voce A");
    expect(texts).not.toContain("Voce B");
  });

  it("lo stato del pannello conta solo le segnalazioni che l'attore vede", async () => {
    const [app] = await db.select().from(appsTable).where(eq(appsTable.id, A.appId));
    await db.insert(bugReportsTable).values({ appId: A.appId, number: 1, reporterKind: "browser", browserKeyHash: "h", title: "t", description: "d", organizationId: A.org });
    const [member] = await db.insert(usersTable).values({ email: `m-${++seq}@example.com` }).returning();
    await addMember(A.org, member!.id, "member");
    expect((await embedStatus(actorFromContext(A.ctx, "embed"), app!, "home")).bugs).toBe(1);
    expect((await embedStatus(actorFromContext({ organizationId: A.org, userId: member!.id, role: "member" }, "embed"), app!, "home")).bugs).toBe(0);
  });
});
