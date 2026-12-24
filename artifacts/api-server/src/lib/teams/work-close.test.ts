import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { appsTable, db, pool, teamCodeTasksTable, teamEventsTable, teamInstancesTable, teamTurnsTable, teamWorksTable, usersTable } from "@workspace/db";
import { startFakeGithub, type FakeGithub } from "../../../test/fake-github";
import { clearInstallationTokenCache } from "../github/app";
import { githubConfig, resetGithubConfigForTests } from "../github/config";
import { getPlan, writePlanVersion } from "./plan";
import { WORK_MESSAGES } from "./works";
import { commitFiles, createBranch, createDraftPull, getCommitTree, type RepoRef } from "../code-writer/github-git";
import { watchCodeTasksOnce } from "../code-writer/watcher";
import { closeWorkIfDone } from "./works";
import { pendingActionsTable } from "@workspace/db";
import { createOrg } from "../../../test/org-fixtures";

// Chiusura del lavoro: un solo «Lavoro finito», branch di prova riscritto, voce «Porta in produzione» (PGlite + finto GitHub)

const REPO = "ivan/mister";
const ENV_KEYS = ["CASELLO_SECRET_KEY", "GITHUB_APP_ID", "GITHUB_APP_SLUG", "GITHUB_APP_CLIENT_ID", "GITHUB_APP_CLIENT_SECRET", "GITHUB_APP_PRIVATE_KEY", "GITHUB_API_BASE", "GITHUB_WEB_BASE"];
const saved: Record<string, string | undefined> = {};
const T0 = new Date("2026-11-17T10:00:00Z");
const at = (ms: number) => new Date(T0.getTime() + ms);
let gh: FakeGithub;
let r: RepoRef;
let instanceId: number;
let workId: number;
let workBranchName: string;
let codeId: number;
let prHead: string;

beforeAll(async () => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  gh = await startFakeGithub();
  Object.assign(process.env, {
    GITHUB_APP_ID: gh.appId,
    GITHUB_APP_SLUG: gh.slug,
    GITHUB_APP_CLIENT_ID: gh.clientId,
    GITHUB_APP_CLIENT_SECRET: gh.clientSecret,
    GITHUB_APP_PRIVATE_KEY: gh.privateKeyPem,
    GITHUB_API_BASE: gh.apiBase,
    GITHUB_WEB_BASE: gh.webBase,
    CASELLO_SECRET_KEY: "a".repeat(64),
  });
  resetGithubConfigForTests();
});

afterAll(async () => {
  await gh.close();
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  resetGithubConfigForTests();
  await pool.query("TRUNCATE users, apps, team_instances RESTART IDENTITY CASCADE");
});

/** Commit sul branch del compito (creato dalla testa del lavoro) con i file dati, poi la PR in bozza verso il lavoro. */
async function taskPull(files: Record<string, string>): Promise<void> {
  const workHead = gh.git.get(REPO)!.refs.get(`heads/${workBranchName}`)!;
  const branch = `botcave/${instanceId}-t1`;
  const { sha } = await commitFiles(r, {
    branch,
    parentSha: workHead,
    baseTreeSha: await getCommitTree(r, workHead),
    changes: new Map(Object.entries(files)),
    message: "compito t1",
    createBranch: true,
  });
  const pull = await createDraftPull(r, { head: branch, base: workBranchName, title: "t1", body: "" });
  prHead = sha;
  const [code] = await db
    .insert(teamCodeTasksTable)
    .values({ instanceId, planTaskId: "t1", repo: REPO, branch, baseBranch: workBranchName, headSha: sha, prNumber: pull.number, prUrl: pull.url, prState: "open", ciState: "pending", lastCommitAt: T0, workId })
    .returning();
  codeId = code!.id;
}

const ciGreen = () => gh.checkRuns.set(prHead, [{ id: 1, name: "test", status: "completed", conclusion: "success", annotations: [] }]);
const events = async () => (await db.select().from(teamEventsTable).where(eq(teamEventsTable.instanceId, instanceId))).sort((a, b) => a.id - b.id);
const codeRow = async () => (await db.select().from(teamCodeTasksTable).where(eq(teamCodeTasksTable.id, codeId)))[0]!;
const workRow = async () => (await db.select().from(teamWorksTable).where(eq(teamWorksTable.id, workId)))[0]!;

