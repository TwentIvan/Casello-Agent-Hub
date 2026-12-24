import { afterEach, describe, expect, it } from "vitest";
import { eq, inArray, sql } from "drizzle-orm";
import { auditEventsTable, db, organizationInvitesTable, organizationMembersTable, organizationsTable, usersTable } from "@workspace/db";
import { INVITE_TTL_MS, acceptPendingInvites, createInvite, listOpenInvites, revokeInvite } from "./invites";
import { membership } from "./membership";

// Inviti: email in minuscolo, scadenza di 7 giorni, al più uno aperto per email e organizzazione, accettazione al login.

const tag = `i${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
const email = (name: string) => `${name}.${tag}@example.test`;
const orgIds: number[] = [];

async function makeOrg(name: string): Promise<number> {
  const [org] = await db.insert(organizationsTable).values({ name, slug: `${name.toLowerCase()}-${tag}`.slice(0, 40) }).returning();
  orgIds.push(org!.id);
  return org!.id;
}

async function makeUser(name: string): Promise<number> {
  const [u] = await db.insert(usersTable).values({ email: email(name) }).returning();
  return u!.id;
}

afterEach(async () => {
  const like = `%.${tag}@example.test`;
  const users = await db.select({ id: usersTable.id }).from(usersTable).where(sql`${usersTable.email} like ${like}`);
  const ids = users.map((u) => u.id);
  if (ids.length > 0) await db.delete(auditEventsTable).where(inArray(auditEventsTable.userId, ids));
  if (orgIds.length > 0) {
    await db.delete(auditEventsTable).where(inArray(auditEventsTable.organizationId, orgIds));
    await db.delete(organizationsTable).where(inArray(organizationsTable.id, orgIds));
    orgIds.length = 0;
  }
  if (ids.length > 0) await db.delete(usersTable).where(inArray(usersTable.id, ids));
  await db.delete(organizationInvitesTable).where(sql`${organizationInvitesTable.email} like ${like}`);
});

describe("createInvite", () => {
  it("email in minuscolo, scade dopo 7 giorni", async () => {
    const o = await makeOrg("Uno");
    const before = Date.now();
    const inv = await createInvite({ organizationId: o, email: `  ${email("Mario").toUpperCase()} `, role: "member", invitedBy: null });
    expect(inv.email).toBe(email("mario"));
    expect(INVITE_TTL_MS).toBe(7 * 24 * 60 * 60 * 1000);
    expect(inv.expiresAt.getTime()).toBeGreaterThanOrEqual(before + INVITE_TTL_MS - 1000);
    expect(inv.expiresAt.getTime()).toBeLessThanOrEqual(Date.now() + INVITE_TTL_MS + 1000);
  });

  it("reinvitare rinnova l'invito aperto (ruolo e scadenza nuovi), senza un secondo invito", async () => {
    const o = await makeOrg("Due");
    const first = await createInvite({ organizationId: o, email: email("luca"), role: "member", invitedBy: null });
    await db.update(organizationInvitesTable).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(organizationInvitesTable.id, first.id));
    const second = await createInvite({ organizationId: o, email: email("LUCA"), role: "admin", invitedBy: null });
    expect(second.id).toBe(first.id);
    expect(second.role).toBe("admin");
    expect(second.expiresAt.getTime()).toBeGreaterThan(Date.now());
    expect(await listOpenInvites(o)).toHaveLength(1);
  });

  it("lo stesso indirizzo in due organizzazioni: due inviti", async () => {
    const a = await makeOrg("Tre");
    const b = await makeOrg("Quattro");
    await createInvite({ organizationId: a, email: email("sara"), role: "member", invitedBy: null });
    await createInvite({ organizationId: b, email: email("sara"), role: "member", invitedBy: null });
    expect(await listOpenInvites(a)).toHaveLength(1);
    expect(await listOpenInvites(b)).toHaveLength(1);
  });
});

describe("revokeInvite", () => {
  it("revoca solo un invito aperto della propria organizzazione", async () => {
    const a = await makeOrg("Cinque");
    const b = await makeOrg("Sei");
    const inv = await createInvite({ organizationId: a, email: email("pia"), role: "member", invitedBy: null });
    expect(await revokeInvite(b, inv.id)).toBe(false);
    expect(await revokeInvite(a, inv.id)).toBe(true);
    expect(await revokeInvite(a, inv.id)).toBe(false);
    expect(await listOpenInvites(a)).toHaveLength(0);
  });
});

describe("acceptPendingInvites", () => {
  it("accetta gli inviti aperti per le email date, una volta sola", async () => {
    const o = await makeOrg("Sette");
    const u = await makeUser("eva");
    await createInvite({ organizationId: o, email: email("eva"), role: "member", invitedBy: null });
    expect(await acceptPendingInvites(u, [email("EVA")])).toBe(1);
    expect(await membership(u, o)).toBe("member");
    expect(await acceptPendingInvites(u, [email("eva")])).toBe(0);
  });

  it("un invito scaduto dopo 7 giorni non si accetta", async () => {
    const o = await makeOrg("Otto");
    const u = await makeUser("ugo");
    const inv = await createInvite({ organizationId: o, email: email("ugo"), role: "member", invitedBy: null });
    const eightDaysAgo = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    await db
      .update(organizationInvitesTable)
      .set({ createdAt: eightDaysAgo, expiresAt: new Date(eightDaysAgo.getTime() + INVITE_TTL_MS) })
      .where(eq(organizationInvitesTable.id, inv.id));
    expect(await acceptPendingInvites(u, [email("ugo")])).toBe(0);
    expect(await membership(u, o)).toBeNull();
  });

  it("invito revocato: non si accetta", async () => {
    const o = await makeOrg("Nove");
    const u = await makeUser("ida");
    const inv = await createInvite({ organizationId: o, email: email("ida"), role: "member", invitedBy: null });
    await revokeInvite(o, inv.id);
    expect(await acceptPendingInvites(u, [email("ida")])).toBe(0);
  });

  it("invito admin per chi è già membro: diventa admin; invito member non declassa un admin", async () => {
    const o = await makeOrg("Dieci");
    const u = await makeUser("leo");
    const v = await makeUser("max");
    await db.insert(organizationMembersTable).values([
      { organizationId: o, userId: u, role: "member" },
      { organizationId: o, userId: v, role: "admin" },
    ]);
    await createInvite({ organizationId: o, email: email("leo"), role: "admin", invitedBy: null });
    await createInvite({ organizationId: o, email: email("max"), role: "member", invitedBy: null });
    await acceptPendingInvites(u, [email("leo")]);
    await acceptPendingInvites(v, [email("max")]);
    expect(await membership(u, o)).toBe("admin");
    expect(await membership(v, o)).toBe("admin");
  });

  it("invito platform_admin: l'utente diventa amministratore della piattaforma", async () => {
    const u = await makeUser("zoe");
    await db.insert(organizationInvitesTable).values({
      kind: "platform_admin",
      email: email("zoe"),
      role: "member",
      expiresAt: new Date(Date.now() + INVITE_TTL_MS),
    });
    expect(await acceptPendingInvites(u, [email("zoe")])).toBe(1);
    const [row] = await db.select().from(usersTable).where(eq(usersTable.id, u));
    expect(row!.platformAdmin).toBe(true);
  });
});
