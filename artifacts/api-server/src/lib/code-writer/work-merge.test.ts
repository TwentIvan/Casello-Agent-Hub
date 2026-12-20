import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { appsTable, db, pool, teamCodeTasksTable, teamEventsTable, teamInstancesTable, teamTasksTable, teamTurnsTable, teamWorksTable, usersTable } from "@workspace/db";
import { startFakeGithub, type FakeGithub } from "../../../test/fake-github";
import { clearInstallationTokenCache } from "../github/app";
import { githubConfig, resetGithubConfigForTests } from "../github/config";
import { getPlan, writePlanVersion } from "../teams/plan";
import { WORK_MESSAGES } from "../teams/works";
import { commitFiles, createBranch, createDraftPull, getCommitTree, type RepoRef } from "./github-git";
import { MERGE_MESSAGES, mergeTeamPull } from "./merge";
import { resetWatcherForTests, watchCodeTasksOnce } from "./watcher";

// Merge automatico delle PR dei compiti sul branch del lavoro con la CI verde, CI obbligatoria (PGlite + finto GitHub)

const REPO = "ivan/mister";
const ENV_KEYS = ["GITHUB_APP_ID", "GITHUB_APP_SLUG", "GITHUB_APP_CLIENT_ID", "GITHUB_APP_CLIENT_SECRET", "GITHUB_APP_PRIVATE_KEY", "GITHUB_API_BASE", "GITHUB_WEB_BASE"];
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
const reasons = async () => (await db.select().from(teamTurnsTable).where(eq(teamTurnsTable.instanceId, instanceId))).flatMap((t) => t.reasons);
const codeRow = async () => (await db.select().from(teamCodeTasksTable).where(eq(teamCodeTasksTable.id, codeId)))[0]!;
const workRow = async () => (await db.select().from(teamWorksTable).where(eq(teamWorksTable.id, workId)))[0]!;

beforeEach(async () => {
  clearInstallationTokenCache();
  resetWatcherForTests();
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
    .values({ name: "Mister", slug: "mister", baseUrl: "https://mister.example", sourceType: "github", sourceRepo: REPO, sourceInstallationId: 7 })
    .returning();
  const [inst] = await db
    .insert(teamInstancesTable)
    .values({ name: "Squadra", refAppId: app!.id, refType: "wi", refId: "1", refTitle: "WI 1", status: "active", roles: [], createdBy: u!.id, activatedBy: u!.id })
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

describe("merge automatico sul branch del lavoro", () => {
  it("CI verde: Botcave unisce con squash sul branch del lavoro, al giro dopo pr_closed", async () => {
    await taskPull({ "b.txt": "due" });
    ciGreen();
    await watchCodeTasksOnce(at(60_000));
    const pull = gh.pulls.get(REPO)![0]!;
    expect(pull).toMatchObject({ merged: true, mergeMethod: "squash" });
    expect(gh.filesAt(REPO, workBranchName)).toMatchObject({ "a.txt": "uno", "b.txt": "due" });
    expect(gh.filesAt(REPO, "main")).toEqual({ "a.txt": "uno" });
    await watchCodeTasksOnce(at(120_000));
    expect((await codeRow()).prState).toBe("merged");
    expect((await workRow()).headSha).toBe(gh.git.get(REPO)!.refs.get(`heads/${workBranchName}`));
  });

  it("PR che contiene la testa del base: merge vero, il base resta antenato del lavoro", async () => {
    const git = gh.git.get(REPO)!;
    // main avanza dopo l'apertura del lavoro; il compito unisce main nel suo branch con un merge vero
    const mainHead = gh.commitOn(REPO, "main", [git.refs.get("heads/main")!], { "a.txt": "uno", "c.txt": "tre" }, "main avanti");
    await taskPull({ "b.txt": "due" });
    prHead = gh.commitOn(REPO, `botcave/${instanceId}-t1`, [prHead, mainHead], { "a.txt": "uno", "b.txt": "due", "c.txt": "tre" }, "Merge di main");
    await db.update(teamCodeTasksTable).set({ headSha: prHead }).where(eq(teamCodeTasksTable.id, codeId));
    ciGreen();
    await watchCodeTasksOnce(at(60_000));
    expect(gh.pulls.get(REPO)![0]!).toMatchObject({ merged: true, mergeMethod: "merge" });
    expect(gh.isAncestor(REPO, mainHead, workBranchName)).toBe(true);
    expect(gh.filesAt(REPO, workBranchName)).toMatchObject({ "a.txt": "uno", "b.txt": "due", "c.txt": "tre" });
  });

  it("PR con uno script -post: unita e il nome finisce nel lavoro", async () => {
    await taskPull({ "docs/migrations/2026-11-18-x-post.sql": "DROP TABLE vecchia;" });
    ciGreen();
    await watchCodeTasksOnce(at(60_000));
    expect(gh.pulls.get(REPO)![0]!.merged).toBe(true);
    expect((await workRow()).postScripts).toEqual(["docs/migrations/2026-11-18-x-post.sql"]);
  });

  it("PR che tocca i workflow: nessun merge, compito bloccato con il messaggio", async () => {
    await taskPull({ ".github/workflows/ci.yml": "on: push" });
    ciGreen();
    await watchCodeTasksOnce(at(60_000));
    expect(gh.pulls.get(REPO)![0]!.merged).toBe(false);
    const ev = await events();
    expect(ev.some((e) => e.type === "bloccato" && e.detail === MERGE_MESSAGES.workflows)).toBe(true);
    expect((await getPlan(instanceId)).tasks[0]).toMatchObject({ status: "blocked", outcome: MERGE_MESSAGES.workflows });
  });

  it("nessuna CI: compito bloccato con il messaggio della CI obbligatoria, nessun merge", async () => {
    await taskPull({ "b.txt": "due" });
    await watchCodeTasksOnce(at(11 * 60_000));
    expect(gh.pulls.get(REPO)![0]!.merged).toBe(false);
    expect((await getPlan(instanceId)).tasks[0]).toMatchObject({ status: "blocked", outcome: WORK_MESSAGES.noCi });
    const ev = await events();
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ type: "bloccato" });
  });

  it("unisci_pr su una PR del lavoro: rifiuto", async () => {
    await taskPull({ "b.txt": "due" });
    ciGreen();
    const res = await mergeTeamPull(instanceId, { compito: "t1" });
    expect(res).toEqual({ ok: false, content: WORK_MESSAGES.workPull });
  });
});