beforeEach(async () => {
  clearInstallationTokenCache();
  gh.pulls.clear();
  gh.checkRuns.clear();
  gh.statuses.clear();
  gh.installations.clear();
  gh.repos.clear();
  gh.installationPermissions.clear();
  gh.addInstallation({ id: 7, appId: Number(gh.appId), accountLogin: "ivan", accountType: "User", repositorySelection: "selected" }, [
    { fullName: REPO, defaultBranch: "main", private: true },
  ]);
  gh.installationPermissions.set(7, { contents: "write", pull_requests: "write", checks: "read", statuses: "read", actions: "read", issues: "write", metadata: "read" });
  const mainSha = gh.seedRepo(REPO, "main", { "a.txt": "uno" });
  await pool.query("TRUNCATE users, apps, team_instances RESTART IDENTITY CASCADE");
  const [u] = await db.insert(usersTable).values({ email: "capo@example.com", name: "Ivan" }).returning();
  const { githubInstallationsTable } = await import("@workspace/db");
  await db.insert(githubInstallationsTable).values({ userId: u!.id, installationId: 7, accountLogin: "ivan", accountType: "User", repositorySelection: "selected" });
  const [app] = await db
    .insert(appsTable)
    .values({ organizationId: await createOrg(), name: "Mister", slug: "mister", baseUrl: "https://mister.example", sourceType: "github", sourceRepo: REPO, sourceInstallationId: 7 })
    .returning();
  const [inst] = await db
    .insert(teamInstancesTable)
    .values({ name: "Squadra", refAppId: app!.id, refType: "wi", refId: "1", refTitle: "WI 1", status: "active", roles: [{ key: "dev", name: "Dev", task: "", isLead: false, runsOn: "cloud", aiModelId: null, tools: [], skills: [], localSkills: [], code: "write" }] as never, createdBy: u!.id, activatedBy: u!.id })
    .returning();
  instanceId = inst!.id;
  await writePlanVersion(
    instanceId,
    { objective: "o", constraints: [], openPoints: [], manualActions: [], tasks: [{ id: "t1", title: "T", roleKey: "dev", instructions: "", status: "done", outcome: "ok" }] },
    "approved",
  );
  r = { cfg: githubConfig()!, installationId: 7, repo: REPO };
  workBranchName = `botcave/lavoro-${instanceId}-1`;
  await createBranch(r, workBranchName, mainSha);
  const [work] = await db
    .insert(teamWorksTable)
    .values({ instanceId, number: 1, repo: REPO, branch: workBranchName, baseBranch: "main", baseSha: mainSha, headSha: mainSha })
    .returning();
  workId = work!.id;
});


const setStaging = (stagingBranch: string | null, stagingUrl: string | null = "https://staging.mister.example") =>
  db.update(appsTable).set({ stagingBranch, stagingUrl });
const items = () => db.select().from(pendingActionsTable).where(eq(pendingActionsTable.kind, "release"));

/** Il capo non ha turni in coda né in corso (in questi test nessuno li esegue): la chiusura automatica può avvenire. */
async function leadIdle(): Promise<void> {
  await pool.query("UPDATE team_turns SET status = 'done', finished_at = now() WHERE status IN ('queued', 'running')");
}

