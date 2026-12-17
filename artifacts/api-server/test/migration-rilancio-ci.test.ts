import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { expect, it } from "vitest";

const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");

it("migrazione 2026-12-17-rilancio-ci: idempotente, aggiunge le due colonne", async () => {
  const db = new PGlite();
  await db.exec(read("../../../docs/schema-casello.sql"));
  await db.exec("ALTER TABLE team_code_tasks DROP COLUMN ci_retried_sha, DROP COLUMN ci_retried_at");
  await db.exec(read("../../../docs/migrations/2026-12-17-rilancio-ci.sql"));
  await db.exec(read("../../../docs/migrations/2026-12-17-rilancio-ci.sql"));
  const r = await db.query<{ column_name: string }>(
    "SELECT column_name FROM information_schema.columns WHERE table_name = 'team_code_tasks' AND column_name LIKE 'ci_retried%' ORDER BY 1",
  );
  expect(r.rows.map((x) => x.column_name)).toEqual(["ci_retried_at", "ci_retried_sha"]);
  await db.close();
});
