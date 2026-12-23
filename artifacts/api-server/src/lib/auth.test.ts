import http from "node:http";
import type { AddressInfo } from "node:net";
import express, { type RequestHandler } from "express";
import type { Session, SessionData } from "express-session";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { db, organizationMembersTable, pool, usersTable } from "@workspace/db";
import { ensureMember } from "../../test/org-fixtures";

// Conversione delle sessioni della fase 1 (solo user.email) e requireAuth con login attivo.
// auth.ts legge la configurazione all'import: le variabili si impostano prima dell'import dinamico.

const ENV: Record<string, string> = {
  PUBLIC_APP_URL: "http://casello.test",
  GOOGLE_CLIENT_ID: "client-id",
  GOOGLE_CLIENT_SECRET: "client-secret",
  SESSION_SECRET: "segreto-sessione",
  ALLOWED_EMAILS: "ivan@example.com",
};
const ENV_KEYS = [...Object.keys(ENV), "AUTH_DISABLED"];
const saved: Record<string, string | undefined> = {};

let auth: typeof import("./auth");
let users: typeof import("./users");

/** Utente membro di un'organizzazione (requireAuth vuole un'organizzazione per ogni sessione). */
async function memberUser(email: string): Promise<{ id: number; organizationId: number }> {
  const user = await users.ensureUserByEmail(email);
  return { id: user.id, organizationId: await ensureMember(user.id) };
}

beforeAll(async () => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  delete process.env.AUTH_DISABLED;
  Object.assign(process.env, ENV);
  auth = await import("./auth");
  users = await import("./users");
});

