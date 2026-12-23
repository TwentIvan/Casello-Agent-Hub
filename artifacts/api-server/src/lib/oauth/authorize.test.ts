import { createHash } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { db, oauthClientsTable, oauthGrantsTable, pool, usersTable } from "@workspace/db";
import { AuthorizePageError, approve, validateAuthorizeRequest } from "./authorize";
import type { DocumentDownloader } from "./clients";
import { exchangeCode } from "./tokens";
import { ensureMember } from "../../../test/org-fixtures";

// Client documento (client_id = URL https): alla pagina di consenso si scarica e si valida ma non si salva; la riga in
// oauth_clients nasce solo al consenso. Così aprire la pagina non riempie il tetto dei 1 000 client.

const CB = "https://claude.ai/api/mcp/auth_callback";
const DOC_URL = "https://client.example.com/oauth/metadata.json";
const VERIFIER = "v".repeat(60);
const CHALLENGE = createHash("sha256").update(VERIFIER).digest("base64url");
const savedEmails = process.env["ALLOWED_EMAILS"];
let userId: number;
let organizationId: number;

const docFetch =
  (body: object): DocumentDownloader =>
  async () =>
    JSON.stringify(body);
const DOC = { client_id: DOC_URL, client_name: "App di prova", redirect_uris: [CB] };

function query(clientId: string, over: Record<string, string> = {}): Record<string, unknown> {
  return { response_type: "code", client_id: clientId, redirect_uri: CB, code_challenge: CHALLENGE, code_challenge_method: "S256", state: "s", ...over };
}

async function reset() {
  await pool.query("TRUNCATE oauth_clients RESTART IDENTITY CASCADE");
  await pool.query("DELETE FROM users WHERE email = 'auth-doc@example.test'");
  if (organizationId !== undefined) await pool.query("DELETE FROM organizations WHERE id = $1", [organizationId]);
}

beforeAll(() => {
  process.env["ALLOWED_EMAILS"] = "auth-doc@example.test";
});
afterAll(async () => {
  await reset();
  if (savedEmails === undefined) delete process.env["ALLOWED_EMAILS"];
  else process.env["ALLOWED_EMAILS"] = savedEmails;
});
beforeEach(async () => {
  await reset();
  const [u] = await db.insert(usersTable).values({ email: "auth-doc@example.test" }).returning({ id: usersTable.id });
  userId = u!.id;
  organizationId = await ensureMember(userId, "member");
});

describe("client documento: si salva solo al consenso", () => {
  it("la pagina di consenso valida il documento ma non scrive nulla, anche aperta molte volte", async () => {
    for (let i = 0; i < 20; i++) {
      const id = `https://c${i}.example.com/m.json`;
      const p = await validateAuthorizeRequest(query(id), { download: docFetch({ ...DOC, client_id: id }) });
      expect(p).toMatchObject({ clientId: id, clientKind: "metadata", clientName: "App di prova", redirectUri: CB });
    }
    expect(await db.select().from(oauthClientsTable)).toHaveLength(0);
  });

  it("consenso: la riga nasce, il collegamento è suo e il codice si scambia col client_id documento", async () => {
    const p = await validateAuthorizeRequest(query(DOC_URL), { download: docFetch(DOC) });
    const url = new URL(await approve(userId, organizationId, p, { download: docFetch(DOC) }));
    const [row] = await db.select().from(oauthClientsTable).where(eq(oauthClientsTable.clientId, DOC_URL));
    expect(row).toMatchObject({ kind: "metadata", name: "App di prova", redirectUris: [CB] });
    const [grant] = await db.select().from(oauthGrantsTable);
    expect(grant!.clientRowId).toBe(row!.id);
    const tokens = await exchangeCode({
      grant_type: "authorization_code",
      code: url.searchParams.get("code"),
      redirect_uri: CB,
      client_id: DOC_URL,
      code_verifier: VERIFIER,
    });
    expect(tokens.access_token).toMatch(/^cao_/);

    // Un secondo consenso entro 24 ore riusa la riga senza riscaricare
    const boom: DocumentDownloader = async () => {
      throw new Error("non deve scaricare");
    };
    const again = await validateAuthorizeRequest(query(DOC_URL), { download: boom });
    expect(again.clientRowId).toBe(row!.id);
    await approve(userId, organizationId, again, { download: boom });
    expect(await db.select().from(oauthClientsTable)).toHaveLength(1);
  });

  it("documento cambiato tra pagina e consenso (ritorno non più ammesso o documento sparito): nessuna riga, nessun collegamento", async () => {
    const p = await validateAuthorizeRequest(query(DOC_URL), { download: docFetch(DOC) });
    const other = { ...DOC, redirect_uris: ["http://localhost:4000/callback"] };
    await expect(approve(userId, organizationId, p, { download: docFetch(other) })).rejects.toBeInstanceOf(AuthorizePageError);
    await expect(approve(userId, organizationId, p, { download: async () => null })).rejects.toBeInstanceOf(AuthorizePageError);
    expect(await db.select().from(oauthClientsTable)).toHaveLength(0);
    expect(await db.select().from(oauthGrantsTable)).toHaveLength(0);
  });

  it("tetto pieno: un documento nuovo non arriva al consenso; uno già salvato sì", async () => {
    await pool.query(
      `INSERT INTO oauth_clients (client_id, kind, name, redirect_uris)
       SELECT 'cac_fill' || g, 'dcr', 'x', '[]'::jsonb FROM generate_series(1, 999) g`,
    );
    // Con 999 client il documento passa e, al consenso, diventa il millesimo
    const p = await validateAuthorizeRequest(query(DOC_URL), { download: docFetch(DOC) });
    await approve(userId, organizationId, p, { download: docFetch(DOC) });
    const newId = "https://nuovo.example.com/m.json";
    await expect(validateAuthorizeRequest(query(newId), { download: docFetch({ ...DOC, client_id: newId }) })).rejects.toBeInstanceOf(
      AuthorizePageError,
    );
    await expect(validateAuthorizeRequest(query(DOC_URL), { download: docFetch(DOC) })).resolves.toMatchObject({ clientKind: "metadata" });
  });
});
