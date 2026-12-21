import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { expect, it } from "vitest";

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");

it("migrazione 2026-12-22-costo-parziale: idempotente, aggiunge cost_partial a run, compiti e turni", async () => {
  const db = new PGlite();
  await db.exec(read("../../../docs/schema-casello.sql"));
  for (const table of ["runs", "team_tasks", "team_turns"]) await db.exec(`ALTER TABLE "${table}" DROP COLUMN "cost_partial"`);
  await db.exec(read("../../../docs/migrations/2026-12-22-costo-parziale.sql"));
  await db.exec(read("../../../docs/migrations/2026-12-22-costo-parziale.sql"));
  const cols = await db.query<{ table_name: string; is_nullable: string; column_default: string }>(
    "SELECT table_name, is_nullable, column_default FROM information_schema.columns WHERE column_name = 'cost_partial' ORDER BY 1",
  );
  expect(cols.rows).toEqual([
    { table_name: "runs", is_nullable: "NO", column_default: "false" },
    { table_name: "team_tasks", is_nullable: "NO", column_default: "false" },
    { table_name: "team_turns", is_nullable: "NO", column_default: "false" },
  ]);
  await db.close();
});
