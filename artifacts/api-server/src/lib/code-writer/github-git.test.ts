import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startFakeGithub, type FakeGithub } from "../../../test/fake-github";
import { clearInstallationTokenCache } from "../github/app";
import { loadGithubConfig, type GithubConfig } from "../github/config";
import {
  commitFiles,
  compareCommits,
  createDraftPull,
  failedJobLogTail,
  findOpenPull,
  getBranchHead,
  getCommitTree,
  getDefaultBranch,
  getIssue,
  getPull,
  listPullFiles,
  readFileAt,
  checkRunAnnotations,
  readCi,
  setLogHostsForTests,
  type RepoRef,
} from "./github-git";
import { CODE_WRITE_MESSAGES, CodeWriteError } from "./messages";

const REPO = "ivan/mister";
const INST = 7;
const ALL = { contents: "write", pull_requests: "write", checks: "read", statuses: "read", actions: "read", issues: "write", metadata: "read" };

let gh: FakeGithub;
let cfg: GithubConfig;
let r: RepoRef;
let base: string;

async function rejects(p: Promise<unknown>): Promise<CodeWriteError> {
  const err = await p.then(
    () => {
      throw new Error("doveva fallire");
    },
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(CodeWriteError);
  return err as CodeWriteError;
}

beforeAll(async () => {
  gh = await startFakeGithub();
  cfg = loadGithubConfig({
    GITHUB_APP_ID: gh.appId,
    GITHUB_APP_SLUG: gh.slug,
    GITHUB_APP_CLIENT_ID: gh.clientId,
    GITHUB_APP_CLIENT_SECRET: gh.clientSecret,
    GITHUB_APP_PRIVATE_KEY: gh.privateKeyPem,
    GITHUB_API_BASE: gh.apiBase,
    GITHUB_WEB_BASE: gh.webBase,
  })!;
  r = { cfg, installationId: INST, repo: REPO };
});

afterAll(async () => {
  setLogHostsForTests(null);
  await gh.close();
});

beforeEach(() => {
  clearInstallationTokenCache();
  gh.requests.length = 0;
  gh.installations.clear();
  gh.repos.clear();
  gh.git.clear();
  gh.pulls.clear();
  gh.checkRuns.clear();
  gh.statuses.clear();
  gh.jobLogs.clear();
  gh.issues.clear();
  gh.installationPermissions.clear();
  gh.addInstallation({ id: INST, appId: Number(gh.appId), accountLogin: "ivan", accountType: "User", repositorySelection: "selected" }, [
    { fullName: REPO, defaultBranch: "main", private: true },
  ]);
  gh.installationPermissions.set(INST, ALL);
  base = gh.seedRepo(REPO, "main", { "a.txt": "uno", "src/b.txt": "due", "c.txt": "tre" });
});

describe("client GitHub dei compiti", () => {
  it("commitFiles crea il branch e scrive file nuovi, modificati ed eliminati", async () => {
    expect(await getDefaultBranch(r)).toBe("main");
    expect(await getBranchHead(r, "main")).toBe(base);
    expect(await getBranchHead(r, "botcave/1-t1")).toBeNull();
    const tree = await getCommitTree(r, base);
    const { sha } = await commitFiles(r, {
      branch: "botcave/1-t1",
      parentSha: base,
      baseTreeSha: tree,
      changes: new Map<string, string | null>([["a.txt", "UNO"], ["nuovo/d.txt", "quattro"], ["c.txt", null]]),
      message: "prova",
      createBranch: true,
    });
    expect(await getBranchHead(r, "botcave/1-t1")).toBe(sha);
    expect(gh.filesAt(REPO, "botcave/1-t1")).toEqual({ "a.txt": "UNO", "src/b.txt": "due", "nuovo/d.txt": "quattro" });
    // secondo commit sul branch esistente
    const second = await commitFiles(r, {
      branch: "botcave/1-t1",
      parentSha: sha,
      baseTreeSha: await getCommitTree(r, sha),
      changes: new Map([["a.txt", "due"]]),
      message: "bis",
      createBranch: false,
    });
    expect(gh.filesAt(REPO, second.sha)["a.txt"]).toBe("due");
  });

  it("conserva il modo eseguibile e rifiuta link simbolici senza scrivere blob", async () => {
    const b = gh.seedRepo(REPO, "main", { "run.sh": { content: "#!/bin/sh", mode: "100755" }, "ln": { content: "a.txt", mode: "120000" }, "a.txt": "x" });
    const tree = await getCommitTree(r, b);
    const { sha } = await commitFiles(r, { branch: "botcave/1-t9", parentSha: b, baseTreeSha: tree, changes: new Map([["run.sh", "#!/bin/sh\necho"], ["n.txt", "n"]]), message: "m", createBranch: true });
    const entries = gh.git.get(REPO)!.trees.get(gh.git.get(REPO)!.commits.get(sha)!.tree)!;
    expect(entries.find((e) => e.path === "run.sh")!.mode).toBe("100755");
    expect(entries.find((e) => e.path === "n.txt")!.mode).toBe("100644");
    expect(entries.find((e) => e.path === "ln")!.mode).toBe("120000");
    gh.requests.length = 0;
    const err = await rejects(commitFiles(r, { branch: "botcave/1-t10", parentSha: b, baseTreeSha: tree, changes: new Map([["ln", "z"]]), message: "m", createBranch: true }));
    expect(err.message).toBe(CODE_WRITE_MESSAGES.specialFile("ln"));
    expect(gh.requests.some((q) => q.method === "POST")).toBe(false);
  });

  it("messaggi fissi per issue/PR inesistenti, PR rifiutata, branch non valido e 403 sul log", async () => {
    expect((await rejects(getIssue(r, 99))).message).toBe(CODE_WRITE_MESSAGES.issueNotFound(99));
    expect((await rejects(getPull(r, 99))).message).toBe(CODE_WRITE_MESSAGES.pullNotFound(99));
    await expect(createDraftPull(r, { head: "botcave/1-zz", base: "main", title: "t", body: "" })).rejects.toMatchObject({ message: CODE_WRITE_MESSAGES.pullRejected });
    await expect(createDraftPull(r, { head: "botcave/1-t1", base: "botcave/1-t1", title: "t", body: "" })).rejects.toThrow(/coincide/);
    await expect(commitFiles(r, { branch: "botcave/../x", parentSha: base, baseTreeSha: "x", changes: new Map(), message: "m", createBranch: true })).rejects.toThrow(/botcave\//);
    gh.installationPermissions.set(INST, { contents: "read", metadata: "read" });
    clearInstallationTokenCache();
    expect((await rejects(failedJobLogTail(r, 1))).message).toBe(CODE_WRITE_MESSAGES.permission("checks: read, statuses: read, actions: read"));
  });

  it("403 su una chiamata col token valido → permission", async () => {
    await readCi(r, base); // riempie la cache con il token vero
    for (const t of gh.issuedTokens.values()) t.permissions = { checks: "read" };
    expect((await rejects(readCi(r, base))).message).toBe(CODE_WRITE_MESSAGES.permission("statuses: read"));
  });

  it("blob UTF-8 non ASCII", async () => {
    await commitFiles(r, {
      branch: "botcave/1-t2",
      parentSha: base,
      baseTreeSha: await getCommitTree(r, base),
      changes: new Map([["u.txt", "è ✓ 🚀"]]),
      message: "m",
      createBranch: true,
    });
    expect(gh.filesAt(REPO, "botcave/1-t2")["u.txt"]).toBe("è ✓ 🚀");
  });

  it("branch avanzato → branchMoved", async () => {
    const tree = await getCommitTree(r, base);
    const first = await commitFiles(r, { branch: "botcave/1-t3", parentSha: base, baseTreeSha: tree, changes: new Map([["x", "1"]]), message: "m", createBranch: true });
    // il branch esiste già: createBranch → 422
    expect((await rejects(commitFiles(r, { branch: "botcave/1-t3", parentSha: base, baseTreeSha: tree, changes: new Map([["y", "1"]]), message: "m", createBranch: true }))).message).toBe(
      CODE_WRITE_MESSAGES.branchMoved,
    );
    // un push a mano porta il branch avanti; un commit da un padre vecchio non è un fast-forward
    const hand = gh.git.get(REPO)!;
    expect(hand.refs.get("heads/botcave/1-t3")).toBe(first.sha);
    await commitFiles(r, { branch: "botcave/1-t3", parentSha: first.sha, baseTreeSha: await getCommitTree(r, first.sha), changes: new Map([["z", "1"]]), message: "m", createBranch: false });
    const err = await rejects(commitFiles(r, { branch: "botcave/1-t3", parentSha: base, baseTreeSha: tree, changes: new Map([["w", "1"]]), message: "m", createBranch: false }));
    expect(err.message).toBe(CODE_WRITE_MESSAGES.branchMoved);
  });

  it("rifiuta un branch fuori da botcave/ senza chiamare GitHub", async () => {
    gh.requests.length = 0;
    await expect(
      commitFiles(r, { branch: "main", parentSha: base, baseTreeSha: "x", changes: new Map([["a", "b"]]), message: "m", createBranch: false }),
    ).rejects.toThrow(/botcave\//);
    await expect(createDraftPull(r, { head: "main", base: "main", title: "t", body: "" })).rejects.toThrow(/botcave\//);
    expect(gh.requests).toHaveLength(0);
  });

  it("permesso mancante → permission('contents: write')", async () => {
    gh.installationPermissions.set(INST, { contents: "read", metadata: "read" });
    const err = await rejects(
      commitFiles(r, { branch: "botcave/1-t4", parentSha: base, baseTreeSha: await getCommitTree(r, base), changes: new Map([["a", "b"]]), message: "m", createBranch: true }),
    );
    expect(err.message).toBe(CODE_WRITE_MESSAGES.permission("contents: write"));
  });

  it("findOpenPull per head, createDraftPull e getPull", async () => {
    await commitFiles(r, { branch: "botcave/1-t5", parentSha: base, baseTreeSha: await getCommitTree(r, base), changes: new Map([["a", "b"]]), message: "m", createBranch: true });
    expect(await findOpenPull(r, "botcave/1-t5")).toBeNull();
    const pr = await createDraftPull(r, { head: "botcave/1-t5", base: "main", title: "Titolo", body: "Corpo" });
    expect(pr.url).toBe(`https://github.com/${REPO}/pull/${pr.number}`);
    expect(gh.pulls.get(REPO)![0]).toMatchObject({ draft: true, head: "botcave/1-t5", base: "main" });
    expect(await findOpenPull(r, "botcave/1-t5")).toEqual(pr);
    expect(await findOpenPull(r, "botcave/altro")).toBeNull();
    expect(await getPull(r, pr.number)).toEqual({ state: "open", headSha: pr.headSha, url: pr.url });
    gh.pulls.get(REPO)![0]!.state = "closed";
    gh.pulls.get(REPO)![0]!.merged = true;
    expect((await getPull(r, pr.number)).state).toBe("merged");
  });

  it("getIssue legge titolo, etichette e corpo", async () => {
    gh.issues.set(REPO, [{ number: 9, title: "T", body: "B", labels: ["casello"], state: "open", stateReason: null, updatedAt: "2026-11-01T00:00:00Z" }]);
    expect(await getIssue(r, 9)).toEqual({ title: "T", state: "open", labels: ["casello"], body: "B" });
  });

  it("readCi riporta check e stati", async () => {
    gh.checkRuns.set(base, [
      { id: 1, name: "build", status: "completed", conclusion: "failure", annotations: [], jobId: 55 },
      { id: 2, name: "lint", status: "in_progress", conclusion: null, annotations: [] },
    ]);
    gh.statuses.set(base, [{ context: "ci/x", state: "success" }]);
    const ci = await readCi(r, base);
    expect(ci.checks).toEqual([
      { id: 1, name: "build", status: "completed", conclusion: "failure", jobId: 55, runId: 1, startedAt: null },
      { id: 2, name: "lint", status: "in_progress", conclusion: null, jobId: null, runId: null, startedAt: null },
    ]);
    expect(ci.statuses).toEqual([{ context: "ci/x", state: "success" }]);
  });

  it("checkRunAnnotations legge al più il numero chiesto di annotazioni", async () => {
    gh.checkRuns.set(base, [
      {
        id: 9,
        name: "build",
        status: "completed",
        conclusion: "failure",
        annotations: Array.from({ length: 30 }, (_, i) => ({ path: "src/a.ts", start_line: i + 1, message: `errore ${i + 1}` })),
      },
    ]);
    const list = await checkRunAnnotations(r, 9, 20);
    expect(list).toHaveLength(20);
    expect(list[0]).toEqual({ path: "src/a.ts", line: 1, message: "errore 1" });
    expect((await rejects(checkRunAnnotations(r, 99, 20))).message).toBe(CODE_WRITE_MESSAGES.noAccess);
  });

  it("log: segue un redirect verso host ammesso, rifiuta gli altri, taglia a 150 righe", async () => {
    gh.jobLogs.set(55, Array.from({ length: 300 }, (_, i) => `riga ${i + 1}`).join("\n") + "\n");
    // host del finto non ammesso di default (http, 127.0.0.1)
    setLogHostsForTests(null);
    expect((await rejects(failedJobLogTail(r, 55))).message).toBe(CODE_WRITE_MESSAGES.unavailable);
    setLogHostsForTests([new URL(gh.apiBase).host]);
    gh.requests.length = 0;
    const tail = await failedJobLogTail(r, 55);
    const lines = tail.split("\n");
    expect(lines).toHaveLength(150);
    expect(lines[0]).toBe("riga 151");
    expect(lines[149]).toBe("riga 300");
    const logReq = gh.requests.find((q) => q.path.startsWith("/_logs/"))!;
    expect(logReq.auth).toBeUndefined();
    setLogHostsForTests(null);
  });

  it("log oltre i 5 MiB: si legge fino in fondo e si tiene la coda", async () => {
    const line = "x".repeat(99);
    // ~6 MiB di righe, poi le ultime righe riconoscibili
    const body = Array.from({ length: 63_000 }, () => line).join("\n") + "\n" + Array.from({ length: 200 }, (_, i) => `fine ${i + 1}`).join("\n") + "\n";
    expect(Buffer.byteLength(body)).toBeGreaterThan(5 * 1024 * 1024);
    gh.jobLogs.set(56, body);
    setLogHostsForTests([new URL(gh.apiBase).host]);
    const lines = (await failedJobLogTail(r, 56)).split("\n");
    expect(lines).toHaveLength(150);
    expect(lines[0]).toBe("fine 51");
    expect(lines[149]).toBe("fine 200");
    setLogHostsForTests(null);
  });

  it("listPullFiles riporta lo stato dei file e readFileAt legge il contenuto alla testa della PR", async () => {
    const tree = await getCommitTree(r, base);
    const { sha } = await commitFiles(r, {
      branch: "botcave/1-t20",
      parentSha: base,
      baseTreeSha: tree,
      changes: new Map<string, string | null>([["a.txt", "UNO"], ["docs/migrations/x è.sql", "select 1;"], ["c.txt", null]]),
      message: "m",
      createBranch: true,
    });
    const pr = await createDraftPull(r, { head: "botcave/1-t20", base: "main", title: "T", body: "" });
    const files = await listPullFiles(r, pr.number);
    expect(files).toEqual([
      { filename: "a.txt", status: "modified", previousFilename: null },
      { filename: "c.txt", status: "removed", previousFilename: null },
      { filename: "docs/migrations/x è.sql", status: "added", previousFilename: null },
    ]);
    expect(await readFileAt(r, "docs/migrations/x è.sql", sha)).toBe("select 1;");
    expect(await readFileAt(r, "a.txt", "botcave/1-t20")).toBe("UNO");
    expect(await readFileAt(r, "a.txt", "main")).toBe("uno");
    expect(await readFileAt(r, "assente.sql", sha)).toBeNull();
  });

  it("readFileAt senza il permesso contents → messaggio fisso del permesso", async () => {
    gh.installationPermissions.set(INST, { metadata: "read", pull_requests: "write" });
    expect((await rejects(readFileAt(r, "a.txt", "main"))).message).toBe(CODE_WRITE_MESSAGES.permission("contents: read"));
  });

  it("compareCommits: 30 commit più recenti (prima riga), 200 file, troncato", async () => {
    const commits = Array.from({ length: 35 }, (_, i) => `commit ${i + 1}\n\ncorpo ${i + 1}`);
    const files = Array.from({ length: 250 }, (_, i) => ({ filename: `f${i}.ts`, status: i === 0 ? "copied" : i === 1 ? "renamed" : "added" }));
    gh.comparisons.set(`${REPO}:aaa...bbb`, { commits, files });
    const out = await compareCommits(r, "aaa", "bbb");
    expect(out!.commits).toHaveLength(30);
    expect(out!.commits[0]).toBe("commit 6");
    expect(out!.commits[29]).toBe("commit 35");
    expect(out!.files).toHaveLength(200);
    expect(out!.files[0]).toEqual({ filename: "f0.ts", status: "modified" });
    expect(out!.files[1]!.status).toBe("renamed");
    expect(out!.truncated).toBe(true);
  });

  it("compareCommits: confronto piccolo non troncato; base sconosciuto → null", async () => {
    gh.comparisons.set(`${REPO}:aaa...bbb`, { commits: ["uno"], files: [{ filename: "a.ts", status: "removed" }] });
    expect(await compareCommits(r, "aaa", "bbb")).toEqual({ commits: ["uno"], files: [{ filename: "a.ts", status: "removed" }], truncated: false });
    expect(await compareCommits(r, "zzz", "bbb")).toBeNull();
  });

  it("compareCommits: confronto oltre COMPARE_MAX_BYTES (differenze dei file) → null, non «GitHub non raggiungibile»", async () => {
    const patch = "+".repeat(1024 * 1024);
    const files = Array.from({ length: 9 }, (_, i) => ({ filename: `f${i}.ts`, status: "modified", patch }));
    gh.comparisons.set(`${REPO}:aaa...grande`, { commits: ["uno"], files });
    expect(await compareCommits(r, "aaa", "grande")).toBeNull();
  });

  it("compareCommits: accesso perso → messaggio fisso", async () => {
    gh.revoked.add(INST);
    try {
      expect((await rejects(compareCommits(r, "aaa", "bbb"))).message).toBe(CODE_WRITE_MESSAGES.noAccess);
    } finally {
      gh.revoked.delete(INST);
    }
  });
});