describe("freno dei fallimenti", () => {
  it("la CI mancante è un problema d'ambiente: non conta nei 3 fallimenti", async () => {
    const { isEnvironmentFailure } = await import("../teams/lead-tools");
    expect(isEnvironmentFailure(WORK_MESSAGES.noCi)).toBe(true);
  });
});

describe("I1: merge ritentato", () => {
  it("un merge non riuscito al primo giro (lavoro momentaneamente non aperto) si ritenta ai giri dopo", async () => {
    await taskPull({ "b.txt": "due" });
    ciGreen();
    await db.update(teamWorksTable).set({ status: "awaiting_release" }).where(eq(teamWorksTable.id, workId));
    await watchCodeTasksOnce(at(60_000));
    expect(gh.pulls.get(REPO)![0]!.merged).toBe(false);
    await db.update(teamWorksTable).set({ status: "open" }).where(eq(teamWorksTable.id, workId));
    await watchCodeTasksOnce(at(120_000));
    expect(gh.pulls.get(REPO)![0]!.merged).toBe(true);
  });

  it("un rifiuto si notifica una volta sola, anche se il merge si ritenta", async () => {
    await taskPull({ ".github/workflows/ci.yml": "on: push" });
    ciGreen();
    await watchCodeTasksOnce(at(60_000));
    await watchCodeTasksOnce(at(120_000));
    const ev = await events();
    expect(ev.filter((e) => e.type === "bloccato" && e.detail === MERGE_MESSAGES.workflows)).toHaveLength(1);
  });
});