describe("chiusura del lavoro", () => {
  it("ultimo compito unito: lavoro in prova, branch di prova riscritto, voce Porta in produzione", async () => {
    await setStaging("staging");
    await taskPull({ "b.txt": "due" });
    ciGreen();
    await watchCodeTasksOnce(at(60_000));
    await watchCodeTasksOnce(at(120_000));
    // La chiusura automatica aspetta che il capo abbia letto il pr_closed: finito il suo turno, chiude il giro dopo
    expect((await workRow()).status).toBe("open");
    await leadIdle();
    await watchCodeTasksOnce(at(150_000));
    const work = await workRow();
    expect(work.status).toBe("awaiting_release");
    const workHead = gh.git.get(REPO)!.refs.get(`heads/${workBranchName}`)!;
    expect(gh.git.get(REPO)!.refs.get("heads/staging")).toBe(workHead);
    const ev = await events();
    expect(ev.filter((e) => e.type === "lavoro_finito")).toHaveLength(1);
    expect(ev.some((e) => e.type === "lavoro_in_prova" && (e.bulletin ?? "").includes("https://staging.mister.example"))).toBe(true);
    const queued = await items();
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({ status: "pending", teamInstanceId: instanceId, summary: "Porta in produzione il lavoro 1 di Squadra" });
    expect(queued[0]!.argsPublic).toMatchObject({ workId, branch: workBranchName, stagingUrl: "https://staging.mister.example", postScripts: [] });
    expect(work.pendingActionId).toBe(queued[0]!.id);
    // Un altro giro non rifà nulla
    await watchCodeTasksOnce(at(180_000));
    expect(await items()).toHaveLength(1);
  });

  it("chiudi_lavoro due volte: un solo Lavoro finito, la seconda volta il messaggio fisso", async () => {
    await setStaging(null);
    await taskPull({ "b.txt": "due" });
    await db.update(teamCodeTasksTable).set({ prState: "merged" });
    const { LEAD_TOOLS, leadToolHandler } = await import("./lead-tools");
    const tool = LEAD_TOOLS.find((t) => t.name === "chiudi_lavoro")!;
    const handler = leadToolHandler({ instanceId, userId: (await db.select().from(usersTable))[0]!.id, teamName: "Squadra", roleKeys: ["dev"] });
    const first = await handler(tool, { bulletin: "Fatto" });
    expect(first.ok, first.content).toBe(true);
    const second = await handler(tool, { bulletin: "Fatto di nuovo" });
    expect(second).toEqual({ ok: false, content: WORK_MESSAGES.alreadyClosed });
    expect((await events()).filter((e) => e.type === "lavoro_finito")).toHaveLength(1);
    const queued = await items();
    expect(queued).toHaveLength(1);
    expect(queued[0]!.argsPublic).toMatchObject({ stagingUrl: null, stagingNote: WORK_MESSAGES.noStaging });
    expect(gh.git.get(REPO)!.refs.has("heads/staging")).toBe(false);
  });

  it("lavoro senza PR unite: da solo resta aperto; chiuso dal capo è abbandonato con l'evento, nessuna voce", async () => {
    // I10: senza PR unite la sorveglianza non abbandona il lavoro (il capo può stare riprovando)
    expect(await closeWorkIfDone(instanceId)).toBe("not_done");
    expect((await workRow()).status).toBe("open");
    expect(await closeWorkIfDone(instanceId, { fromLead: true })).toBe("abandoned");
    expect((await workRow()).status).toBe("abandoned");
    expect((await events()).some((e) => e.type === "bloccato" && e.bulletin === WORK_MESSAGES.nothingMerged)).toBe(true);
    expect(await items()).toHaveLength(0);
  });

  it("branch di prova uguale al base (riga cambiata a mano): nessuna scrittura forzata, voce con l'avviso", async () => {
    await setStaging("main");
    await taskPull({ "b.txt": "due" });
    await db.update(teamCodeTasksTable).set({ prState: "merged" });
    const mainBefore = gh.git.get(REPO)!.refs.get("heads/main");
    await closeWorkIfDone(instanceId);
    expect(gh.git.get(REPO)!.refs.get("heads/main")).toBe(mainBefore);
    expect((await items())[0]!.argsPublic).toMatchObject({ stagingNote: WORK_MESSAGES.noStaging });
  });
});

