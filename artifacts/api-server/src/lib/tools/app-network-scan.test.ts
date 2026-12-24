import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { db, pool, appsTable } from "@workspace/db";
import { scanAppAddresses } from "./app-network-scan";
import { createOrg } from "../../../test/org-fixtures";

// Controllo dell'avvio: App salvate prima del filtro di rete con un indirizzo che oggi non passerebbe.

const ENV_KEYS = ["APP_INTERNAL_HOSTS", "CASELLO_TEST_ALLOW_LOOPBACK"] as const;
let saved: Record<string, string | undefined> = {};

beforeEach(async () => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  delete process.env["APP_INTERNAL_HOSTS"];
  delete process.env["CASELLO_TEST_ALLOW_LOOPBACK"];
  await pool.query("TRUNCATE apps CASCADE");
});

afterAll(async () => {
  await pool.query("TRUNCATE apps CASCADE");
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

describe("scanAppAddresses", () => {
  it("elenca le App con un indirizzo non ammesso, non quelle con indirizzi pubblici o interni ammessi", async () => {
    const organizationId = await createOrg();
    const insert = async (slug: string, values: Partial<typeof appsTable.$inferInsert>) => {
      const [row] = await db
        .insert(appsTable)
        .values({ name: slug, slug, baseUrl: "https://pubblica.example", organizationId, ...values })
        .returning({ id: appsTable.id });
      return row!.id;
    };
    const mcp = await insert("mcp-privato", { mcpUrl: "http://10.0.0.1/mcp" });
    await insert("pubblica", { mcpUrl: "https://pubblica.example/mcp", openapiUrl: "https://pubblica.example/openapi.json?v=1" });
    await insert("interna", { internalBaseUrl: "http://localhost:3000" });
    const metadata = await insert("metadati", { internalBaseUrl: "http://169.254.169.254" });
    const openapi = await insert("openapi", { openapiUrl: "http://192.168.0.5/openapi.json?v=1" });
    const base = await insert("loopback", { baseUrl: "http://127.0.0.1:8080" });
    expect(await scanAppAddresses()).toEqual([mcp, metadata, openapi, base]);
  });
});