afterAll(async () => {
  await pool.query("TRUNCATE users RESTART IDENTITY CASCADE");
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

beforeEach(async () => {
  await pool.query("TRUNCATE users RESTART IDENTITY CASCADE");
});

describe("resolveSessionUserId", () => {
  it("sessione con userId: lo restituisce senza toccare il DB", async () => {
    const session: Partial<SessionData> = { userId: 99 };
    expect(await auth.resolveSessionUserId(session)).toBe(99);
    expect(await db.select().from(usersTable)).toHaveLength(0);
  });

  it("sessione vecchia con solo user.email: trova o crea l'utente e scrive userId", async () => {
    const session: Partial<SessionData> = { user: { email: "Ivan@Example.com", name: "Ivan", picture: null } };
    const id = await auth.resolveSessionUserId(session);
    expect(id).toEqual(expect.any(Number));
    expect(session.userId).toBe(id);
    const [user] = await db.select().from(usersTable);
    expect(user).toMatchObject({ id, email: "ivan@example.com", name: "Ivan" });

    // Una seconda sessione vecchia con la stessa email ritrova lo stesso utente
    const other: Partial<SessionData> = { user: { email: "ivan@example.com", name: null, picture: null } };
    expect(await auth.resolveSessionUserId(other)).toBe(id);
  });

  it("sessione senza utente: null", async () => {
    expect(await auth.resolveSessionUserId({})).toBeNull();
  });
});

describe("requireAuth", () => {
  let server: http.Server;
  let base: string;
  let fakeSession: Partial<SessionData>;

  beforeAll(async () => {
    const app = express();
    // Sessione finta al posto di sessionMiddleware: niente cookie firmati da costruire a mano
    const injectSession: RequestHandler = (req, _res, next) => {
      req.session = fakeSession as Session & Partial<SessionData>;
      next();
    };
    app.get("/protetta", injectSession, auth.requireAuth, (req, res) => {
      res.json({ userId: req.userId, fromHelper: auth.currentUserId(req) });
    });
    app.post("/scrive", injectSession, auth.requireAuth, (req, res) => {
      res.json({ userId: req.userId });
    });
    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("sessione vecchia: la richiesta passa, req.userId è impostato e la sessione ottiene userId", async () => {
    await memberUser("ivan@example.com");
    fakeSession = { user: { email: "ivan@example.com", name: "Ivan", picture: null } };
    const res = await fetch(`${base}/protetta`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { userId: number; fromHelper: number };
    const [user] = await db.select().from(usersTable);
    expect(body).toEqual({ userId: user!.id, fromHelper: user!.id });
    expect(fakeSession.userId).toBe(user!.id);
  });

  it("sessione con userId: passa con quell'id", async () => {
    const user = await memberUser("ivan@example.com");
    fakeSession = { userId: user.id, user: { email: "ivan@example.com", name: null, picture: null } };
    const res = await fetch(`${base}/protetta`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ userId: user.id, fromHelper: user.id });
  });

  it("senza sessione: 401", async () => {
    fakeSession = {};
    const res = await fetch(`${base}/protetta`);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "Login richiesto" });
  });

  // Revisione I2: togliere un'email da ALLOWED_EMAILS chiude anche le sessioni aperte; durata assoluta dal login
  describe("sessioni: utente ancora ammesso e durata assoluta", () => {
    let destroyed: number;
    /** Sessione finta con destroy, come quella di express-session. */
    function sessionOf(data: Partial<SessionData>): Partial<SessionData> {
      return Object.assign(data, {
        destroy(cb: (err?: unknown) => void) {
          destroyed++;
          for (const k of Object.keys(data)) if (k !== "destroy") delete (data as Record<string, unknown>)[k];
          cb();
        },
      });
    }

    beforeEach(() => {
      destroyed = 0;
      auth.resetSessionAllowedCache();
    });

    afterEach(() => {
      process.env.ALLOWED_EMAILS = ENV.ALLOWED_EMAILS!;
      vi.useRealTimers();
    });

    it("utente tolto dalla sua organizzazione da un altro processo: 401 e sessione distrutta, dopo al più 60 s di cache", async () => {
      const user = await memberUser("ivan@example.com");
      fakeSession = sessionOf({ userId: user.id, loginAt: Date.now(), currentOrganizationId: user.organizationId });
      expect((await fetch(`${base}/protetta`)).status).toBe(200);
      // Riga tolta senza svuotare la cache di questo processo, come farebbe un altro container
      await db
        .delete(organizationMembersTable)
        .where(and(eq(organizationMembersTable.userId, user.id), eq(organizationMembersTable.organizationId, user.organizationId)));
      // Esito in cache per 60 s: la richiesta successiva passa ancora
      expect((await fetch(`${base}/protetta`)).status).toBe(200);
      vi.useFakeTimers({ now: Date.now() + auth.SESSION_ALLOWED_CACHE_MS + 1, toFake: ["Date"] });
      const res = await fetch(`${base}/protetta`);
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: "account non più abilitato: chiedi l'accesso all'amministratore" });
      expect(destroyed).toBe(1);
    });

    it("utente senza organizzazioni né amministratore della piattaforma: 401 subito", async () => {
      const user = await users.ensureUserByEmail("ex@example.com");
      fakeSession = sessionOf({ userId: user.id, loginAt: Date.now() });
      expect((await fetch(`${base}/protetta`)).status).toBe(401);
      expect(destroyed).toBe(1);
    });

    it("utente eliminato: 401", async () => {
      fakeSession = sessionOf({ userId: 999_999, loginAt: Date.now() });
      expect((await fetch(`${base}/protetta`)).status).toBe(401);
    });

    it("oltre la durata assoluta dal login: 401 e sessione distrutta, anche se usata ogni giorno", async () => {
      const user = await memberUser("ivan@example.com");
      fakeSession = sessionOf({ userId: user.id, loginAt: Date.now() - auth.SESSION_MAX_AGE_MS + 60_000 });
      expect((await fetch(`${base}/protetta`)).status).toBe(200);
      fakeSession = sessionOf({ userId: user.id, loginAt: Date.now() - auth.SESSION_MAX_AGE_MS - 1 });
      const res = await fetch(`${base}/protetta`);
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: "sessione scaduta: accedi di nuovo" });
      expect(destroyed).toBe(1);
    });

    it("sessione senza ora del login (prima del deploy): vale come creata ora e la riceve", async () => {
      const user = await memberUser("ivan@example.com");
      fakeSession = sessionOf({ userId: user.id });
      const before = Date.now();
      expect((await fetch(`${base}/protetta`)).status).toBe(200);
      expect(fakeSession.loginAt).toBeGreaterThanOrEqual(before);
      expect(fakeSession.loginAt).toBeLessThanOrEqual(Date.now());
    });

    it("la durata assoluta è di 30 giorni", () => {
      expect(auth.SESSION_MAX_AGE_MS).toBe(30 * 24 * 60 * 60 * 1000);
      expect(auth.SESSION_ALLOWED_CACHE_MS).toBe(60_000);
    });
  });

  // Difesa CSRF: il cookie SameSite=Lax parte anche dagli altri sottodomini dello stesso sito (le app ospiti)
  describe("scritture con la sessione: solo dall'origine della console", () => {
    /** Richiesta con header scelti a mano (`fetch` di Node non lascia impostare tutti gli header `Sec-Fetch-*`). */
    function send(method: string, path: string, headers: Record<string, string>): Promise<{ status: number; json: unknown }> {
      return new Promise((resolve, reject) => {
        const req = http.request(`${base}${path}`, { method, headers }, (res) => {
          let raw = "";
          res.on("data", (c) => (raw += c));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, json: raw ? JSON.parse(raw) : undefined }));
        });
        req.on("error", reject);
        req.end();
      });
    }

    beforeEach(async () => {
      const user = await memberUser("ivan@example.com");
      fakeSession = { userId: user.id, user: { email: "ivan@example.com", name: null, picture: null } };
    });

    it("POST da un'altra origine dello stesso sito (Origin): 403", async () => {
      const res = await send("POST", "/scrive", { origin: "http://hubup.casello.test" });
      expect(res).toEqual({ status: 403, json: { error: "richiesta da un'origine non ammessa" } });
    });

    it("POST con Sec-Fetch-Site same-site o cross-site: 403 anche senza Origin", async () => {
      expect((await send("POST", "/scrive", { "sec-fetch-site": "same-site" })).status).toBe(403);
      expect((await send("POST", "/scrive", { "sec-fetch-site": "cross-site" })).status).toBe(403);
    });

    it("POST con Origin «null» (iframe isolato, redirect): 403", async () => {
      expect((await send("POST", "/scrive", { origin: "null" })).status).toBe(403);
    });

    it("POST dalla console (Origin = PUBLIC_APP_URL, Sec-Fetch-Site same-origin): passa", async () => {
      expect((await send("POST", "/scrive", { origin: "http://casello.test", "sec-fetch-site": "same-origin" })).status).toBe(200);
      expect((await send("POST", "/scrive", { origin: "http://casello.test" })).status).toBe(200);
    });

    it("POST senza Origin né Sec-Fetch-Site (client non browser): passa", async () => {
      expect((await send("POST", "/scrive", {})).status).toBe(200);
    });

    it("GET da un'altra origine: passa (la lettura la ferma CORS, e non cambia nulla)", async () => {
      expect((await send("GET", "/protetta", { origin: "http://hubup.casello.test", "sec-fetch-site": "same-site" })).status).toBe(200);
    });

    it("in produzione un'origine localhost non è ammessa", async () => {
      const before = process.env.NODE_ENV;
      process.env.NODE_ENV = "production";
      try {
        expect((await send("POST", "/scrive", { origin: "http://localhost:5173" })).status).toBe(403);
        expect((await send("POST", "/scrive", { origin: "http://casello.test" })).status).toBe(200);
      } finally {
        if (before === undefined) delete process.env.NODE_ENV;
        else process.env.NODE_ENV = before;
      }
    });

    it("fuori produzione un'origine localhost (Vite) è ammessa", async () => {
      expect((await send("POST", "/scrive", { origin: "http://localhost:5173" })).status).toBe(200);
    });
  });
});

