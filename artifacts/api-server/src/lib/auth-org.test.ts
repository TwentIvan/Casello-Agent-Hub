import http from "node:http";
import type { AddressInfo } from "node:net";
import { createHash, randomBytes } from "node:crypto";
import express, { type RequestHandler } from "express";
import type { Session, SessionData } from "express-session";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { apiTokensTable, appsTable, db, oauthClientsTable, oauthGrantsTable, oauthTokensTable, pool, usersTable } from "@workspace/db";
import { addMember, createOrg, createOrgWithMember } from "../../test/org-fixtures";

// Organizzazione e ruolo in ogni richiesta (spec organizzazioni §5, §6.5, §7): sessione, token personale, collegamento OAuth
// dell'app Claude e pannello incorporato. Login attivo (niente AUTH_DISABLED); la sessione è finta, come in auth.test.ts.

const ORIGIN = "https://ospite.example.test";
const PUBLIC = "http://casello.test";
const ENV: Record<string, string> = {
  PUBLIC_APP_URL: PUBLIC,
  GOOGLE_CLIENT_ID: "client-id",
  GOOGLE_CLIENT_SECRET: "client-secret",
  SESSION_SECRET: "segreto-sessione",
  ALLOWED_EMAILS: "",
  EMBED_ALLOWED_ORIGINS: ORIGIN,
};
const ENV_KEYS = [...Object.keys(ENV), "AUTH_DISABLED"];
const saved: Record<string, string | undefined> = {};

let auth: typeof import("./auth");
let tokens: typeof import("./api-tokens");
let membership: typeof import("./org/membership");
let authorize: typeof import("./oauth/authorize");
let server: http.Server;
let base: string;
let fakeSession: Partial<SessionData>;

