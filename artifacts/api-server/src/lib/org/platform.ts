// Amministratori della piattaforma e organizzazioni (spec 2026-12-21-botcave-organizzazioni-design.md, §3 e §5).
// L'amministratore della piattaforma crea organizzazioni e gestisce gli altri amministratori; non vede i dati delle
// organizzazioni di cui non è membro. ALLOWED_EMAILS semina gli amministratori all'avvio e non toglie mai nessuno.

import { and, asc, eq, sql } from "drizzle-orm";
import { db, organizationMembersTable, organizationsTable, usersTable, type OrganizationInvite } from "@workspace/db";
import { recordAudit } from "../audit/record";
import { isUniqueViolation } from "../pg-errors";
import { normalize } from "../users";
import {
  INVITE_TTL_MS,
  createInvite,
  createPlatformInvite,
  listOpenPlatformInvites,
  normalizeInviteEmail,
  revokeStaleSeedInvites,
} from "./invites";
import { findUserIdByEmail, forgetCanEnter, initialOrganizationId } from "./membership";
import { ORG_MESSAGES } from "./messages";

/** Slug già usato da un'altra organizzazione (409). */
export class SlugTakenError extends Error {
  constructor() {
    super(ORG_MESSAGES.slugTaken);
    this.name = "SlugTakenError";
  }
}

export async function isPlatformAdmin(userId: number): Promise<boolean> {
  const [row] = await db.select({ platformAdmin: usersTable.platformAdmin }).from(usersTable).where(eq(usersTable.id, userId)).limit(1);
  return row?.platformAdmin === true;
}

export interface PlatformOrganizationView {
  id: number;
  name: string;
  slug: string;
  memberCount: number;
  createdAt: Date;
}

const memberCount = sql<number>`(select count(*)::int from ${organizationMembersTable} where ${organizationMembersTable.organizationId} = ${organizationsTable.id})`;

/** Tutte le organizzazioni, per nome, con il numero di membri (nessun dato delle organizzazioni). */
export async function listOrganizations(): Promise<PlatformOrganizationView[]> {
  const rows = await db
    .select({ id: organizationsTable.id, name: organizationsTable.name, slug: organizationsTable.slug, memberCount, createdAt: organizationsTable.createdAt })
    .from(organizationsTable)
    .orderBy(asc(organizationsTable.name), asc(organizationsTable.id));
  return rows.map((r) => ({ ...r, memberCount: Number(r.memberCount) }));
}

/**
 * Crea un'organizzazione con l'invito admin (7 giorni) per il primo admin: anche chi ha già un account entra accettando
 * l'invito (al login o rileggendo le sue organizzazioni), così la risposta non dice se l'email ha un account. Lancia
 * `SlugTakenError` per uno slug già usato. Nome (già ripulito) e slug sono validati da chi chiama.
 */
export async function createOrganization(input: {
  name: string;
  slug: string;
  adminEmail: string;
  createdBy: number;
}): Promise<{ organization: PlatformOrganizationView; inviteId: number }> {
  const created = await db
    .transaction(async (tx) => {
      const [org] = await tx.insert(organizationsTable).values({ name: input.name, slug: input.slug, createdBy: input.createdBy }).returning();
      const invite = await createInvite({ organizationId: org!.id, email: input.adminEmail, role: "admin", invitedBy: input.createdBy }, tx);
      return { org: org!, inviteId: invite.id };
    })
    .catch((err: unknown) => {
      if (isUniqueViolation(err, "organizations_slug_unique")) throw new SlugTakenError();
      throw err;
    });
  return {
    organization: { id: created.org.id, name: created.org.name, slug: created.org.slug, memberCount: 0, createdAt: created.org.createdAt },
    inviteId: created.inviteId,
  };
}

export interface PlatformAdminsView {
  admins: { userId: number; email: string; name: string | null }[];
  invites: { id: number; email: string; expiresAt: Date | null }[];
}

/** Amministratori della piattaforma (per email) e inviti aperti non scaduti; `expiresAt` null = senza scadenza. */
export async function listPlatformAdmins(): Promise<PlatformAdminsView> {
  const admins = await db
    .select({ userId: usersTable.id, email: usersTable.email, name: usersTable.name })
    .from(usersTable)
    .where(eq(usersTable.platformAdmin, true))
    .orderBy(asc(usersTable.email));
  const invites = (await listOpenPlatformInvites()).map((inv: OrganizationInvite) => ({
    id: inv.id,
    email: inv.email,
    expiresAt: inv.expiresAt.getUTCFullYear() >= 9999 ? null : inv.expiresAt,
  }));
  return { admins, invites };
}

