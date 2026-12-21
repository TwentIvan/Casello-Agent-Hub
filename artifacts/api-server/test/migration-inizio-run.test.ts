import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { expect, it } from "vitest";

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");

it("migrazione 2026-12-22-inizio-run: idempotente, aggiunge runs.started_at nullable", async () => {
  const db = new PGlite();
  await db.exec(read("../../../docs/schema-casello.sql"));
  await db.exec(`ALTER TABLE "runs" DROP COLUMN "started_at"`);
  await db.exec(read("../../../docs/migrations/2026-12-22-inizio-run.sql"));
  await db.exec(read("../../../docs/migrations/2026-12-22-inizio-run.sql"));
  const cols = await db.query<{ data_type: string; is_nullable: string }>(
    "SELECT data_type, is_nullable FROM information_schema.columns WHERE table_name = 'runs' AND column_name = 'started_at'",
  );
  expect(cols.rows).toEqual([{ data_type: "timestamp without time zone", is_nullable: "YES" }]);
  await db.close();
});
