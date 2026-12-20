import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { expect, it } from "vitest";

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");

it("migrazione 2026-12-20-catalogo-consolidamento: idempotente, aggiunge last_seen_at alle offerte", async () => {
  const db = new PGlite();
  await db.exec(read("../../../docs/schema-casello.sql"));
  await db.exec('ALTER TABLE "model_offers" DROP COLUMN "last_seen_at"');
  await db.exec(read("../../../docs/migrations/2026-12-20-catalogo-consolidamento.sql"));
  await db.exec(read("../../../docs/migrations/2026-12-20-catalogo-consolidamento.sql"));
  const cols = await db.query<{ column_name: string; data_type: string; is_nullable: string }>(
    "SELECT column_name, data_type, is_nullable FROM information_schema.columns WHERE table_name = 'model_offers' AND column_name = 'last_seen_at'",
  );
  expect(cols.rows).toEqual([{ column_name: "last_seen_at", data_type: "timestamp without time zone", is_nullable: "YES" }]);
  await db.close();
});