beforeAll(async () => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  delete process.env.AUTH_DISABLED;
  Object.assign(process.env, ENV);
  auth = await import("./auth");
  tokens = await import("./api-tokens");
  membership = await import("./org/membership");
  authorize = await import("./oauth/authorize");

  const app = express();
  const injectSession: RequestHandler = (req, _res, next) => {
    req.session = fakeSession as Session & Partial<SessionData>;
    next();
  };
  const reply: RequestHandler = (req, res) => {
    const a = req.auth!;
    res.json({
      userId: req.userId,
      kind: a.kind,
      organizationId: a.kind === "platform" ? null : a.organizationId,
      role: a.kind === "platform" ? null : a.role,
      appId: a.kind === "token" ? (a.appId ?? null) : null,
      actor: a.kind === "platform" ? null : auth.orgActor(req),
    });
  };
  app.get("/protetta", injectSession, auth.requireAuth, reply);
  app.get("/platform/organizations", injectSession, auth.requireAuth, reply);
  app.get("/auth/me", injectSession, auth.requireAuth, reply);
  // App ospite della richiesta (come lo stato del pannello e la chat del Responsabile)
  app.get("/app-ospite", injectSession, auth.requireAuth, async (req, res) => {
    const { requireHostApp } = await import("./embed/host-app");
    try {
      const host = await requireHostApp(req, undefined);
      res.json({ slug: host.slug, organizationId: host.organizationId });
    } catch (err) {
      res.status((err as { status?: number }).status ?? 500).json({ error: (err as Error).message });
    }
  });
  server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  await pool.query("TRUNCATE oauth_clients, apps, users RESTART IDENTITY CASCADE");
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

beforeEach(async () => {
  await pool.query("TRUNCATE oauth_clients, apps, users RESTART IDENTITY CASCADE");
  auth.resetSessionAllowedCache();
  fakeSession = {};
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function get(path: string, token?: string): Promise<{ status: number; json: any }> {
  const res = await fetch(`${base}${path}`, { headers: token ? { authorization: `Bearer ${token}` } : {} });
  return { status: res.status, json: await res.json() };
}

function sessionOf(userId: number, currentOrganizationId?: number): Partial<SessionData> {
  return { userId, loginAt: Date.now(), user: { email: "x@example.com", name: null, picture: null }, ...(currentOrganizationId ? { currentOrganizationId } : {}) };
}

describe("sessione", () => {
  it("con l'organizzazione attiva: req.auth porta organizzazione e ruolo, orgActor il canale session", async () => {
    const { organizationId: a, userId } = await createOrgWithMember("admin");
    const b = await createOrg();
    await addMember(b, userId, "member");
    fakeSession = sessionOf(userId, b);
    const res = await get("/protetta");
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ kind: "session", organizationId: b, role: "member" });
    expect(res.json.actor).toEqual({ userId, organizationId: b, role: "member", channel: "session" });
    fakeSession = sessionOf(userId, a);
    expect((await get("/protetta")).json).toMatchObject({ organizationId: a, role: "admin" });
  });

  it("senza organizzazione attiva in sessione (sessione di prima): l'ultima usata, che entra in sessione", async () => {
    const { organizationId: a, userId } = await createOrgWithMember("admin");
    const b = await createOrg();
    await addMember(b, userId, "member");
    await db.update(usersTable).set({ lastOrganizationId: b }).where(eq(usersTable.id, userId));
    fakeSession = sessionOf(userId);
    expect((await get("/protetta")).json).toMatchObject({ organizationId: b });
    expect(fakeSession.currentOrganizationId).toBe(b);
    expect(a).not.toBe(b);
  });

  it("tolto dall'organizzazione attiva ma membro di un'altra: la sessione passa all'altra", async () => {
    const { organizationId: a, userId } = await createOrgWithMember("member");
    const other = await createOrgWithMember("admin");
    await addMember(a, other.userId, "admin");
    const b = await createOrg();
    await addMember(b, userId, "admin");
    fakeSession = sessionOf(userId, a);
    expect((await get("/protetta")).json.organizationId).toBe(a);
    expect(await membership.removeMember(a, userId)).toBe("ok");
    const res = await get("/protetta");
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ organizationId: b, role: "admin" });
    expect(fakeSession.currentOrganizationId).toBe(b);
    const [u] = await db.select().from(usersTable).where(eq(usersTable.id, userId));
    expect(u!.lastOrganizationId).toBe(b);
  });

  it("retrocesso ad admin → membro: il ruolo nuovo vale subito", async () => {
    const { organizationId: a, userId } = await createOrgWithMember("admin");
    const other = await createOrgWithMember("admin");
    await addMember(a, other.userId, "admin");
    fakeSession = sessionOf(userId, a);
    expect((await get("/protetta")).json.role).toBe("admin");
    expect((await membership.updateMemberRole(a, userId, "member")).status).toBe("ok");
    expect((await get("/protetta")).json.role).toBe("member");
  });

  it("non più membro di nessuna organizzazione: 401 e sessione chiusa", async () => {
    const { organizationId: a, userId } = await createOrgWithMember("member");
    const other = await createOrgWithMember("admin");
    await addMember(a, other.userId, "admin");
    let destroyed = false;
    const destroy = (cb: (err?: unknown) => void) => {
      destroyed = true;
      cb();
    };
    fakeSession = { ...sessionOf(userId, a), destroy } as Partial<SessionData>;
    expect((await get("/protetta")).status).toBe(200);
    await membership.removeMember(a, userId);
    const res = await get("/protetta");
    expect(res.status).toBe(401);
    expect(res.json).toEqual({ error: "account non più abilitato: chiedi l'accesso all'amministratore" });
    expect(destroyed).toBe(true);
  });

  it("amministratore della piattaforma senza organizzazioni: solo le route della piattaforma, le altre 403", async () => {
    const [u] = await db.insert(usersTable).values({ email: "piattaforma@example.com", platformAdmin: true }).returning();
    fakeSession = sessionOf(u!.id);
    expect((await get("/platform/organizations")).json).toMatchObject({ kind: "platform", organizationId: null });
    expect((await get("/auth/me")).status).toBe(200);
    const other = await get("/protetta");
    expect(other.status).toBe(403);
    expect(other.json).toEqual({ error: "non fai parte di nessuna organizzazione: chiedi un invito" });
  });
});

