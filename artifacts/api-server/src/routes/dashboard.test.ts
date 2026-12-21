import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import { db, pool, usersTable } from "@workspace/db";
import { ensureUser } from "../../test/team-node-fixture";

// GET /dashboard/stats: azioni scartate per «Da confermare» piena (revisione, voce I20).

const ENV_KEYS = ["AUTH_DISABLED", "ALLOWED_EMAILS", "CASELLO_SECRET_KEY", "PUBLIC_APP_URL"];
const saved: Record<string, string | undefined> = {};

let base: string;
let server: http.Server;
let userId: number;
let recordQueueDrop: typeof import("../lib/actions/queue").recordQueueDrop;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function stats(): Promise<any> {
  const res = await fetch(`${base}/api/dashboard/stats`);
  expect(res.status).toBe(200);
  return res.json();
}

beforeAll(async () => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  Object.assign(process.env, {
    AUTH_DISABLED: "true",
    ALLOWED_EMAILS: "dev@localhost",
    CASELLO_SECRET_KEY: "a".repeat(64),
    PUBLIC_APP_URL: "https://botcave.example.com",
  });
  const { default: app } = await import("../app");
  ({ recordQueueDrop } = await import("../lib/actions/queue"));
  server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
  await pool.query("TRUNCATE users RESTART IDENTITY CASCADE");
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

beforeEach(async () => {
  await pool.query("TRUNCATE users CASCADE");
  userId = await ensureUser("dev@localhost");
});

describe("azioni scartate per coda piena", () => {
  it("nessuno scarto: 0 e null", async () => {
    const s = await stats();
    expect(s.queueFullDrops).toBe(0);
    expect(s.queueFullLastAt).toBeNull();
  });

  it("scarti recenti: conteggio e ultimo scarto dell'utente", async () => {
    await recordQueueDrop(userId);
    await recordQueueDrop(userId);
    const s = await stats();
    expect(s.queueFullDrops).toBe(2);
    expect(typeof s.queueFullLastAt).toBe("string");
  });

  it("ultimo scarto di oltre 7 giorni fa: l'avviso sparisce", async () => {
    await recordQueueDrop(userId);
    await db.update(usersTable).set({ queueFullLastAt: sql`now() - interval '8 days'` }).where(eq(usersTable.id, userId));
    const s = await stats();
    expect(s.queueFullDrops).toBe(0);
    expect(s.queueFullLastAt).toBeNull();
  });
});
