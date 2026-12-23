// Fixture delle organizzazioni per i test: ogni utente che passa da requireAuth (sessione o token) deve essere membro di
// un'organizzazione (spec organizzazioni §5). Il Postgres di prova è condiviso tra i file: nessun id è fisso, gli slug sono
// unici e ogni test pulisce le proprie righe (TRUNCATE … users CASCADE toglie anche organizzazioni e membri).

import { randomBytes } from "node:crypto";
import { and, asc, eq } from "drizzle-orm";
import { db, organizationMembersTable, organizationsTable, usersTable } from "@workspace/db";
import { forgetCanEnter } from "../src/lib/org/enter-cache";
import { ensureDevMembership } from "../src/lib/org/membership";
import type { OrgRole } from "../src/lib/org/types";

const DEV_EMAIL = "dev@localhost";

/** Crea un'organizzazione con nome e slug unici. */
export async function createOrg(name = "Organizzazione di prova"): Promise<number> {
  const slug = `prova-${randomBytes(6).toString("hex")}`;
  const [org] = await db.insert(organizationsTable).values({ name, slug }).returning({ id: organizationsTable.id });
  return org!.id;
}

/** Rende l'utente membro dell'organizzazione con il ruolo dato (o aggiorna il ruolo se lo è già). */
export async function addMember(organizationId: number, userId: number, role: OrgRole = "member"): Promise<void> {
  await db
    .insert(organizationMembersTable)
    .values({ organizationId, userId, role })
    .onConflictDoUpdate({ target: [organizationMembersTable.organizationId, organizationMembersTable.userId], set: { role } });
  forgetCanEnter(userId);
}

/** Toglie l'utente dall'organizzazione (senza i controlli sull'ultimo admin). */
export async function removeMemberRow(organizationId: number, userId: number): Promise<void> {
  await db
    .delete(organizationMembersTable)
    .where(and(eq(organizationMembersTable.organizationId, organizationId), eq(organizationMembersTable.userId, userId)));
  forgetCanEnter(userId);
}

/**
 * Crea un'organizzazione con un membro: l'utente dato o uno nuovo (email unica, o quella data). Restituisce gli id.
 */
export async function createOrgWithMember(
  role: OrgRole = "admin",
  opts: { userId?: number; email?: string; name?: string } = {},
): Promise<{ organizationId: number; userId: number }> {
  const organizationId = await createOrg(opts.name);
  let userId = opts.userId;
  if (userId === undefined) {
    const email = opts.email ?? `utente-${randomBytes(6).toString("hex")}@example.com`;
    const [user] = await db.insert(usersTable).values({ email }).returning({ id: usersTable.id });
    userId = user!.id;
  }
  await addMember(organizationId, userId, role);
  return { organizationId, userId };
}

/**
 * Rende l'utente membro (admin di default) di un'organizzazione: la prima di cui è già membro; per l'utente di sviluppo
 * (dev@localhost, AUTH_DISABLED) quella iniziale, la stessa delle sue richieste con la sessione; per gli altri una nuova.
 * Restituisce l'id dell'organizzazione. Per i test che creano utenti a mano e poi usano token o sessioni.
 */
export async function ensureMember(userId: number, role: OrgRole = "admin"): Promise<number> {
  const [row] = await db
    .select({ organizationId: organizationMembersTable.organizationId })
    .from(organizationMembersTable)
    .where(eq(organizationMembersTable.userId, userId))
    .orderBy(asc(organizationMembersTable.organizationId))
    .limit(1);
  if (row) return row.organizationId;
  const [user] = await db.select({ email: usersTable.email }).from(usersTable).where(eq(usersTable.id, userId)).limit(1);
  if (user?.email === DEV_EMAIL) {
    const organizationId = await ensureDevMembership(userId);
    forgetCanEnter(userId);
    return organizationId;
  }
  return (await createOrgWithMember(role, { userId })).organizationId;
}

/**
 * L'utente, dopo averlo reso membro di un'organizzazione (`ensureMember`): per i test che creano un token personale
 * per un utente creato a mano, `createApiToken(await asMember(userId), …)`.
 */
export async function asMember(userId: number): Promise<number> {
  await ensureMember(userId);
  return userId;
}

/**
 * Organizzazione delle richieste dell'utente di sviluppo (AUTH_DISABLED: dev@localhost, creato se manca): la prima di cui è
 * membro, come sceglie requireAuth. Per i test che scrivono a mano App, skill o modelli da leggere con le route: una riga
 * senza organizzazione è invisibile.
 */
export async function devOrganizationId(): Promise<number> {
  const [user] = await db
    .insert(usersTable)
    .values({ email: DEV_EMAIL })
    .onConflictDoUpdate({ target: usersTable.email, set: { email: DEV_EMAIL } })
    .returning({ id: usersTable.id });
  return ensureMember(user!.id);
}