describe("token personale", () => {
  it("vale per l'organizzazione della creazione anche dopo il cambio di quella attiva", async () => {
    const { organizationId: a, userId } = await createOrgWithMember("admin");
    const b = await createOrg();
    await addMember(b, userId, "member");
    const { token, row } = await tokens.createApiToken(userId, "Mac", 30, ["api:read"], { organizationId: a });
    expect(row.organizationId).toBe(a);
    fakeSession = sessionOf(userId, b);
    expect((await get("/protetta")).json.organizationId).toBe(b);
    const res = await get("/protetta", token);
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ kind: "token", organizationId: a, role: "admin" });
    expect(res.json.actor.channel).toBe("token");
  });

  it("senza organizzazione data: quella su cui l'utente lavora (l'ultima usata)", async () => {
    const { userId } = await createOrgWithMember("admin");
    const b = await createOrg();
    await addMember(b, userId, "member");
    await db.update(usersTable).set({ lastOrganizationId: b }).where(eq(usersTable.id, userId));
    const { row } = await tokens.createApiToken(userId, "Mac", 30);
    expect(row.organizationId).toBe(b);
  });

  it("utente tolto dall'organizzazione del token: 401, anche se membro di un'altra", async () => {
    const { organizationId: a, userId } = await createOrgWithMember("member");
    const other = await createOrgWithMember("admin");
    await addMember(a, other.userId, "admin");
    const b = await createOrg();
    await addMember(b, userId, "admin");
    const { token } = await tokens.createApiToken(userId, "Mac", 30, ["api:read"], { organizationId: a });
    expect((await get("/protetta", token)).status).toBe(200);
    await membership.removeMember(a, userId);
    const res = await get("/protetta", token);
    expect(res.status).toBe(401);
    expect(res.json).toEqual({ error: "token non valido o scaduto" });
  });

  it("token senza organizzazione (riga di prima della migrazione): 401", async () => {
    const { userId } = await createOrgWithMember("admin");
    const { token, row } = await tokens.createApiToken(userId, "Mac", 30, ["api:read"]);
    await db.update(apiTokensTable).set({ organizationId: null }).where(eq(apiTokensTable.id, row.id));
    expect((await get("/protetta", token)).status).toBe(401);
  });

  it("organizzazione di cui l'utente non è membro: rifiutato alla creazione", async () => {
    const { userId } = await createOrgWithMember("admin");
    const foreign = await createOrg();
    await expect(tokens.createApiToken(userId, "Mac", 30, ["api:read"], { organizationId: foreign })).rejects.toThrow(
      "non fai parte di questa organizzazione",
    );
  });

  it("ambito runs: senza App → errore di creazione; con un'App dell'organizzazione → req.auth.appId", async () => {
    const { organizationId, userId } = await createOrgWithMember("admin");
    await expect(tokens.createApiToken(userId, "Hub", 30, ["runs"], { organizationId })).rejects.toBeInstanceOf(tokens.ApiTokenInputError);
    await expect(tokens.createApiToken(userId, "Hub", 30, ["runs"], { organizationId })).rejects.toThrow(
      "un token con l'ambito runs va legato a un'App: sceglila",
    );
    const foreignOrg = await createOrg();
    const [foreignApp] = await db.insert(appsTable).values({ name: "Altra", slug: "altra", baseUrl: "https://altra.example.test", organizationId: foreignOrg }).returning();
    await expect(tokens.createApiToken(userId, "Hub", 30, ["runs"], { organizationId, appId: foreignApp!.id })).rejects.toThrow(
      "App non trovata nell'organizzazione",
    );
    const [app] = await db.insert(appsTable).values({ name: "Hub", slug: "hub", baseUrl: "https://hub.example.test", organizationId }).returning();
    await expect(tokens.createApiToken(userId, "Hub", 30, ["api:read"], { organizationId, appId: app!.id })).rejects.toThrow(
      "l'App si sceglie solo per un token con l'ambito runs",
    );
    const { token, row } = await tokens.createApiToken(userId, "Hub", 30, ["runs"], { organizationId, appId: app!.id });
    expect(row.appId).toBe(app!.id);
    const authed = await tokens.authenticateApiToken(token);
    expect(authed).toMatchObject({ organizationId, role: "admin", appId: app!.id });
  });
});

/** Collegamento OAuth con un token d'accesso valido (righe scritte a mano, come dopo lo scambio del codice). */
async function oauthAccess(opts: { userId: number; organizationId: number | null; kind: "dcr" | "embed" }): Promise<string> {
  const clientId = opts.kind === "embed" ? `embed:${ORIGIN}` : `cac_${randomBytes(4).toString("hex")}`;
  const [client] = await db
    .insert(oauthClientsTable)
    .values({ clientId, kind: opts.kind, name: "Client", redirectUris: [opts.kind === "embed" ? `${PUBLIC}/embed/callback` : "https://claude.ai/api/mcp/auth_callback"] })
    .returning();
  const [grant] = await db
    .insert(oauthGrantsTable)
    .values({ userId: opts.userId, clientRowId: client!.id, organizationId: opts.organizationId, scopes: opts.kind === "embed" ? ["embed"] : ["mcp", "api:write"] })
    .returning();
  const raw = `cao_${randomBytes(32).toString("base64url")}`;
  await db.insert(oauthTokensTable).values({
    tokenHash: createHash("sha256").update(raw).digest("hex"),
    grantId: grant!.id,
    kind: "access",
    expiresAt: new Date(Date.now() + 3_600_000),
  });
  return raw;
}

