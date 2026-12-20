import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { appsTable, bugReportsTable, db, pool, teamCodeTasksTable, teamEventsTable, teamInstancesTable, teamTasksTable, teamTurnsTable, usersTable } from "@workspace/db";
import { startFakeGithub, type FakeGithub } from "../../../test/fake-github";
import { clearInstallationTokenCache } from "../github/app";
import { resetGithubConfigForTests } from "../github/config";
import { planForModel, taskPulls } from "../teams/lead-tools";
import { getPlan, writePlanVersion } from "../teams/plan";
import { setLogHostsForTests } from "./github-git";
import { resetWatcherForTests, watchCodeTasksOnce } from "./watcher";

// Sorveglianza della CI: PGlite + finto GitHub, configurazione GitHub dall'ambiente

const REPO = "ivan/mister";
const ENV_KEYS = ["GITHUB_APP_ID", "GITHUB_APP_SLUG", "GITHUB_APP_CLIENT_ID", "GITHUB_APP_CLIENT_SECRET", "GITHUB_APP_PRIVATE_KEY", "GITHUB_API_BASE", "GITHUB_WEB_BASE"];
const saved: Record<string, string | undefined> = {};
const T0 = new Date("2026-11-10T10:00:00Z");
const at = (ms: number) => new Date(T0.getTime() + ms);
const SHA1 = "a".repeat(40);
const SHA2 = "b".repeat(40);

let gh: FakeGithub;
let instanceId: number;
let codeId: number;

beforeAll(async () => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  gh = await startFakeGithub();
  setLogHostsForTests([new URL(gh.apiBase).host]);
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
  setLogHostsForTests(null);
  await gh.close();
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  resetGithubConfigForTests();
  await pool.query("TRUNCATE users, apps, team_instances RESTART IDENTITY CASCADE");
});

beforeEach(async () => {
  clearInstallationTokenCache();
  resetWatcherForTests();
  gh.pulls.clear();
  gh.checkRuns.clear();
  gh.jobLogs.clear();
  gh.reruns.length = 0;
  gh.statuses.clear();
  gh.installations.clear();
  gh.repos.clear();
  gh.installationPermissions.clear();
  gh.addInstallation({ id: 7, appId: Number(gh.appId), accountLogin: "ivan", accountType: "User", repositorySelection: "selected" }, [
    { fullName: REPO, defaultBranch: "main", private: true },
  ]);
  gh.installationPermissions.set(7, { contents: "write", pull_requests: "write", checks: "read", statuses: "read", actions: "read", issues: "write", metadata: "read" });
  gh.pulls.set(REPO, [{ number: 5, head: "botcave/1-t1", base: "main", title: "t", body: "", draft: true, state: "open", merged: false, headSha: SHA1 }]);

  await pool.query("TRUNCATE users, apps, team_instances RESTART IDENTITY CASCADE");
  const [u] = await db.insert(usersTable).values({ email: "capo@example.com", name: "Ivan" }).returning();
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
  const [code] = await db
    .insert(teamCodeTasksTable)
    .values({ instanceId, planTaskId: "t1", repo: REPO, branch: "botcave/1-t1", baseBranch: "main", headSha: SHA1, prNumber: 5, prUrl: "u", prState: "open", ciState: "pending", lastCommitAt: T0 })
    .returning();
  codeId = code!.id;
});

const run = (name: string, status = "completed", conclusion: string | null = "success", sha = SHA1) => {
  const list = gh.checkRuns.get(sha) ?? [];
  list.push({ id: list.length + 1, name, status, conclusion, annotations: [] });
  gh.checkRuns.set(sha, list);
};
const events = async () => (await db.select().from(teamEventsTable).where(eq(teamEventsTable.instanceId, instanceId))).sort((a, b) => a.id - b.id);
const reasons = async () => (await db.select().from(teamTurnsTable).where(eq(teamTurnsTable.instanceId, instanceId))).flatMap((t) => t.reasons);
const row = async () => (await db.select().from(teamCodeTasksTable).where(eq(teamCodeTasksTable.id, codeId)))[0]!;

