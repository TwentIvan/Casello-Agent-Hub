import { pgTable, serial, integer, text, timestamp, pgEnum, jsonb, uniqueIndex, index, numeric, boolean } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { appsTable } from "./apps";
import { aiModelsTable } from "./ai-models";
import { organizationsTable } from "./organizations";

export const analysisStatusEnum = pgEnum("analysis_status", [
  "queued",
  "running",
  "completed",
  "failed",
  "interrupted",
]);

// Chi esegue l'analisi: il cloud di Casello o un agente locale (via MCP)
// Analisi completa o ridotta del ciclo di evoluzione automatica
export const analysisModeEnum = pgEnum("analysis_mode", ["full", "evolution"]);

export const analysisExecutorEnum = pgEnum("analysis_executor", ["cloud", "local"]);

// `mcp` manca nelle analisi precedenti alla sorgente MCP (si legge come false)
export type AnalysisSources = { code: "github" | "zip" | "none"; openapi: boolean; mcp?: boolean; description: boolean };
export type AnalysisLogEntry = { at: string; phase: string; message: string };

// Analisi dell'architetto su una app: le sorgenti restano in memoria, qui solo mappa, log ed esiti
export const analysesTable = pgTable(
  "analyses",
  {
    id: serial("id").primaryKey(),
    appId: integer("app_id")
      .notNull()
      .references(() => appsTable.id, { onDelete: "cascade" }),
    model: text("model").notNull(),
    // Eliminando il modello l'analisi conclusa perde solo il collegamento: `model` e `cost_usd` restano
    aiModelId: integer("ai_model_id").references(() => aiModelsTable.id, { onDelete: "set null" }),
    status: analysisStatusEnum("status").notNull().default("queued"),
    sources: jsonb("sources").$type<AnalysisSources>().notNull(),
    maxTokens: integer("max_tokens").notNull(),
    // Token pesati per il budget (quelli in cache contano al 10%)
    tokensUsed: integer("tokens_used").notNull().default(0),
    // Token di prompt letti dalla cache del provider, per intero
    cachedTokens: integer("cached_tokens").notNull().default(0),
    // Costo in USD, null se un prezzo del modello manca
    costUsd: numeric("cost_usd", { precision: 12, scale: 6 }),
    // Verifica delle best practice: acceso all'avvio; le note restano null finché il passo non è eseguito
    bestPractice: boolean("best_practice").notNull().default(false),
    bestPracticeNotes: text("best_practice_notes"),
    // Fase corrente
    phase: text("phase"),
    // Al massimo 500 voci
    log: jsonb("log").$type<AnalysisLogEntry[]>().notNull().default([]),
    architectureMap: jsonb("architecture_map"),
    error: text("error"),
    executor: analysisExecutorEnum("executor").notNull().default("cloud"),
    // Lease dell'agente locale: a riposo solo l'hash del token, valorizzati solo dalle analisi locali
    leaseTokenHash: text("lease_token_hash"),
    leaseUntil: timestamp("lease_until"),
    leaseLabel: text("lease_label"),
    // Commit del clone locale su cui l'agente ha lavorato
    sourceCommit: text("source_commit"),
    // SHA del branch base che ha avviato la rianalisi automatica (null = avviata a mano)
    triggerCommit: text("trigger_commit"),
    mode: analysisModeEnum("mode").notNull().default("full"),
    // Giro del ciclo di evoluzione che l'ha avviata (collegamento senza FK nello schema per evitare l'import circolare: la FK sta nel DB)
    evolutionRoundId: integer("evolution_round_id"),
    // Copia dell'organizzazione dell'App, scritta alla creazione
    organizationId: integer("organization_id").references(() => organizationsTable.id, { onDelete: "restrict" }),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    finishedAt: timestamp("finished_at"),
  },
  (table) => [
    // Un'analisi alla volta per app
    uniqueIndex("analyses_one_active_per_app")
      .on(table.appId)
      .where(sql`${table.status} in ('queued', 'running')`),
    index("analyses_organization_idx").on(table.organizationId),
  ],
);

export type Analysis = typeof analysesTable.$inferSelect;