describe("correzioni della revisione finale", () => {
  it("I6: branch di prova uguale al base attuale dell'App (cambiato a metà lavoro): nessuna scrittura forzata", async () => {
    await setStaging("produzione");
    await db.update(appsTable).set({ sourceBranch: "produzione" });
    gh.git.get(REPO)!.refs.set("heads/produzione", gh.git.get(REPO)!.refs.get("heads/main")!);
    const before = gh.git.get(REPO)!.refs.get("heads/produzione");
    await taskPull({ "b.txt": "due" });
    await db.update(teamCodeTasksTable).set({ prState: "merged" });
    await closeWorkIfDone(instanceId);
    expect(gh.git.get(REPO)!.refs.get("heads/produzione")).toBe(before);
    expect((await items())[0]!.argsPublic).toMatchObject({ stagingNote: WORK_MESSAGES.noStaging });
  });

  it("I8: branch di prova che non si scrive: voce accodata con l'avviso ed evento bloccato", async () => {
    await setStaging("staging");
    await taskPull({ "b.txt": "due" });
    await db.update(teamCodeTasksTable).set({ prState: "merged" });
    gh.failWith = (req) => (req.path.includes("/git/refs/heads/staging") ? 403 : null);
    await closeWorkIfDone(instanceId);
    gh.failWith = null;
    const queued = await items();
    expect(queued).toHaveLength(1);
    expect(queued[0]!.argsPublic).toMatchObject({ stagingUrl: null, stagingNote: WORK_MESSAGES.stagingFailed });
    const ev = await events();
    expect(ev.some((e) => e.type === "bloccato" && e.bulletin === `Lavoro 1: ${WORK_MESSAGES.stagingFailed}`)).toBe(true);
    expect(ev.some((e) => e.type === "lavoro_in_prova")).toBe(false);
  });

  it("I8: con la voce non accodabile il giro dopo non riemette lavoro_in_prova", async () => {
    await setStaging("staging");
    await taskPull({ "b.txt": "due" });
    await db.update(teamCodeTasksTable).set({ prState: "merged" });
    const { ensureReleaseItem } = await import("./works");
    await closeWorkIfDone(instanceId);
    await db.update(teamWorksTable).set({ pendingActionId: null }).where(eq(teamWorksTable.id, workId));
    await ensureReleaseItem(workId);
    expect((await events()).filter((e) => e.type === "lavoro_in_prova")).toHaveLength(1);
  });

  it("I9: l'esito del revisore (ruolo con il codice in lettura) entra nella voce", async () => {
    const [inst] = await db.select().from(teamInstancesTable).where(eq(teamInstancesTable.id, instanceId));
    const rev = { key: "rev", name: "Revisore", task: "", isLead: false, runsOn: "cloud", aiModelId: null, tools: [], skills: [], localSkills: [], code: "read" };
    await db.update(teamInstancesTable).set({ roles: [...(inst!.roles as never[]), rev] as never }).where(eq(teamInstancesTable.id, instanceId));
    const { teamTasksTable } = await import("@workspace/db");
    await db.insert(teamTasksTable).values({ instanceId, planTaskId: "r1", roleKey: "rev", instructions: "", status: "done", outcome: "Branch rivisto: nessun problema", finishedAt: new Date() });
    await taskPull({ "b.txt": "due" });
    await db.update(teamCodeTasksTable).set({ prState: "merged" }).where(eq(teamCodeTasksTable.planTaskId, "t1"));
    await closeWorkIfDone(instanceId, { fromLead: true });
    expect((await items())[0]!.argsPublic).toMatchObject({ review: { roleKey: "rev", roleName: "Revisore", outcome: "Branch rivisto: nessun problema" } });
  });
});

// --- Squadre che non si fermano in silenzio (revisione 2026-12-18: I10, I11, I16) -----------------------------------------

type TaskStatus = "planned" | "done" | "blocked" | "failed";
const planTask = (id: string, status: TaskStatus) => ({ id, title: `T ${id}`, roleKey: "dev", instructions: "", status, outcome: status === "planned" ? null : "esito" });
const setPlan = (tasks: ReturnType<typeof planTask>[]) =>
  writePlanVersion(instanceId, { objective: "o", constraints: [], openPoints: [], manualActions: [], tasks: tasks as never }, "approved");
/** Riga del codice di un compito con la PR già unita (o chiusa) nel lavoro dato. */
const codeTask = (planTaskId: string, prState: "merged" | "closed" | "open", opts: { work?: number | null; updatedAt?: Date } = {}) =>
  db.insert(teamCodeTasksTable).values({
    instanceId,
    planTaskId,
    repo: REPO,
    branch: `botcave/${instanceId}-${planTaskId}`,
    baseBranch: workBranchName,
    headSha: "a".repeat(40),
    prNumber: 100 + Number(planTaskId.slice(1)),
    prUrl: "u",
    prState,
    ciState: "success",
    workId: opts.work === undefined ? workId : opts.work,
    ...(opts.updatedAt ? { updatedAt: opts.updatedAt } : {}),
  });