describe("sorveglianza della CI", () => {
  it("CI rossa: compito blocked nel PLAN, evento e turno ci_finished una volta sola", async () => {
    run("build");
    run("test", "completed", "failure");
    await watchCodeTasksOnce(at(60_000));
    await watchCodeTasksOnce(at(120_000));
    const ev = await events();
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ type: "bloccato", bulletin: "Compito t1: CI non superata sulla PR #5", detail: "CI non superata: test" });
    expect(await reasons()).toEqual([{ type: "ci_finished", taskCodeId: codeId, outcome: "failure" }]);
    const plan = await getPlan(instanceId);
    expect(plan.tasks[0]).toMatchObject({ status: "blocked", outcome: "CI non superata: test" });
    expect(await row()).toMatchObject({ ciState: "failure", ciSummary: "CI non superata: test", ciNotifiedSha: SHA1 });
  });

  const networkFailure = (step = "Run npm ci", log = "npm error code EIDLETIMEOUT") => {
    gh.checkRuns.set(SHA1, [
      { id: 1, name: "Test", status: "completed", conclusion: "failure", annotations: [], jobId: 55, failedSteps: [step] },
      { id: 2, name: "Test", status: "completed", conclusion: "success", annotations: [], jobId: 56 },
    ]);
    gh.jobLogs.set(55, log);
  };
  const allowRerun = () => gh.installationPermissions.set(7, { ...gh.installationPermissions.get(7)!, actions: "write" });

  it("CI caduta per la rete: rilanciata una volta, poi verde; il capo vede PR e CI", async () => {
    allowRerun();
    networkFailure();
    await watchCodeTasksOnce(at(60_000));
    expect(gh.reruns).toEqual([1]);
    expect(await events()).toHaveLength(0);
    expect(await reasons()).toEqual([]);
    expect(await row()).toMatchObject({ ciState: "pending", ciRetriedSha: SHA1, ciNotifiedSha: null, ciFailures: 0 });
    const plan = JSON.parse(planForModel(await getPlan(instanceId), null, await taskPulls(instanceId)));
    expect(plan.tasks[0].pr).toEqual({ numero: 5, stato: "open", ci: "in corso · rilanciata da Botcave per un problema di rete" });
    // GitHub riporta ancora l'esito vecchio: si aspetta
    await watchCodeTasksOnce(at(120_000));
    expect(await events()).toHaveLength(0);
    gh.checkRuns.get(SHA1)![0]!.conclusion = "success";
    await watchCodeTasksOnce(at(300_000));
    expect(await reasons()).toEqual([{ type: "ci_finished", taskCodeId: codeId, outcome: "success" }]);
  });

  it("CI ancora caduta dopo il rilancio: si riferisce come rossa, senza un secondo rilancio", async () => {
    allowRerun();
    networkFailure();
    await watchCodeTasksOnce(at(60_000));
    await watchCodeTasksOnce(at(300_000));
    await watchCodeTasksOnce(at(360_000));
    expect(gh.reruns).toEqual([1]);
    expect(await reasons()).toEqual([{ type: "ci_finished", taskCodeId: codeId, outcome: "failure" }]);
    expect((await taskPulls(instanceId)).get("t1")!.ci).toContain("rossa · CI non superata: Test");
  });

  it("test rossi, anche con un errore di rete nel log: nessun rilancio", async () => {
    allowRerun();
    networkFailure("Run npx vitest run", "Error: connect ECONNREFUSED 127.0.0.1:5432");
    await watchCodeTasksOnce(at(60_000));
    expect(gh.reruns).toEqual([]);
    expect(await reasons()).toEqual([{ type: "ci_finished", taskCodeId: codeId, outcome: "failure" }]);
  });

  it("permesso di rilancio mancante: lo dice una volta, poi riferisce la CI rossa", async () => {
    networkFailure();
    await watchCodeTasksOnce(at(60_000));
    await watchCodeTasksOnce(at(120_000));
    await watchCodeTasksOnce(at(180_000));
    expect(gh.reruns).toEqual([]);
    const ev = await events();
    expect(ev.map((e) => e.bulletin)).toEqual([
      "Compito t1: CI della PR #5 fallita per la rete, non ho potuto rilanciarla",
      "Compito t1: CI non superata sulla PR #5",
    ]);
    expect(ev[0]!.detail).toContain("actions");
  });

  it("CI rilanciata a mano giorni dopo: niente avviso delle 2 ore", async () => {
    gh.checkRuns.set(SHA1, [{ id: 1, name: "Test", status: "in_progress", conclusion: null, annotations: [], startedAt: at(86_400_000).toISOString() }]);
    await watchCodeTasksOnce(at(86_400_000 + 60_000));
    expect(await events()).toHaveLength(0);
    await watchCodeTasksOnce(at(86_400_000 + 2 * 3_600_000 + 1000));
    expect(await events()).toHaveLength(1);
  });

  it("CI verde", async () => {
    run("build");
    await watchCodeTasksOnce(at(60_000));
    await watchCodeTasksOnce(at(120_000));
    const ev = await events();
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ type: "compito_finito", bulletin: "Compito t1: CI verde, PR #5 pronta per la revisione" });
    expect(await reasons()).toEqual([{ type: "ci_finished", taskCodeId: codeId, outcome: "success" }]);
    expect(await row()).toMatchObject({ ciState: "success", ciSummary: "CI verde" });
  });

  it("nessuna CI", async () => {
    await watchCodeTasksOnce(at(5 * 60_000));
    expect(await events()).toHaveLength(0);
    await watchCodeTasksOnce(at(11 * 60_000));
    const ev = await events();
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ type: "compito_finito", bulletin: "Compito t1: nessuna CI configurata, PR #5 pronta per la revisione" });
    expect(await reasons()).toEqual([{ type: "ci_finished", taskCodeId: codeId, outcome: "none" }]);
  });

  it("pending da 2 ore: evento una volta", async () => {
    run("build", "in_progress", null);
    await watchCodeTasksOnce(at(3_600_000));
    expect(await events()).toHaveLength(0);
    await watchCodeTasksOnce(at(2 * 3_600_000 + 1000));
    await watchCodeTasksOnce(at(3 * 3_600_000));
    const ev = await events();
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ type: "bloccato", bulletin: "CI della PR #5 non conclusa da 2 ore" });
    expect(await reasons()).toEqual([]);
  });

  it("PR unita: pr_closed merged e nessuna sorveglianza dopo", async () => {
    gh.pulls.get(REPO)![0]!.state = "closed";
    gh.pulls.get(REPO)![0]!.merged = true;
    await watchCodeTasksOnce(at(60_000));
    await watchCodeTasksOnce(at(120_000));
    const ev = await events();
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ type: "compito_finito", bulletin: "Compito t1: PR #5 unita" });
    expect(await reasons()).toEqual([{ type: "pr_closed", taskCodeId: codeId, merged: true }]);
    expect((await row()).prState).toBe("merged");
  });

  it("squadra per i bug: PR unita chiude la segnalazione, PR chiusa senza merge no", async () => {
    await db.update(teamInstancesTable).set({ bugTeam: true }).where(eq(teamInstancesTable.id, instanceId));
    await writePlanVersion(
      instanceId,
      { objective: "o", constraints: [], openPoints: [], manualActions: [], tasks: [{ id: "t1", title: "T", roleKey: "dev", instructions: "", status: "done", outcome: "ok", issue: 12 }] },
      "approved",
    );
    const [app] = await db.select().from(appsTable);
    const [bug] = await db
      .insert(bugReportsTable)
      .values({ appId: app!.id, number: 1, reporterKind: "browser", browserKeyHash: "h", title: "t", description: "d", status: "in_progress", teamInstanceId: instanceId, issueNumber: 12 })
      .returning();
    gh.pulls.get(REPO)![0]!.state = "closed";
    gh.pulls.get(REPO)![0]!.merged = false;
    await watchCodeTasksOnce(at(60_000));
    expect((await db.select().from(bugReportsTable).where(eq(bugReportsTable.id, bug!.id)))[0]!.status).toBe("in_progress");

    await db.update(teamCodeTasksTable).set({ prState: "open" }).where(eq(teamCodeTasksTable.id, codeId));
    gh.pulls.get(REPO)![0]!.merged = true;
    await watchCodeTasksOnce(at(120_000));
    await watchCodeTasksOnce(at(180_000));
    const after = (await db.select().from(bugReportsTable).where(eq(bugReportsTable.id, bug!.id)))[0]!;
    expect(after.status).toBe("fixed");
    expect(after.prUrl).toBe("u");
  });

  it("PR chiusa senza merge", async () => {
    gh.pulls.get(REPO)![0]!.state = "closed";
    await watchCodeTasksOnce(at(60_000));
    expect((await events())[0]).toMatchObject({ type: "bloccato", bulletin: "Compito t1: PR #5 chiusa senza merge" });
    expect(await reasons()).toEqual([{ type: "pr_closed", taskCodeId: codeId, merged: false }]);
  });

  it("nuovo commit dopo la CI rossa riapre la notifica", async () => {
    run("test", "completed", "failure");
    await watchCodeTasksOnce(at(60_000));
    gh.pulls.get(REPO)![0]!.headSha = SHA2;
    run("test", "completed", "success", SHA2);
    await watchCodeTasksOnce(at(120_000));
    const ev = await events();
    expect(ev.map((e) => e.bulletin)).toEqual(["Compito t1: CI non superata sulla PR #5", "Compito t1: CI verde, PR #5 pronta per la revisione"]);
    const r = await row();
    expect(r).toMatchObject({ headSha: SHA2, ciNotifiedSha: SHA2, ciState: "success" });
    expect(r.lastCommitAt!.getTime()).toBe(at(120_000).getTime());
  });

  it("ci_failures: +1 a ogni CI rossa notificata, a zero con la CI verde o senza CI", async () => {
    const SHA3 = "c".repeat(40);
    const SHA4 = "d".repeat(40);
    run("test", "completed", "failure");
    await watchCodeTasksOnce(at(60_000));
    await watchCodeTasksOnce(at(90_000));
    expect((await row()).ciFailures).toBe(1);
    gh.pulls.get(REPO)![0]!.headSha = SHA2;
    run("test", "completed", "failure", SHA2);
    await watchCodeTasksOnce(at(120_000));
    expect((await row()).ciFailures).toBe(2);
    gh.pulls.get(REPO)![0]!.headSha = SHA3;
    run("test", "completed", "success", SHA3);
    await watchCodeTasksOnce(at(180_000));
    expect((await row()).ciFailures).toBe(0);
    gh.pulls.get(REPO)![0]!.headSha = SHA4;
    run("test", "completed", "failure", SHA4);
    await watchCodeTasksOnce(at(240_000));
    expect((await row()).ciFailures).toBe(1);
    await db.update(teamCodeTasksTable).set({ ciFailures: 2 }).where(eq(teamCodeTasksTable.id, codeId));
    gh.pulls.get(REPO)![0]!.headSha = "e".repeat(40);
    await watchCodeTasksOnce(at(300_000));
    await watchCodeTasksOnce(at(300_000 + 11 * 60_000));
    expect(await row()).toMatchObject({ ciState: "none", ciFailures: 0 });
  });

  it("squadra chiusa: riga ignorata", async () => {
    await db.update(teamInstancesTable).set({ status: "closed" }).where(eq(teamInstancesTable.id, instanceId));
    run("build");
    await watchCodeTasksOnce(at(60_000));
    expect(await events()).toHaveLength(0);
    expect((await row()).ciCheckedAt).toBeNull();
  });

  it("compito del PLAN in esecuzione: esito rinviato, poi notificato una volta", async () => {
    run("test", "completed", "failure");
    const plan = await getPlan(instanceId);
    await writePlanVersion(instanceId, { ...plan, tasks: [{ ...plan.tasks[0]!, status: "running", outcome: null }] }, "approved");
    const [exec] = await db.insert(teamTasksTable).values({ instanceId, planTaskId: "t1", roleKey: "dev", instructions: "", status: "running" }).returning();
    await watchCodeTasksOnce(at(60_000));
    expect(await events()).toHaveLength(0);
    expect(await reasons()).toEqual([]);
    expect((await getPlan(instanceId)).tasks[0]!.status).toBe("running");
    expect(await row()).toMatchObject({ ciState: "failure", ciNotifiedSha: null });
    await db.update(teamTasksTable).set({ status: "done" }).where(eq(teamTasksTable.id, exec!.id));
    await watchCodeTasksOnce(at(120_000));
    await watchCodeTasksOnce(at(180_000));
    expect(await events()).toHaveLength(1);
    expect(await reasons()).toHaveLength(1);
    expect((await getPlan(instanceId)).tasks[0]!.status).toBe("blocked");
  });

  it("errore di GitHub: riga saltata e ci_checked_at aggiornato", async () => {
    gh.pulls.set(REPO, []);
    await watchCodeTasksOnce(at(60_000));
    expect(await events()).toHaveLength(0);
    expect((await row()).ciCheckedAt!.getTime()).toBe(at(60_000).getTime());
  });
});

