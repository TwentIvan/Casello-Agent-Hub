import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { and, eq, inArray, sql } from "drizzle-orm";
import {
  auditEventsTable,
  db,
  organizationInvitesTable,
  organizationMembersTable,
  organizationsTable,
  userIdentitiesTable,
  usersTable,
} from "@workspace/db";
import {
  LoginDeniedError,
  admitLogin,
  canEnter,
  chooseCurrentOrganization,
  ensureDevMembership,
  listMemberships,
  membership,
  removeMember,
  updateMemberRole,
} from "./membership";
import { seedPlatformAdmins } from "./platform";
import { createInvite } from "./invites";
import { ORG_MESSAGES } from "./messages";

// Ingresso per appartenenza e inviti, semina degli amministratori della piattaforma.
// Il Postgres di prova è condiviso tra i file: ogni test usa email e slug propri e pulisce le sue righe.

const tag = `m${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
const email = (name: string) => `${name}.${tag}@example.test`;
const savedAllowed = process.env.ALLOWED_EMAILS;

const orgIds: number[] = [];
const userEmails: string[] = [];

async function makeOrg(name: string): Promise<number> {
  const [org] = await db
    .insert(organizationsTable)
    .values({ name, slug: `${name.toLowerCase()}-${tag}`.slice(0, 40) })
    .returning();
  orgIds.push(org!.id);
  return org!.id;
}

async function makeUser(name: string): Promise<number> {
  const e = email(name);
  userEmails.push(e);
  const [u] = await db.insert(usersTable).values({ email: e }).returning();
  return u!.id;
}

async function addMember(organizationId: number, userId: number, role: "admin" | "member" = "member") {
  await db.insert(organizationMembersTable).values({ organizationId, userId, role });
}

const google = (sub: string, mail: string) => ({
  provider: "google" as const,
  providerUserId: `${sub}-${tag}`,
  emails: [mail],
  primaryEmail: mail,
  username: null,
  name: "Utente",
  picture: null,
});

async function cleanup() {
  if (orgIds.length > 0) {
    await db.delete(auditEventsTable).where(inArray(auditEventsTable.organizationId, orgIds));
    await db.update(usersTable).set({ lastOrganizationId: null }).where(inArray(usersTable.lastOrganizationId, orgIds));
    await db.delete(organizationsTable).where(inArray(organizationsTable.id, orgIds));
    orgIds.length = 0;
  }
  const like = `%.${tag}@example.test`;
  const users = await db.select({ id: usersTable.id }).from(usersTable).where(sql`${usersTable.email} like ${like}`);
  if (users.length > 0) {
    const ids = users.map((u) => u.id);
    await db.delete(auditEventsTable).where(inArray(auditEventsTable.userId, ids));
    await db.delete(usersTable).where(inArray(usersTable.id, ids));
  }
  await db.delete(organizationInvitesTable).where(sql`${organizationInvitesTable.email} like ${like}`);
  userEmails.length = 0;
}

beforeEach(() => {
  process.env.ALLOWED_EMAILS = "";
});
afterEach(cleanup);
afterAll(() => {
  if (savedAllowed === undefined) delete process.env.ALLOWED_EMAILS;
  else process.env.ALLOWED_EMAILS = savedAllowed;
});

describe("listMemberships e membership", () => {
  it("elenca le organizzazioni dell'utente con il ruolo; membership dà il ruolo o null", async () => {
    const a = await makeOrg("Alfa");
    const b = await makeOrg("Beta");
    const c = await makeOrg("Gamma");
    const u = await makeUser("anna");
    await addMember(a, u, "admin");
    await addMember(b, u, "member");
    const list = await listMemberships(u);
    expect(list).toEqual([
      expect.objectContaining({ organizationId: a, role: "admin", name: "Alfa" }),
      expect.objectContaining({ organizationId: b, role: "member", name: "Beta" }),
    ]);
    expect(await membership(u, a)).toBe("admin");
    expect(await membership(u, b)).toBe("member");
    expect(await membership(u, c)).toBeNull();
  });
});

describe("canEnter", () => {
  it("membro di un'organizzazione: entra", async () => {
    const o = await makeOrg("Org");
    const u = await makeUser("membro");
    await addMember(o, u);
    expect(await canEnter(u)).toBe(true);
  });

  it("amministratore della piattaforma senza organizzazioni: entra", async () => {
    const u = await makeUser("piattaforma");
    await db.update(usersTable).set({ platformAdmin: true }).where(eq(usersTable.id, u));
    expect(await canEnter(u)).toBe(true);
  });

  it("email in ALLOWED_EMAILS (chiave d'emergenza): entra", async () => {
    const u = await makeUser("emergenza");
    expect(await canEnter(u)).toBe(false);
    process.env.ALLOWED_EMAILS = email("emergenza");
    expect(await canEnter(u)).toBe(true);
  });

  it("nessuna appartenenza, non amministratore, email non ammessa: non entra; utente inesistente: no", async () => {
    const u = await makeUser("estraneo");
    expect(await canEnter(u)).toBe(false);
    expect(await canEnter(999_999_999)).toBe(false);
  });
});

describe("admitLogin", () => {
  it("email con un invito aperto: diventa membro col ruolo dell'invito, l'invito è accettato e registrato", async () => {
    const o = await makeOrg("Invitante");
    const admin = await makeUser("admin");
    await addMember(o, admin, "admin");
    const invite = await createInvite({ organizationId: o, email: email("Nuova").toUpperCase(), role: "admin", invitedBy: admin });

    const user = await admitLogin(google("sub-nuova", email("nuova")));
    expect(await membership(user.id, o)).toBe("admin");
    const [row] = await db.select().from(organizationInvitesTable).where(eq(organizationInvitesTable.id, invite.id));
    expect(row!.acceptedAt).not.toBeNull();
    const events = await db
      .select()
      .from(auditEventsTable)
      .where(and(eq(auditEventsTable.userId, user.id), eq(auditEventsTable.action, "org.invite.accept")));
    expect(events).toHaveLength(1);
    expect(events[0]!.organizationId).toBe(o);
  });

  it("senza appartenenza né invito: LoginDeniedError «account non abilitato: chiedi un invito», nessun utente creato", async () => {
    const err = await admitLogin(google("sub-x", email("nessuno"))).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LoginDeniedError);
    expect((err as Error).message).toBe(ORG_MESSAGES.notEnabled);
    expect(ORG_MESSAGES.notEnabled).toBe("account non abilitato: chiedi un invito");
    const rows = await db.select().from(usersTable).where(eq(usersTable.email, email("nessuno")));
    expect(rows).toHaveLength(0);
    const ids = await db.select().from(userIdentitiesTable).where(eq(userIdentitiesTable.providerUserId, `sub-x-${tag}`));
    expect(ids).toHaveLength(0);
  });

  it("utente già membro: entra", async () => {
    const o = await makeOrg("Casa");
    const u = await makeUser("gia");
    await addMember(o, u);
    const user = await admitLogin(google("sub-gia", email("gia")));
    expect(user.id).toBe(u);
  });

  it("invito scaduto: non vale", async () => {
    const o = await makeOrg("Scaduto");
    const inv = await createInvite({ organizationId: o, email: email("tardi"), role: "member", invitedBy: null });
    await db
      .update(organizationInvitesTable)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(organizationInvitesTable.id, inv.id));
    await expect(admitLogin(google("sub-tardi", email("tardi")))).rejects.toBeInstanceOf(LoginDeniedError);
  });

  it("ingresso solo per ALLOWED_EMAILS: entra e diventa amministratore della piattaforma", async () => {
    process.env.ALLOWED_EMAILS = email("chiave");
    const user = await admitLogin(google("sub-chiave", email("chiave")));
    const [row] = await db.select().from(usersTable).where(eq(usersTable.id, user.id));
    expect(row!.platformAdmin).toBe(true);
  });

  it("membro con l'email anche in ALLOWED_EMAILS: entra senza diventare amministratore della piattaforma", async () => {
    const o = await makeOrg("Membri");
    const u = await makeUser("doppio");
    await addMember(o, u);
    process.env.ALLOWED_EMAILS = email("doppio");
    await admitLogin(google("sub-doppio", email("doppio")));
    const [row] = await db.select().from(usersTable).where(eq(usersTable.id, u));
    expect(row!.platformAdmin).toBe(false);
  });
});

describe("admitLogin: organizzazione su cui lavorare", () => {
  it("un invito accettato al login non sostituisce l'organizzazione dell'utente; l'ultima usata si salva", async () => {
    const invitedOrg = await makeOrg("Invitata"); // id più basso: senza la regola sarebbe la «prima»
    const home = await makeOrg("Casa");
    const u = await makeUser("abituale");
    await addMember(home, u);
    await createInvite({ organizationId: invitedOrg, email: email("abituale"), role: "member", invitedBy: null });
    await admitLogin(google("sub-abituale", email("abituale")));
    expect(await membership(u, invitedOrg)).toBe("member");
    const [row] = await db.select().from(usersTable).where(eq(usersTable.id, u));
    expect(row!.lastOrganizationId).toBe(home);
    expect(await chooseCurrentOrganization(u)).toBe(home);
  });

  it("senza organizzazioni: quella dell'invito accettato diventa l'attiva", async () => {
    const o = await makeOrg("Primo-invito");
    await createInvite({ organizationId: o, email: email("debutto"), role: "member", invitedBy: null });
    const user = await admitLogin(google("sub-debutto", email("debutto")));
    const [row] = await db.select().from(usersTable).where(eq(usersTable.id, user.id));
    expect(row!.lastOrganizationId).toBe(o);
  });

  it("l'ultima usata ancora valida resta quella scelta", async () => {
    const a = await makeOrg("Uno");
    const b = await makeOrg("Due");
    const u = await makeUser("fedele");
    await addMember(a, u);
    await addMember(b, u);
    await db.update(usersTable).set({ lastOrganizationId: b }).where(eq(usersTable.id, u));
    await admitLogin(google("sub-fedele", email("fedele")));
    const [row] = await db.select().from(usersTable).where(eq(usersTable.id, u));
    expect(row!.lastOrganizationId).toBe(b);
  });
});

describe("chooseCurrentOrganization", () => {
  it("l'ultima usata se ancora membro, altrimenti la prima; null senza organizzazioni", async () => {
    const a = await makeOrg("Prima");
    const b = await makeOrg("Seconda");
    const u = await makeUser("sceglie");
    expect(await chooseCurrentOrganization(u)).toBeNull();
    await addMember(a, u);
    await addMember(b, u);
    expect(await chooseCurrentOrganization(u)).toBe(a);
    await db.update(usersTable).set({ lastOrganizationId: b }).where(eq(usersTable.id, u));
    expect(await chooseCurrentOrganization(u)).toBe(b);
    await db.delete(organizationMembersTable).where(and(eq(organizationMembersTable.organizationId, b), eq(organizationMembersTable.userId, u)));
    expect(await chooseCurrentOrganization(u)).toBe(a);
  });
});

describe("seedPlatformAdmins", () => {
  async function initialOrg(): Promise<number> {
    const [row] = await db.select({ id: sql<number | null>`min(${organizationsTable.id})` }).from(organizationsTable);
    if (row?.id != null) return Number(row.id);
    return makeOrg("Iniziale");
  }

  it("utente esistente: diventa amministratore della piattaforma e admin dell'organizzazione iniziale di cui è membro", async () => {
    const initial = await initialOrg();
    const u = await makeUser("seme");
    await addMember(initial, u, "member");
    await seedPlatformAdmins([email("SEME")]);
    const [row] = await db.select().from(usersTable).where(eq(usersTable.id, u));
    expect(row!.platformAdmin).toBe(true);
    expect(await membership(u, initial)).toBe("admin");
    await db.delete(organizationMembersTable).where(and(eq(organizationMembersTable.organizationId, initial), eq(organizationMembersTable.userId, u)));
  });

  it("utente inesistente: invito platform_admin senza scadenza, uno solo anche ripetendo la semina", async () => {
    await seedPlatformAdmins([email("futuro")]);
    await seedPlatformAdmins([email("futuro")]);
    const invites = await db.select().from(organizationInvitesTable).where(eq(organizationInvitesTable.email, email("futuro")));
    expect(invites).toHaveLength(1);
    expect(invites[0]).toMatchObject({ kind: "platform_admin", organizationId: null });
    expect(invites[0]!.expiresAt.getUTCFullYear()).toBeGreaterThanOrEqual(9999);

    // Al primo accesso l'invito si accetta
    const user = await admitLogin(google("sub-futuro", email("futuro")));
    const [row] = await db.select().from(usersTable).where(eq(usersTable.id, user.id));
    expect(row!.platformAdmin).toBe(true);
  });

  it("revoca gli inviti della semina per email non più nella lista, non quelli dati dalla console né gli amministratori", async () => {
    await seedPlatformAdmins([email("via"), email("resta-inv")]);
    // Invito dato dalla console (con chi invita e una scadenza): la semina non lo tocca
    const pa = await makeUser("chi-invita");
    await db.insert(organizationInvitesTable).values({
      kind: "platform_admin",
      email: email("console"),
      role: "member",
      invitedBy: pa,
      expiresAt: new Date(Date.now() + 60_000),
    });
    const admin = await makeUser("gia-admin");
    await db.update(usersTable).set({ platformAdmin: true }).where(eq(usersTable.id, admin));

    const out = await seedPlatformAdmins([email("resta-inv")]);
    expect(out.revokedInvites).toBeGreaterThanOrEqual(1);
    const open = async (e: string) =>
      (await db.select().from(organizationInvitesTable).where(eq(organizationInvitesTable.email, e))).filter((i) => i.revokedAt === null);
    expect(await open(email("via"))).toHaveLength(0);
    expect(await open(email("resta-inv"))).toHaveLength(1);
    expect(await open(email("console"))).toHaveLength(1);
    const [row] = await db.select().from(usersTable).where(eq(usersTable.id, admin));
    expect(row!.platformAdmin).toBe(true);
  });

  it("non toglie chi non è nella lista", async () => {
    const u = await makeUser("resta");
    await db.update(usersTable).set({ platformAdmin: true }).where(eq(usersTable.id, u));
    await seedPlatformAdmins([email("altro")]);
    await seedPlatformAdmins([]);
    const [row] = await db.select().from(usersTable).where(eq(usersTable.id, u));
    expect(row!.platformAdmin).toBe(true);
  });
});

describe("ensureDevMembership (AUTH_DISABLED)", () => {
  it("l'utente diventa admin dell'organizzazione iniziale", async () => {
    const [before] = await db.select({ n: sql<number>`count(*)::int` }).from(organizationsTable);
    const u = await makeUser("dev");
    const orgId = await ensureDevMembership(u);
    // Creata qui solo se non ce n'era nessuna: allora la si pulisce, altrimenti si toglie solo il membro
    if (before!.n === 0) orgIds.push(orgId);
    expect(await membership(u, orgId)).toBe("admin");
    // Idempotente
    expect(await ensureDevMembership(u)).toBe(orgId);
    await db.delete(organizationMembersTable).where(eq(organizationMembersTable.userId, u));
  });
});

describe("membri tolti o retrocessi: inviti aperti revocati", () => {
  async function openInvites(organizationId: number, mail: string) {
    return db
      .select()
      .from(organizationInvitesTable)
      .where(
        and(
          eq(organizationInvitesTable.organizationId, organizationId),
          eq(organizationInvitesTable.email, mail),
          sql`${organizationInvitesTable.acceptedAt} is null and ${organizationInvitesTable.revokedAt} is null`,
        ),
      );
  }

  it("un membro tolto non rientra al login con un vecchio invito", async () => {
    const org = await makeOrg("Tolto");
    const boss = await makeUser("capo1");
    await addMember(org, boss, "admin");
    const u = await makeUser("tolto");
    await addMember(org, u, "member");
    // Invito ancora aperto per la sua email (es. rinnovato prima che lo accettasse da un altro login)
    await createInvite({ organizationId: org, email: email("tolto"), role: "member", invitedBy: boss });
    const otherOrg = await makeOrg("Altrove");
    await createInvite({ organizationId: otherOrg, email: email("tolto"), role: "member", invitedBy: boss });
    expect(await removeMember(org, u)).toBe("ok");
    expect(await openInvites(org, email("tolto"))).toHaveLength(0);
    // Gli inviti di altre organizzazioni restano
    expect(await openInvites(otherOrg, email("tolto"))).toHaveLength(1);
    await admitLogin(google("tolto", email("tolto"))).catch(() => undefined);
    expect(await membership(u, org)).toBeNull();
  });

  it("un admin retrocesso non torna admin accettando un vecchio invito da admin", async () => {
    const org = await makeOrg("Retro");
    const boss = await makeUser("capo2");
    await addMember(org, boss, "admin");
    const u = await makeUser("retro");
    await addMember(org, u, "admin");
    await createInvite({ organizationId: org, email: email("retro"), role: "admin", invitedBy: boss });
    const out = await updateMemberRole(org, u, "member");
    expect(out.status).toBe("ok");
    expect(await openInvites(org, email("retro"))).toHaveLength(0);
    await admitLogin(google("retro", email("retro")));
    expect(await membership(u, org)).toBe("member");
  });

  it("promuovere a admin non tocca gli inviti", async () => {
    const org = await makeOrg("Promo");
    const boss = await makeUser("capo3");
    await addMember(org, boss, "admin");
    const u = await makeUser("promo");
    await addMember(org, u, "member");
    await createInvite({ organizationId: org, email: email("promo"), role: "member", invitedBy: boss });
    expect((await updateMemberRole(org, u, "admin")).status).toBe("ok");
    expect(await openInvites(org, email("promo"))).toHaveLength(1);
  });
});
