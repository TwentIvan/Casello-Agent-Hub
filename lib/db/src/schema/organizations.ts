import { pgTable, pgEnum, serial, integer, text, timestamp, numeric, unique, uniqueIndex } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { usersTable } from "./users";

export const organizationRoleEnum = pgEnum("organization_role", ["admin", "member"]);
export const organizationInviteKindEnum = pgEnum("organization_invite_kind", ["member", "platform_admin"]);

// Organizzazioni: l'unità a cui appartengono App, skill, modelli di squadra, installazioni GitHub e account AI condivisi
export const organizationsTable = pgTable("organizations", {
  id: serial("id").primaryKey(),
  name: text("name").notNull(),
  slug: text("slug").notNull().unique(),
  // Tetto di spesa mensile in USD dell'organizzazione; null = nessuno
  monthlyBudgetUsd: numeric("monthly_budget_usd", { precision: 12, scale: 2 }),
  createdBy: integer("created_by").references(() => usersTable.id, { onDelete: "set null" }),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

export const organizationMembersTable = pgTable(
  "organization_members",
  {
    id: serial("id").primaryKey(),
    organizationId: integer("organization_id")
      .notNull()
      .references(() => organizationsTable.id, { onDelete: "cascade" }),
    userId: integer("user_id")
      .notNull()
      .references(() => usersTable.id, { onDelete: "cascade" }),
    role: organizationRoleEnum("role").notNull().default("member"),
    addedBy: integer("added_by").references(() => usersTable.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (table) => [unique("organization_members_org_user_unique").on(table.organizationId, table.userId)],
);

// Inviti per email: `member` entra in un'organizzazione, `platform_admin` (senza organizzazione) rende amministratore della piattaforma
export const organizationInvitesTable = pgTable(
  "organization_invites",
  {
    id: serial("id").primaryKey(),
    kind: organizationInviteKindEnum("kind").notNull(),
    organizationId: integer("organization_id").references(() => organizationsTable.id, { onDelete: "cascade" }),
    // Sempre in minuscolo
    email: text("email").notNull(),
    role: organizationRoleEnum("role").notNull().default("member"),
    invitedBy: integer("invited_by").references(() => usersTable.id, { onDelete: "set null" }),
    expiresAt: timestamp("expires_at").notNull(),
    acceptedAt: timestamp("accepted_at"),
    revokedAt: timestamp("revoked_at"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (table) => [
    // Al più un invito aperto per email e organizzazione (gli inviti di piattaforma hanno organizzazione null)
    uniqueIndex("organization_invites_open_unique")
      .on(sql`coalesce(${table.organizationId}, 0)`, table.email, table.kind)
      .where(sql`${table.acceptedAt} is null and ${table.revokedAt} is null`),
  ],
);

export type Organization = typeof organizationsTable.$inferSelect;
export type OrganizationRole = (typeof organizationRoleEnum.enumValues)[number];
export type OrganizationMember = typeof organizationMembersTable.$inferSelect;
export type OrganizationInvite = typeof organizationInvitesTable.$inferSelect;