describe("collegamento OAuth dell'app Claude", () => {
  it("il consenso lega il collegamento all'organizzazione data (quella attiva)", async () => {
    const { organizationId, userId } = await createOrgWithMember("member");
    const [client] = await db
      .insert(oauthClientsTable)
      .values({ clientId: "cac_prova", kind: "dcr", name: "Claude", redirectUris: ["https://claude.ai/api/mcp/auth_callback"] })
      .returning();
    await authorize.approve(userId, organizationId, {
      clientId: "cac_prova",
      clientRowId: client!.id,
      clientName: "Claude",
      clientKind: "dcr",
      displayHost: "claude.ai",
      redirectUri: "https://claude.ai/api/mcp/auth_callback",
      codeChallenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
      state: null,
    });
    const [grant] = await db.select().from(oauthGrantsTable);
    expect(grant!.organizationId).toBe(organizationId);
  });

  it("il token d'accesso porta l'organizzazione del collegamento; tolto da lì → non vale", async () => {
    const { verifyAccessToken } = await import("./oauth/tokens");
    const { organizationId, userId } = await createOrgWithMember("member");
    const other = await createOrgWithMember("admin");
    await addMember(organizationId, other.userId, "admin");
    const raw = await oauthAccess({ userId, organizationId, kind: "dcr" });
    expect(await verifyAccessToken(raw)).toMatchObject({ userId, organizationId, role: "member" });
    await membership.removeMember(organizationId, userId);
    expect(await verifyAccessToken(raw)).toBeNull();
  });

  it("collegamento senza organizzazione: non vale", async () => {
    const { verifyAccessToken } = await import("./oauth/tokens");
    const { userId } = await createOrgWithMember("member");
    const raw = await oauthAccess({ userId, organizationId: null, kind: "dcr" });
    expect(await verifyAccessToken(raw)).toBeNull();
  });
});