describe("I16: errori persistenti di GitHub nel bollettino", () => {
  const PERMS = { contents: "write", pull_requests: "write", checks: "read", statuses: "read", actions: "read", issues: "write", metadata: "read" };
  const { pull_requests: _, ...NO_PULLS } = PERMS;
  const setPerms = (p: Record<string, string>) => {
    gh.installationPermissions.set(7, p);
    clearInstallationTokenCache();
  };

  it("permesso non accettato: dopo 5 minuti di errori un evento bloccato una volta sola, col messaggio fisso", async () => {
    setPerms(NO_PULLS);
    await watchCodeTasksOnce(at(60_000));
    expect(await row()).toMatchObject({ watchErrorNotified: false });
    expect((await row()).watchFailedSince!.getTime()).toBe(at(60_000).getTime());
    await watchCodeTasksOnce(at(4 * 60_000));
    expect(await events()).toHaveLength(0);
    // Il primo errore resta la data di riferimento
    expect((await row()).watchFailedSince!.getTime()).toBe(at(60_000).getTime());

    await watchCodeTasksOnce(at(6 * 60_000));
    await watchCodeTasksOnce(at(7 * 60_000));
    await watchCodeTasksOnce(at(60 * 60_000));
    const ev = await events();
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ type: "bloccato", bulletin: "Compito t1: non riesco a controllare la PR #5 su GitHub" });
    expect(ev[0]!.detail).toContain("l'App GitHub non ha il permesso");
    expect(ev[0]!.detail).toContain("pull_requests");
    expect(await reasons()).toEqual([]);
    expect(await row()).toMatchObject({ watchErrorNotified: true, prState: "open" });
  });

  it("al primo controllo riuscito il conto si azzera: un errore successivo riparte da capo", async () => {
    setPerms(NO_PULLS);
    await watchCodeTasksOnce(at(60_000));
    await watchCodeTasksOnce(at(7 * 60_000));
    expect(await events()).toHaveLength(1);

    setPerms(PERMS);
    run("build", "in_progress", null);
    await watchCodeTasksOnce(at(8 * 60_000));
    expect(await row()).toMatchObject({ watchFailedSince: null, watchErrorNotified: false, ciState: "pending" });

    setPerms(NO_PULLS);
    await watchCodeTasksOnce(at(9 * 60_000));
    await watchCodeTasksOnce(at(11 * 60_000));
    expect(await events()).toHaveLength(1);
    await watchCodeTasksOnce(at(15 * 60_000));
    expect(await events()).toHaveLength(2);
  });

  it("un errore breve non arriva al bollettino", async () => {
    gh.failWith = () => 502;
    try {
      await watchCodeTasksOnce(at(60_000));
      await watchCodeTasksOnce(at(2 * 60_000));
    } finally {
      gh.failWith = null;
    }
    run("build");
    await watchCodeTasksOnce(at(10 * 60_000));
    expect((await events()).map((e) => e.bulletin)).toEqual(["Compito t1: CI verde, PR #5 pronta per la revisione"]);
    expect(await row()).toMatchObject({ watchFailedSince: null, watchErrorNotified: false });
  });
});