const addReviewer = async () => {
  const [inst] = await db.select().from(teamInstancesTable).where(eq(teamInstancesTable.id, instanceId));
  const rev = { key: "rev", name: "Revisore", task: "", isLead: false, runsOn: "cloud", aiModelId: null, tools: [], skills: [], localSkills: [], code: "read" };
  await db.update(teamInstancesTable).set({ roles: [...(inst!.roles as never[]), rev] as never }).where(eq(teamInstancesTable.id, instanceId));
};
const reviewTask = async (outcome = "Branch rivisto: nessun problema") => {
  const { teamTasksTable } = await import("@workspace/db");
  await db.insert(teamTasksTable).values({ instanceId, planTaskId: "r1", roleKey: "rev", instructions: "", status: "done", outcome, finishedAt: new Date() });
};
const leadClose = async (bulletin = "Fatto") => {
  const { LEAD_TOOLS, leadToolHandler } = await import("./lead-tools");
  const tool = LEAD_TOOLS.find((t) => t.name === "chiudi_lavoro")!;
  return leadToolHandler({ instanceId, userId: (await db.select().from(usersTable))[0]!.id, teamName: "Squadra", roleKeys: ["dev"] })(tool, { bulletin });
};
/** Riempie la coda «Da confermare» dell'utente (50 voci in attesa). */
const fillQueue = async () => {
  const userId = (await db.select().from(usersTable))[0]!.id;
  const rows = Array.from({ length: 50 }, (_, i) => ({ userId, number: 1000 + i, kind: "plan" as const, teamInstanceId: instanceId, argsEnc: "x", argsPublic: {}, recipient: "r", summary: "s" }));
  await db.insert(pendingActionsTable).values(rows);
};
const emptyQueue = () => db.delete(pendingActionsTable).where(eq(pendingActionsTable.kind, "plan"));

describe("I10: la chiusura automatica aspetta i compiti riusciti con la PR unita", () => {
  it("un compito fallito non fa chiudere il lavoro da solo: lo chiude il capo", async () => {
    await setPlan([planTask("t1", "done"), planTask("t2", "failed")]);
    await codeTask("t1", "merged");
    expect(await closeWorkIfDone(instanceId)).toBe("not_done");
    expect((await workRow()).status).toBe("open");
    expect(await items()).toHaveLength(0);
    expect(await closeWorkIfDone(instanceId, { fromLead: true })).toBe("closed");
    expect((await workRow()).status).toBe("awaiting_release");
  });

  it("un compito bloccato o ancora da fare non fa chiudere il lavoro da solo", async () => {
    await codeTask("t1", "merged");
    for (const status of ["blocked", "planned"] as const) {
      await setPlan([planTask("t1", "done"), planTask("t2", status)]);
      expect(await closeWorkIfDone(instanceId)).toBe("not_done");
    }
    expect((await workRow()).status).toBe("open");
  });

  it("compito finito con la PR chiusa senza merge, o senza PR: decide il capo", async () => {
    await setPlan([planTask("t1", "done"), planTask("t2", "done")]);
    await codeTask("t1", "merged");
    // t2 finito senza riga del codice (nessuna PR)
    expect(await closeWorkIfDone(instanceId)).toBe("not_done");
    await codeTask("t2", "closed");
    expect(await closeWorkIfDone(instanceId)).toBe("not_done");
    expect((await workRow()).status).toBe("open");
    await db.update(teamCodeTasksTable).set({ prState: "merged" }).where(eq(teamCodeTasksTable.planTaskId, "t2"));
    expect(await closeWorkIfDone(instanceId)).toBe("closed");
  });

  it("un compito unito in un lavoro precedente già rilasciato non trattiene il lavoro nuovo", async () => {
    const [old] = await db
      .insert(teamWorksTable)
      .values({ instanceId, number: 0, status: "released", repo: REPO, branch: `botcave/lavoro-${instanceId}-0`, baseBranch: "main", baseSha: "b".repeat(40), finishedAt: new Date() })
      .returning();
    await setPlan([planTask("t1", "done"), planTask("t2", "done")]);
    await codeTask("t1", "merged", { work: old!.id });
    // Nessuna PR unita in questo lavoro: niente chiusura automatica
    expect(await closeWorkIfDone(instanceId)).toBe("not_done");
    await codeTask("t2", "merged");
    expect(await closeWorkIfDone(instanceId)).toBe("closed");
  });
});