describe("pannello incorporato", () => {
  it("organizzazione dell'App ospite: req.auth la porta, canale embed", async () => {
    const { organizationId, userId } = await createOrgWithMember("member");
    await db.insert(appsTable).values({ name: "Ospite", slug: "ospite", baseUrl: `${ORIGIN}/app`, organizationId });
    expect(await authorize.embedGrantOrganization(`embed:${ORIGIN}`, userId, organizationId)).toBe(organizationId);
    const raw = await oauthAccess({ userId, organizationId, kind: "embed" });
    const res = await get("/protetta", raw);
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ kind: "token", organizationId, role: "member" });
    expect(res.json.actor.channel).toBe("embed");
  });

  it("utente non membro dell'organizzazione dell'App ospite: 404 sulle route dell'embed, consenso negato", async () => {
    const { organizationId, userId } = await createOrgWithMember("member");
    const other = await createOrgWithMember("admin");
    await addMember(organizationId, other.userId, "admin");
    await db.insert(appsTable).values({ name: "Ospite", slug: "ospite", baseUrl: ORIGIN, organizationId });
    const raw = await oauthAccess({ userId, organizationId, kind: "embed" });
    expect((await get("/protetta", raw)).status).toBe(200);
    await membership.removeMember(organizationId, userId);
    const res = await get("/protetta", raw);
    expect(res.status).toBe(404);
    expect(res.json).toEqual({ error: "App non trovata" });
    expect(await authorize.embedGrantOrganization(`embed:${ORIGIN}`, userId, null)).toBeNull();
  });

  it("App ospite in un'altra organizzazione o assente: 404", async () => {
    const { organizationId, userId } = await createOrgWithMember("member");
    const raw = await oauthAccess({ userId, organizationId, kind: "embed" });
    expect((await get("/protetta", raw)).status).toBe(404);
    const foreign = await createOrg();
    await addMember(foreign, userId, "member");
    await db.insert(appsTable).values({ name: "Ospite", slug: "ospite", baseUrl: ORIGIN, organizationId: foreign });
    expect((await get("/protetta", raw)).status).toBe(404);
  });

  describe("App con la stessa origine in due organizzazioni", () => {
    for (const bFirst of [true, false]) {
      it(`membro solo di A: consente e lavora con l'App di A (App di B con id ${bFirst ? "più basso" : "più alto"})`, async () => {
        const a = await createOrgWithMember("member");
        const b = await createOrgWithMember("admin");
        const insertB = () => db.insert(appsTable).values({ name: "Di B", slug: "ospite-b", baseUrl: ORIGIN, organizationId: b.organizationId });
        const insertA = () => db.insert(appsTable).values({ name: "Di A", slug: "ospite-a", baseUrl: `${ORIGIN}/a`, organizationId: a.organizationId });
        if (bFirst) {
          await insertB();
          await insertA();
        } else {
          await insertA();
          await insertB();
        }
        // Nessuna organizzazione attiva che abbia l'App: si cerca tra quelle dell'utente
        expect(await authorize.embedGrantOrganization(`embed:${ORIGIN}`, a.userId, null)).toBe(a.organizationId);
        expect(await authorize.embedGrantOrganization(`embed:${ORIGIN}`, a.userId, a.organizationId)).toBe(a.organizationId);
        const raw = await oauthAccess({ userId: a.userId, organizationId: a.organizationId, kind: "embed" });
        const res = await get("/protetta", raw);
        expect(res.status).toBe(200);
        expect(res.json).toMatchObject({ organizationId: a.organizationId });
        expect((await get("/app-ospite", raw)).json).toEqual({ slug: "ospite-a", organizationId: a.organizationId });
      });
    }

    it("membro di A e di B: il collegamento va all'organizzazione attiva, se ha l'App; altrimenti alla prima per id che ce l'ha", async () => {
      const a = await createOrgWithMember("member");
      const b = await createOrg();
      await addMember(b, a.userId, "member");
      const c = await createOrg();
      await addMember(c, a.userId, "member");
      await db.insert(appsTable).values([
        { name: "Di B", slug: "ospite-b", baseUrl: ORIGIN, organizationId: b },
        { name: "Di A", slug: "ospite-a", baseUrl: ORIGIN, organizationId: a.organizationId },
      ]);
      expect(await authorize.embedGrantOrganization(`embed:${ORIGIN}`, a.userId, a.organizationId)).toBe(a.organizationId);
      expect(await authorize.embedGrantOrganization(`embed:${ORIGIN}`, a.userId, b)).toBe(b);
      // C attiva ma senza l'App: la prima per id tra le sue che ce l'ha (A, creata prima di B)
      expect(await authorize.embedGrantOrganization(`embed:${ORIGIN}`, a.userId, c)).toBe(Math.min(a.organizationId, b));
      const rawB = await oauthAccess({ userId: a.userId, organizationId: b, kind: "embed" });
      expect((await get("/app-ospite", rawB)).json).toEqual({ slug: "ospite-b", organizationId: b });
    });

    it("un'App con la stessa origine creata in B dopo il consenso non cambia nulla per il collegamento di A", async () => {
      const a = await createOrgWithMember("member");
      const b = await createOrgWithMember("admin");
      await addMember(b.organizationId, a.userId, "member");
      await db.insert(appsTable).values({ name: "Di A", slug: "ospite-a", baseUrl: ORIGIN, organizationId: a.organizationId });
      const raw = await oauthAccess({ userId: a.userId, organizationId: a.organizationId, kind: "embed" });
      await db.insert(appsTable).values({ name: "Di B", slug: "ospite-b", baseUrl: ORIGIN, organizationId: b.organizationId });
      expect((await get("/protetta", raw)).json).toMatchObject({ organizationId: a.organizationId });
      expect((await get("/app-ospite", raw)).json).toEqual({ slug: "ospite-a", organizationId: a.organizationId });
      // A ricrea la sua App (ora con id più alto di quella di B): il collegamento resta su A e sulla sua App
      await db.delete(appsTable).where(eq(appsTable.slug, "ospite-a"));
      await db.insert(appsTable).values({ name: "Di A", slug: "ospite-a2", baseUrl: ORIGIN, organizationId: a.organizationId });
      expect((await get("/protetta", raw)).json).toMatchObject({ organizationId: a.organizationId });
      expect((await get("/app-ospite", raw)).json).toEqual({ slug: "ospite-a2", organizationId: a.organizationId });
      // App di A tolta: 404, mai l'App di B
      await db.delete(appsTable).where(eq(appsTable.slug, "ospite-a2"));
      expect((await get("/protetta", raw)).status).toBe(404);
    });
  });
});
