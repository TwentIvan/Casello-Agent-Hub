import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { db, pool, characterConversationsTable, usersTable } from "@workspace/db";
import { turnTotals } from "./totals";

// Totali cumulati di una conversazione, provati su una riga vera (le espressioni sono SQL)

let convId: number;

async function cleanup() {
  await pool.query("TRUNCATE users RESTART IDENTITY CASCADE");
}

beforeEach(async () => {
  await cleanup();
  const [user] = await db.insert(usersTable).values({ email: "totali@example.com" }).returning();
  const [conv] = await db
    .insert(characterConversationsTable)
    .values({ userId: user!.id, character: "alfred", subjectType: "alfred_thread", subjectId: null, title: "t" })
    .returning();
  convId = conv!.id;
});
afterAll(cleanup);

async function turn(tokens: number, cost: string | null) {
  const t = turnTotals(characterConversationsTable.tokensUsed, characterConversationsTable.costUsd, tokens, cost);
  await db.update(characterConversationsTable).set({ tokensUsed: t.tokensUsed, costUsd: t.costUsd }).where(eq(characterConversationsTable.id, convId));
  const [row] = await db.select().from(characterConversationsTable).where(eq(characterConversationsTable.id, convId));
  return { tokens: row!.tokensUsed, cost: row!.costUsd === null ? null : Number(row!.costUsd) };
}

describe("turnTotals", () => {
  it("turni con prezzo: il costo si somma", async () => {
    expect(await turn(100, "0.01")).toEqual({ tokens: 100, cost: 0.01 });
    expect(await turn(50, "0.02")).toEqual({ tokens: 150, cost: 0.03 });
  });

  it("solo turni senza prezzo: il costo resta null (senza prezzo)", async () => {
    expect(await turn(100, null)).toEqual({ tokens: 100, cost: null });
    expect(await turn(100, null)).toEqual({ tokens: 200, cost: null });
  });

  it("un turno senza prezzo non cancella il costo già noto, e i turni dopo continuano a sommarsi", async () => {
    await turn(100, "0.01");
    expect(await turn(100, null)).toEqual({ tokens: 200, cost: 0.01 });
    expect(await turn(100, "0.02")).toEqual({ tokens: 300, cost: 0.03 });
  });

  it("dopo un primo turno senza prezzo, il primo con prezzo fa partire il costo noto", async () => {
    await turn(100, null);
    expect(await turn(100, "0.02")).toEqual({ tokens: 200, cost: 0.02 });
  });

  it("un turno senza token lascia tutto com'è", async () => {
    await turn(100, "0.01");
    expect(await turn(0, null)).toEqual({ tokens: 100, cost: 0.01 });
  });
});