describe("I11: con un ruolo in lettura la chiusura automatica aspetta la revisione", () => {
  it("senza revisione il lavoro resta aperto; con la revisione dopo l'ultima PR unita si chiude e la voce la riporta", async () => {
    await addReviewer();
    await codeTask("t1", "merged", { updatedAt: new Date(Date.now() - 10 * 60_000) });
    expect(await closeWorkIfDone(instanceId)).toBe("not_done");
    expect((await workRow()).status).toBe("open");
    await reviewTask();
    expect(await closeWorkIfDone(instanceId)).toBe("closed");
    expect((await items())[0]!.argsPublic).toMatchObject({ review: { roleKey: "rev", outcome: "Branch rivisto: nessun problema" } });
  });

  it("con un turno del capo in coda o in corso il lavoro non si chiude da solo: il capo deve poter leggere la revisione", async () => {
    await addReviewer();
    await codeTask("t1", "merged", { updatedAt: new Date(Date.now() - 10 * 60_000) });
    await reviewTask();
    for (const status of ["queued", "running"] as const) {
      const [turn] = await db.insert(teamTurnsTable).values({ instanceId, reasons: [{ type: "task_finished", taskId: 1 }], status }).returning();
      expect(await closeWorkIfDone(instanceId), status).toBe("not_done");
      await db.update(teamTurnsTable).set({ status: "done", finishedAt: new Date() }).where(eq(teamTurnsTable.id, turn!.id));
    }
    // Finito il turno senza un nuovo compito né chiudi_lavoro, la sorveglianza chiude
    expect(await closeWorkIfDone(instanceId)).toBe("closed");
  });

  it("dalla sorveglianza: all'ultima PR unita il lavoro non si chiude nello stesso giro, ma al giro dopo la revisione", async () => {
    await addReviewer();
    await taskPull({ "b.txt": "due" });
    ciGreen();
    await watchCodeTasksOnce(at(60_000));
    await watchCodeTasksOnce(at(120_000));
    expect((await codeRow()).prState).toBe("merged");
    expect((await workRow()).status).toBe("open");
    expect(await items()).toHaveLength(0);
    await reviewTask("Rivisto il branch del lavoro: nessun problema");
    await leadIdle();
    await watchCodeTasksOnce(at(180_000));
    expect((await workRow()).status).toBe("awaiting_release");
    expect((await items())[0]!.argsPublic).toMatchObject({ review: { roleKey: "rev", outcome: "Rivisto il branch del lavoro: nessun problema" } });
  });

  it("una revisione creata prima dell'ultima PR unita non basta", async () => {
    await addReviewer();
    await reviewTask();
    // La PR risulta unita dopo la creazione del compito di revisione (orologio del processo avanti di mezz'ora)
    await codeTask("t1", "merged", { updatedAt: new Date(Date.now() + 30 * 60_000) });
    expect(await closeWorkIfDone(instanceId)).toBe("not_done");
    // Il capo può chiudere comunque
    expect(await closeWorkIfDone(instanceId, { fromLead: true })).toBe("closed");
  });

  it("una revisione non riuscita (blocked) non basta", async () => {
    await addReviewer();
    await codeTask("t1", "merged", { updatedAt: new Date(Date.now() - 10 * 60_000) });
    const { teamTasksTable } = await import("@workspace/db");
    await db.insert(teamTasksTable).values({ instanceId, planTaskId: "r1", roleKey: "rev", instructions: "", status: "blocked", outcome: "non leggo il branch", finishedAt: new Date() });
    expect(await closeWorkIfDone(instanceId)).toBe("not_done");
  });

  it("workBaseFor dà il branch del lavoro anche in attesa di Porta in produzione (il revisore legge il lavoro, non il base)", async () => {
    const { workBaseFor } = await import("./works");
    expect(await workBaseFor(instanceId, "r1")).toBe(workBranchName);
    await db.update(teamWorksTable).set({ status: "awaiting_release" }).where(eq(teamWorksTable.id, workId));
    expect(await workBaseFor(instanceId, "r1")).toBe(workBranchName);
    await db.update(teamWorksTable).set({ status: "releasing" }).where(eq(teamWorksTable.id, workId));
    expect(await workBaseFor(instanceId, "r1")).toBeNull();
    await db.update(teamWorksTable).set({ status: "released" }).where(eq(teamWorksTable.id, workId));
    expect(await workBaseFor(instanceId, "r1")).toBeNull();
  });
});

