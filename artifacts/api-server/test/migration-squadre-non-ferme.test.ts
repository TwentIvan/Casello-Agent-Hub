import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { expect, it } from "vitest";

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");

it("migrazione 2026-12-21-squadre-non-ferme: idempotente, aggiunge le quattro colonne", async () => {
  const db = new PGlite();
  await db.exec(read("../../../docs/schema-casello.sql"));
  await db.exec('ALTER TABLE "team_code_tasks" DROP COLUMN "watch_failed_since", DROP COLUMN "watch_error_notified"');
  await db.exec('ALTER TABLE "team_works" DROP COLUMN "release_blocked_since", DROP COLUMN "release_blocked_notified"');
  await db.exec(read("../../../docs/migrations/2026-12-21-squadre-non-ferme.sql"));
  await db.exec(read("../../../docs/migrations/2026-12-21-squadre-non-ferme.sql"));
  const cols = await db.query<{ table_name: string; column_name: string }>(
    "SELECT table_name, column_name FROM information_schema.columns WHERE column_name IN ('watch_failed_since', 'watch_error_notified', 'release_blocked_since', 'release_blocked_notified') ORDER BY 1, 2",
  );
  expect(cols.rows).toEqual([
    { table_name: "team_code_tasks", column_name: "watch_error_notified" },
    { table_name: "team_code_tasks", column_name: "watch_failed_since" },
    { table_name: "team_works", column_name: "release_blocked_notified" },
    { table_name: "team_works", column_name: "release_blocked_since" },
  ]);
  await db.close();
});
