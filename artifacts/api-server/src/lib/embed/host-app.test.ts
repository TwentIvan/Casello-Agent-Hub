import type { Request } from "express";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { db, appsTable, pool } from "@workspace/db";
import { HttpError } from "../ai/node-account";
import { anyAppWithOrigin, embedHostApp, requireHostApp } from "./host-app";
import { createOrg } from "../../../test/org-fixtures";

// App ospite del token del pannello incorporato: la prima App (per id) con l'origine del client nell'organizzazione del
// collegamento; un'App con la stessa origine in un'altra organizzazione non conta.

const HUB = "https://hubup.example";
let org: number;
let other: number;
const created: number[] = [];

async function cleanup() {
  await pool.query("TRUNCATE apps RESTART IDENTITY CASCADE");
  if (created.length > 0) await pool.query("DELETE FROM organizations WHERE id = ANY($1::int[])", [created.splice(0)]);
}

beforeEach(async () => {
  await cleanup();
  org = await createOrg();
  other = await createOrg();
  created.push(org, other);
  await db.insert(appsTable).values([
    // Stessa origine, altra organizzazione, id più basso: non deve mai vincere
    { name: "Altrui", slug: "altrui", baseUrl: HUB, organizationId: other },
    { name: "Botcave", slug: "casello", baseUrl: "http://casello.example", organizationId: org },
    { name: "The Hub Up", slug: "thu", baseUrl: `${HUB}/app`, organizationId: org },
    { name: "Doppione", slug: "thu-bis", baseUrl: HUB, organizationId: org },
  ]);
});
afterAll(cleanup);

const session = (organizationId = org) => ({ auth: { kind: "session", organizationId, role: "admin" } }) as unknown as Request;
const embed = (origin: string, organizationId = org) =>
  ({
    auth: { kind: "token", tokenId: null, grantId: 1, scopes: ["api:read", "api:write"], via: "embed", embedOrigin: origin, organizationId, role: "member" },
  }) as unknown as Request;

async function notFound(p: Promise<unknown>) {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(HttpError);
  expect((err as HttpError).status).toBe(404);
  expect((err as HttpError).message).toBe("App non trovata");
}

describe("embedHostApp", () => {
  it("due App con la stessa origine nell'organizzazione: quella con id minore; le altre organizzazioni non contano", async () => {
    expect((await embedHostApp(HUB, org))?.slug).toBe("thu");
    expect((await embedHostApp(HUB, other))?.slug).toBe("altrui");
  });
  it("origine senza App nell'organizzazione: null", async () => {
    expect(await embedHostApp("https://altra.example", org)).toBeNull();
    expect(await embedHostApp("http://casello.example", other)).toBeNull();
  });
  it("anyAppWithOrigin (solo per il nome): la prima per id in qualunque organizzazione", async () => {
    expect((await anyAppWithOrigin(HUB))?.slug).toBe("altrui");
  });
});

describe("requireHostApp", () => {
  it("sessione: App per slug, senza slug casello", async () => {
    expect((await requireHostApp(session(), "thu")).slug).toBe("thu");
    expect((await requireHostApp(session(), undefined)).slug).toBe("casello");
  });
  it("sessione con un'App inesistente o di un'altra organizzazione: 404", async () => {
    await notFound(requireHostApp(session(), "nessuna"));
    await notFound(requireHostApp(session(), "altrui"));
    await notFound(requireHostApp(session(other), "thu"));
  });
  it("embed: App ospite senza slug o con lo slug giusto, 404 per le altre", async () => {
    expect((await requireHostApp(embed(HUB), undefined)).slug).toBe("thu");
    expect((await requireHostApp(embed(HUB), "thu")).slug).toBe("thu");
    await notFound(requireHostApp(embed(HUB), "casello"));
    await notFound(requireHostApp(embed(HUB), "thu-bis"));
    await notFound(requireHostApp(embed(HUB), "altrui"));
    expect((await requireHostApp(embed(HUB, other), undefined)).slug).toBe("altrui");
  });
  it("embed di un'origine senza App: 404", async () => {
    await notFound(requireHostApp(embed("https://altra.example"), undefined));
  });
});
