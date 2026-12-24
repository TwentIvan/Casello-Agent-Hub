import { createHash, randomBytes } from "node:crypto";
import { and, eq, isNull } from "drizzle-orm";
import { db, oauthCodesTable, oauthGrantsTable } from "@workspace/db";
import { sameResource, scopeAllowed } from "./config";
import { embedCallbackUri, originOfEmbedClient } from "../embed/origins";
import { downloadClientDocument, redirectMatches, resolveClient, saveDocumentClient, type DocumentDownloader } from "./clients";
import { embedHostApp } from "../embed/host-app";
import { listMemberships } from "../org/membership";

export const CODE_TTL_MS = 10 * 60 * 1000;
export const CONNECTOR_SCOPES = ["mcp", "api:write"];
export const EMBED_SCOPES = ["embed"];
const MAX_STATE = 500;
const CHALLENGE_RE = /^[A-Za-z0-9._~-]{43,128}$/;

export type AuthorizeParams = {
  clientId: string;
  /**
   * Riga di `oauth_clients`. Per un client documento (`metadata`) non ancora salvato vale 0: la riga nasce al consenso
   * (`approve`), che per i documenti la ricava sempre di nuovo e non si fida di questo valore.
   */
  clientRowId: number;
  clientName: string;
  clientKind: "dcr" | "metadata" | "embed";
  /** Cosa si mostra nel consenso: origine dell'app ospite per `embed`, host del ritorno per gli altri. */
  displayHost: string;
  redirectUri: string;
  codeChallenge: string;
  state: string | null;
};

/** Client sconosciuto o ritorno non valido: si mostra una pagina, mai un redirect. */
export class AuthorizePageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AuthorizePageError";
  }
}

/** Errore da riportare al client sul suo indirizzo di ritorno (già verificato). */
export class AuthorizeRedirectError extends Error {
  constructor(
    public readonly code: string,
    public readonly redirectUri: string,
    public readonly state: string | null,
  ) {
    super(code);
    this.name = "AuthorizeRedirectError";
  }
}

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/** URL di ritorno con i parametri dati; quelli null si omettono. */
export function buildRedirect(redirectUri: string, params: Record<string, string | null>): string {
  const url = new URL(redirectUri);
  for (const [k, v] of Object.entries(params)) if (v !== null) url.searchParams.set(k, v);
  return url.toString();
}

