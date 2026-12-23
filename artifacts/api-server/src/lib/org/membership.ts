// Appartenenza alle organizzazioni e ingresso (spec 2026-12-21-botcave-organizzazioni-design.md, §5).
// Entra chi è membro di almeno un'organizzazione o amministratore della piattaforma; al login si accettano prima gli inviti
// aperti per le email verificate. ALLOWED_EMAILS resta la chiave d'emergenza: chi entra solo con quella (né membro né
// amministratore) diventa amministratore della piattaforma a quel login.

import { and, asc, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import {
  db,
  organizationInvitesTable,
  organizationMembersTable,
  organizationsTable,
  userIdentitiesTable,
  usersTable,
  type User,
} from "@workspace/db";
import { recordAudit } from "../audit/record";
import { candidateEmails, isAllowed, normalize, resolveLoginTx, type LoginIdentity, type Tx } from "../users";
import { acceptPendingInvitesTx, auditAcceptedInvites } from "./invites";
import { ORG_MESSAGES } from "./messages";
import { cachedCanEnter, cachedMembership, forgetCanEnter, forgetMembership, storeCanEnter, storeMembership } from "./enter-cache";
import type { OrgRole } from "./types";

export { CAN_ENTER_CACHE_MS, forgetCanEnter, forgetMembership, resetCanEnterCache } from "./enter-cache";

type Executor = typeof db | Tx;

/** Login rifiutato: né membro, né amministratore della piattaforma, né un invito valido, né la chiave d'emergenza. */
export class LoginDeniedError extends Error {
  constructor() {
    super(ORG_MESSAGES.notEnabled);
    this.name = "LoginDeniedError";
  }
}

export interface Membership {
  organizationId: number;
  role: OrgRole;
  name: string;
  slug: string;
}

/** Organizzazioni dell'utente con il ruolo, in ordine di creazione. */
export async function listMemberships(userId: number, ex: Executor = db): Promise<Membership[]> {
  return ex
    .select({
      organizationId: organizationMembersTable.organizationId,
      role: organizationMembersTable.role,
      name: organizationsTable.name,
      slug: organizationsTable.slug,
    })
    .from(organizationMembersTable)
    .innerJoin(organizationsTable, eq(organizationsTable.id, organizationMembersTable.organizationId))
    .where(eq(organizationMembersTable.userId, userId))
    .orderBy(asc(organizationsTable.id));
}

/** Ruolo dell'utente nell'organizzazione, o null se non ne è membro. */
export async function membership(userId: number, organizationId: number, ex: Executor = db): Promise<OrgRole | null> {
  const [row] = await ex
    .select({ role: organizationMembersTable.role })
    .from(organizationMembersTable)
    .where(and(eq(organizationMembersTable.userId, userId), eq(organizationMembersTable.organizationId, organizationId)))
    .limit(1);
  return row?.role ?? null;
}

/**
 * `membership` con l'esito in memoria per CAN_ENTER_CACHE_MS, chiave (utente, organizzazione): un utente tolto da
 * un'organizzazione perde sessioni, token e collegamenti di quell'organizzazione al più dopo 60 s (subito se lo toglie questo
 * processo: `forgetMembership`).
 */
export async function membershipCached(userId: number, organizationId: number): Promise<OrgRole | null> {
  const now = Date.now();
  const hit = cachedMembership(userId, organizationId, now);
  if (hit !== undefined) return hit;
  const role = await membership(userId, organizationId);
  storeMembership(userId, organizationId, role, now);
  return role;
}

/** Email note dell'utente (la sua e quelle delle identità collegate), in minuscolo; null se l'utente non esiste. */
export async function userEmails(userId: number, ex: Executor = db): Promise<string[] | null> {
  const [user] = await ex.select({ email: usersTable.email }).from(usersTable).where(eq(usersTable.id, userId)).limit(1);
  if (!user) return null;
  const identities = await ex
    .select({ email: userIdentitiesTable.email })
    .from(userIdentitiesTable)
    .where(eq(userIdentitiesTable.userId, userId));
  const all = [user.email, ...identities.map((i) => i.email)].filter((e): e is string => typeof e === "string" && e !== "");
  return [...new Set(all.map(normalize))];
}

/** Id dell'utente con questa email (la sua o di un'identità collegata), o null. */
export async function findUserIdByEmail(email: string, ex: Executor = db): Promise<number | null> {
  const e = normalize(email);
  const [byUser] = await ex.select({ id: usersTable.id }).from(usersTable).where(eq(usersTable.email, e)).limit(1);
  if (byUser) return byUser.id;
  const [byIdentity] = await ex
    .select({ id: userIdentitiesTable.userId })
    .from(userIdentitiesTable)
    .where(eq(userIdentitiesTable.email, e))
    .orderBy(asc(userIdentitiesTable.id))
    .limit(1);
  return byIdentity?.id ?? null;
}

async function hasAnyMembership(userId: number, ex: Executor): Promise<boolean> {
  const [row] = await ex
    .select({ id: organizationMembersTable.id })
    .from(organizationMembersTable)
    .where(eq(organizationMembersTable.userId, userId))
    .limit(1);
  return row !== undefined;
}

/**
 * Può entrare (login e sessioni aperte): membro di almeno un'organizzazione, amministratore della piattaforma, oppure una sua
 * email è in ALLOWED_EMAILS (chiave d'emergenza). Un utente inesistente no.
 */
export async function canEnter(userId: number, ex: Executor = db): Promise<boolean> {
  const [user] = await ex.select({ platformAdmin: usersTable.platformAdmin }).from(usersTable).where(eq(usersTable.id, userId)).limit(1);
  if (!user) return false;
  if (user.platformAdmin) return true;
  if (await hasAnyMembership(userId, ex)) return true;
  return isAllowed((await userEmails(userId, ex)) ?? []);
}

/**
 * `canEnter` con l'esito in memoria per CAN_ENTER_CACHE_MS: un utente tolto da tutte le organizzazioni perde sessioni e token
 * al più dopo 60 s (subito se lo toglie questo processo: `forgetCanEnter`).
 */
export async function canEnterCached(userId: number): Promise<boolean> {
  const now = Date.now();
  const hit = cachedCanEnter(userId, now);
  if (hit !== undefined) return hit;
  const allowed = await canEnter(userId);
  storeCanEnter(userId, allowed, now);
  return allowed;
}

/** Organizzazione iniziale: la prima creata (la migrazione crea «Fantamister»). Null se non ce n'è nessuna. */
export async function initialOrganizationId(ex: Executor = db): Promise<number | null> {
  const [row] = await ex.select({ id: sql<number | null>`min(${organizationsTable.id})` }).from(organizationsTable);
  return row?.id == null ? null : Number(row.id);
}

/**
 * Organizzazione da rendere attiva: l'ultima usata (`users.last_organization_id`) se l'utente ne è ancora membro, altrimenti la
 * prima delle sue; null se non ne ha.
 */
export async function chooseCurrentOrganization(userId: number, ex: Executor = db): Promise<number | null> {
  const [user] = await ex.select({ last: usersTable.lastOrganizationId }).from(usersTable).where(eq(usersTable.id, userId)).limit(1);
  if (user?.last != null && (await membership(userId, user.last, ex)) !== null) return user.last;
  const [first] = await listMemberships(userId, ex);
  return first?.organizationId ?? null;
}

/**
 * Ingresso di un login (Google o GitHub), in una transazione: utente dell'identità (trovato o creato), inviti aperti per le
 * email verificate accettati, chiave d'emergenza; se alla fine l'utente non può entrare la transazione si annulla
 * (nessun utente né identità restano) e si lancia `LoginDeniedError`. L'organizzazione su cui lavorare si sceglie PRIMA di
 * accettare gli inviti (l'ultima usata ancora valida, o la prima delle sue) e si salva in `users.last_organization_id`: un
 * invito accettato ora diventa l'organizzazione attiva solo se l'utente non ne aveva nessuna. Gli eventi si scrivono dopo
 * il commit.
 */
export async function admitLogin(identity: LoginIdentity, ip: string | null = null): Promise<User> {
  const emails = candidateEmails(identity);
  const { user, accepted, promoted } = await db.transaction(async (tx) => {
    const user = await resolveLoginTx(tx, identity);
    const before = await chooseCurrentOrganization(user.id, tx);
    const accepted = await acceptPendingInvitesTx(tx, user.id, emails);
    const chosen = before ?? (await chooseCurrentOrganization(user.id, tx));
    if (chosen !== null && chosen !== user.lastOrganizationId) {
      await tx.update(usersTable).set({ lastOrganizationId: chosen }).where(eq(usersTable.id, user.id));
    }
    let promoted = false;
    const [fresh] = await tx.select({ platformAdmin: usersTable.platformAdmin }).from(usersTable).where(eq(usersTable.id, user.id));
    // Chiave d'emergenza: entra solo per ALLOWED_EMAILS (né membro né amministratore) → amministratore della piattaforma
    if (!fresh?.platformAdmin && !(await hasAnyMembership(user.id, tx)) && isAllowed(emails)) {
      await tx.update(usersTable).set({ platformAdmin: true }).where(eq(usersTable.id, user.id));
      promoted = true;
    }
    if (!(await canEnter(user.id, tx))) throw new LoginDeniedError();
    return { user, accepted, promoted };
  });
  forgetCanEnter(user.id);
  await auditAcceptedInvites(user.id, accepted, ip);
  if (promoted) {
    await recordAudit({
      userId: user.id,
      action: "platform.admin.add",
      objectType: "user",
      objectId: user.id,
      detail: { source: "allowed_emails" },
      via: "session",
      ip,
    });
  }
  return user;
}

/**
 * Solo sviluppo (AUTH_DISABLED): l'utente è admin dell'organizzazione iniziale, creata («Sviluppo») se non ne esiste nessuna.
 * Restituisce l'id dell'organizzazione.
 */
export async function ensureDevMembership(userId: number): Promise<number> {
  let orgId = await initialOrganizationId();
  if (orgId === null) {
    await db.insert(organizationsTable).values({ name: "Sviluppo", slug: "sviluppo" }).onConflictDoNothing();
    orgId = await initialOrganizationId();
    if (orgId === null) throw new Error("organizzazione di sviluppo non creata");
  }
  await db
    .insert(organizationMembersTable)
    .values({ organizationId: orgId, userId, role: "admin" })
    .onConflictDoUpdate({
      target: [organizationMembersTable.organizationId, organizationMembersTable.userId],
      set: { role: "admin" },
      setWhere: ne(organizationMembersTable.role, "admin"),
    });
  return orgId;
}

export interface MemberView {
  userId: number;
  email: string;
  name: string | null;
  picture: string | null;
  role: OrgRole;
  createdAt: Date;
}

const memberColumns = {
  userId: organizationMembersTable.userId,
  email: usersTable.email,
  name: usersTable.name,
  picture: usersTable.picture,
  role: organizationMembersTable.role,
  createdAt: organizationMembersTable.createdAt,
};

/** Membri dell'organizzazione, dal più vecchio. */
export async function listMembers(organizationId: number): Promise<MemberView[]> {
  return db
    .select(memberColumns)
    .from(organizationMembersTable)
    .innerJoin(usersTable, eq(usersTable.id, organizationMembersTable.userId))
    .where(eq(organizationMembersTable.organizationId, organizationId))
    .orderBy(asc(organizationMembersTable.createdAt), asc(organizationMembersTable.id));
}

async function memberView(organizationId: number, userId: number, ex: Executor = db): Promise<MemberView | null> {
  const [row] = await ex
    .select(memberColumns)
    .from(organizationMembersTable)
    .innerJoin(usersTable, eq(usersTable.id, organizationMembersTable.userId))
    .where(and(eq(organizationMembersTable.organizationId, organizationId), eq(organizationMembersTable.userId, userId)))
    .limit(1);
  return row ?? null;
}

/** Conta gli admin con l'organizzazione bloccata: ogni cambio di membri della stessa organizzazione aspetta il precedente. */
async function lockAndCountAdmins(tx: Tx, organizationId: number): Promise<number> {
  await tx.select({ id: organizationsTable.id }).from(organizationsTable).where(eq(organizationsTable.id, organizationId)).for("update");
  const [row] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(organizationMembersTable)
    .where(and(eq(organizationMembersTable.organizationId, organizationId), eq(organizationMembersTable.role, "admin")));
  return Number(row?.n ?? 0);
}

/**
 * Revoca gli inviti aperti dell'organizzazione per le email dell'utente: un membro tolto non rientra accettando un vecchio
 * invito al login successivo, un admin retrocesso non torna admin.
 */
async function revokeOpenInvitesFor(tx: Tx, organizationId: number, userId: number): Promise<void> {
  const emails = await userEmails(userId, tx);
  if (!emails || emails.length === 0) return;
  await tx
    .update(organizationInvitesTable)
    .set({ revokedAt: new Date() })
    .where(
      and(
        eq(organizationInvitesTable.kind, "member"),
        eq(organizationInvitesTable.organizationId, organizationId),
        inArray(organizationInvitesTable.email, emails),
        isNull(organizationInvitesTable.acceptedAt),
        isNull(organizationInvitesTable.revokedAt),
      ),
    );
}

export type MemberChange = { status: "ok"; member: MemberView } | { status: "not_found" } | { status: "last_admin" };

/**
 * Cambia il ruolo di un membro; non toglie il ruolo all'ultimo admin. Retrocesso a membro, i suoi inviti aperti
 * dell'organizzazione si revocano.
 */
export async function updateMemberRole(organizationId: number, userId: number, role: OrgRole): Promise<MemberChange> {
  const out = await db.transaction(async (tx) => {
    const admins = await lockAndCountAdmins(tx, organizationId);
    const current = await membership(userId, organizationId, tx);
    if (current === null) return { status: "not_found" as const };
    if (current === "admin" && role !== "admin" && admins <= 1) return { status: "last_admin" as const };
    await tx
      .update(organizationMembersTable)
      .set({ role })
      .where(and(eq(organizationMembersTable.organizationId, organizationId), eq(organizationMembersTable.userId, userId)));
    if (role === "member") await revokeOpenInvitesFor(tx, organizationId, userId);
    const member = await memberView(organizationId, userId, tx);
    return { status: "ok" as const, member: member! };
  });
  // Il nuovo ruolo vale subito per sessioni e token in questo processo
  if (out.status === "ok") forgetMembership(userId, organizationId);
  return out;
}

/** Toglie un membro (e revoca i suoi inviti aperti dell'organizzazione); non toglie l'ultimo admin. */
export async function removeMember(organizationId: number, userId: number): Promise<"ok" | "not_found" | "last_admin"> {
  const out = await db.transaction(async (tx) => {
    const admins = await lockAndCountAdmins(tx, organizationId);
    const current = await membership(userId, organizationId, tx);
    if (current === null) return "not_found";
    if (current === "admin" && admins <= 1) return "last_admin";
    await tx
      .delete(organizationMembersTable)
      .where(and(eq(organizationMembersTable.organizationId, organizationId), eq(organizationMembersTable.userId, userId)));
    await revokeOpenInvitesFor(tx, organizationId, userId);
    return "ok" as const;
  });
  // Sessioni, token e collegamenti di quell'organizzazione smettono di valere subito, non dopo la cache
  if (out === "ok") forgetCanEnter(userId);
  return out;
}

/** Rende l'organizzazione l'ultima usata dall'utente (solo se ne è membro). */
export async function rememberOrganization(userId: number, organizationId: number): Promise<void> {
  await db.update(usersTable).set({ lastOrganizationId: organizationId }).where(eq(usersTable.id, userId));
}