describe("I13: PR unita dopo un blocco", () => {
  const merge = () => {
    gh.pulls.get(REPO)![0]!.state = "closed";
    gh.pulls.get(REPO)![0]!.merged = true;
  };
  const execution = (status: "done" | "blocked" | "running") =>
    db.insert(teamTasksTable).values({ instanceId, planTaskId: "t1", roleKey: "dev", instructions: "", status, outcome: status === "running" ? null : "esito", finishedAt: status === "running" ? null : T0 });
  const planTask = async () => (await getPlan(instanceId)).tasks[0]!;

  it("compito bloccato dalla CI rossa, poi PR unita: il PLAN torna done con «PR #5 unita»", async () => {
    await execution("done");
    run("test", "completed", "failure");
    await watchCodeTasksOnce(at(60_000));
    expect(await planTask()).toMatchObject({ status: "blocked", outcome: "CI non superata: test" });
    merge();
    await watchCodeTasksOnce(at(120_000));
    await watchCodeTasksOnce(at(180_000));
    expect(await planTask()).toMatchObject({ status: "done", outcome: "PR #5 unita" });
    expect((await reasons()).filter((r) => r.type === "pr_closed")).toEqual([{ type: "pr_closed", taskCodeId: codeId, merged: true }]);
  });

  it("compito già done: l'esito del ruolo resta", async () => {
    await execution("done");
    merge();
    await watchCodeTasksOnce(at(60_000));
    expect(await planTask()).toMatchObject({ status: "done", outcome: "ok" });
  });

  it("compito rimesso planned dal capo, o con un'esecuzione attiva: il PLAN non si tocca", async () => {
    await execution("done");
    const plan = await getPlan(instanceId);
    await writePlanVersion(instanceId, { ...plan, tasks: [{ ...plan.tasks[0]!, status: "planned", outcome: null }] }, "approved");
    merge();
    await watchCodeTasksOnce(at(60_000));
    expect(await planTask()).toMatchObject({ status: "planned" });

    await db.update(teamCodeTasksTable).set({ prState: "open" }).where(eq(teamCodeTasksTable.id, codeId));
    await writePlanVersion(instanceId, { ...plan, tasks: [{ ...plan.tasks[0]!, status: "blocked", outcome: "CI non superata: test" }] }, "approved");
    await execution("running");
    await watchCodeTasksOnce(at(120_000));
    expect(await planTask()).toMatchObject({ status: "blocked", outcome: "CI non superata: test" });
  });

  it("bloccato dal ruolo stesso (ultima esecuzione blocked) o PR chiusa senza merge: il PLAN non si tocca", async () => {
    await execution("blocked");
    const plan = await getPlan(instanceId);
    await writePlanVersion(instanceId, { ...plan, tasks: [{ ...plan.tasks[0]!, status: "blocked", outcome: "manca un dato" }] }, "approved");
    merge();
    await watchCodeTasksOnce(at(60_000));
    expect(await planTask()).toMatchObject({ status: "blocked", outcome: "manca un dato" });

    await db.delete(teamTasksTable).where(eq(teamTasksTable.instanceId, instanceId));
    await execution("done");
    await db.update(teamCodeTasksTable).set({ prState: "open" }).where(eq(teamCodeTasksTable.id, codeId));
    gh.pulls.get(REPO)![0]!.merged = false;
    await watchCodeTasksOnce(at(120_000));
    expect(await planTask()).toMatchObject({ status: "blocked", outcome: "manca un dato" });
  });
});