function str(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function displayHostOf(kind: string, clientId: string, redirectUri: string): string {
  if (kind === "embed") {
    const origin = originOfEmbedClient(clientId);
    if (origin) {
      try {
        return new URL(origin).host;
      } catch {
        /* ripiego sul ritorno */
      }
    }
  }
  return new URL(redirectUri).host;
}

/** Scaricatore del documento del client (iniettabile nei test). */
export type AuthorizeDeps = { download?: DocumentDownloader };

const UNKNOWN_CLIENT = "Applicazione non riconosciuta.";

/**
 * Valida la richiesta di autorizzazione (query): client e ritorno prima, poi gli altri parametri. Non scrive nulla: un
 * client documento si scarica e si valida qui, ma si salva solo al consenso (`approve`).
 */
export async function validateAuthorizeRequest(query: Record<string, unknown>, deps: AuthorizeDeps = {}): Promise<AuthorizeParams> {
  const clientId = str(query["client_id"]);
  const redirectUri = str(query["redirect_uri"]);
  if (!clientId) throw new AuthorizePageError(UNKNOWN_CLIENT);
  const client = await resolveClient(clientId, deps.download ?? downloadClientDocument);
  if (!client) throw new AuthorizePageError(UNKNOWN_CLIENT);
  // Il ritorno dei client `embed` è uno solo, sul nostro dominio: confronto esatto (non è tra quelli ammessi ai connettori)
  const redirectOk =
    !!redirectUri &&
    (client.kind === "embed" ? redirectUri === embedCallbackUri() && client.redirectUris.includes(redirectUri) : redirectMatches(client.redirectUris, redirectUri));
  if (!redirectOk || !redirectUri) {
    throw new AuthorizePageError("Indirizzo di ritorno non valido.");
  }

  const rawState = str(query["state"]);
  const state = rawState !== undefined && rawState.length <= MAX_STATE ? rawState : null;
  const fail = (code: string): never => {
    throw new AuthorizeRedirectError(code, redirectUri, state);
  };

  if (rawState !== undefined && rawState.length > MAX_STATE) fail("invalid_request");
  if (str(query["response_type"]) !== "code") fail("unsupported_response_type");
  const scope = query["scope"];
  if (scope !== undefined && !scopeAllowed(scope, client.kind)) fail("invalid_scope");
  const resource = query["resource"];
  if (resource !== undefined && !sameResource(resource)) fail("invalid_target");
  const challenge = str(query["code_challenge"]);
  if (!challenge || !CHALLENGE_RE.test(challenge)) fail("invalid_request");
  if (query["code_challenge_method"] !== "S256") fail("invalid_request");

  return {
    clientId: client.clientId,
    clientRowId: client.id ?? 0,
    clientName: client.name,
    clientKind: client.kind,
    displayHost: displayHostOf(client.kind, client.clientId, redirectUri),
    redirectUri,
    codeChallenge: challenge!,
    state,
  };
}

/**
 * Riga del client documento al consenso: lo si risolve di nuovo (riscaricato se la riga manca o ha più di 24 ore), il
 * ritorno deve essere ancora tra quelli del documento e solo allora la riga si salva. Altrimenti `AuthorizePageError` e
 * nulla di scritto.
 */
async function documentClientRowId(p: AuthorizeParams, deps: AuthorizeDeps): Promise<number> {
  const client = await resolveClient(p.clientId, deps.download ?? downloadClientDocument);
  if (!client || client.kind !== "metadata") throw new AuthorizePageError(UNKNOWN_CLIENT);
  if (!redirectMatches(client.redirectUris, p.redirectUri)) throw new AuthorizePageError("Indirizzo di ritorno non valido.");
  const saved = await saveDocumentClient(client);
  if (!saved) throw new AuthorizePageError(UNKNOWN_CLIENT);
  return saved.id;
}

/**
 * Organizzazione di un collegamento del pannello incorporato. L'App ospite (un'App con il `base_url` dell'origine del
 * client) si cerca sempre dentro un'organizzazione dell'utente: prima quella attiva, poi le altre sue in ordine di id; la
 * prima che ne ha una dà l'organizzazione. Null se nessuna delle sue ha un'App con quell'origine (o l'origine non vale).
 * Le App con la stessa origine di organizzazioni di cui l'utente non è membro non contano mai.
 */
export async function embedGrantOrganization(clientId: string, userId: number, activeOrganizationId: number | null): Promise<number | null> {
  const origin = originOfEmbedClient(clientId);
  if (origin === null) return null;
  const mine = (await listMemberships(userId)).map((m) => m.organizationId);
  const order = activeOrganizationId !== null && mine.includes(activeOrganizationId)
    ? [activeOrganizationId, ...mine.filter((id) => id !== activeOrganizationId)]
    : mine;
  for (const organizationId of order) {
    if (await embedHostApp(origin, organizationId)) return organizationId;
  }
  return null;
}

/**
 * Consenso: salva il client documento se serve (solo qui, mai all'apertura della pagina), poi in una sola transazione
 * revoca il collegamento attivo dello stesso utente e client, crea il nuovo legato all'organizzazione data (per l'app
 * Claude quella attiva al consenso, per il pannello incorporato quella dell'App ospite) e il codice d'autorizzazione (solo
 * l'hash nel DB). Restituisce l'URL di ritorno con `code` e `state`.
 */
export async function approve(userId: number, organizationId: number, p: AuthorizeParams, deps: AuthorizeDeps = {}): Promise<string> {
  const clientRowId = p.clientKind === "metadata" ? await documentClientRowId(p, deps) : p.clientRowId;
  const code = randomBytes(32).toString("base64url");
  await db.transaction(async (tx) => {
    await tx
      .update(oauthGrantsTable)
      .set({ revokedAt: new Date() })
      .where(and(eq(oauthGrantsTable.userId, userId), eq(oauthGrantsTable.clientRowId, clientRowId), isNull(oauthGrantsTable.revokedAt)));
    const [grant] = await tx
      .insert(oauthGrantsTable)
      .values({ userId, clientRowId, organizationId, scopes: p.clientKind === "embed" ? EMBED_SCOPES : CONNECTOR_SCOPES })
      .returning({ id: oauthGrantsTable.id });
    await tx.insert(oauthCodesTable).values({
      codeHash: sha256Hex(code),
      grantId: grant!.id,
      redirectUri: p.redirectUri,
      codeChallenge: p.codeChallenge,
      expiresAt: new Date(Date.now() + CODE_TTL_MS),
    });
  });
  return buildRedirect(p.redirectUri, { code, state: p.state });
}