/**
 * Aggiunge un amministratore della piattaforma: un utente esistente lo diventa subito, altrimenti riceve un invito di 7 giorni.
 * Restituisce l'utente promosso (null se invitato) e se è cambiato qualcosa.
 */
export async function addPlatformAdmin(email: string, invitedBy: number): Promise<{ userId: number | null; changed: boolean }> {
  const userId = await findUserIdByEmail(email);
  if (userId === null) {
    await createPlatformInvite({ email, invitedBy, expiresAt: new Date(Date.now() + INVITE_TTL_MS) });
    return { userId: null, changed: true };
  }
  const rows = await db
    .update(usersTable)
    .set({ platformAdmin: true })
    .where(and(eq(usersTable.id, userId), eq(usersTable.platformAdmin, false)))
    .returning({ id: usersTable.id });
  return { userId, changed: rows.length > 0 };
}

/**
 * Toglie un amministratore della piattaforma; non toglie l'ultimo. Le righe degli amministratori si bloccano prima di
 * contarle: due rimozioni insieme non lasciano la piattaforma senza amministratori.
 */
export async function removePlatformAdmin(userId: number): Promise<"ok" | "not_found" | "last"> {
  const out = await db.transaction(async (tx) => {
    const admins = await tx
      .select({ id: usersTable.id })
      .from(usersTable)
      .where(eq(usersTable.platformAdmin, true))
      .orderBy(asc(usersTable.id))
      .for("update");
    if (!admins.some((a) => a.id === userId)) return "not_found" as const;
    if (admins.length <= 1) return "last" as const;
    await tx.update(usersTable).set({ platformAdmin: false }).where(eq(usersTable.id, userId));
    return "ok" as const;
  });
  // Senza organizzazioni l'utente perde sessioni e token subito, non dopo la cache
  if (out === "ok") forgetCanEnter(userId);
  return out;
}

/**
 * Semina all'avvio da ALLOWED_EMAILS: ogni email diventa amministratore della piattaforma (se l'utente esiste, che diventa
 * anche admin dell'organizzazione iniziale se ne è membro) o riceve un invito `platform_admin` senza scadenza; gli inviti
 * della semina per email non più nella lista si revocano. Non toglie mai nessun amministratore. Eventi nel registro solo per
 * i cambi veri (la revoca degli inviti non ha un utente da registrare: va nel log).
 */
export async function seedPlatformAdmins(emails: string[]): Promise<{ revokedInvites: number }> {
  const list = [...new Set(emails.map(normalize).filter((e) => normalizeInviteEmail(e) !== null))];
  const revokedInvites = await revokeStaleSeedInvites(list);
  if (list.length === 0) return { revokedInvites };
  const initial = await initialOrganizationId();
  for (const email of list) {
    const userId = await findUserIdByEmail(email);
    if (userId === null) {
      await createPlatformInvite({ email, invitedBy: null, expiresAt: null });
      continue;
    }
    const promoted = await db
      .update(usersTable)
      .set({ platformAdmin: true })
      .where(and(eq(usersTable.id, userId), eq(usersTable.platformAdmin, false)))
      .returning({ id: usersTable.id });
    if (promoted.length > 0) {
      await recordAudit({ userId, action: "platform.admin.add", objectType: "user", objectId: userId, detail: { source: "allowed_emails" }, via: "system" });
    }
    if (initial !== null) {
      const raised = await db
        .update(organizationMembersTable)
        .set({ role: "admin" })
        .where(
          and(
            eq(organizationMembersTable.organizationId, initial),
            eq(organizationMembersTable.userId, userId),
            eq(organizationMembersTable.role, "member"),
          ),
        )
        .returning({ id: organizationMembersTable.id });
      if (raised.length > 0) {
        forgetCanEnter(userId);
        await recordAudit({
          userId,
          action: "org.member.update",
          objectType: "user",
          objectId: userId,
          detail: { role: "admin", source: "allowed_emails" },
          via: "system",
          organizationId: initial,
        });
      }
    }
  }
  return { revokedInvites };
}

/** Email della variabile ALLOWED_EMAILS (per la semina all'avvio). */
export function allowedEmailsFromEnv(): string[] {
  return (process.env.ALLOWED_EMAILS ?? "").split(",").map(normalize).filter(Boolean);
}