describe("I16: la voce Porta in produzione che non si accoda non resta in silenzio", () => {
  it("ensureReleaseItem dice l'esito vero: accodata, già in coda, non pronta", async () => {
    const { ensureReleaseItem } = await import("./works");
    await codeTask("t1", "merged");
    expect(await ensureReleaseItem(workId)).toBe("not_ready");
    await db.update(teamWorksTable).set({ status: "awaiting_release" }).where(eq(teamWorksTable.id, workId));
    expect(await ensureReleaseItem(workId)).toBe("queued");
    expect(await ensureReleaseItem(workId)).toBe("already");
    expect(await items()).toHaveLength(1);
  });

  it("coda piena: chiudi_lavoro lo dice al capo, dopo 5 minuti un solo evento bloccato, poi la voce si accoda e il conto si azzera", async () => {
    const { ensureReleaseItem, RELEASE_BLOCKED_NOTIFY_MS } = await import("./works");
    await codeTask("t1", "merged");
    await fillQueue();
    const out = await leadClose();
    expect(out).toEqual({ ok: true, content: WORK_MESSAGES.releasePending(WORK_MESSAGES.releaseQueueFull) });
    expect(await items()).toHaveLength(0);
    let work = await workRow();
    expect(work).toMatchObject({ status: "awaiting_release", pendingActionId: null, releaseBlockedNotified: false });
    expect(work.releaseBlockedSince).not.toBeNull();
    const since = work.releaseBlockedSince!.getTime();
    const blocked = async () => (await events()).filter((e) => e.type === "bloccato" && e.bulletin === WORK_MESSAGES.releaseBlocked(1, WORK_MESSAGES.releaseQueueFull));
    // Prima dei 5 minuti: nessun evento
    expect(await ensureReleaseItem(workId, new Date(since + RELEASE_BLOCKED_NOTIFY_MS - 1000))).toBe("queue_full");
    expect(await blocked()).toHaveLength(0);
    // Dopo: un evento, una volta sola
    expect(await ensureReleaseItem(workId, new Date(since + RELEASE_BLOCKED_NOTIFY_MS + 1000))).toBe("queue_full");
    expect(await ensureReleaseItem(workId, new Date(since + RELEASE_BLOCKED_NOTIFY_MS + 61_000))).toBe("queue_full");
    expect(await blocked()).toHaveLength(1);
    expect((await workRow()).releaseBlockedNotified).toBe(true);
    // La coda si libera: la voce entra e il conto si azzera
    await emptyQueue();
    expect(await ensureReleaseItem(workId, new Date(since + RELEASE_BLOCKED_NOTIFY_MS + 121_000))).toBe("queued");
    work = await workRow();
    expect(work).toMatchObject({ releaseBlockedSince: null, releaseBlockedNotified: false });
    expect(work.pendingActionId).not.toBeNull();
  });

  it("accesso al repository perso: chiudi_lavoro lo dice al capo e l'evento porta il motivo", async () => {
    const { ensureReleaseItem, RELEASE_BLOCKED_NOTIFY_MS } = await import("./works");
    const { githubInstallationsTable } = await import("@workspace/db");
    await codeTask("t1", "merged");
    await db.delete(githubInstallationsTable);
    const out = await leadClose();
    expect(out).toEqual({ ok: true, content: WORK_MESSAGES.releasePending(WORK_MESSAGES.noAccess) });
    const since = (await workRow()).releaseBlockedSince!.getTime();
    expect(await ensureReleaseItem(workId, new Date(since + RELEASE_BLOCKED_NOTIFY_MS + 1000))).toBe("no_access");
    expect((await events()).some((e) => e.type === "bloccato" && e.bulletin === WORK_MESSAGES.releaseBlocked(1, WORK_MESSAGES.noAccess))).toBe(true);
  });

  it("GitHub che non risponde: nessuna eccezione, esito github_error e il capo lo sa", async () => {
    await codeTask("t1", "merged");
    gh.failWith = (req) => (req.path.includes("/git/ref") || req.path.includes("/branches/") ? 500 : null);
    const out = await leadClose();
    gh.failWith = null;
    expect(out).toEqual({ ok: true, content: WORK_MESSAGES.releasePending(WORK_MESSAGES.releaseGithub) });
    expect((await workRow()).releaseBlockedSince).not.toBeNull();
    // Al giro dopo GitHub risponde: la voce si accoda
    const { sweepWorks } = await import("./works");
    await sweepWorks();
    expect(await items()).toHaveLength(1);
    expect((await workRow()).releaseBlockedSince).toBeNull();
  });

  it("voce accodata subito: chiudi_lavoro risponde che è in Da confermare", async () => {
    await codeTask("t1", "merged");
    const out = await leadClose();
    expect(out).toEqual({ ok: true, content: WORK_MESSAGES.closedQueued });
  });
});
