// Inviti per email (spec 2026-12-21-botcave-organizzazioni-design.md, §4.1 e §5): `member` fa entrare in un'organizzazione con
// un ruolo, `platform_admin` (senza organizzazione) rende amministratore della piattaforma. Email sempre in minuscolo, scadenza
// di 7 giorni (gli inviti della semina da ALLOWED_EMAILS non scadono), al più un invito aperto per email e organizzazione:
// reinvitare rinnova quello aperto. Si accettano al login, per le email verificate dell'utente.

import { and, desc, eq, gt, gte, inArray, isNull, notInArray, sql } from "drizzle-orm";
import {
  db,
  organizationInvitesTable,
  organizationMembersTable,
  usersTable,
  type OrganizationInvite,
} from "@workspace/db";
import { recordAudit } from "../audit/record";
import { normalize, type Tx } from "../users";
import { ORG_MESSAGES } from "./messages";
import { forgetCanEnter } from "./enter-cache";
import type { OrgRole } from "./types";

/** Durata di un invito. */
export const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** Scadenza degli inviti che non scadono (la colonna è obbligatoria): 31 dicembre 9999. */
export const NO_EXPIRY = new Date(Date.UTC(9999, 11, 31));

type Executor = typeof db | Tx;

/** Email non valida per un invito o per l'aggiunta di un membro (400 con `ORG_MESSAGES.invalidEmail`). */
export class InvalidEmailError extends Error {
  constructor() {
    super(ORG_MESSAGES.invalidEmail);
    this.name = "InvalidEmailError";
  }
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Email in minuscolo e senza spazi ai bordi, oppure null se non ha la forma di un indirizzo. */
export function normalizeInviteEmail(raw: string): string | null {
  const email = normalize(raw);
  return email.length <= 254 && EMAIL_RE.test(email) ? email : null;
}

/** Un invito aperto: né accettato né revocato (può essere scaduto). */
const open = () => and(isNull(organizationInvitesTable.acceptedAt), isNull(organizationInvitesTable.revokedAt));

/**
 * Crea l'invito `member` di un'organizzazione o rinnova quello aperto per la stessa email (ruolo, chi invita e scadenza nuovi).
 * Lancia `InvalidEmailError` per un'email non valida.
 */
export async function createInvite(
  input: { organizationId: number; email: string; role: OrgRole; invitedBy: number | null },
  ex: Executor = db,
): Promise<OrganizationInvite> {
  const email = normalizeInviteEmail(input.email);
  if (email === null) throw new InvalidEmailError();
  const expiresAt = new Date(Date.now() + INVITE_TTL_MS);
  // Due tentativi: se tra l'insert e l'update l'invito aperto viene accettato o revocato, al secondo giro l'insert riesce
  for (let attempt = 0; attempt < 2; attempt++) {
    const [created] = await ex
      .insert(organizationInvitesTable)
      .values({ kind: "member", organizationId: input.organizationId, email, role: input.role, invitedBy: input.invitedBy, expiresAt })
      .onConflictDoNothing()
      .returning();
    if (created) return created;
    const [renewed] = await ex
      .update(organizationInvitesTable)
      .set({ role: input.role, invitedBy: input.invitedBy, expiresAt })
      .where(
        and(
          eq(organizationInvitesTable.kind, "member"),
          eq(organizationInvitesTable.organizationId, input.organizationId),
          eq(organizationInvitesTable.email, email),
          open(),
        ),
      )
      .returning();
    if (renewed) return renewed;
  }
  throw new Error("invito non creato: riprova");
}

/**
 * Crea l'invito `platform_admin` per un'email o rinnova quello aperto; `expiresAt` null = senza scadenza (semina).
 * Un invito senza scadenza non diventa mai a scadenza rinnovandolo.
 */
export async function createPlatformInvite(
  input: { email: string; invitedBy: number | null; expiresAt: Date | null },
  ex: Executor = db,
): Promise<OrganizationInvite> {
  const email = normalizeInviteEmail(input.email);
  if (email === null) throw new InvalidEmailError();
  const expiresAt = input.expiresAt ?? NO_EXPIRY;
  for (let attempt = 0; attempt < 2; attempt++) {
    const [created] = await ex
      .insert(organizationInvitesTable)
      .values({ kind: "platform_admin", organizationId: null, email, role: "member", invitedBy: input.invitedBy, expiresAt })
      .onConflictDoNothing()
      .returning();
    if (created) return created;
    const [renewed] = await ex
      .update(organizationInvitesTable)
      .set({ expiresAt: sql`greatest(${organizationInvitesTable.expiresAt}, ${expiresAt})` })
      .where(
        and(
          eq(organizationInvitesTable.kind, "platform_admin"),
          isNull(organizationInvitesTable.organizationId),
          eq(organizationInvitesTable.email, email),
          open(),
        ),
      )
      .returning();
    if (renewed) return renewed;
  }
  throw new Error("invito non creato: riprova");
}

/** Inviti aperti di un'organizzazione (scaduti compresi), dal più recente. */
export async function listOpenInvites(organizationId: number): Promise<OrganizationInvite[]> {
  return db
    .select()
    .from(organizationInvitesTable)
    .where(and(eq(organizationInvitesTable.kind, "member"), eq(organizationInvitesTable.organizationId, organizationId), open()))
    .orderBy(desc(organizationInvitesTable.createdAt), desc(organizationInvitesTable.id));
}

/** Inviti `platform_admin` aperti e non scaduti, dal più recente. */
export async function listOpenPlatformInvites(): Promise<OrganizationInvite[]> {
  return db
    .select()
    .from(organizationInvitesTable)
    .where(and(eq(organizationInvitesTable.kind, "platform_admin"), open(), gt(organizationInvitesTable.expiresAt, new Date())))
    .orderBy(desc(organizationInvitesTable.createdAt), desc(organizationInvitesTable.id));
}

/** Revoca un invito `platform_admin` aperto: falso se non esiste o non è più aperto. Non toglie nessun amministratore. */
export async function revokePlatformInvite(inviteId: number): Promise<boolean> {
  const rows = await db
    .update(organizationInvitesTable)
    .set({ revokedAt: new Date() })
    .where(and(eq(organizationInvitesTable.id, inviteId), eq(organizationInvitesTable.kind, "platform_admin"), open()))
    .returning({ id: organizationInvitesTable.id });
  return rows.length > 0;
}

/**
 * Revoca gli inviti `platform_admin` aperti della semina (senza chi invita e senza scadenza) la cui email non è più tra
 * quelle date: togliere un'email da ALLOWED_EMAILS ritira il suo invito, ma non toglie un amministratore già entrato.
 * Restituisce quanti ne ha revocati.
 */
export async function revokeStaleSeedInvites(keepEmails: string[]): Promise<number> {
  const keep = [...new Set(keepEmails.map(normalize).filter(Boolean))];
  const rows = await db
    .update(organizationInvitesTable)
    .set({ revokedAt: new Date() })
    .where(
      and(
        eq(organizationInvitesTable.kind, "platform_admin"),
        isNull(organizationInvitesTable.invitedBy),
        gte(organizationInvitesTable.expiresAt, NO_EXPIRY),
        open(),
        keep.length > 0 ? notInArray(organizationInvitesTable.email, keep) : undefined,
      ),
    )
    .returning({ id: organizationInvitesTable.id });
  return rows.length;
}

/** Revoca un invito aperto dell'organizzazione: falso se non esiste, è di un'altra organizzazione o non è più aperto. */
export async function revokeInvite(organizationId: number, inviteId: number): Promise<boolean> {
  const rows = await db
    .update(organizationInvitesTable)
    .set({ revokedAt: new Date() })
    .where(
      and(
        eq(organizationInvitesTable.id, inviteId),
        eq(organizationInvitesTable.kind, "member"),
        eq(organizationInvitesTable.organizationId, organizationId),
        open(),
      ),
    )
    .returning({ id: organizationInvitesTable.id });
  return rows.length > 0;
}

export interface AcceptedInvite {
  id: number;
  kind: "member" | "platform_admin";
  organizationId: number | null;
  role: OrgRole;
}

/**
 * Accetta, dentro una transazione, gli inviti aperti e non scaduti per le email date (verificate): ognuno una volta sola
 * (UPDATE condizionato). `member` → membro col ruolo dell'invito (un admin resta admin, un membro invitato come admin lo
 * diventa); `platform_admin` → amministratore della piattaforma. Nessun evento: lo scrive chi chiama, dopo il commit.
 */
export async function acceptPendingInvitesTx(tx: Executor, userId: number, emails: string[]): Promise<AcceptedInvite[]> {
  const list = [...new Set(emails.map(normalize).filter(Boolean))];
  if (list.length === 0) return [];
  const now = new Date();
  const accepted = await tx
    .update(organizationInvitesTable)
    .set({ acceptedAt: now })
    .where(and(inArray(organizationInvitesTable.email, list), open(), gt(organizationInvitesTable.expiresAt, now)))
    .returning();
  for (const inv of accepted) {
    if (inv.kind === "platform_admin") {
      await tx.update(usersTable).set({ platformAdmin: true }).where(eq(usersTable.id, userId));
      continue;
    }
    if (inv.organizationId === null) continue;
    await tx
      .insert(organizationMembersTable)
      .values({ organizationId: inv.organizationId, userId, role: inv.role, addedBy: inv.invitedBy })
      .onConflictDoUpdate({
        target: [organizationMembersTable.organizationId, organizationMembersTable.userId],
        set: { role: sql`case when excluded.role = 'admin' then 'admin'::organization_role else ${organizationMembersTable.role} end` },
      });
  }
  return accepted.map((inv) => ({ id: inv.id, kind: inv.kind, organizationId: inv.organizationId, role: inv.role }));
}

/** Eventi `org.invite.accept` degli inviti accettati (dopo il commit). */
export function auditAcceptedInvites(userId: number, accepted: AcceptedInvite[], ip: string | null = null): Promise<void[]> {
  return Promise.all(
    accepted.map((inv) =>
      recordAudit({
        userId,
        action: "org.invite.accept",
        objectType: "organization_invite",
        objectId: inv.id,
        detail: { kind: inv.kind, role: inv.role },
        via: "session",
        ip,
        organizationId: inv.organizationId,
      }),
    ),
  );
}

/** Accetta gli inviti aperti per le email verificate dell'utente e li registra; restituisce quanti ne ha accettati. */
export async function acceptPendingInvites(userId: number, emails: string[], ip: string | null = null): Promise<number> {
  const accepted = await db.transaction((tx) => acceptPendingInvitesTx(tx, userId, emails));
  if (accepted.length > 0) forgetCanEnter(userId);
  await auditAcceptedInvites(userId, accepted, ip);
  return accepted.length;
}
