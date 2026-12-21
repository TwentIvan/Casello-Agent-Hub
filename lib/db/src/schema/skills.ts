import { pgTable, serial, integer, text, timestamp, pgEnum, boolean, jsonb, unique, uniqueIndex } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { organizationsTable } from "./organizations";

export const skillKindEnum = pgEnum("skill_kind", ["casello", "node"]);

// Catalogo delle skill con codice: `casello` = istruzioni in Casello, `node` = nome della skill sul nodo
export const skillsTable = pgTable(
  "skills",
  {
    id: serial("id").primaryKey(),
    // Unico per organizzazione (indice skills_org_code_unique)
    code: text("code").notNull(),
    name: text("name").notNull(),
    description: text("description").notNull().default(""),
    kind: skillKindEnum("kind").notNull(),
    currentVersion: integer("current_version").notNull().default(1),
    deprecated: boolean("deprecated").notNull().default(false),
    // Organizzazione proprietaria (null solo prima dello script -post della migrazione)
    organizationId: integer("organization_id").references(() => organizationsTable.id, { onDelete: "restrict" }),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (table) => [uniqueIndex("skills_org_code_unique").on(sql`coalesce(${table.organizationId}, 0)`, table.code)],
);

// Versioni immutabili di una skill
export const skillVersionsTable = pgTable(
  "skill_versions",
  {
    id: serial("id").primaryKey(),
    skillId: integer("skill_id")
      .notNull()
      .references(() => skillsTable.id, { onDelete: "cascade" }),
    version: integer("version").notNull(),
    content: text("content").notNull(),
    toolHints: jsonb("tool_hints").$type<string[]>().notNull().default([]),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (table) => [unique("skill_versions_skill_version_unique").on(table.skillId, table.version)],
);

export type SkillRow = typeof skillsTable.$inferSelect;
export type SkillVersionRow = typeof skillVersionsTable.$inferSelect;
