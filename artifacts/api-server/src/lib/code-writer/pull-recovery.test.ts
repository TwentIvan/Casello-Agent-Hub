import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { appsTable, db, githubInstallationsTable, pool, teamCodeTasksTable, teamInstancesTable, teamTasksTable, usersTable, type InstanceRoleData } from "@workspace/db";
import { startFakeGithub, type FakeGithub } from "../../../test/fake-github";
import { clearInstallationTokenCache } from "../github/app";
import { resetGithubConfigForTests } from "../github/config";
import { writePlanVersion } from "../teams/plan";
import { getCodeTask } from "./code-tasks";
import { recoverMissingPulls, resetPullRecoveryForTests } from "./pull-recovery";

// Recupero delle PR dei compiti cloud finiti `done` con commit ma senza PR (PGlite + finto GitHub, righe scritte a mano)

const REPO = "ivan/mister";
const ENV_KEYS = ["GITHUB_APP_ID", "GITHUB_APP_SLUG", "GITHUB_APP_CLIENT_ID", "GITHUB_APP_CLIENT_SECRET", "GITHUB_APP_PRIVATE_KEY", "GITHUB_API_BASE", "GITHUB_WEB_BASE"];
const saved: Record<string, string | undefined> = {};
const T0 = new Date("2026-12-20T10:00:00Z");
const at = (ms: number) => new Date(T0.getTime() + ms);
const MIN = 60_000;
let gh: FakeGithub;
let instanceId: number;

const role = (key: string, code: "none" | "read" | "write" | "merge"): InstanceRoleData =>
  ({ key, name: key, task: "", isLead: false, runsOn: "cloud", aiModelId: null, tools: [], skills: [], localSkills: [], code }) as InstanceRoleData;

async function doneTask(planTaskId: string, roleKey: string): Promise<number> {
  const [row] = await db
    .insert(teamTasksTable)
    .values({ instanceId, planTaskId, roleKey, instructions: "", status: "done", outcome: "fatto", finishedAt: T0 })
    .returning();
  return row!.id;
}

/** Riga dei commit del compito senza PR (la scrive `crea_commit`) e branch avanti al base sul finto GitHub. */
async function committed(planTaskId: string): Promise<string> {
  const branch = `botcave/${instanceId}-${planTaskId}`;
  const head = "e".repeat(40);
  gh.git.get(REPO)!.refs.set(`heads/${branch}`, head);
  await db.insert(teamCodeTasksTable).values({ instanceId, planTaskId, repo: REPO, branch, baseBranch: "main", headSha: head, lastCommitAt: T0 });
  return branch;
}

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

beforeEach(async () => {
  clearInstallationTokenCache();
  resetPullRecoveryForTests();
  gh.pulls.clear();
  gh.installations.clear();
  gh.repos.clear();
  gh.installationPermissions.clear();
  gh.requests.length = 0;
  gh.addInstallation({ id: 7, appId: Number(gh.appId), accountLogin: "ivan", accountType: "User", repositorySelection: "selected" }, [
    { fullName: REPO, defaultBranch: "main", private: true },
  ]);
  gh.installationPermissions.set(7, { contents: "write", pull_requests: "write", checks: "read", statuses: "read", actions: "read", issues: "write", metadata: "read" });
  gh.seedRepo(REPO, "main", { "a.txt": "uno" });
  await pool.query("TRUNCATE users, apps, team_instances RESTART IDENTITY CASCADE");
  const [u] = await db.insert(usersTable).values({ email: "capo@example.com", name: "Ivan" }).returning();
  await db.insert(githubInstallationsTable).values({ userId: u!.id, installationId: 7, accountLogin: "ivan", accountType: "User", repositorySelection: "selected" });
  const [app] = await db
    .insert(appsTable)
    .values({ name: "Mister", slug: "mister", baseUrl: "https://mister.example", sourceType: "github", sourceRepo: REPO, sourceInstallationId: 7, sourceBranch: "main" })
    .returning();
  const [inst] = await db
    .insert(teamInstancesTable)
    .values({
      name: "Squadra",
      refAppId: app!.id,
      refType: "wi",
      refId: "1",
      refTitle: "WI 1",
      status: "active",
      roles: [role("dev", "write"), role("integratore", "merge"), role("analista", "none")],
      createdBy: u!.id,
      activatedBy: u!.id,
    })
    .returning();
  instanceId = inst!.id;
  await writePlanVersion(
    instanceId,
    {
      objective: "o",
      constraints: [],
      openPoints: [],
      manualActions: [],
      tasks: [
        { id: "t1", title: "Aggiungi il campo", roleKey: "dev", instructions: "", status: "done", outcome: "fatto", issue: 12 },
        { id: "t2", title: "Analisi", roleKey: "analista", instructions: "", status: "done", outcome: "fatto" },
        { id: "t3", title: "Integra", roleKey: "integratore", instructions: "", status: "done", outcome: "fatto" },
      ],
    },
    "approved",
  );
});

describe("recupero delle PR dei compiti cloud", () => {
  it("compito cloud done con commit registrati e senza PR: la sorveglianza apre la PR in bozza, anche dopo un riavvio", async () => {
    await doneTask("t1", "dev");
    const branch = await committed("t1");

    await recoverMissingPulls(at(MIN));
    await recoverMissingPulls(at(2 * MIN));

    const pulls = gh.pulls.get(REPO) ?? [];
    expect(pulls).toHaveLength(1);
    expect(pulls[0]).toMatchObject({ head: branch, base: "main", title: "Aggiungi il campo", draft: true });
    expect(pulls[0]!.body.startsWith("Closes #12")).toBe(true);
    expect(await getCodeTask(instanceId, "t1")).toMatchObject({ prNumber: pulls[0]!.number, prState: "open", ciState: "pending" });
  });

  it("vale anche per un ruolo con code merge", async () => {
    await doneTask("t3", "integratore");
    await committed("t3");
    await recoverMissingPulls(at(MIN));
    expect(gh.pulls.get(REPO) ?? []).toHaveLength(1);
    expect(await getCodeTask(instanceId, "t3")).toMatchObject({ prState: "open" });
  });

  it("compito cloud senza commit (nessuna riga): non è un candidato, nessuna chiamata a GitHub", async () => {
    await doneTask("t2", "analista");
    await doneTask("t1", "dev");
    await recoverMissingPulls(at(MIN));
    expect(gh.requests).toHaveLength(0);
    expect(gh.pulls.get(REPO) ?? []).toHaveLength(0);
  });

  it("ultima esecuzione non done, o un'esecuzione più recente: nessuna PR", async () => {
    await committed("t1");
    const [failed] = await db
      .insert(teamTasksTable)
      .values({ instanceId, planTaskId: "t1", roleKey: "dev", instructions: "", status: "failed", outcome: "limite di giri", finishedAt: T0 })
      .returning();
    expect(failed).toBeDefined();
    await recoverMissingPulls(at(MIN));
    expect(gh.pulls.get(REPO) ?? []).toHaveLength(0);

    await committed("t3");
    await doneTask("t3", "integratore");
    await db.insert(teamTasksTable).values({ instanceId, planTaskId: "t3", roleKey: "integratore", instructions: "", status: "running" });
    await recoverMissingPulls(at(2 * MIN));
    expect(gh.pulls.get(REPO) ?? []).toHaveLength(0);
  });
});
