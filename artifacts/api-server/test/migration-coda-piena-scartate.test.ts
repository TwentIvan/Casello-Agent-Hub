import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { expect, it } from "vitest";

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");

it("migrazione 2026-12-22-coda-piena-scartate: idempotente, aggiunge le due colonne di users", async () => {
  const db = new PGlite();
  await db.exec(read("../../../docs/schema-casello.sql"));
  await db.exec('ALTER TABLE "users" DROP COLUMN "queue_full_drops", DROP COLUMN "queue_full_last_at"');
  await db.exec(`INSERT INTO "users" ("email") VALUES ('prima@example.com')`);
  await db.exec(read("../../../docs/migrations/2026-12-22-coda-piena-scartate.sql"));
  await db.exec(read("../../../docs/migrations/2026-12-22-coda-piena-scartate.sql"));
  const cols = await db.query<{ column_name: string }>(
    "SELECT column_name FROM information_schema.columns WHERE table_name = 'users' AND column_name LIKE 'queue_full_%' ORDER BY 1",
  );
  expect(cols.rows.map((r) => r.column_name)).toEqual(["queue_full_drops", "queue_full_last_at"]);
  const rows = await db.query<{ queue_full_drops: number; queue_full_last_at: string | null }>(
    `SELECT queue_full_drops, queue_full_last_at FROM "users" WHERE email = 'prima@example.com'`,
  );
  expect(rows.rows).toEqual([{ queue_full_drops: 0, queue_full_last_at: null }]);
  await db.close();
});
