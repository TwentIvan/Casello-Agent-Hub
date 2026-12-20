import { pgTable, serial, integer, text, timestamp, boolean, pgEnum, index, unique } from "drizzle-orm/pg-core";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { teamInstancesTable } from "./team-instances";
import { teamWorksTable } from "./team-works";

export const codePrStateEnum = pgEnum("code_pr_state", ["open", "merged", "closed"]);
export const codeCiStateEnum = pgEnum("code_ci_state", ["pending", "success", "failure", "none"]);

// Codice scritto da un compito del PLAN: branch, PR e stato della CI (una riga per compito)
export const teamCodeTasksTable = pgTable(
  "team_code_tasks",
  {
    id: serial("id").primaryKey(),
    instanceId: integer("instance_id")
      .notNull()
      .references(() => teamInstancesTable.id, { onDelete: "cascade" }),
    planTaskId: text("plan_task_id").notNull(),
    repo: text("repo").notNull(),
    branch: text("branch").notNull(),
    baseBranch: text("base_branch").notNull(),
    headSha: text("head_sha"),
    prNumber: integer("pr_number"),
    prUrl: text("pr_url"),
    // Null finché non c'è una PR
    prState: codePrStateEnum("pr_state"),
    ciState: codeCiStateEnum("ci_state"),
    ciSummary: text("ci_summary"),
    ciCheckedAt: timestamp("ci_checked_at"),
    ciNotifiedSha: text("ci_notified_sha"),
    ciPendingNotified: boolean("ci_pending_notified").notNull().default(false),
    // CI rosse notificate di fila (azzerate da un esito verde o senza CI): freno ai giri «CI rossa → riassegna»
    ciFailures: integer("ci_failures").notNull().default(0),
    // Rilancio automatico della CI fallita per la rete o il runner: una volta per testa; `ci_retried_at` null = rilancio non accettato
    ciRetriedSha: text("ci_retried_sha"),
    ciRetriedAt: timestamp("ci_retried_at"),
    // Sorveglianza che non riesce (errore persistente di GitHub): da quando, e se l'avviso nel bollettino è già stato dato
    watchFailedSince: timestamp("watch_failed_since"),
    watchErrorNotified: boolean("watch_error_notified").notNull().default(false),
    lastCommitAt: timestamp("last_commit_at"),
    // Merge fatto (o prenotato) da Botcave con `unisci_pr`: limite orario per squadra e niente merge doppi
    botcaveMergedAt: timestamp("botcave_merged_at"),
    // Lavoro su branch unico a cui appartiene la PR (null = compito precedente alla 3b, PR verso il base dell'App)
    workId: integer("work_id").references((): AnyPgColumn => teamWorksTable.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (table) => [
    unique("team_code_tasks_instance_plan_task_unique").on(table.instanceId, table.planTaskId),
    index("team_code_tasks_watch_idx").on(table.prState, table.ciCheckedAt),
  ],
);

export type TeamCodeTaskRow = typeof teamCodeTasksTable.$inferSelect;
