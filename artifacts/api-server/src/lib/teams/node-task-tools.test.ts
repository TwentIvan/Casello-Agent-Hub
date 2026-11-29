import http from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { db, pool, teamInstancesTable, teamRoleMessagesTable, teamTasksTable } from "@workspace/db";
import { ensureUser, nodeRole, seedNodeTeam } from "../../../test/team-node-fixture";
import { mcpTaskRouter } from "../mcp/task-server";
import { createNode } from "../nodes/nodes";
import { claimTask, heartbeat } from "../nodes/protocol";
import { nodeSupportsTaskTools, taskByToolsToken, taskToolsToken } from "./node-task-tools";
import { startTask } from "./task-runner";

// Strumenti delle relazioni per i compiti sul Mac: pacchetto del claim, token del compito e server /mcp/task con il client MCP vero.

let userId: number;
const servers: http.Server[] = [];
const caps = (version: string) => ({ version, executor: "claude-code", skills: [], workspaceRoot: "/radice", maxConcurrent: 1 });

const roles = [nodeRole(), nodeRole({ key: "revisore", name: "Revisore" })];

async function seedLinked(links: unknown[]): Promise<number> {
  const instanceId = await seedNodeTeam({ userId, roles });
  await db.update(teamInstancesTable).set({ links: links as never }).where(eq(teamInstancesTable.id, instanceId));
  return instanceId;
}

async function claimWith(version: string) {
  const { node } = await createNode(userId, `Mac ${version}`);
  await heartbeat(node.id, caps(version));
  return claimTask(node.id);
}

async function listen(): Promise<string> {
  const app = express();
  app.use("/mcp/task", mcpTaskRouter());
  const server = http.createServer(app);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp/task`;
}

beforeEach(async () => {
  await pool.query("TRUNCATE users, apps, skills, team_instances CASCADE");
  userId = await ensureUser("capo@example.com");
});
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(r))));
});
afterAll(async () => {
  await pool.query("TRUNCATE users, apps, skills, team_instances RESTART IDENTITY CASCADE");
});

describe("strumenti delle relazioni nei compiti sul nodo", () => {
  it("versione minima 0.5.0", () => {
    expect(nodeSupportsTaskTools("0.5.0")).toBe(true);
    expect(nodeSupportsTaskTools("0.4.1")).toBe(false);
    expect(nodeSupportsTaskTools(null)).toBe(false);
  });

  it("pacchetto: strumenti e istruzioni solo con relazioni in uscita e nodo ≥ 0.5.0", async () => {
    await seedLinked([{ from: "operaio", to: "revisore", mode: "notes" }]);
    await startTask((await db.select().from(teamInstancesTable))[0]!.id, "t1");
    const pkg = await claimWith("0.5.0");
    expect(pkg?.tools?.token).toMatch(/^ctt_\d+_/);
    expect(pkg?.tools?.mcpUrl).toMatch(/\/mcp\/task$/);
    expect(pkg?.task.instructions).toContain("mcp__botcave__scrivi_a_ruolo");
    expect(pkg?.task.instructions).not.toContain("mcp__botcave__consulta_ruolo");
  });

  it("nodo vecchio: niente strumenti né istruzioni", async () => {
    const instanceId = await seedLinked([{ from: "operaio", to: "revisore", mode: "notes" }]);
    await startTask(instanceId, "t1");
    const pkg = await claimWith("0.4.1");
    expect(pkg?.tools).toBeNull();
    expect(pkg?.task.instructions).not.toContain("mcp__botcave");
  });

  it("senza relazioni: niente strumenti", async () => {
    const instanceId = await seedLinked([]);
    await startTask(instanceId, "t1");
    expect((await claimWith("0.5.0"))?.tools).toBeNull();
  });

  it("/mcp/task: elenca solo scrivi_a_ruolo verso un ruolo sul Mac, lascia il messaggio, poi il token scade con il compito", async () => {
    const instanceId = await seedLinked([{ from: "operaio", to: "revisore", mode: "notes" }]);
    const started = await startTask(instanceId, "t1");
    const pkg = await claimWith("0.5.0");
    const url = await listen();

    const client = new Client({ name: "test", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: `Bearer ${pkg!.tools!.token}` } } }));
    const listed = await client.listTools();
    expect(listed.tools.map((t) => t.name)).toEqual(["scrivi_a_ruolo"]);
    const res = (await client.callTool({ name: "scrivi_a_ruolo", arguments: { ruolo: "revisore", testo: "Ho finito la parte FI" } })) as {
      content: { text: string }[];
      isError?: boolean;
    };
    expect(res.isError).toBeFalsy();
    const notes = await db.select().from(teamRoleMessagesTable).where(eq(teamRoleMessagesTable.instanceId, instanceId));
    expect(notes).toMatchObject([{ fromRole: "operaio", toRole: "revisore", kind: "note", status: "pending", fromTaskId: started.id }]);
    await client.close();

    // Token sbagliato o compito chiuso → 401
    const post = (bearer: string) =>
      fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${bearer}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
    expect((await post(taskToolsToken(started.id, "altra-lease"))).status).toBe(401);
    await db.update(teamTasksTable).set({ status: "done" }).where(eq(teamTasksTable.id, started.id));
    expect(await taskByToolsToken(pkg!.tools!.token)).toBeNull();
    expect((await post(pkg!.tools!.token)).status).toBe(401);
  });
});