describe("I13: errori temporanei di GitHub al merge", () => {
  const failing = (match: (req: { method: string; path: string }) => boolean, status: number) => {
    gh.failWith = (req) => (match(req) ? status : null);
  };
  const isMerge = (req: { method: string; path: string }) => req.method === "PUT" && /\/pulls\/\d+\/merge$/.test(req.path);
  const isFiles = (req: { method: string; path: string }) => req.method === "GET" && /\/pulls\/\d+\/files/.test(req.path);
  const restore = () => {
    gh.failWith = null;
    gh.failHeaders = {};
  };

  it("GitHub risponde 502 al merge: nessun blocco né turno, il merge riesce al giro dopo", async () => {
    await taskPull({ "b.txt": "due" });
    ciGreen();
    failing(isMerge, 502);
    try {
      await watchCodeTasksOnce(at(60_000));
    } finally {
      restore();
    }
    expect(gh.pulls.get(REPO)![0]!.merged).toBe(false);
    expect((await events()).filter((e) => e.type === "bloccato")).toHaveLength(0);
    expect((await getPlan(instanceId)).tasks[0]).toMatchObject({ status: "done", outcome: "ok" });
    expect((await reasons()).filter((r) => r.type === "merge_failed")).toHaveLength(0);
    // La prenotazione del merge è stata tolta: il giro dopo unisce
    expect((await codeRow()).botcaveMergedAt).toBeNull();

    await watchCodeTasksOnce(at(120_000));
    expect(gh.pulls.get(REPO)![0]!.merged).toBe(true);
    expect((await events()).filter((e) => e.type === "bloccato")).toHaveLength(0);
  });

  it("limite di richieste di GitHub (403 con x-ratelimit-remaining 0): vale come errore temporaneo", async () => {
    await taskPull({ "b.txt": "due" });
    ciGreen();
    failing(isFiles, 403);
    gh.failHeaders = { "x-ratelimit-remaining": "0" };
    try {
      await watchCodeTasksOnce(at(60_000));
    } finally {
      restore();
    }
    expect(gh.pulls.get(REPO)![0]!.merged).toBe(false);
    expect((await events()).filter((e) => e.type === "bloccato")).toHaveLength(0);
    expect((await reasons()).filter((r) => r.type === "merge_failed")).toHaveLength(0);
    await watchCodeTasksOnce(at(120_000));
    expect(gh.pulls.get(REPO)![0]!.merged).toBe(true);
  });

  it("rifiuto vero dopo un primo giro andato a vuoto: riferito comunque, e una volta sola", async () => {
    await taskPull({ ".github/workflows/ci.yml": "on: push" });
    ciGreen();
    failing(isFiles, 500);
    try {
      await watchCodeTasksOnce(at(60_000));
    } finally {
      restore();
    }
    expect((await events()).filter((e) => e.type === "bloccato")).toHaveLength(0);

    await watchCodeTasksOnce(at(120_000));
    await watchCodeTasksOnce(at(180_000));
    // Dopo un riavvio (memoria vuota) fa fede l'esito già scritto nel PLAN: nessun secondo avviso
    resetWatcherForTests();
    await watchCodeTasksOnce(at(240_000));
    expect((await events()).filter((e) => e.type === "bloccato" && e.detail === MERGE_MESSAGES.workflows)).toHaveLength(1);
    expect((await getPlan(instanceId)).tasks[0]).toMatchObject({ status: "blocked", outcome: MERGE_MESSAGES.workflows });
    expect((await reasons()).filter((r) => r.type === "merge_failed")).toEqual([{ type: "merge_failed", taskCodeId: codeId, message: MERGE_MESSAGES.workflows }]);
  });

  it("un'esecuzione del compito è ripartita: il merge ritentato aspetta la sua fine", async () => {
    await taskPull({ "b.txt": "due" });
    ciGreen();
    await db.update(teamWorksTable).set({ status: "awaiting_release" }).where(eq(teamWorksTable.id, workId));
    await watchCodeTasksOnce(at(60_000));
    await db.update(teamWorksTable).set({ status: "open" }).where(eq(teamWorksTable.id, workId));
    const [exec] = await db.insert(teamTasksTable).values({ instanceId, planTaskId: "t1", roleKey: "dev", instructions: "", status: "running" }).returning();
    await watchCodeTasksOnce(at(120_000));
    expect(gh.pulls.get(REPO)![0]!.merged).toBe(false);
    await db.update(teamTasksTable).set({ status: "done", finishedAt: at(150_000) }).where(eq(teamTasksTable.id, exec!.id));
    await watchCodeTasksOnce(at(180_000));
    expect(gh.pulls.get(REPO)![0]!.merged).toBe(true);
  });

  it("PR unita dopo un rifiuto: il PLAN torna done con «PR #n unita»", async () => {
    await taskPull({ "b.txt": "due" });
    ciGreen();
    await db.insert(teamTasksTable).values({ instanceId, planTaskId: "t1", roleKey: "dev", instructions: "", status: "done", outcome: "ok", finishedAt: T0 });
    // GitHub rifiuta davvero il merge (regole del branch): compito bloccato e turno del capo
    failing(isMerge, 405);
    try {
      await watchCodeTasksOnce(at(60_000));
    } finally {
      restore();
    }
    expect((await getPlan(instanceId)).tasks[0]).toMatchObject({ status: "blocked" });
    expect((await reasons()).filter((r) => r.type === "merge_failed")).toHaveLength(1);

    // Al giro dopo il merge passa, poi la sorveglianza vede la PR unita
    await watchCodeTasksOnce(at(120_000));
    const n = gh.pulls.get(REPO)![0]!.number;
    expect(gh.pulls.get(REPO)![0]!.merged).toBe(true);
    await watchCodeTasksOnce(at(180_000));
    expect((await codeRow()).prState).toBe("merged");
    expect((await getPlan(instanceId)).tasks[0]).toMatchObject({ status: "done", outcome: `PR #${n} unita` });
  });
});