describe("GET /auth/providers", () => {
  it("pubblica: risponde anche senza sessione, con il login attivo", async () => {
    const app = express();
    app.use("/api", auth.authRouter());
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    try {
      const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/auth/providers`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ google: true, github: expect.any(Boolean) });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("safeReturnTo", () => {
  it.each([
    ["/\\evil.com", "/"],
    ["//evil.com", "/"],
    ["/..//evil.com", "/"],
    ["/.%2e//evil.com", "/"],
    ["/%2e%2e//evil.com", "/"],
    ["/\t/evil.com", "/"],
    ["/\n/evil.com", "/"],
    ["/runs\\x", "/"],
    ["https://evil.com", "/"],
    ["evil.com", "/"],
    ["", "/"],
    ["/runs/3?x=1", "/runs/3?x=1"],
    ["/", "/"],
  ])("%j → %j", (input, expected) => {
    expect(auth.safeReturnTo(input)).toBe(expected);
  });

  it("valori non stringa: /", () => {
    expect(auth.safeReturnTo(undefined)).toBe("/");
    expect(auth.safeReturnTo(["/runs"])).toBe("/");
  });

  it("/%5Cevil.com resta com'è: codificato, si risolve come percorso della nostra origine", () => {
    const result = auth.safeReturnTo("/%5Cevil.com");
    expect(result).toBe("/%5Cevil.com");
    expect(new URL(result, "https://casello.example").origin).toBe("https://casello.example");
  });
});
