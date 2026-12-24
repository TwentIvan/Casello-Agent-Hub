CREATE TYPE "public"."app_status" AS ENUM('active', 'inactive');
CREATE TYPE "public"."agent_status" AS ENUM('active', 'inactive', 'draft');
CREATE TYPE "public"."run_status" AS ENUM('pending', 'running', 'succeeded', 'failed', 'awaiting_client', 'cancelled');
CREATE TYPE "public"."tool_kind" AS ENUM('http', 'ui', 'composite');
CREATE TYPE "public"."tool_identity" AS ENUM('user', 'service');
CREATE TYPE "public"."tool_status" AS ENUM('draft', 'active', 'disabled');
CREATE TYPE "public"."agent_role" AS ENUM('general', 'area');
CREATE TYPE "public"."source_type" AS ENUM('github', 'zip', 'none');
CREATE TYPE "public"."analysis_status" AS ENUM('queued', 'running', 'completed', 'failed', 'interrupted');
CREATE TYPE "public"."analysis_chapter" AS ENUM('tool', 'agent', 'skill', 'endpoint', 'completion', 'evolution');
CREATE TYPE "public"."item_diff" AS ENUM('new', 'changed', 'removed', 'unchanged');
CREATE TYPE "public"."item_status" AS ENUM('pending', 'approved', 'discarded', 'postponed');
CREATE TYPE "public"."identity_provider" AS ENUM('google', 'github');
CREATE TABLE "apps" (
	"id" serial PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"slug" text NOT NULL,
	"description" text,
	"base_url" text NOT NULL,
	"internal_base_url" text,
	"user_auth" jsonb,
	"service_auth" jsonb,
	"service_secret_enc" text,
	"source_type" "source_type" DEFAULT 'none' NOT NULL,
	"source_repo" text,
	"source_branch" text,
	"source_token_enc" text,
	"source_installation_id" bigint,
	"openapi_url" text,
	"functional_description" text,
	"status" "app_status" DEFAULT 'active' NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "apps_slug_unique" UNIQUE("slug")
);

CREATE TABLE "agents" (
	"id" serial PRIMARY KEY NOT NULL,
	"app_id" integer NOT NULL,
	"name" text NOT NULL,
	"system_prompt" text,
	"model" text DEFAULT 'openrouter/auto' NOT NULL,
	"status" "agent_status" DEFAULT 'draft' NOT NULL,
	"role" "agent_role" DEFAULT 'area' NOT NULL,
	"area" text,
	"default_identity" "tool_identity" DEFAULT 'user' NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);

CREATE TABLE "app_tools" (
	"id" serial PRIMARY KEY NOT NULL,
	"app_id" integer NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"kind" "tool_kind" NOT NULL,
	"identity" "tool_identity" DEFAULT 'user' NOT NULL,
	"status" "tool_status" DEFAULT 'draft' NOT NULL,
	"params_schema" jsonb DEFAULT '{"type":"object","properties":{}}'::jsonb NOT NULL,
	"definition" jsonb NOT NULL,
	"evidence" jsonb,
	"needs_verification" boolean DEFAULT false NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "app_tools_app_id_name_unique" UNIQUE("app_id","name")
);

CREATE TABLE "agent_tools" (
	"agent_id" integer NOT NULL,
	"tool_id" integer NOT NULL,
	CONSTRAINT "agent_tools_agent_id_tool_id_pk" PRIMARY KEY("agent_id","tool_id")
);

CREATE TABLE "runs" (
	"id" serial PRIMARY KEY NOT NULL,
	"agent_id" integer NOT NULL,
	"status" "run_status" DEFAULT 'pending' NOT NULL,
	"input" text,
	"output" text,
	"error_message" text,
	"duration_ms" integer,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"finished_at" timestamp,
	"prompt_tokens" integer,
	"completion_tokens" integer
);

CREATE TABLE "run_steps" (
	"id" serial PRIMARY KEY NOT NULL,
	"run_id" integer NOT NULL,
	"position" integer NOT NULL,
	"type" text NOT NULL,
	"tool_name" text,
	"args" jsonb,
	"ok" boolean,
	"http_status" integer,
	"duration_ms" integer,
	"error" text,
	"created_at" timestamp DEFAULT now() NOT NULL
);

ALTER TABLE "agents" ADD CONSTRAINT "agents_app_id_apps_id_fk" FOREIGN KEY ("app_id") REFERENCES "public"."apps"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "app_tools" ADD CONSTRAINT "app_tools_app_id_apps_id_fk" FOREIGN KEY ("app_id") REFERENCES "public"."apps"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "agent_tools" ADD CONSTRAINT "agent_tools_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "agent_tools" ADD CONSTRAINT "agent_tools_tool_id_app_tools_id_fk" FOREIGN KEY ("tool_id") REFERENCES "public"."app_tools"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "runs" ADD CONSTRAINT "runs_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;
ALTER TABLE "run_steps" ADD CONSTRAINT "run_steps_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE cascade ON UPDATE no action;

CREATE UNIQUE INDEX "agents_one_general_per_app" ON "agents" USING btree ("app_id") WHERE "agents"."role" = 'general';
CREATE INDEX "run_steps_run_id_position_idx" ON "run_steps" USING btree ("run_id","position");

CREATE TABLE "analyses" (
	"id" serial PRIMARY KEY NOT NULL,
	"app_id" integer NOT NULL,
	"model" text NOT NULL,
	"status" "analysis_status" DEFAULT 'queued' NOT NULL,
	"sources" jsonb NOT NULL,
	"max_tokens" integer NOT NULL,
	"tokens_used" integer DEFAULT 0 NOT NULL,
	"phase" text,
	"log" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"architecture_map" jsonb,
	"error" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"finished_at" timestamp,
	CONSTRAINT "analyses_app_id_apps_id_fk" FOREIGN KEY ("app_id") REFERENCES "public"."apps"("id") ON DELETE cascade ON UPDATE no action
);

CREATE TABLE "analysis_items" (
	"id" serial PRIMARY KEY NOT NULL,
	"analysis_id" integer NOT NULL,
	"chapter" "analysis_chapter" NOT NULL,
	"ref" text NOT NULL,
	"position" integer NOT NULL,
	"payload" jsonb NOT NULL,
	"diff" "item_diff" NOT NULL,
	"evidence" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"status" "item_status" DEFAULT 'pending' NOT NULL,
	"review_note" text,
	"applied_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "analysis_items_analysis_id_ref_unique" UNIQUE("analysis_id","ref"),
	CONSTRAINT "analysis_items_analysis_id_analyses_id_fk" FOREIGN KEY ("analysis_id") REFERENCES "public"."analyses"("id") ON DELETE cascade ON UPDATE no action
);

CREATE TABLE "agent_skills" (
	"id" serial PRIMARY KEY NOT NULL,
	"agent_id" integer NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"instructions" text NOT NULL,
	"tool_names" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"params_schema" jsonb,
	"status" text DEFAULT 'active' NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "agent_skills_agent_id_name_unique" UNIQUE("agent_id","name"),
	CONSTRAINT "agent_skills_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action
);

CREATE UNIQUE INDEX "analyses_one_active_per_app" ON "analyses" USING btree ("app_id") WHERE "analyses"."status" in ('queued', 'running');

CREATE TABLE "sessions" (
	"sid" varchar PRIMARY KEY NOT NULL,
	"sess" json NOT NULL,
	"expire" timestamp (6) NOT NULL
);

CREATE INDEX "IDX_session_expire" ON "sessions" USING btree ("expire");

CREATE TABLE "users" (
	"id" serial PRIMARY KEY NOT NULL,
	"email" text NOT NULL,
	"name" text,
	"picture" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"last_login_at" timestamp,
	CONSTRAINT "users_email_unique" UNIQUE("email")
);

CREATE TABLE "user_identities" (
	"id" serial PRIMARY KEY NOT NULL,
	"user_id" integer NOT NULL,
	"provider" "identity_provider" NOT NULL,
	"provider_user_id" text NOT NULL,
	"email" text,
	"username" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "user_identities_provider_user_unique" UNIQUE("provider","provider_user_id"),
	CONSTRAINT "user_identities_user_provider_unique" UNIQUE("user_id","provider"),
	CONSTRAINT "user_identities_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action
);

CREATE TABLE "github_installations" (
	"id" serial PRIMARY KEY NOT NULL,
	"user_id" integer NOT NULL,
	"installation_id" bigint NOT NULL,
	"account_login" text NOT NULL,
	"account_type" text NOT NULL,
	"repository_selection" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"user_repos" jsonb,
	"user_repos_checked_at" timestamp,
	CONSTRAINT "github_installations_user_installation_unique" UNIQUE("user_id","installation_id"),
	CONSTRAINT "github_installations_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action
);

-- Provider AI: dati allineati all'avvio dal registro nel codice; qui i provider usati dagli account esistenti
CREATE TYPE "public"."provider_protocol" AS ENUM('openai_compatible', 'anthropic', 'bedrock', 'vertex', 'azure', 'unknown', 'claude_code_node');
CREATE TYPE "public"."provider_status" AS ENUM('managed', 'coming', 'unmanaged');
CREATE TYPE "public"."provider_origin" AS ENUM('registry', 'discovered');

CREATE TABLE "providers" (
	"slug" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"protocol" "provider_protocol" NOT NULL,
	"default_base_url" text,
	"source_keys" jsonb NOT NULL,
	"status" "provider_status" NOT NULL,
	"origin" "provider_origin" NOT NULL,
	"first_seen_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);

INSERT INTO "providers" ("slug", "name", "protocol", "default_base_url", "source_keys", "status", "origin") VALUES
	('deepseek', 'DeepSeek', 'openai_compatible', 'https://api.deepseek.com/v1', '{"litellm": ["deepseek"], "openrouterAuthor": "deepseek"}', 'managed', 'registry'),
	('openrouter', 'OpenRouter', 'openai_compatible', 'https://openrouter.ai/api/v1', '{"litellm": ["openrouter"], "openrouterAuthor": null}', 'managed', 'registry'),
	('huggingface', 'Hugging Face', 'openai_compatible', 'https://router.huggingface.co/v1', '{"litellm": ["huggingface"], "openrouterAuthor": null}', 'managed', 'registry'),
	('mistral', 'Mistral', 'openai_compatible', 'https://api.mistral.ai/v1', '{"litellm": ["mistral", "codestral", "text-completion-codestral"], "openrouterAuthor": "mistralai"}', 'managed', 'registry'),
	('groq', 'Groq', 'openai_compatible', 'https://api.groq.com/openai/v1', '{"litellm": ["groq"], "openrouterAuthor": null}', 'managed', 'registry'),
	('together', 'Together AI', 'openai_compatible', 'https://api.together.xyz/v1', '{"litellm": ["together_ai"], "openrouterAuthor": null}', 'managed', 'registry'),
	('gemini', 'Google Gemini', 'openai_compatible', 'https://generativelanguage.googleapis.com/v1beta/openai', '{"litellm": ["gemini"], "openrouterAuthor": "google"}', 'managed', 'registry'),
	('custom', 'Personalizzato (compatibile OpenAI)', 'openai_compatible', NULL, '{"litellm": [], "openrouterAuthor": null}', 'managed', 'registry');

-- Account AI
CREATE TYPE "public"."ai_account_status" AS ENUM('unverified', 'ok', 'error');
CREATE TYPE "public"."ai_model_availability" AS ENUM('available', 'unavailable', 'unknown');
CREATE TYPE "public"."model_catalog_status" AS ENUM('available', 'deprecated', 'retired');
CREATE TYPE "public"."catalog_trigger" AS ENUM('scheduled', 'manual');
CREATE TYPE "public"."catalog_run_status" AS ENUM('running', 'completed', 'partial', 'failed');

CREATE TABLE "ai_accounts" (
	"id" serial PRIMARY KEY NOT NULL,
	"user_id" integer,
	"name" text NOT NULL,
	"provider" text NOT NULL,
	"base_url" text NOT NULL,
	"api_key_enc" text,
	"allow_private_network" boolean DEFAULT false NOT NULL,
	"is_default" boolean DEFAULT false NOT NULL,
	"status" "ai_account_status" DEFAULT 'unverified' NOT NULL,
	"last_error" text,
	"last_checked_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "ai_accounts_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "ai_accounts_provider_providers_slug_fk" FOREIGN KEY ("provider") REFERENCES "public"."providers"("slug") ON DELETE no action ON UPDATE cascade
);

CREATE UNIQUE INDEX "ai_accounts_one_default_per_user" ON "ai_accounts" USING btree ("user_id") WHERE "ai_accounts"."is_default";

CREATE TABLE "ai_models" (
	"id" serial PRIMARY KEY NOT NULL,
	"account_id" integer NOT NULL,
	"model_id" text NOT NULL,
	"display_name" text NOT NULL,
	"context_tokens" integer,
	"price_input_per_mtok" numeric(12, 6),
	"price_output_per_mtok" numeric(12, 6),
	"price_source" text,
	"hidden" boolean DEFAULT false NOT NULL,
	"discovered" boolean DEFAULT false NOT NULL,
	"availability" "ai_model_availability" DEFAULT 'unknown' NOT NULL,
	"supports_tools" boolean,
	"offer_id" integer,
	"last_probe_at" timestamp,
	"last_probe_ok" boolean,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "ai_models_account_model_unique" UNIQUE("account_id","model_id"),
	CONSTRAINT "ai_models_account_id_ai_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."ai_accounts"("id") ON DELETE cascade ON UPDATE no action
);

-- Le righe esistenti restano con ai_model_id e cost_usd null; agents.model (testo) resta durante la transizione.
ALTER TABLE "agents" ADD COLUMN "ai_model_id" integer;
ALTER TABLE "analyses" ADD COLUMN "ai_model_id" integer;
ALTER TABLE "analyses" ADD COLUMN "cost_usd" numeric(12, 6);
ALTER TABLE "runs" ADD COLUMN "cost_usd" numeric(12, 6);

ALTER TABLE "agents" ADD CONSTRAINT "agents_ai_model_id_ai_models_id_fk" FOREIGN KEY ("ai_model_id") REFERENCES "public"."ai_models"("id") ON DELETE restrict ON UPDATE no action;
ALTER TABLE "analyses" ADD CONSTRAINT "analyses_ai_model_id_ai_models_id_fk" FOREIGN KEY ("ai_model_id") REFERENCES "public"."ai_models"("id") ON DELETE set null ON UPDATE no action;

-- Catalogo universale: modelli indipendenti dal provider e loro offerte presso i provider
CREATE TYPE "public"."model_mode" AS ENUM('chat', 'embedding', 'image_generation', 'image_edit', 'audio_transcription', 'audio_speech', 'video_generation', 'rerank', 'moderation', 'ocr', 'search', 'realtime', 'responses', 'completion', 'other');

CREATE TABLE "models" (
	"id" serial PRIMARY KEY NOT NULL,
	"canonical_key" text NOT NULL,
	"author" text NOT NULL,
	"family" text NOT NULL,
	"version" text NOT NULL,
	"mode" "model_mode" DEFAULT 'chat' NOT NULL,
	"supports_tools" boolean,
	"supports_vision" boolean,
	"supports_reasoning" boolean,
	"released_at" timestamp,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "models_canonical_key_unique" UNIQUE("canonical_key")
);

CREATE TABLE "model_offers" (
	"id" serial PRIMARY KEY NOT NULL,
	"model_id" integer NOT NULL,
	"provider" text NOT NULL,
	"provider_model_id" text NOT NULL,
	"price_input_per_mtok" numeric(12, 6),
	"price_output_per_mtok" numeric(12, 6),
	"context_tokens" integer,
	"supports_tools" boolean,
	"status" "model_catalog_status" DEFAULT 'available' NOT NULL,
	"deprecation_date" timestamp,
	"sources" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "model_offers_provider_model_unique" UNIQUE("provider","provider_model_id"),
	CONSTRAINT "model_offers_model_id_models_id_fk" FOREIGN KEY ("model_id") REFERENCES "public"."models"("id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "model_offers_provider_providers_slug_fk" FOREIGN KEY ("provider") REFERENCES "public"."providers"("slug") ON DELETE no action ON UPDATE cascade
);

CREATE INDEX "model_offers_model_id_idx" ON "model_offers" USING btree ("model_id");

-- user_id è null per le esecuzioni pianificate
CREATE TABLE "catalog_runs" (
	"id" serial PRIMARY KEY NOT NULL,
	"trigger" "catalog_trigger" NOT NULL,
	"user_id" integer,
	"status" "catalog_run_status" NOT NULL,
	"started_at" timestamp DEFAULT now() NOT NULL,
	"finished_at" timestamp,
	"summary" jsonb,
	"error" text,
	CONSTRAINT "catalog_runs_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action
);

-- Al massimo un aggiornamento del catalogo in corso alla volta
CREATE UNIQUE INDEX "catalog_runs_one_running" ON "catalog_runs" USING btree ("status") WHERE "catalog_runs"."status" = 'running';

ALTER TABLE "ai_models" ADD CONSTRAINT "ai_models_offer_id_model_offers_id_fk" FOREIGN KEY ("offer_id") REFERENCES "public"."model_offers"("id") ON DELETE set null ON UPDATE no action;

-- Token in cache: letti dall'uso del provider, pesati al 10% nel budget dell'architetto e pagati al prezzo di cache
ALTER TABLE "analyses" ADD COLUMN "cached_tokens" integer DEFAULT 0 NOT NULL;
ALTER TABLE "runs" ADD COLUMN "cached_tokens" integer DEFAULT 0 NOT NULL;
ALTER TABLE "ai_models" ADD COLUMN "price_cached_input_per_mtok" numeric(12, 6);
ALTER TABLE "model_offers" ADD COLUMN "price_cached_input_per_mtok" numeric(12, 6);

-- Esecutore locale dell'architetto: esecutore e lease dell'analisi, esiti per fase, token personali
CREATE TYPE "public"."analysis_executor" AS ENUM('cloud', 'local');
ALTER TABLE "analyses" ADD COLUMN "executor" "analysis_executor" DEFAULT 'cloud' NOT NULL;
ALTER TABLE "analyses" ADD COLUMN "lease_token_hash" text;
ALTER TABLE "analyses" ADD COLUMN "lease_until" timestamp;
ALTER TABLE "analyses" ADD COLUMN "lease_label" text;
ALTER TABLE "analyses" ADD COLUMN "source_commit" text;

CREATE TABLE "analysis_phase_results" (
	"id" serial PRIMARY KEY NOT NULL,
	"analysis_id" integer NOT NULL,
	"phase" text NOT NULL,
	"result" jsonb NOT NULL,
	"submitted_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "analysis_phase_results_analysis_id_analyses_id_fk" FOREIGN KEY ("analysis_id") REFERENCES "public"."analyses"("id") ON DELETE cascade ON UPDATE no action
);
CREATE UNIQUE INDEX "analysis_phase_results_unique" ON "analysis_phase_results" USING btree ("analysis_id", "phase");

CREATE TYPE "public"."node_status" AS ENUM('active', 'disabled');
CREATE TABLE "nodes" (
	"id" serial PRIMARY KEY NOT NULL,
	"user_id" integer NOT NULL,
	"name" text NOT NULL,
	"status" "node_status" DEFAULT 'active' NOT NULL,
	"executor" text,
	"version" text,
	"skills" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"workspace_root" text,
	"max_concurrent" integer DEFAULT 1 NOT NULL,
	"workspace_folders" jsonb,
	"folders_updated_at" timestamp,
	"last_seen_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "nodes_user_name_unique" UNIQUE("user_id","name"),
	CONSTRAINT "nodes_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action
);

CREATE TABLE "api_tokens" (
	"id" serial PRIMARY KEY NOT NULL,
	"user_id" integer NOT NULL,
	"token_hash" text NOT NULL,
	"name" text NOT NULL,
	"expires_at" timestamp NOT NULL,
	"last_used_at" timestamp,
	"revoked_at" timestamp,
	"scopes" text[] DEFAULT '{mcp}' NOT NULL,
	"node_id" integer,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "api_tokens_token_hash_unique" UNIQUE("token_hash"),
	CONSTRAINT "api_tokens_node_id_nodes_id_fk" FOREIGN KEY ("node_id") REFERENCES "public"."nodes"("id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "api_tokens_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action
);

-- Chat del piano: conversazioni con il bot sul piano di un'app, messaggi, proposte da accettare o rifiutare
CREATE TYPE "public"."plan_turn_status" AS ENUM('idle', 'running');
CREATE TYPE "public"."plan_message_role" AS ENUM('user', 'assistant');
CREATE TYPE "public"."plan_proposal_kind" AS ENUM('add', 'update', 'discard');
CREATE TYPE "public"."plan_proposal_status" AS ENUM('pending', 'accepted', 'rejected', 'stale');
CREATE TYPE "public"."item_origin" AS ENUM('architect', 'chat');

CREATE TABLE "plan_conversations" (
	"id" serial PRIMARY KEY NOT NULL,
	"app_id" integer NOT NULL,
	"analysis_id" integer NOT NULL,
	"user_id" integer NOT NULL,
	"ai_model_id" integer,
	"title" text NOT NULL,
	"tokens_used" integer DEFAULT 0 NOT NULL,
	"cost_usd" numeric(12, 6),
	"turn_status" "plan_turn_status" DEFAULT 'idle' NOT NULL,
	"summarized_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "plan_conversations_app_id_apps_id_fk" FOREIGN KEY ("app_id") REFERENCES "public"."apps"("id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "plan_conversations_analysis_id_analyses_id_fk" FOREIGN KEY ("analysis_id") REFERENCES "public"."analyses"("id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "plan_conversations_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action,
	CONSTRAINT "plan_conversations_ai_model_id_ai_models_id_fk" FOREIGN KEY ("ai_model_id") REFERENCES "public"."ai_models"("id") ON DELETE set null ON UPDATE no action
);
CREATE INDEX "plan_conversations_app_user_idx" ON "plan_conversations" USING btree ("app_id", "user_id");

CREATE TABLE "plan_messages" (
	"id" serial PRIMARY KEY NOT NULL,
	"conversation_id" integer NOT NULL,
	"role" "plan_message_role" NOT NULL,
	"content" text NOT NULL,
	"error" boolean DEFAULT false NOT NULL,
	"tokens" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"queued_at" timestamp,
	CONSTRAINT "plan_messages_conversation_id_plan_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."plan_conversations"("id") ON DELETE cascade ON UPDATE no action
);
CREATE INDEX "plan_messages_conversation_idx" ON "plan_messages" USING btree ("conversation_id", "id");
CREATE UNIQUE INDEX IF NOT EXISTS "plan_messages_queued_uidx" ON "plan_messages" USING btree ("conversation_id") WHERE "queued_at" IS NOT NULL;

-- Voci del piano: origine e conversazione che le ha create o modificate
ALTER TABLE "analysis_items" ADD COLUMN "origin" "item_origin" DEFAULT 'architect' NOT NULL;
ALTER TABLE "analysis_items" ADD COLUMN "conversation_id" integer;
ALTER TABLE "analysis_items" ADD CONSTRAINT "analysis_items_conversation_id_plan_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."plan_conversations"("id") ON DELETE set null ON UPDATE no action;

CREATE TABLE "plan_proposals" (
	"id" serial PRIMARY KEY NOT NULL,
	"conversation_id" integer NOT NULL,
	"message_id" integer NOT NULL,
	"kind" "plan_proposal_kind" NOT NULL,
	"chapter" "analysis_chapter" NOT NULL,
	"payload" jsonb,
	"rationale" text NOT NULL,
	"target_item_id" integer,
	"target_hash" text,
	"status" "plan_proposal_status" DEFAULT 'pending' NOT NULL,
	"item_id" integer,
	"decided_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "plan_proposals_conversation_id_plan_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."plan_conversations"("id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "plan_proposals_message_id_plan_messages_id_fk" FOREIGN KEY ("message_id") REFERENCES "public"."plan_messages"("id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "plan_proposals_target_item_id_analysis_items_id_fk" FOREIGN KEY ("target_item_id") REFERENCES "public"."analysis_items"("id") ON DELETE set null ON UPDATE no action,
	CONSTRAINT "plan_proposals_item_id_analysis_items_id_fk" FOREIGN KEY ("item_id") REFERENCES "public"."analysis_items"("id") ON DELETE set null ON UPDATE no action
);
CREATE INDEX "plan_proposals_conversation_idx" ON "plan_proposals" USING btree ("conversation_id");

-- Tetti di spesa mensili (USD, null = nessun limite) e modello con cui è partita ogni run
ALTER TABLE "users" ADD COLUMN "monthly_budget_usd" numeric(12, 2);
ALTER TABLE "agents" ADD COLUMN "monthly_budget_usd" numeric(12, 2);
ALTER TABLE "runs" ADD COLUMN "ai_model_id" integer;
ALTER TABLE "runs" ADD CONSTRAINT "runs_ai_model_id_ai_models_id_fk" FOREIGN KEY ("ai_model_id") REFERENCES "public"."ai_models"("id") ON DELETE set null ON UPDATE no action;
CREATE INDEX "runs_ai_model_created_idx" ON "runs" USING btree ("ai_model_id", "created_at");
CREATE INDEX "runs_agent_created_idx" ON "runs" USING btree ("agent_id", "created_at");

-- Tetti di spesa mensili per modello AI e per account AI (USD, null = nessun limite)
ALTER TABLE "ai_models" ADD COLUMN "monthly_budget_usd" numeric(12, 2);
ALTER TABLE "ai_accounts" ADD COLUMN "monthly_budget_usd" numeric(12, 2);

-- Collegamento delle voci del piano alle issue GitHub (`issue_state`: creating | open | closed)
ALTER TABLE "analysis_items" ADD COLUMN "issue_repo" text;
ALTER TABLE "analysis_items" ADD COLUMN "issue_number" integer;
ALTER TABLE "analysis_items" ADD COLUMN "issue_url" text;
ALTER TABLE "analysis_items" ADD COLUMN "issue_state" text;
ALTER TABLE "analysis_items" ADD COLUMN "issue_state_reason" text;
ALTER TABLE "analysis_items" ADD COLUMN "issue_created_at" timestamp;
ALTER TABLE "analysis_items" ADD COLUMN "issue_checked_at" timestamp;
CREATE INDEX "analysis_items_issue_idx" ON "analysis_items" USING btree ("issue_repo", "issue_number") WHERE "issue_number" IS NOT NULL;

-- Modello predefinito dell'utente per gli agenti che Casello crea (null = nessuno)
ALTER TABLE "users" ADD COLUMN "default_ai_model_id" integer;
ALTER TABLE "users" ADD CONSTRAINT "users_default_ai_model_id_ai_models_id_fk" FOREIGN KEY ("default_ai_model_id") REFERENCES "public"."ai_models"("id") ON DELETE set null ON UPDATE no action;

-- Strumenti MCP, livelli d'azione e coda delle azioni da confermare
ALTER TYPE "public"."tool_kind" ADD VALUE 'mcp';
CREATE TYPE "public"."tool_level" AS ENUM('L0', 'L1', 'L2', 'L3');
CREATE TYPE "public"."pending_action_status" AS ENUM('pending', 'executing', 'done', 'failed', 'rejected');
ALTER TABLE "app_tools" ADD COLUMN "level" "tool_level" DEFAULT 'L2' NOT NULL;
ALTER TABLE "app_tools" ADD COLUMN "level_override" "tool_level";
ALTER TABLE "apps" ADD COLUMN "mcp_url" text;
CREATE TABLE "pending_actions" (
	"id" serial PRIMARY KEY NOT NULL,
	"user_id" integer NOT NULL,
	"number" integer NOT NULL,
	"app_id" integer NOT NULL,
	"tool_id" integer NOT NULL,
	"run_id" integer,
	"agent_id" integer,
	"args_enc" text NOT NULL,
	"args_public" jsonb NOT NULL,
	"recipient" text NOT NULL,
	"summary" text NOT NULL,
	"status" "pending_action_status" DEFAULT 'pending' NOT NULL,
	"result" text,
	"error_message" text,
	"decided_by" integer,
	"decision_note" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"decided_at" timestamp,
	"finished_at" timestamp,
	CONSTRAINT "pending_actions_user_number_unique" UNIQUE("user_id","number"),
	CONSTRAINT "pending_actions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "pending_actions_app_id_apps_id_fk" FOREIGN KEY ("app_id") REFERENCES "public"."apps"("id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "pending_actions_tool_id_app_tools_id_fk" FOREIGN KEY ("tool_id") REFERENCES "public"."app_tools"("id") ON DELETE restrict ON UPDATE no action,
	CONSTRAINT "pending_actions_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE set null ON UPDATE no action,
	CONSTRAINT "pending_actions_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE set null ON UPDATE no action,
	CONSTRAINT "pending_actions_decided_by_users_id_fk" FOREIGN KEY ("decided_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action
);
CREATE INDEX "pending_actions_user_status_idx" ON "pending_actions" USING btree ("user_id", "status");
CREATE TYPE "public"."skill_kind" AS ENUM('casello', 'node');
CREATE TYPE "public"."team_instance_status" AS ENUM('draft', 'active', 'closed');
CREATE TABLE "skills" (
	"id" serial PRIMARY KEY NOT NULL,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"kind" "skill_kind" NOT NULL,
	"current_version" integer DEFAULT 1 NOT NULL,
	"deprecated" boolean DEFAULT false NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "skills_code_unique" UNIQUE("code")
);
CREATE TABLE "skill_versions" (
	"id" serial PRIMARY KEY NOT NULL,
	"skill_id" integer NOT NULL,
	"version" integer NOT NULL,
	"content" text NOT NULL,
	"tool_hints" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "skill_versions_skill_version_unique" UNIQUE("skill_id","version"),
	CONSTRAINT "skill_versions_skill_id_skills_id_fk" FOREIGN KEY ("skill_id") REFERENCES "public"."skills"("id") ON DELETE cascade ON UPDATE no action
);
CREATE TABLE "team_templates" (
	"id" serial PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"archived" boolean DEFAULT false NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
CREATE UNIQUE INDEX "team_templates_name_active_unique" ON "team_templates" USING btree ("name") WHERE "team_templates"."archived" = false;
CREATE TABLE "team_template_versions" (
	"id" serial PRIMARY KEY NOT NULL,
	"template_id" integer NOT NULL,
	"version" integer NOT NULL,
	"manifest" jsonb NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "team_template_versions_template_version_unique" UNIQUE("template_id","version"),
	CONSTRAINT "team_template_versions_template_id_team_templates_id_fk" FOREIGN KEY ("template_id") REFERENCES "public"."team_templates"("id") ON DELETE cascade ON UPDATE no action
);
CREATE TABLE "team_instances" (
	"id" serial PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"template_id" integer,
	"template_version" integer,
	"ref_app_id" integer NOT NULL,
	"ref_type" text NOT NULL,
	"ref_id" text NOT NULL,
	"ref_title" text NOT NULL,
	"status" "team_instance_status" DEFAULT 'draft' NOT NULL,
	"roles" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_by" integer,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"closed_at" timestamp,
	"node_workspace" text,
	CONSTRAINT "team_instances_template_id_team_templates_id_fk" FOREIGN KEY ("template_id") REFERENCES "public"."team_templates"("id") ON DELETE set null ON UPDATE no action,
	CONSTRAINT "team_instances_ref_app_id_apps_id_fk" FOREIGN KEY ("ref_app_id") REFERENCES "public"."apps"("id") ON DELETE restrict ON UPDATE no action,
	CONSTRAINT "team_instances_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action
);
CREATE INDEX "team_instances_ref_idx" ON "team_instances" USING btree ("ref_app_id", "ref_type", "ref_id");
CREATE TABLE "team_instance_skills" (
	"id" serial PRIMARY KEY NOT NULL,
	"instance_id" integer NOT NULL,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"kind" "skill_kind" NOT NULL,
	"content" text NOT NULL,
	"tool_hints" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "team_instance_skills_instance_code_unique" UNIQUE("instance_id","code"),
	CONSTRAINT "team_instance_skills_instance_id_team_instances_id_fk" FOREIGN KEY ("instance_id") REFERENCES "public"."team_instances"("id") ON DELETE cascade ON UPDATE no action
);
-- Esecuzione delle squadre: PLAN versionato, compiti, turni del capo, eventi; nuove colonne su istanze, coda delle
-- conferme e utenti (additiva, idempotente). Da applicare in produzione PRIMA del merge. Nessun `-post`.

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'team_plan_status') THEN
    CREATE TYPE "public"."team_plan_status" AS ENUM('draft', 'proposed', 'approved');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'team_task_status') THEN
    CREATE TYPE "public"."team_task_status" AS ENUM('queued', 'running', 'waiting_node', 'done', 'blocked', 'failed', 'cancelled');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'team_turn_status') THEN
    CREATE TYPE "public"."team_turn_status" AS ENUM('queued', 'running', 'done', 'failed');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'team_event_type') THEN
    CREATE TYPE "public"."team_event_type" AS ENUM('piano_proposto', 'compito_finito', 'bloccato', 'decisione_richiesta', 'azione_manuale_richiesta', 'lavoro_finito', 'interrotto', 'risposta_capo');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'pending_action_kind') THEN
    CREATE TYPE "public"."pending_action_kind" AS ENUM('action', 'plan', 'plan_change', 'proposal', 'merge', 'bug');
  END IF;
END $$;

-- Colonne nuove su tabelle esistenti
ALTER TABLE "team_instances" ADD COLUMN IF NOT EXISTS "activated_by" integer;
ALTER TABLE "team_instances" ADD COLUMN IF NOT EXISTS "monthly_budget_usd" numeric(12, 2);
ALTER TABLE "team_instances" ADD COLUMN IF NOT EXISTS "last_turn_at" timestamp;
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "centralino_ai_model_id" integer;
ALTER TABLE "pending_actions" ADD COLUMN IF NOT EXISTS "kind" "pending_action_kind" DEFAULT 'action' NOT NULL;
ALTER TABLE "pending_actions" ADD COLUMN IF NOT EXISTS "team_instance_id" integer;
ALTER TABLE "pending_actions" ADD COLUMN IF NOT EXISTS "plan_version" integer;
ALTER TABLE "pending_actions" ALTER COLUMN "tool_id" DROP NOT NULL;
ALTER TABLE "pending_actions" ALTER COLUMN "app_id" DROP NOT NULL;

CREATE TABLE IF NOT EXISTS "team_plans" (
	"id" serial PRIMARY KEY NOT NULL,
	"instance_id" integer NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"status" "team_plan_status" DEFAULT 'draft' NOT NULL,
	"objective" text DEFAULT '' NOT NULL,
	"constraints" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"open_points" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"tasks" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"manual_actions" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"approved_version" integer,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "team_plans_instance_unique" UNIQUE("instance_id"),
	CONSTRAINT "team_plans_instance_id_team_instances_id_fk" FOREIGN KEY ("instance_id") REFERENCES "public"."team_instances"("id") ON DELETE cascade ON UPDATE no action
);
CREATE TABLE IF NOT EXISTS "team_plan_versions" (
	"id" serial PRIMARY KEY NOT NULL,
	"instance_id" integer NOT NULL,
	"version" integer NOT NULL,
	"plan" jsonb NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "team_plan_versions_instance_version_unique" UNIQUE("instance_id","version"),
	CONSTRAINT "team_plan_versions_instance_id_team_instances_id_fk" FOREIGN KEY ("instance_id") REFERENCES "public"."team_instances"("id") ON DELETE cascade ON UPDATE no action
);
CREATE TABLE IF NOT EXISTS "team_tasks" (
	"id" serial PRIMARY KEY NOT NULL,
	"instance_id" integer NOT NULL,
	"plan_task_id" text NOT NULL,
	"role_key" text NOT NULL,
	"instructions" text NOT NULL,
	"status" "team_task_status" DEFAULT 'queued' NOT NULL,
	"outcome" text,
	"detail" text,
	"error" text,
	"ai_model_id" integer,
	"prompt_tokens" integer,
	"completion_tokens" integer,
	"cached_tokens" integer DEFAULT 0 NOT NULL,
	"cost_usd" numeric(12, 6),
	"created_at" timestamp DEFAULT now() NOT NULL,
	"started_at" timestamp,
	"finished_at" timestamp,
	"node_id" integer,
	"lease_token" text,
	"lease_expires_at" timestamp,
	"session_id" text,
	"waiting_since" timestamp,
	"no_node_notified" boolean DEFAULT false NOT NULL,
	"attachment_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	CONSTRAINT "team_tasks_instance_id_team_instances_id_fk" FOREIGN KEY ("instance_id") REFERENCES "public"."team_instances"("id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "team_tasks_ai_model_id_ai_models_id_fk" FOREIGN KEY ("ai_model_id") REFERENCES "public"."ai_models"("id") ON DELETE set null ON UPDATE no action,
	CONSTRAINT "team_tasks_node_id_nodes_id_fk" FOREIGN KEY ("node_id") REFERENCES "public"."nodes"("id") ON DELETE set null ON UPDATE no action
);
CREATE INDEX IF NOT EXISTS "team_tasks_node_status_idx" ON "team_tasks" USING btree ("node_id", "status");
CREATE INDEX IF NOT EXISTS "team_tasks_instance_status_idx" ON "team_tasks" USING btree ("instance_id", "status");
CREATE TABLE IF NOT EXISTS "team_task_steps" (
	"id" serial PRIMARY KEY NOT NULL,
	"task_id" integer NOT NULL,
	"position" integer NOT NULL,
	"type" text NOT NULL,
	"tool_name" text,
	"args" jsonb,
	"ok" boolean,
	"http_status" integer,
	"duration_ms" integer,
	"error" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "team_task_steps_task_id_team_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."team_tasks"("id") ON DELETE cascade ON UPDATE no action
);
CREATE INDEX IF NOT EXISTS "team_task_steps_task_id_position_idx" ON "team_task_steps" USING btree ("task_id", "position");
CREATE TABLE IF NOT EXISTS "team_turns" (
	"id" serial PRIMARY KEY NOT NULL,
	"instance_id" integer NOT NULL,
	"reasons" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"status" "team_turn_status" DEFAULT 'queued' NOT NULL,
	"error" text,
	"ai_model_id" integer,
	"prompt_tokens" integer,
	"completion_tokens" integer,
	"cached_tokens" integer DEFAULT 0 NOT NULL,
	"cost_usd" numeric(12, 6),
	"created_at" timestamp DEFAULT now() NOT NULL,
	"started_at" timestamp,
	"finished_at" timestamp,
	CONSTRAINT "team_turns_instance_id_team_instances_id_fk" FOREIGN KEY ("instance_id") REFERENCES "public"."team_instances"("id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "team_turns_ai_model_id_ai_models_id_fk" FOREIGN KEY ("ai_model_id") REFERENCES "public"."ai_models"("id") ON DELETE set null ON UPDATE no action
);
CREATE INDEX IF NOT EXISTS "team_turns_instance_status_idx" ON "team_turns" USING btree ("instance_id", "status");
-- Al più un turno in coda e uno in corso per istanza
CREATE UNIQUE INDEX IF NOT EXISTS "team_turns_one_queued_unique" ON "team_turns" USING btree ("instance_id") WHERE "team_turns"."status" = 'queued';
CREATE UNIQUE INDEX IF NOT EXISTS "team_turns_one_running_unique" ON "team_turns" USING btree ("instance_id") WHERE "team_turns"."status" = 'running';
CREATE TABLE IF NOT EXISTS "team_turn_steps" (
	"id" serial PRIMARY KEY NOT NULL,
	"turn_id" integer NOT NULL,
	"position" integer NOT NULL,
	"type" text NOT NULL,
	"tool_name" text,
	"args" jsonb,
	"ok" boolean,
	"http_status" integer,
	"duration_ms" integer,
	"error" text,
	"note" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "team_turn_steps_turn_id_team_turns_id_fk" FOREIGN KEY ("turn_id") REFERENCES "public"."team_turns"("id") ON DELETE cascade ON UPDATE no action
);
CREATE INDEX IF NOT EXISTS "team_turn_steps_turn_id_position_idx" ON "team_turn_steps" USING btree ("turn_id", "position");
CREATE TABLE IF NOT EXISTS "team_events" (
	"id" serial PRIMARY KEY NOT NULL,
	"instance_id" integer NOT NULL,
	"type" "team_event_type" NOT NULL,
	"task_id" integer,
	"turn_id" integer,
	"bulletin" text NOT NULL,
	"detail" text,
	"read_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "team_events_instance_id_team_instances_id_fk" FOREIGN KEY ("instance_id") REFERENCES "public"."team_instances"("id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "team_events_task_id_team_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."team_tasks"("id") ON DELETE set null ON UPDATE no action,
	CONSTRAINT "team_events_turn_id_team_turns_id_fk" FOREIGN KEY ("turn_id") REFERENCES "public"."team_turns"("id") ON DELETE set null ON UPDATE no action
);
CREATE INDEX IF NOT EXISTS "team_events_instance_created_idx" ON "team_events" USING btree ("instance_id", "created_at");

-- Chiavi esterne e vincoli sulle tabelle esistenti (aggiunti solo se mancano)
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'team_instances_activated_by_users_id_fk') THEN
    ALTER TABLE "team_instances" ADD CONSTRAINT "team_instances_activated_by_users_id_fk" FOREIGN KEY ("activated_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'users_centralino_ai_model_id_ai_models_id_fk') THEN
    ALTER TABLE "users" ADD CONSTRAINT "users_centralino_ai_model_id_ai_models_id_fk" FOREIGN KEY ("centralino_ai_model_id") REFERENCES "public"."ai_models"("id") ON DELETE set null ON UPDATE no action;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'pending_actions_team_instance_id_team_instances_id_fk') THEN
    ALTER TABLE "pending_actions" ADD CONSTRAINT "pending_actions_team_instance_id_team_instances_id_fk" FOREIGN KEY ("team_instance_id") REFERENCES "public"."team_instances"("id") ON DELETE set null ON UPDATE no action;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'pending_actions_action_needs_tool_check') THEN
    ALTER TABLE "pending_actions" ADD CONSTRAINT "pending_actions_action_needs_tool_check" CHECK ("kind" <> 'action' OR ("tool_id" IS NOT NULL AND "app_id" IS NOT NULL));
  END IF;
END $$;

-- Nodo locale: allegati delle squadre (i nodi, le colonne di api_tokens, team_instances e team_tasks sono sopra)
CREATE TABLE "team_attachments" (
	"id" serial PRIMARY KEY NOT NULL,
	"instance_id" integer NOT NULL,
	"name" text NOT NULL,
	"content_type" text NOT NULL,
	"size_bytes" integer NOT NULL,
	"sha256" text NOT NULL,
	"content" bytea NOT NULL,
	"uploaded_by" integer,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"deleted_at" timestamp,
	CONSTRAINT "team_attachments_instance_id_team_instances_id_fk" FOREIGN KEY ("instance_id") REFERENCES "public"."team_instances"("id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "team_attachments_uploaded_by_users_id_fk" FOREIGN KEY ("uploaded_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action
);
CREATE INDEX "team_attachments_instance_idx" ON "team_attachments" USING btree ("instance_id");

-- Connettore OAuth per l'app Claude
CREATE TYPE "public"."oauth_client_kind" AS ENUM('dcr', 'metadata', 'embed');
CREATE TYPE "public"."oauth_token_kind" AS ENUM('access', 'refresh');

CREATE TABLE "oauth_clients" (
	"id" serial PRIMARY KEY NOT NULL,
	"client_id" text NOT NULL,
	"kind" "oauth_client_kind" NOT NULL,
	"name" text NOT NULL,
	"redirect_uris" jsonb NOT NULL,
	"metadata_fetched_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "oauth_clients_client_id_unique" UNIQUE("client_id")
);

CREATE TABLE "oauth_grants" (
	"id" serial PRIMARY KEY NOT NULL,
	"user_id" integer NOT NULL,
	"client_id" integer NOT NULL,
	"scopes" jsonb NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"last_used_at" timestamp,
	"revoked_at" timestamp,
	CONSTRAINT "oauth_grants_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "oauth_grants_client_id_oauth_clients_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."oauth_clients"("id") ON DELETE cascade ON UPDATE no action
);
CREATE UNIQUE INDEX "oauth_grants_active_unique" ON "oauth_grants" USING btree ("user_id","client_id") WHERE "oauth_grants"."revoked_at" IS NULL;

CREATE TABLE "oauth_codes" (
	"id" serial PRIMARY KEY NOT NULL,
	"code_hash" text NOT NULL,
	"grant_id" integer NOT NULL,
	"redirect_uri" text NOT NULL,
	"code_challenge" text NOT NULL,
	"expires_at" timestamp NOT NULL,
	"used_at" timestamp,
	CONSTRAINT "oauth_codes_code_hash_unique" UNIQUE("code_hash"),
	CONSTRAINT "oauth_codes_grant_id_oauth_grants_id_fk" FOREIGN KEY ("grant_id") REFERENCES "public"."oauth_grants"("id") ON DELETE cascade ON UPDATE no action
);
CREATE INDEX "oauth_codes_grant_idx" ON "oauth_codes" USING btree ("grant_id");

CREATE TABLE "oauth_tokens" (
	"id" serial PRIMARY KEY NOT NULL,
	"token_hash" text NOT NULL,
	"grant_id" integer NOT NULL,
	"kind" "oauth_token_kind" NOT NULL,
	"expires_at" timestamp NOT NULL,
	"used_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "oauth_tokens_token_hash_unique" UNIQUE("token_hash"),
	CONSTRAINT "oauth_tokens_grant_id_oauth_grants_id_fk" FOREIGN KEY ("grant_id") REFERENCES "public"."oauth_grants"("id") ON DELETE cascade ON UPDATE no action
);
CREATE INDEX "oauth_tokens_grant_idx" ON "oauth_tokens" USING btree ("grant_id");

-- Alfred (docs/migrations/2026-11-alfred.sql)

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'alfred_session_status') THEN
    CREATE TYPE "public"."alfred_session_status" AS ENUM('active', 'closed');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'alfred_decision') THEN
    CREATE TYPE "public"."alfred_decision" AS ENUM('approve', 'reject');
  END IF;
END $$;

ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "alfred_ai_model_id" integer;
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "alfred_voice" text;

CREATE TABLE IF NOT EXISTS "alfred_sessions" (
	"id" serial PRIMARY KEY NOT NULL,
	"user_id" integer NOT NULL,
	"ai_model_id" integer,
	"status" "alfred_session_status" DEFAULT 'active' NOT NULL,
	"started_at" timestamp DEFAULT now() NOT NULL,
	"last_activity_at" timestamp DEFAULT now() NOT NULL,
	"closed_at" timestamp,
	"prompt_tokens" integer DEFAULT 0 NOT NULL,
	"completion_tokens" integer DEFAULT 0 NOT NULL,
	"cost_usd" numeric(14, 8),
	CONSTRAINT "alfred_sessions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "alfred_sessions_ai_model_id_ai_models_id_fk" FOREIGN KEY ("ai_model_id") REFERENCES "public"."ai_models"("id") ON DELETE set null ON UPDATE no action
);
CREATE INDEX IF NOT EXISTS "alfred_sessions_user_status_idx" ON "alfred_sessions" USING btree ("user_id", "status");

CREATE TABLE IF NOT EXISTS "alfred_confirmations" (
	"id" serial PRIMARY KEY NOT NULL,
	"user_id" integer NOT NULL,
	"session_id" integer NOT NULL,
	"number" integer NOT NULL,
	"decision" "alfred_decision" NOT NULL,
	"note" text,
	"code_hash" text NOT NULL,
	"expires_at" timestamp NOT NULL,
	"used_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"exclude_steps" jsonb,
	CONSTRAINT "alfred_confirmations_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "alfred_confirmations_session_id_alfred_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."alfred_sessions"("id") ON DELETE cascade ON UPDATE no action
);
CREATE INDEX IF NOT EXISTS "alfred_confirmations_session_used_idx" ON "alfred_confirmations" USING btree ("session_id", "used_at");

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'users_alfred_ai_model_id_ai_models_id_fk') THEN
    ALTER TABLE "users" ADD CONSTRAINT "users_alfred_ai_model_id_ai_models_id_fk" FOREIGN KEY ("alfred_ai_model_id") REFERENCES "public"."ai_models"("id") ON DELETE set null ON UPDATE no action;
  END IF;
END $$;

-- Lucius sulla squadra e memorie dei personaggi
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'team_chat_proposal_kind') THEN
    CREATE TYPE "public"."team_chat_proposal_kind" AS ENUM('role_identity', 'role_instructions');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'character') THEN
    CREATE TYPE "public"."character" AS ENUM('alfred', 'lucius');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'character_history_kind') THEN
    CREATE TYPE "public"."character_history_kind" AS ENUM('alfred_session', 'plan_conversation', 'team_chat');
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS "team_chat_conversations" (
	"id" serial PRIMARY KEY NOT NULL,
	"team_instance_id" integer NOT NULL,
	"user_id" integer NOT NULL,
	"ai_model_id" integer,
	"title" text NOT NULL,
	"tokens_used" integer DEFAULT 0 NOT NULL,
	"cost_usd" numeric(12, 6),
	"turn_status" "plan_turn_status" DEFAULT 'idle' NOT NULL,
	"summarized_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "team_chat_conversations_team_instance_id_team_instances_id_fk" FOREIGN KEY ("team_instance_id") REFERENCES "public"."team_instances"("id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "team_chat_conversations_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action,
	CONSTRAINT "team_chat_conversations_ai_model_id_ai_models_id_fk" FOREIGN KEY ("ai_model_id") REFERENCES "public"."ai_models"("id") ON DELETE set null ON UPDATE no action
);
CREATE INDEX IF NOT EXISTS "team_chat_conversations_team_user_idx" ON "team_chat_conversations" USING btree ("team_instance_id", "user_id");

CREATE TABLE IF NOT EXISTS "team_chat_messages" (
	"id" serial PRIMARY KEY NOT NULL,
	"conversation_id" integer NOT NULL,
	"role" "plan_message_role" NOT NULL,
	"content" text NOT NULL,
	"error" boolean DEFAULT false NOT NULL,
	"tokens" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"queued_at" timestamp,
	CONSTRAINT "team_chat_messages_conversation_id_team_chat_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."team_chat_conversations"("id") ON DELETE cascade ON UPDATE no action
);
CREATE INDEX IF NOT EXISTS "team_chat_messages_conversation_idx" ON "team_chat_messages" USING btree ("conversation_id", "id");
CREATE UNIQUE INDEX IF NOT EXISTS "team_chat_messages_queued_uidx" ON "team_chat_messages" USING btree ("conversation_id") WHERE "queued_at" IS NOT NULL;

CREATE TABLE IF NOT EXISTS "team_chat_proposals" (
	"id" serial PRIMARY KEY NOT NULL,
	"conversation_id" integer NOT NULL,
	"message_id" integer NOT NULL,
	"kind" "team_chat_proposal_kind" NOT NULL,
	"role_key" text NOT NULL,
	"payload" jsonb NOT NULL,
	"rationale" text NOT NULL,
	"target_hash" text,
	"status" "plan_proposal_status" DEFAULT 'pending' NOT NULL,
	"decided_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "team_chat_proposals_conversation_id_team_chat_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."team_chat_conversations"("id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "team_chat_proposals_message_id_team_chat_messages_id_fk" FOREIGN KEY ("message_id") REFERENCES "public"."team_chat_messages"("id") ON DELETE cascade ON UPDATE no action
);
CREATE INDEX IF NOT EXISTS "team_chat_proposals_conversation_idx" ON "team_chat_proposals" USING btree ("conversation_id");

CREATE TABLE IF NOT EXISTS "character_notes" (
	"id" serial PRIMARY KEY NOT NULL,
	"user_id" integer NOT NULL,
	"character" "character" NOT NULL,
	"content" text NOT NULL,
	"ref" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "character_notes_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action
);
CREATE INDEX IF NOT EXISTS "character_notes_user_character_idx" ON "character_notes" USING btree ("user_id", "character");

CREATE TABLE IF NOT EXISTS "character_history" (
	"id" serial PRIMARY KEY NOT NULL,
	"user_id" integer NOT NULL,
	"character" "character" NOT NULL,
	"kind" "character_history_kind" NOT NULL,
	"ref_id" integer NOT NULL,
	"title" text NOT NULL,
	"summary" text NOT NULL,
	"ai_model_id" integer,
	"tokens_used" integer DEFAULT 0 NOT NULL,
	"cost_usd" numeric(12, 6),
	"created_at" timestamp DEFAULT now() NOT NULL,
	"deleted_at" timestamp,
	CONSTRAINT "character_history_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "character_history_ai_model_id_ai_models_id_fk" FOREIGN KEY ("ai_model_id") REFERENCES "public"."ai_models"("id") ON DELETE set null ON UPDATE no action
);
CREATE INDEX IF NOT EXISTS "character_history_user_character_idx" ON "character_history" USING btree ("user_id", "character");
CREATE UNIQUE INDEX IF NOT EXISTS "character_history_ref_uniq" ON "character_history" USING btree ("user_id", "character", "kind", "ref_id");

-- Alfred e Lucius nelle aree
ALTER TYPE "public"."character_history_kind" ADD VALUE IF NOT EXISTS 'character_chat';

-- Colonne di users: modelli e tetti per personaggio
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "alfred_chat_ai_model_id" integer;
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "lucius_ai_model_id" integer;
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "alfred_monthly_budget_usd" numeric(12, 2);
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "lucius_monthly_budget_usd" numeric(12, 2);
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'users_alfred_chat_ai_model_id_ai_models_id_fk') THEN
    ALTER TABLE "users" ADD CONSTRAINT "users_alfred_chat_ai_model_id_ai_models_id_fk" FOREIGN KEY ("alfred_chat_ai_model_id") REFERENCES "public"."ai_models"("id") ON DELETE set null ON UPDATE no action;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'users_lucius_ai_model_id_ai_models_id_fk') THEN
    ALTER TABLE "users" ADD CONSTRAINT "users_lucius_ai_model_id_ai_models_id_fk" FOREIGN KEY ("lucius_ai_model_id") REFERENCES "public"."ai_models"("id") ON DELETE set null ON UPDATE no action;
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS "character_conversations" (
	"id" serial PRIMARY KEY NOT NULL,
	"user_id" integer NOT NULL,
	"character" "character" NOT NULL,
	"subject_type" text NOT NULL,
	"subject_id" text,
	"subject_title" text,
	"ai_model_id" integer,
	"title" text NOT NULL,
	"tokens_used" integer DEFAULT 0 NOT NULL,
	"cost_usd" numeric(12, 6),
	"turn_status" "plan_turn_status" DEFAULT 'idle' NOT NULL,
	"archived_at" timestamp,
	"summarized_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "character_conversations_subject_type_check" CHECK ("subject_type" IN ('alfred_thread', 'agent', 'skill', 'team_template', 'area_agents', 'area_skills', 'area_team_templates')),
	CONSTRAINT "character_conversations_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action,
	CONSTRAINT "character_conversations_ai_model_id_ai_models_id_fk" FOREIGN KEY ("ai_model_id") REFERENCES "public"."ai_models"("id") ON DELETE set null ON UPDATE no action
);
CREATE INDEX IF NOT EXISTS "character_conversations_subject_idx" ON "character_conversations" USING btree ("user_id", "character", "subject_type", "subject_id");
CREATE UNIQUE INDEX IF NOT EXISTS "character_conversations_alfred_open_uniq" ON "character_conversations" USING btree ("user_id") WHERE "subject_type" = 'alfred_thread' AND "archived_at" IS NULL;

CREATE TABLE IF NOT EXISTS "character_messages" (
	"id" serial PRIMARY KEY NOT NULL,
	"conversation_id" integer NOT NULL,
	"role" "plan_message_role" NOT NULL,
	"content" text NOT NULL,
	"error" boolean DEFAULT false NOT NULL,
	"tokens" integer DEFAULT 0 NOT NULL,
	"page_context" jsonb,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"queued_at" timestamp,
	CONSTRAINT "character_messages_conversation_id_character_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."character_conversations"("id") ON DELETE cascade ON UPDATE no action
);
CREATE INDEX IF NOT EXISTS "character_messages_conversation_idx" ON "character_messages" USING btree ("conversation_id", "id");
CREATE UNIQUE INDEX IF NOT EXISTS "character_messages_queued_uidx" ON "character_messages" USING btree ("conversation_id") WHERE "queued_at" IS NOT NULL;

CREATE TABLE IF NOT EXISTS "character_proposals" (
	"id" serial PRIMARY KEY NOT NULL,
	"conversation_id" integer NOT NULL,
	"message_id" integer NOT NULL,
	"kind" text NOT NULL,
	"payload" jsonb NOT NULL,
	"rationale" text NOT NULL,
	"target_hash" text,
	"status" "plan_proposal_status" DEFAULT 'pending' NOT NULL,
	"decided_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "character_proposals_kind_check" CHECK ("kind" IN ('agent_prompt', 'agent_tools', 'skill_content', 'template_roles', 'agent_create', 'skill_create', 'template_create', 'decision', 'handoff', 'agent_trigger_create')),
	CONSTRAINT "character_proposals_conversation_id_character_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."character_conversations"("id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "character_proposals_message_id_character_messages_id_fk" FOREIGN KEY ("message_id") REFERENCES "public"."character_messages"("id") ON DELETE cascade ON UPDATE no action
);
CREATE INDEX IF NOT EXISTS "character_proposals_conversation_idx" ON "character_proposals" USING btree ("conversation_id");

-- The Hub Up 5c tappa 1 (docs/migrations/2026-11-thu-5c-tappa1.sql)
ALTER TABLE "runs" ADD COLUMN IF NOT EXISTS "parent_run_id" integer;
ALTER TABLE "runs" ADD COLUMN IF NOT EXISTS "has_user_token" boolean DEFAULT false NOT NULL;
ALTER TABLE "agents" ADD COLUMN IF NOT EXISTS "confirm_writes" boolean DEFAULT false NOT NULL;
ALTER TABLE "runs" ADD CONSTRAINT "runs_parent_run_id_runs_id_fk" FOREIGN KEY ("parent_run_id") REFERENCES "public"."runs"("id") ON DELETE set null ON UPDATE no action;
CREATE INDEX IF NOT EXISTS "runs_agent_status_idx" ON "runs" USING btree ("agent_id", "status");
CREATE INDEX IF NOT EXISTS "runs_parent_run_id_idx" ON "runs" USING btree ("parent_run_id");

-- Inneschi (docs/migrations/2026-11-inneschi.sql)
DO $$ BEGIN
  CREATE TYPE "public"."trigger_kind" AS ENUM('poll', 'webhook', 'schedule');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE TYPE "public"."trigger_status" AS ENUM('active', 'paused', 'error');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

CREATE TABLE IF NOT EXISTS "agent_triggers" (
	"id" serial PRIMARY KEY NOT NULL,
	"agent_id" integer NOT NULL,
	"kind" "trigger_kind" NOT NULL,
	"name" text NOT NULL,
	"status" "trigger_status" DEFAULT 'paused' NOT NULL,
	"instructions" text,
	"created_by" integer,
	"tool_id" integer,
	"args" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"items_path" text,
	"id_field" text,
	"version_field" text,
	"cursor_param" text,
	"cursor_field" text,
	"cursor_value" text,
	"filter" jsonb,
	"interval_seconds" integer DEFAULT 300,
	"cron" text,
	"next_poll_at" timestamp with time zone,
	"baseline_done" boolean DEFAULT false NOT NULL,
	"dedup_header" text,
	"secret_hash" text,
	"signing_secret_enc" text,
	"last_polled_at" timestamp with time zone,
	"last_error" text,
	"consecutive_errors" integer DEFAULT 0 NOT NULL,
	"runs_created" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agent_triggers_agent_name_key" UNIQUE ("agent_id", "name"),
	CONSTRAINT "agent_triggers_schedule_check" CHECK ("kind"::text <> 'schedule' OR ("cron" IS NOT NULL AND "next_poll_at" IS NOT NULL)),
	CONSTRAINT "agent_triggers_poll_check" CHECK ("kind" <> 'poll' OR ("tool_id" IS NOT NULL AND "interval_seconds" IS NOT NULL AND "next_poll_at" IS NOT NULL)),
	CONSTRAINT "agent_triggers_webhook_check" CHECK ("kind" <> 'webhook' OR "secret_hash" IS NOT NULL),
	CONSTRAINT "agent_triggers_cursor_check" CHECK ("cursor_param" IS NULL OR "cursor_field" IS NOT NULL),
	CONSTRAINT "agent_triggers_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "agent_triggers_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action,
	CONSTRAINT "agent_triggers_tool_id_app_tools_id_fk" FOREIGN KEY ("tool_id") REFERENCES "public"."app_tools"("id") ON DELETE restrict ON UPDATE no action
);

CREATE TABLE IF NOT EXISTS "trigger_seen_items" (
	"trigger_id" integer NOT NULL,
	"item_key" text NOT NULL,
	"seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "trigger_seen_items_trigger_id_item_key_pk" PRIMARY KEY ("trigger_id", "item_key"),
	CONSTRAINT "trigger_seen_items_trigger_id_agent_triggers_id_fk" FOREIGN KEY ("trigger_id") REFERENCES "public"."agent_triggers"("id") ON DELETE cascade ON UPDATE no action
);

CREATE INDEX IF NOT EXISTS "agent_triggers_due_idx" ON "agent_triggers" USING btree ("status", "next_poll_at");
CREATE INDEX IF NOT EXISTS "agent_triggers_agent_idx" ON "agent_triggers" USING btree ("agent_id");
CREATE INDEX IF NOT EXISTS "trigger_seen_items_seen_at_idx" ON "trigger_seen_items" USING btree ("seen_at");

ALTER TABLE "runs" ADD COLUMN IF NOT EXISTS "trigger_id" integer;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'runs_trigger_id_agent_triggers_id_fk') THEN
    ALTER TABLE "runs" ADD CONSTRAINT "runs_trigger_id_agent_triggers_id_fk"
      FOREIGN KEY ("trigger_id") REFERENCES "public"."agent_triggers"("id") ON DELETE set null ON UPDATE no action;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS "runs_trigger_id_idx" ON "runs" USING btree ("trigger_id");


-- Header fissi per app (2026-11-header-app)
ALTER TABLE "apps" ADD COLUMN IF NOT EXISTS "extra_headers" jsonb DEFAULT '[]'::jsonb NOT NULL;


-- Proposte multiple (2026-11-proposte-multiple)
DO $$ BEGIN
  CREATE TYPE "public"."pending_action_step_status" AS ENUM('pending', 'excluded', 'skipped', 'done', 'failed', 'not_run');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

CREATE TABLE IF NOT EXISTS "pending_action_steps" (
	"id" serial PRIMARY KEY NOT NULL,
	"pending_action_id" integer NOT NULL,
	"key" text NOT NULL,
	"position" integer NOT NULL,
	"tool_id" integer NOT NULL,
	"summary" text NOT NULL,
	"status" "pending_action_step_status" DEFAULT 'pending' NOT NULL,
	"result" text,
	"error_message" text,
	"finished_at" timestamp,
	CONSTRAINT "pending_action_steps_pending_action_id_pending_actions_id_fk" FOREIGN KEY ("pending_action_id") REFERENCES "public"."pending_actions"("id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "pending_action_steps_tool_id_app_tools_id_fk" FOREIGN KEY ("tool_id") REFERENCES "public"."app_tools"("id") ON DELETE restrict ON UPDATE no action,
	CONSTRAINT "pending_action_steps_action_key_unique" UNIQUE ("pending_action_id", "key")
);
CREATE INDEX IF NOT EXISTS "pending_action_steps_tool_id_idx" ON "pending_action_steps" USING btree ("tool_id");


-- Esecutore Claude Code sul nodo (2026-11-esecutore-nodo)
-- La riga del provider `claude_code_node` la scrive `ensureProviderRegistry` all'avvio dell'API.
-- Da applicare su Neon PRIMA del merge. Nessun `-post`.

ALTER TYPE "public"."provider_protocol" ADD VALUE IF NOT EXISTS 'claude_code_node';

ALTER TABLE "ai_accounts" ADD COLUMN IF NOT EXISTS "node_id" integer;
ALTER TABLE "ai_accounts" ADD COLUMN IF NOT EXISTS "fallback_ai_model_id" integer;

DO $$ BEGIN
  ALTER TABLE "ai_accounts" ADD CONSTRAINT "ai_accounts_node_id_nodes_id_fk" FOREIGN KEY ("node_id") REFERENCES "public"."nodes"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
DO $$ BEGIN
  ALTER TABLE "ai_accounts" ADD CONSTRAINT "ai_accounts_fallback_ai_model_id_ai_models_id_fk" FOREIGN KEY ("fallback_ai_model_id") REFERENCES "public"."ai_models"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- Un account per nodo
CREATE UNIQUE INDEX IF NOT EXISTS "ai_accounts_one_per_node" ON "ai_accounts" USING btree ("node_id") WHERE "ai_accounts"."node_id" IS NOT NULL;

ALTER TABLE "nodes" ADD COLUMN IF NOT EXISTS "last_turn_poll_at" timestamp;

DO $$ BEGIN
  CREATE TYPE "public"."node_turn_consumer" AS ENUM('character', 'plan_chat', 'team_chat', 'run', 'team_turn');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
DO $$ BEGIN
  CREATE TYPE "public"."node_turn_status" AS ENUM('queued', 'running', 'done', 'failed', 'cancelled', 'expired');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

CREATE TABLE IF NOT EXISTS "node_turns" (
	"id" serial PRIMARY KEY NOT NULL,
	"node_id" integer,
	"user_id" integer NOT NULL,
	"ai_model_id" integer,
	"consumer" "node_turn_consumer" NOT NULL,
	"ref_id" integer NOT NULL,
	"message_id" integer,
	"status" "node_turn_status" DEFAULT 'queued' NOT NULL,
	"package" jsonb,
	"turn_token_hash" text NOT NULL,
	"lease_token" text,
	"lease_expires_at" timestamp,
	"content" text,
	"error_code" text,
	"prompt_tokens" integer,
	"completion_tokens" integer,
	"cached_tokens" integer,
	"cost_usd" numeric(12, 6),
	"session_id" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"claimed_at" timestamp,
	"finished_at" timestamp,
	CONSTRAINT "node_turns_node_id_nodes_id_fk" FOREIGN KEY ("node_id") REFERENCES "public"."nodes"("id") ON DELETE set null ON UPDATE no action,
	CONSTRAINT "node_turns_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "node_turns_ai_model_id_ai_models_id_fk" FOREIGN KEY ("ai_model_id") REFERENCES "public"."ai_models"("id") ON DELETE set null ON UPDATE no action
);
CREATE INDEX IF NOT EXISTS "node_turns_node_status_idx" ON "node_turns" USING btree ("node_id", "status", "created_at");
CREATE UNIQUE INDEX IF NOT EXISTS "node_turns_token_hash_unique" ON "node_turns" USING btree ("turn_token_hash");

-- Nota informativa dei passi delle run (esecutore del turno, ripiego)
ALTER TABLE "run_steps" ADD COLUMN IF NOT EXISTS "note" text;


DO $$ BEGIN
  CREATE TYPE "public"."node_pairing_status" AS ENUM('pending', 'approved', 'denied', 'consumed', 'expired');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

CREATE TABLE IF NOT EXISTS "node_pairings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_code_hash" text NOT NULL,
	"poll_secret_hash" text NOT NULL,
	"device_name" text NOT NULL,
	"version" text NOT NULL,
	"status" "node_pairing_status" DEFAULT 'pending' NOT NULL,
	"user_id" integer,
	"node_id" integer,
	"failed_attempts" integer DEFAULT 0 NOT NULL,
	"request_ip" text,
	"expires_at" timestamp NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"decided_at" timestamp,
	CONSTRAINT "node_pairings_user_code_hash_unique" UNIQUE("user_code_hash"),
	CONSTRAINT "node_pairings_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "node_pairings_node_id_nodes_id_fk" FOREIGN KEY ("node_id") REFERENCES "public"."nodes"("id") ON DELETE cascade ON UPDATE no action
);
CREATE INDEX IF NOT EXISTS "node_pairings_expires_idx" ON "node_pairings" USING btree ("expires_at");

CREATE TABLE IF NOT EXISTS "node_diagnostics" (
	"node_id" integer PRIMARY KEY NOT NULL,
	"content" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "node_diagnostics_node_id_nodes_id_fk" FOREIGN KEY ("node_id") REFERENCES "public"."nodes"("id") ON DELETE cascade ON UPDATE no action
);

ALTER TABLE "nodes" ADD COLUMN IF NOT EXISTS "kind" text;
ALTER TABLE "nodes" ADD COLUMN IF NOT EXISTS "paired_at" timestamp;
ALTER TABLE "nodes" ADD COLUMN IF NOT EXISTS "paired_ip" text;
ALTER TABLE "nodes" ADD COLUMN IF NOT EXISTS "claude_status" jsonb;
ALTER TABLE "nodes" ADD COLUMN IF NOT EXISTS "claude_checked_at" timestamp;
ALTER TABLE "nodes" ADD COLUMN IF NOT EXISTS "git_status" jsonb;
ALTER TABLE "nodes" ADD COLUMN IF NOT EXISTS "settings" jsonb;
ALTER TABLE "nodes" ADD COLUMN IF NOT EXISTS "diagnostics_requested_at" timestamp;
ALTER TABLE "nodes" ADD COLUMN IF NOT EXISTS "uninstall_requested_at" timestamp;
ALTER TABLE "nodes" ADD COLUMN IF NOT EXISTS "update_failed_version" text;

-- Strumenti GitHub per i ruoli cloud delle squadre: stato del codice scritto per compito (additiva, idempotente).
-- Da applicare in produzione PRIMA del merge. Nessun `-post`.

DO $$ BEGIN
  CREATE TYPE "public"."code_pr_state" AS ENUM('open', 'merged', 'closed');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE TYPE "public"."code_ci_state" AS ENUM('pending', 'success', 'failure', 'none');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

CREATE TABLE IF NOT EXISTS "team_code_tasks" (
	"id" serial PRIMARY KEY NOT NULL,
	"instance_id" integer NOT NULL,
	"plan_task_id" text NOT NULL,
	"repo" text NOT NULL,
	"branch" text NOT NULL,
	"base_branch" text NOT NULL,
	"head_sha" text,
	"pr_number" integer,
	"pr_url" text,
	"pr_state" "code_pr_state",
	"ci_state" "code_ci_state",
	"ci_summary" text,
	"ci_checked_at" timestamp,
	"ci_notified_sha" text,
	"ci_pending_notified" boolean DEFAULT false NOT NULL,
	"ci_failures" integer DEFAULT 0 NOT NULL,
	"last_commit_at" timestamp,
	"botcave_merged_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "team_code_tasks_instance_plan_task_unique" UNIQUE("instance_id","plan_task_id"),
	CONSTRAINT "team_code_tasks_instance_id_team_instances_id_fk" FOREIGN KEY ("instance_id") REFERENCES "public"."team_instances"("id") ON DELETE cascade ON UPDATE no action
);
CREATE INDEX IF NOT EXISTS "team_code_tasks_watch_idx" ON "team_code_tasks" USING btree ("pr_state", "ci_checked_at");

-- Merge automatico delle PR delle squadre (docs/migrations/2026-11-merge-automatico.sql): valore 'merge' di pending_action_kind (sopra)
ALTER TABLE "team_code_tasks" ADD COLUMN IF NOT EXISTS "botcave_merged_at" timestamp;

-- Responsabile di Botcave da ogni area (docs/migrations/2026-11-responsabile-ovunque.sql)
CREATE TABLE IF NOT EXISTS "lead_conversations" (
	"id" serial PRIMARY KEY NOT NULL,
	"user_id" integer NOT NULL,
	"agent_id" integer NOT NULL,
	"title" text DEFAULT '' NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"archived_at" timestamp,
	CONSTRAINT "lead_conversations_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "lead_conversations_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action
);
CREATE INDEX IF NOT EXISTS "lead_conversations_user_updated_idx" ON "lead_conversations" USING btree ("user_id", "updated_at");
CREATE TABLE IF NOT EXISTS "lead_messages" (
	"id" serial PRIMARY KEY NOT NULL,
	"conversation_id" integer NOT NULL,
	"content" text NOT NULL,
	"page_context" jsonb,
	"run_id" integer,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "lead_messages_conversation_id_lead_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."lead_conversations"("id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "lead_messages_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE set null ON UPDATE no action
);
CREATE INDEX IF NOT EXISTS "lead_messages_conversation_idx" ON "lead_messages" USING btree ("conversation_id", "id");

-- Tool ui eseguiti dal client (docs/migrations/2026-11-tool-ui-client.sql)
ALTER TABLE "runs" ADD COLUMN IF NOT EXISTS "client_tools" boolean DEFAULT false NOT NULL;
ALTER TABLE "runs" ADD COLUMN IF NOT EXISTS "client_action" jsonb;

-- Sintesi dell'architettura per App (docs/migrations/2026-11-16-architettura-app.sql)
DO $$ BEGIN
  CREATE TYPE "public"."architecture_refresh" AS ENUM('off', 'hourly', '6h', 'daily', 'weekly');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE TYPE "public"."architecture_status" AS ENUM('idle', 'running', 'error');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

ALTER TABLE "apps" ADD COLUMN IF NOT EXISTS "architecture_refresh" "architecture_refresh" DEFAULT '6h' NOT NULL;

CREATE TABLE IF NOT EXISTS "app_architecture" (
	"app_id" integer PRIMARY KEY NOT NULL,
	"sha" text,
	"branch" text,
	"seen_sha" text,
	"repo_map" text,
	"summary" text,
	"status" "architecture_status" DEFAULT 'idle' NOT NULL,
	"last_error" text,
	"consecutive_errors" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp,
	"checked_at" timestamp,
	"generated_at" timestamp,
	"started_at" timestamp,
	"force_requested" boolean DEFAULT false NOT NULL,
	"ai_model_id" integer,
	"prompt_tokens" integer,
	"completion_tokens" integer,
	"cost_usd" numeric(12, 6),
	CONSTRAINT "app_architecture_app_id_apps_id_fk" FOREIGN KEY ("app_id") REFERENCES "public"."apps"("id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "app_architecture_ai_model_id_ai_models_id_fk" FOREIGN KEY ("ai_model_id") REFERENCES "public"."ai_models"("id") ON DELETE set null ON UPDATE no action
);

CREATE TABLE IF NOT EXISTS "app_architecture_runs" (
	"id" serial PRIMARY KEY NOT NULL,
	"app_id" integer NOT NULL,
	"agent_id" integer,
	"sha" text NOT NULL,
	"summary" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"ai_model_id" integer,
	"user_id" integer,
	"prompt_tokens" integer,
	"completion_tokens" integer,
	"cost_usd" numeric(12, 6),
	CONSTRAINT "app_architecture_runs_app_id_apps_id_fk" FOREIGN KEY ("app_id") REFERENCES "public"."apps"("id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "app_architecture_runs_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE set null ON UPDATE no action,
	CONSTRAINT "app_architecture_runs_ai_model_id_ai_models_id_fk" FOREIGN KEY ("ai_model_id") REFERENCES "public"."ai_models"("id") ON DELETE set null ON UPDATE no action,
	CONSTRAINT "app_architecture_runs_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action
);
CREATE INDEX IF NOT EXISTS "app_architecture_runs_app_created_idx" ON "app_architecture_runs" USING btree ("app_id", "created_at" DESC);

DO $$ BEGIN
  CREATE TYPE "public"."best_practice_mode" AS ENUM('always', 'on_request');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "lucius_best_practice" "best_practice_mode" DEFAULT 'on_request' NOT NULL;
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "lucius_search_ai_model_id" integer;
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "lucius_sources" jsonb DEFAULT '[]'::jsonb NOT NULL;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'users_lucius_search_ai_model_id_ai_models_id_fk') THEN
    ALTER TABLE "users" ADD CONSTRAINT "users_lucius_search_ai_model_id_ai_models_id_fk" FOREIGN KEY ("lucius_search_ai_model_id") REFERENCES "public"."ai_models"("id") ON DELETE set null ON UPDATE no action;
  END IF;
END $$;

ALTER TABLE "plan_conversations" ADD COLUMN IF NOT EXISTS "best_practice" boolean DEFAULT false NOT NULL;
ALTER TABLE "character_conversations" ADD COLUMN IF NOT EXISTS "best_practice" boolean DEFAULT false NOT NULL;
ALTER TABLE "team_chat_conversations" ADD COLUMN IF NOT EXISTS "best_practice" boolean DEFAULT false NOT NULL;
ALTER TABLE "analyses" ADD COLUMN IF NOT EXISTS "best_practice" boolean DEFAULT false NOT NULL;
ALTER TABLE "analyses" ADD COLUMN IF NOT EXISTS "best_practice_notes" text;

CREATE TABLE IF NOT EXISTS "best_practice_searches" (
	"id" serial PRIMARY KEY NOT NULL,
	"user_id" integer NOT NULL,
	"analysis_id" integer,
	"query_hash" text NOT NULL,
	"query" text NOT NULL,
	"answer" text NOT NULL,
	"sources" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"ai_model_id" integer,
	"prompt_tokens" integer,
	"completion_tokens" integer,
	"search_queries" integer DEFAULT 0 NOT NULL,
	"cost_usd" numeric(12, 6),
	"cached_from" integer,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "best_practice_searches_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "best_practice_searches_analysis_id_analyses_id_fk" FOREIGN KEY ("analysis_id") REFERENCES "public"."analyses"("id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "best_practice_searches_ai_model_id_ai_models_id_fk" FOREIGN KEY ("ai_model_id") REFERENCES "public"."ai_models"("id") ON DELETE set null ON UPDATE no action,
	CONSTRAINT "best_practice_searches_cached_from_best_practice_searches_id_fk" FOREIGN KEY ("cached_from") REFERENCES "public"."best_practice_searches"("id") ON DELETE set null ON UPDATE no action
);
CREATE INDEX IF NOT EXISTS "best_practice_searches_lookup_idx" ON "best_practice_searches" USING btree ("user_id", "query_hash", "created_at");

DO $$ BEGIN
  CREATE TYPE "public"."character_instruction_source" AS ENUM('manual', 'proposal', 'restore');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE TYPE "public"."instruction_conversation_kind" AS ENUM('character', 'plan_chat', 'team_chat');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE TYPE "public"."instruction_proposal_status" AS ENUM('pending', 'accepted', 'rejected', 'stale');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

CREATE TABLE IF NOT EXISTS "character_instruction_proposals" (
	"id" serial PRIMARY KEY NOT NULL,
	"user_id" integer NOT NULL,
	"character" "character" NOT NULL,
	"conversation_kind" "instruction_conversation_kind" NOT NULL,
	"conversation_id" integer NOT NULL,
	"message_id" integer,
	"base_version" integer NOT NULL,
	"content" text NOT NULL,
	"reason" text NOT NULL,
	"status" "instruction_proposal_status" DEFAULT 'pending' NOT NULL,
	"decided_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL
);

CREATE TABLE IF NOT EXISTS "character_instructions" (
	"id" serial PRIMARY KEY NOT NULL,
	"user_id" integer NOT NULL,
	"character" "character" NOT NULL,
	"version" integer NOT NULL,
	"content" text NOT NULL,
	"source" "character_instruction_source" NOT NULL,
	"proposal_id" integer,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "character_instructions_version_check" CHECK ("version" >= 1)
);

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'character_instruction_proposals_user_id_users_id_fk') THEN
    ALTER TABLE "character_instruction_proposals" ADD CONSTRAINT "character_instruction_proposals_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;
  END IF;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'character_instructions_user_id_users_id_fk') THEN
    ALTER TABLE "character_instructions" ADD CONSTRAINT "character_instructions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;
  END IF;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'character_instructions_proposal_id_character_instruction_proposals_id_fk') THEN
    ALTER TABLE "character_instructions" ADD CONSTRAINT "character_instructions_proposal_id_character_instruction_proposals_id_fk" FOREIGN KEY ("proposal_id") REFERENCES "public"."character_instruction_proposals"("id") ON DELETE set null ON UPDATE no action;
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS "character_instructions_user_char_version_uniq" ON "character_instructions" USING btree ("user_id", "character", "version");
CREATE INDEX IF NOT EXISTS "character_instruction_proposals_conv_idx" ON "character_instruction_proposals" USING btree ("conversation_kind", "conversation_id");

-- Segnalazione dei bug (docs/migrations/2026-11-17-segnalazione-bug.sql): valore 'bug' di pending_action_kind (sopra)
DO $$ BEGIN
  CREATE TYPE "public"."bug_report_status" AS ENUM('received', 'triage', 'needs_info', 'pending_approval', 'in_progress', 'fixed', 'not_a_bug', 'duplicate', 'rejected');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE TYPE "public"."bug_reporter_kind" AS ENUM('identity', 'browser');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE TYPE "public"."bug_message_author" AS ENUM('reporter', 'lead', 'owner');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

ALTER TABLE "apps" ADD COLUMN IF NOT EXISTS "bug_reports_enabled" boolean DEFAULT false NOT NULL;
ALTER TABLE "apps" ADD COLUMN IF NOT EXISTS "bug_reports_daily_limit" integer DEFAULT 20 NOT NULL;
ALTER TABLE "apps" ADD COLUMN IF NOT EXISTS "identity_secret_enc" text;
ALTER TABLE "apps" ADD COLUMN IF NOT EXISTS "identity_secret_set_at" timestamp;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'apps_bug_reports_daily_limit_check') THEN
    ALTER TABLE "apps" ADD CONSTRAINT "apps_bug_reports_daily_limit_check" CHECK ("bug_reports_daily_limit" BETWEEN 1 AND 500);
  END IF;
END $$;

ALTER TABLE "team_instances" ADD COLUMN IF NOT EXISTS "bug_team" boolean DEFAULT false NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS "team_instances_bug_team_uidx" ON "team_instances" USING btree ("ref_app_id") WHERE "bug_team" AND "status" <> 'closed';

CREATE TABLE IF NOT EXISTS "bug_reports" (
	"id" serial PRIMARY KEY NOT NULL,
	"app_id" integer NOT NULL,
	"number" integer NOT NULL,
	"reporter_kind" "bug_reporter_kind" NOT NULL,
	"reporter_sub" text,
	"reporter_name" text,
	"reporter_email" text,
	"browser_key_hash" text,
	"ip_prefix" text,
	"title" text NOT NULL,
	"description" text NOT NULL,
	"steps" text,
	"expected" text,
	"page_context" jsonb,
	"status" "bug_report_status" DEFAULT 'received' NOT NULL,
	"public_message" text,
	"triage" jsonb,
	"triage_run_id" integer,
	"pending_action_id" integer,
	"team_instance_id" integer,
	"issue_number" integer,
	"issue_url" text,
	"pr_url" text,
	"reporter_seen_at" timestamp,
	"status_changed_at" timestamp DEFAULT now() NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "bug_reports_app_number_uniq" UNIQUE("app_id", "number")
);

CREATE TABLE IF NOT EXISTS "bug_report_messages" (
	"id" serial PRIMARY KEY NOT NULL,
	"report_id" integer NOT NULL,
	"author" "bug_message_author" NOT NULL,
	"content" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'bug_reports_app_id_apps_id_fk') THEN
    ALTER TABLE "bug_reports" ADD CONSTRAINT "bug_reports_app_id_apps_id_fk" FOREIGN KEY ("app_id") REFERENCES "public"."apps"("id") ON DELETE cascade ON UPDATE no action;
  END IF;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'bug_reports_triage_run_id_runs_id_fk') THEN
    ALTER TABLE "bug_reports" ADD CONSTRAINT "bug_reports_triage_run_id_runs_id_fk" FOREIGN KEY ("triage_run_id") REFERENCES "public"."runs"("id") ON DELETE set null ON UPDATE no action;
  END IF;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'bug_reports_pending_action_id_pending_actions_id_fk') THEN
    ALTER TABLE "bug_reports" ADD CONSTRAINT "bug_reports_pending_action_id_pending_actions_id_fk" FOREIGN KEY ("pending_action_id") REFERENCES "public"."pending_actions"("id") ON DELETE set null ON UPDATE no action;
  END IF;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'bug_reports_team_instance_id_team_instances_id_fk') THEN
    ALTER TABLE "bug_reports" ADD CONSTRAINT "bug_reports_team_instance_id_team_instances_id_fk" FOREIGN KEY ("team_instance_id") REFERENCES "public"."team_instances"("id") ON DELETE set null ON UPDATE no action;
  END IF;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'bug_report_messages_report_id_bug_reports_id_fk') THEN
    ALTER TABLE "bug_report_messages" ADD CONSTRAINT "bug_report_messages_report_id_bug_reports_id_fk" FOREIGN KEY ("report_id") REFERENCES "public"."bug_reports"("id") ON DELETE cascade ON UPDATE no action;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS "bug_reports_app_status_idx" ON "bug_reports" USING btree ("app_id", "status");
CREATE INDEX IF NOT EXISTS "bug_reports_app_sub_idx" ON "bug_reports" USING btree ("app_id", "reporter_sub");
CREATE INDEX IF NOT EXISTS "bug_reports_app_key_idx" ON "bug_reports" USING btree ("app_id", "browser_key_hash");
CREATE INDEX IF NOT EXISTS "bug_reports_triage_run_idx" ON "bug_reports" USING btree ("triage_run_id");
CREATE INDEX IF NOT EXISTS "bug_report_messages_report_idx" ON "bug_report_messages" USING btree ("report_id", "created_at");

-- Ciclo di evoluzione automatica (Botcave, 3a): ciclo per App, giri, modalità delle analisi e traccia delle approvazioni automatiche.
-- Additiva e idempotente, niente `-post`: la applica il deploy.

DO $$ BEGIN
  CREATE TYPE "public"."evolution_cycle_status" AS ENUM('active', 'paused');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE TYPE "public"."evolution_frequency" AS ENUM('daily', 'every_3_days', 'weekly', 'monthly');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE TYPE "public"."evolution_merge_mode" AS ENUM('staging', 'direct');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE TYPE "public"."evolution_round_status" AS ENUM('analyzing', 'approving', 'implementing', 'awaiting_release', 'done', 'blocked', 'rejected', 'stopped', 'failed');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE TYPE "public"."analysis_mode" AS ENUM('full', 'evolution');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

ALTER TABLE "analyses" ADD COLUMN IF NOT EXISTS "mode" "analysis_mode" DEFAULT 'full' NOT NULL;
ALTER TABLE "analyses" ADD COLUMN IF NOT EXISTS "evolution_round_id" integer;
ALTER TABLE "analysis_items" ADD COLUMN IF NOT EXISTS "approved_by_cycle" boolean DEFAULT false NOT NULL;

CREATE TABLE IF NOT EXISTS "evolution_cycles" (
	"id" serial PRIMARY KEY NOT NULL,
	"app_id" integer NOT NULL,
	"status" "evolution_cycle_status" DEFAULT 'active' NOT NULL,
	"paused_reason" text,
	"frequency" "evolution_frequency" DEFAULT 'weekly' NOT NULL,
	"items_per_round" integer DEFAULT 3 NOT NULL,
	"analysis_ai_model_id" integer,
	"team_template_id" integer,
	"team_instance_id" integer,
	"merge_mode" "evolution_merge_mode" DEFAULT 'direct' NOT NULL,
	"staging_branch" text,
	"staging_url" text,
	"monthly_budget_usd" numeric(12, 2) NOT NULL,
	"activated_by" integer,
	"consent_at" timestamp,
	"consent_version" text,
	"consent_hash" text,
	"next_round_at" timestamp,
	"consecutive_errors" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	"next_attempt_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "evolution_cycles_app_id_unique" UNIQUE("app_id"),
	CONSTRAINT "evolution_cycles_items_per_round_check" CHECK ("items_per_round" BETWEEN 1 AND 10),
	CONSTRAINT "evolution_cycles_budget_check" CHECK ("monthly_budget_usd" > 0),
	CONSTRAINT "evolution_cycles_app_id_apps_id_fk" FOREIGN KEY ("app_id") REFERENCES "public"."apps"("id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "evolution_cycles_analysis_ai_model_id_ai_models_id_fk" FOREIGN KEY ("analysis_ai_model_id") REFERENCES "public"."ai_models"("id") ON DELETE set null ON UPDATE no action,
	CONSTRAINT "evolution_cycles_team_template_id_team_templates_id_fk" FOREIGN KEY ("team_template_id") REFERENCES "public"."team_templates"("id") ON DELETE set null ON UPDATE no action,
	CONSTRAINT "evolution_cycles_team_instance_id_team_instances_id_fk" FOREIGN KEY ("team_instance_id") REFERENCES "public"."team_instances"("id") ON DELETE set null ON UPDATE no action,
	CONSTRAINT "evolution_cycles_activated_by_users_id_fk" FOREIGN KEY ("activated_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action
);

CREATE TABLE IF NOT EXISTS "evolution_rounds" (
	"id" serial PRIMARY KEY NOT NULL,
	"cycle_id" integer NOT NULL,
	"number" integer NOT NULL,
	"status" "evolution_round_status" NOT NULL,
	"analysis_id" integer,
	"item_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"outcome" text,
	"rejection_note" text,
	"started_at" timestamp DEFAULT now() NOT NULL,
	"finished_at" timestamp,
	CONSTRAINT "evolution_rounds_cycle_id_number_unique" UNIQUE("cycle_id", "number"),
	CONSTRAINT "evolution_rounds_cycle_id_evolution_cycles_id_fk" FOREIGN KEY ("cycle_id") REFERENCES "public"."evolution_cycles"("id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "evolution_rounds_analysis_id_analyses_id_fk" FOREIGN KEY ("analysis_id") REFERENCES "public"."analyses"("id") ON DELETE set null ON UPDATE no action
);
CREATE UNIQUE INDEX IF NOT EXISTS "evolution_rounds_one_open" ON "evolution_rounds" USING btree ("cycle_id") WHERE "status" in ('analyzing', 'approving', 'implementing', 'awaiting_release');

DO $$ BEGIN
  ALTER TABLE "analyses" ADD CONSTRAINT "analyses_evolution_round_id_evolution_rounds_id_fk" FOREIGN KEY ("evolution_round_id") REFERENCES "public"."evolution_rounds"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

CREATE TABLE IF NOT EXISTS "schema_migrations" (
  "name" text PRIMARY KEY,
  "sha256" text NOT NULL,
  "baseline" boolean NOT NULL DEFAULT false,
  "applied_at" timestamp with time zone NOT NULL DEFAULT now()
);

-- Lavoro su branch unico delle squadre (docs/migrations/2026-11-17-lavoro-branch-unico.sql)
ALTER TYPE "public"."pending_action_kind" ADD VALUE IF NOT EXISTS 'release';
ALTER TYPE "public"."team_event_type" ADD VALUE IF NOT EXISTS 'lavoro_in_prova';

DO $$ BEGIN
  CREATE TYPE "public"."team_work_status" AS ENUM('open', 'awaiting_release', 'releasing', 'released', 'abandoned');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

ALTER TABLE "apps" ADD COLUMN IF NOT EXISTS "staging_branch" text;
ALTER TABLE "apps" ADD COLUMN IF NOT EXISTS "staging_url" text;

CREATE TABLE IF NOT EXISTS "team_works" (
	"id" serial PRIMARY KEY NOT NULL,
	"instance_id" integer NOT NULL,
	"number" integer NOT NULL,
	"status" "team_work_status" DEFAULT 'open' NOT NULL,
	"repo" text NOT NULL,
	"branch" text NOT NULL,
	"base_branch" text NOT NULL,
	"base_sha" text NOT NULL,
	"head_sha" text,
	"post_scripts" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"pending_action_id" integer,
	"release_pr_number" integer,
	"release_pr_url" text,
	"release_ci_since" timestamp,
	"rejection_note" text,
	"finished_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "team_works_instance_number_unique" UNIQUE("instance_id", "number"),
	CONSTRAINT "team_works_instance_id_team_instances_id_fk" FOREIGN KEY ("instance_id") REFERENCES "public"."team_instances"("id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "team_works_pending_action_id_pending_actions_id_fk" FOREIGN KEY ("pending_action_id") REFERENCES "public"."pending_actions"("id") ON DELETE set null ON UPDATE no action
);

CREATE UNIQUE INDEX IF NOT EXISTS "team_works_one_open" ON "team_works" USING btree ("instance_id") WHERE "team_works"."status" in ('open', 'awaiting_release', 'releasing');

ALTER TABLE "team_code_tasks" ADD COLUMN IF NOT EXISTS "work_id" integer;

DO $$ BEGIN
  ALTER TABLE "team_code_tasks" ADD CONSTRAINT "team_code_tasks_work_id_team_works_id_fk" FOREIGN KEY ("work_id") REFERENCES "public"."team_works"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- Squadra del ciclo di evoluzione (docs/migrations/2026-11-17-evoluzione-squadra.sql)
ALTER TYPE "public"."team_event_type" ADD VALUE IF NOT EXISTS 'giro_evoluzione';

ALTER TABLE "pending_actions" ADD COLUMN IF NOT EXISTS "decided_by_cycle" boolean DEFAULT false NOT NULL;

ALTER TABLE "evolution_rounds" ADD COLUMN IF NOT EXISTS "team_instance_id" integer;
ALTER TABLE "evolution_rounds" ADD COLUMN IF NOT EXISTS "work_id" integer;
ALTER TABLE "evolution_rounds" ADD COLUMN IF NOT EXISTS "pending_action_id" integer;
ALTER TABLE "evolution_rounds" ADD COLUMN IF NOT EXISTS "implementation_started_at" timestamp;

DO $$ BEGIN
  ALTER TABLE "evolution_rounds" ADD CONSTRAINT "evolution_rounds_team_instance_id_team_instances_id_fk" FOREIGN KEY ("team_instance_id") REFERENCES "public"."team_instances"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  ALTER TABLE "evolution_rounds" ADD CONSTRAINT "evolution_rounds_work_id_team_works_id_fk" FOREIGN KEY ("work_id") REFERENCES "public"."team_works"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  ALTER TABLE "evolution_rounds" ADD CONSTRAINT "evolution_rounds_pending_action_id_pending_actions_id_fk" FOREIGN KEY ("pending_action_id") REFERENCES "public"."pending_actions"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- Riordino del plugin, parte A (docs/migrations/2026-11-17-plugin-riordino.sql)
ALTER TYPE "public"."plan_proposal_kind" ADD VALUE IF NOT EXISTS 'page_actions';
ALTER TABLE "apps" ADD COLUMN IF NOT EXISTS "alfred_name" varchar(40);
ALTER TABLE "apps" ADD COLUMN IF NOT EXISTS "lucius_name" varchar(40);
ALTER TABLE "apps" ADD COLUMN IF NOT EXISTS "lead_name" varchar(40);
ALTER TABLE "apps" ADD COLUMN IF NOT EXISTS "page_actions" jsonb DEFAULT '[]'::jsonb NOT NULL;
ALTER TABLE "apps" ADD COLUMN IF NOT EXISTS "embed_pages_seen" jsonb DEFAULT '[]'::jsonb NOT NULL;
ALTER TABLE "lead_conversations" ADD COLUMN IF NOT EXISTS "app_id" integer;
DO $$ BEGIN
  ALTER TABLE "lead_conversations" ADD CONSTRAINT "lead_conversations_app_id_apps_id_fk" FOREIGN KEY ("app_id") REFERENCES "public"."apps"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
ALTER TABLE "plan_proposals" ALTER COLUMN "chapter" DROP NOT NULL;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'plan_proposals_chapter_check') THEN
    ALTER TABLE "plan_proposals" ADD CONSTRAINT "plan_proposals_chapter_check" CHECK ("kind"::text = 'page_actions' OR "chapter" IS NOT NULL);
  END IF;
END $$;

-- Nuova app da zero (docs/migrations/2026-11-22-nuova-app-da-zero.sql)
ALTER TYPE "public"."pending_action_kind" ADD VALUE IF NOT EXISTS 'app_bootstrap';

DO $$ BEGIN
  CREATE TYPE "public"."app_bootstrap_status" AS ENUM('pending', 'running', 'done', 'failed', 'rejected');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

CREATE TABLE IF NOT EXISTS "app_bootstraps" (
	"id" serial PRIMARY KEY NOT NULL,
	"user_id" integer NOT NULL,
	"slug" varchar(64) NOT NULL,
	"name" varchar(80) NOT NULL,
	"domain" varchar(253) NOT NULL,
	"repo" text NOT NULL,
	"installation_id" integer NOT NULL,
	"brief" text NOT NULL,
	"ai_model_id" integer,
	"status" "app_bootstrap_status" DEFAULT 'pending' NOT NULL,
	"steps" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"init_commit_sha" text,
	"app_id" integer,
	"analysis_id" integer,
	"pending_action_id" integer,
	"checklist" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"health_ok_at" timestamp,
	"health_checked_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "app_bootstraps_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "app_bootstraps_ai_model_id_ai_models_id_fk" FOREIGN KEY ("ai_model_id") REFERENCES "public"."ai_models"("id") ON DELETE set null ON UPDATE no action,
	CONSTRAINT "app_bootstraps_app_id_apps_id_fk" FOREIGN KEY ("app_id") REFERENCES "public"."apps"("id") ON DELETE set null ON UPDATE no action,
	CONSTRAINT "app_bootstraps_analysis_id_analyses_id_fk" FOREIGN KEY ("analysis_id") REFERENCES "public"."analyses"("id") ON DELETE set null ON UPDATE no action,
	CONSTRAINT "app_bootstraps_pending_action_id_pending_actions_id_fk" FOREIGN KEY ("pending_action_id") REFERENCES "public"."pending_actions"("id") ON DELETE set null ON UPDATE no action
);

CREATE UNIQUE INDEX IF NOT EXISTS "app_bootstraps_slug_open_uidx" ON "app_bootstraps" USING btree ("slug") WHERE ("app_bootstraps"."status" in ('pending', 'running') OR ("app_bootstraps"."status" = 'done' AND "app_bootstraps"."app_id" IS NOT NULL));
CREATE UNIQUE INDEX IF NOT EXISTS "app_bootstraps_repo_open_uidx" ON "app_bootstraps" USING btree ("repo") WHERE ("app_bootstraps"."status" in ('pending', 'running') OR ("app_bootstraps"."status" = 'done' AND "app_bootstraps"."app_id" IS NOT NULL));
CREATE INDEX IF NOT EXISTS "app_bootstraps_app_id_idx" ON "app_bootstraps" USING btree ("app_id");

-- Rate limit persistente e per utente (docs/migrations/2026-11-24-rate-limit-persistente.sql)
CREATE TABLE IF NOT EXISTS "rate_limit_counters" (
	"user_id" integer NOT NULL,
	"bucket" varchar(100) NOT NULL,
	"window_start" timestamp with time zone NOT NULL,
	"count" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "rate_limit_counters_user_id_bucket_window_start_pk" PRIMARY KEY ("user_id", "bucket", "window_start"),
	CONSTRAINT "rate_limit_counters_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action
);

CREATE INDEX IF NOT EXISTS "rate_limit_counters_window_start_idx" ON "rate_limit_counters" USING btree ("window_start");

-- Rianalisi incrementale dopo ogni merge (docs/migrations/2026-11-24-rianalisi-automatica.sql)
ALTER TABLE "apps" ADD COLUMN IF NOT EXISTS "auto_reanalysis" boolean DEFAULT false NOT NULL;
ALTER TABLE "apps" ADD COLUMN IF NOT EXISTS "reanalysis_seen_sha" text;
ALTER TABLE "apps" ADD COLUMN IF NOT EXISTS "reanalysis_checked_at" timestamp;
ALTER TABLE "analyses" ADD COLUMN IF NOT EXISTS "trigger_commit" text;

-- Registro delle azioni (docs/migrations/2026-11-24-registro-azioni.sql)
CREATE TABLE IF NOT EXISTS "audit_events" (
	"id" serial PRIMARY KEY NOT NULL,
	"user_id" integer NOT NULL,
	"action" varchar(80) NOT NULL,
	"object_type" varchar(40),
	"object_id" varchar(100),
	"detail" jsonb,
	"via" varchar(20) NOT NULL,
	"token_id" integer,
	"ip" varchar(64),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "audit_events_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action
);

CREATE INDEX IF NOT EXISTS "audit_events_user_created_idx" ON "audit_events" USING btree ("user_id", "created_at");
CREATE INDEX IF NOT EXISTS "audit_events_created_idx" ON "audit_events" USING btree ("created_at");

-- Politica della flotta degli agenti (issue #117)
CREATE TABLE IF NOT EXISTS "fleet_policy" (
	"id" integer PRIMARY KEY DEFAULT 1 NOT NULL,
	"paused" boolean DEFAULT false NOT NULL,
	"paused_at" timestamp with time zone,
	"paused_by" integer,
	"pause_reason" varchar(300),
	"max_running_runs" integer DEFAULT 6 NOT NULL,
	"max_running_per_agent" integer DEFAULT 2 NOT NULL,
	"updated_by" integer,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "fleet_policy_paused_by_users_id_fk" FOREIGN KEY ("paused_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action,
	CONSTRAINT "fleet_policy_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action,
	CONSTRAINT "fleet_policy_singleton_check" CHECK ("id" = 1),
	CONSTRAINT "fleet_policy_limits_check" CHECK ("max_running_runs" between 1 and 20 and "max_running_per_agent" between 1 and 10)
);

-- Istruzioni mandate a una run in corso (issue #119)
DO $$ BEGIN
	CREATE TYPE "public"."run_message_status" AS ENUM('pending', 'delivered', 'dropped');
EXCEPTION
	WHEN duplicate_object THEN null;
END $$;

CREATE TABLE IF NOT EXISTS "run_messages" (
	"id" serial PRIMARY KEY NOT NULL,
	"run_id" integer NOT NULL,
	"user_id" integer,
	"content" text NOT NULL,
	"status" "run_message_status" DEFAULT 'pending' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"delivered_at" timestamp with time zone,
	CONSTRAINT "run_messages_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "run_messages_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action
);

CREATE INDEX IF NOT EXISTS "run_messages_run_id_status_idx" ON "run_messages" USING btree ("run_id","status");

-- Allegati nelle chat (issue #120)
ALTER TABLE "model_offers" ADD COLUMN IF NOT EXISTS "supports_vision" boolean;
ALTER TABLE "model_offers" ADD COLUMN IF NOT EXISTS "supports_pdf" boolean;

CREATE TABLE IF NOT EXISTS "chat_attachments" (
	"id" serial PRIMARY KEY NOT NULL,
	"user_id" integer NOT NULL,
	"conversation_kind" "instruction_conversation_kind" NOT NULL,
	"character_conversation_id" integer,
	"plan_conversation_id" integer,
	"team_chat_conversation_id" integer,
	"message_id" integer,
	"name" text NOT NULL,
	"content_type" text NOT NULL,
	"size_bytes" integer NOT NULL,
	"sha256" text NOT NULL,
	"content" bytea NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "chat_attachments_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "chat_attachments_character_conversation_id_character_conversations_id_fk" FOREIGN KEY ("character_conversation_id") REFERENCES "public"."character_conversations"("id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "chat_attachments_plan_conversation_id_plan_conversations_id_fk" FOREIGN KEY ("plan_conversation_id") REFERENCES "public"."plan_conversations"("id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "chat_attachments_team_chat_conversation_id_team_chat_conversations_id_fk" FOREIGN KEY ("team_chat_conversation_id") REFERENCES "public"."team_chat_conversations"("id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "chat_attachments_conversation_check" CHECK (
		("conversation_kind" = 'character' and "character_conversation_id" is not null and "plan_conversation_id" is null and "team_chat_conversation_id" is null)
		or ("conversation_kind" = 'plan_chat' and "plan_conversation_id" is not null and "character_conversation_id" is null and "team_chat_conversation_id" is null)
		or ("conversation_kind" = 'team_chat' and "team_chat_conversation_id" is not null and "character_conversation_id" is null and "plan_conversation_id" is null)
	)
);

CREATE INDEX IF NOT EXISTS "chat_attachments_character_idx" ON "chat_attachments" USING btree ("character_conversation_id");
CREATE INDEX IF NOT EXISTS "chat_attachments_plan_idx" ON "chat_attachments" USING btree ("plan_conversation_id");
CREATE INDEX IF NOT EXISTS "chat_attachments_team_chat_idx" ON "chat_attachments" USING btree ("team_chat_conversation_id");

-- Collaudo dei lavori (docs/migrations/2026-11-26-collaudo-rilascio.sql)

DO $$ BEGIN
  CREATE TYPE "public"."release_test_status" AS ENUM('queued', 'dispatching', 'running', 'done', 'failed', 'skipped', 'cancelled');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
DO $$ BEGIN
  CREATE TYPE "public"."release_test_outcome" AS ENUM('ok', 'problems', 'not_startable');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
DO $$ BEGIN
  CREATE TYPE "public"."release_test_mode" AS ENUM('full', 'relight');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
DO $$ BEGIN
  CREATE TYPE "public"."release_test_command_status" AS ENUM('pending', 'sent', 'done', 'failed', 'expired');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
DO $$ BEGIN
  CREATE TYPE "public"."release_test_file_kind" AS ENUM('video', 'screenshot');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
DO $$ BEGIN
  CREATE TYPE "public"."app_test_recipe_source" AS ENUM('agent', 'user');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

ALTER TABLE "apps" ADD COLUMN IF NOT EXISTS "test_recipe" jsonb;
ALTER TABLE "apps" ADD COLUMN IF NOT EXISTS "test_recipe_version" integer DEFAULT 0 NOT NULL;
ALTER TABLE "apps" ADD COLUMN IF NOT EXISTS "test_auto_fix" boolean DEFAULT false NOT NULL;
ALTER TABLE "team_works" ADD COLUMN IF NOT EXISTS "test_auto_rejects" integer DEFAULT 0 NOT NULL;

CREATE TABLE IF NOT EXISTS "release_tests" (
	"id" serial PRIMARY KEY NOT NULL,
	"app_id" integer NOT NULL,
	"work_id" integer NOT NULL,
	"instance_id" integer NOT NULL,
	"sha" text NOT NULL,
	"mode" "release_test_mode" DEFAULT 'full' NOT NULL,
	"status" "release_test_status" DEFAULT 'queued' NOT NULL,
	"outcome" "release_test_outcome",
	"report" text,
	"problems" jsonb,
	"not_testable" jsonb,
	"error" text,
	"code_hash" text,
	"code_expires_at" timestamp,
	"token_hash" text,
	"token_expires_at" timestamp,
	"lease_expires_at" timestamp,
	"agent_seen_at" timestamp,
	"github_run_id" text,
	"tunnel_url" text,
	"tunnel_until" timestamp,
	"ai_model_id" integer,
	"prompt_tokens" integer,
	"completion_tokens" integer,
	"cached_tokens" integer DEFAULT 0 NOT NULL,
	"cost_usd" numeric(12, 6),
	"created_at" timestamp DEFAULT now() NOT NULL,
	"started_at" timestamp,
	"finished_at" timestamp,
	CONSTRAINT "release_tests_app_id_apps_id_fk" FOREIGN KEY ("app_id") REFERENCES "public"."apps"("id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "release_tests_work_id_team_works_id_fk" FOREIGN KEY ("work_id") REFERENCES "public"."team_works"("id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "release_tests_instance_id_team_instances_id_fk" FOREIGN KEY ("instance_id") REFERENCES "public"."team_instances"("id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "release_tests_ai_model_id_ai_models_id_fk" FOREIGN KEY ("ai_model_id") REFERENCES "public"."ai_models"("id") ON DELETE set null ON UPDATE no action
);

-- Un solo collaudo lanciato o in corso per App (gli altri restano in coda)
CREATE UNIQUE INDEX IF NOT EXISTS "release_tests_one_active_per_app" ON "release_tests" USING btree ("app_id") WHERE "release_tests"."status" in ('dispatching', 'running');
CREATE INDEX IF NOT EXISTS "release_tests_status_created_idx" ON "release_tests" USING btree ("status", "created_at");
CREATE INDEX IF NOT EXISTS "release_tests_work_idx" ON "release_tests" USING btree ("work_id");

CREATE TABLE IF NOT EXISTS "release_test_steps" (
	"id" serial PRIMARY KEY NOT NULL,
	"test_id" integer NOT NULL,
	"position" integer NOT NULL,
	"type" text NOT NULL,
	"tool_name" text,
	"args" jsonb,
	"ok" boolean,
	"http_status" integer,
	"duration_ms" integer,
	"error" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "release_test_steps_test_id_release_tests_id_fk" FOREIGN KEY ("test_id") REFERENCES "public"."release_tests"("id") ON DELETE cascade ON UPDATE no action
);
CREATE INDEX IF NOT EXISTS "release_test_steps_test_id_position_idx" ON "release_test_steps" USING btree ("test_id", "position");

CREATE TABLE IF NOT EXISTS "release_test_commands" (
	"id" serial PRIMARY KEY NOT NULL,
	"test_id" integer NOT NULL,
	"kind" text NOT NULL,
	"args" jsonb,
	"status" "release_test_command_status" DEFAULT 'pending' NOT NULL,
	"output" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"sent_at" timestamp,
	"finished_at" timestamp,
	CONSTRAINT "release_test_commands_test_id_release_tests_id_fk" FOREIGN KEY ("test_id") REFERENCES "public"."release_tests"("id") ON DELETE cascade ON UPDATE no action
);
CREATE INDEX IF NOT EXISTS "release_test_commands_test_status_idx" ON "release_test_commands" USING btree ("test_id", "status");

CREATE TABLE IF NOT EXISTS "release_test_files" (
	"id" serial PRIMARY KEY NOT NULL,
	"test_id" integer NOT NULL,
	"kind" "release_test_file_kind" NOT NULL,
	"name" text NOT NULL,
	"content_type" text NOT NULL,
	"size" integer NOT NULL,
	"sha256" text NOT NULL,
	"content" bytea NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "release_test_files_test_id_release_tests_id_fk" FOREIGN KEY ("test_id") REFERENCES "public"."release_tests"("id") ON DELETE cascade ON UPDATE no action
);
CREATE INDEX IF NOT EXISTS "release_test_files_test_idx" ON "release_test_files" USING btree ("test_id");
CREATE INDEX IF NOT EXISTS "release_test_files_created_idx" ON "release_test_files" USING btree ("created_at");

CREATE TABLE IF NOT EXISTS "app_test_recipes" (
	"id" serial PRIMARY KEY NOT NULL,
	"app_id" integer NOT NULL,
	"version" integer NOT NULL,
	"recipe" jsonb NOT NULL,
	"source" "app_test_recipe_source" NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "app_test_recipes_app_version_unique" UNIQUE("app_id", "version"),
	CONSTRAINT "app_test_recipes_app_id_apps_id_fk" FOREIGN KEY ("app_id") REFERENCES "public"."apps"("id") ON DELETE cascade ON UPDATE no action
);

-- Relazioni tra i ruoli di una squadra (docs/migrations/2026-11-28-relazioni-ruoli.sql)
ALTER TABLE "team_template_versions" ADD COLUMN IF NOT EXISTS "links" jsonb DEFAULT '[]'::jsonb NOT NULL;
ALTER TABLE "team_instances" ADD COLUMN IF NOT EXISTS "links" jsonb DEFAULT '[]'::jsonb NOT NULL;

DO $$ BEGIN
  CREATE TYPE "public"."team_role_message_kind" AS ENUM('consult', 'note');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE TYPE "public"."team_role_message_status" AS ENUM('pending', 'answered', 'failed', 'delivered');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

CREATE TABLE IF NOT EXISTS "team_role_messages" (
	"id" serial PRIMARY KEY NOT NULL,
	"instance_id" integer NOT NULL,
	"from_task_id" integer,
	"from_role" text NOT NULL,
	"to_role" text NOT NULL,
	"kind" "team_role_message_kind" NOT NULL,
	"status" "team_role_message_status" DEFAULT 'pending' NOT NULL,
	"text" text NOT NULL,
	"answer" text,
	"error" text,
	"delivered_task_id" integer,
	"ai_model_id" integer,
	"prompt_tokens" integer,
	"completion_tokens" integer,
	"cached_tokens" integer DEFAULT 0 NOT NULL,
	"cost_usd" numeric(12, 6),
	"created_at" timestamp DEFAULT now() NOT NULL,
	"finished_at" timestamp,
	CONSTRAINT "team_role_messages_instance_id_team_instances_id_fk" FOREIGN KEY ("instance_id") REFERENCES "public"."team_instances"("id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "team_role_messages_from_task_id_team_tasks_id_fk" FOREIGN KEY ("from_task_id") REFERENCES "public"."team_tasks"("id") ON DELETE set null ON UPDATE no action,
	CONSTRAINT "team_role_messages_delivered_task_id_team_tasks_id_fk" FOREIGN KEY ("delivered_task_id") REFERENCES "public"."team_tasks"("id") ON DELETE set null ON UPDATE no action,
	CONSTRAINT "team_role_messages_ai_model_id_ai_models_id_fk" FOREIGN KEY ("ai_model_id") REFERENCES "public"."ai_models"("id") ON DELETE set null ON UPDATE no action
);

CREATE INDEX IF NOT EXISTS "team_role_messages_instance_idx" ON "team_role_messages" USING btree ("instance_id", "created_at");
CREATE INDEX IF NOT EXISTS "team_role_messages_pending_notes_idx" ON "team_role_messages" USING btree ("instance_id", "to_role") WHERE "kind" = 'note' AND "status" = 'pending';

-- Rilancio automatico della CI (docs/migrations/2026-12-17-rilancio-ci.sql)
ALTER TABLE "team_code_tasks" ADD COLUMN IF NOT EXISTS "ci_retried_sha" text;
ALTER TABLE "team_code_tasks" ADD COLUMN IF NOT EXISTS "ci_retried_at" timestamp;

-- Consolidamento del catalogo (docs/migrations/2026-12-20-catalogo-consolidamento.sql)
ALTER TABLE "model_offers" ADD COLUMN IF NOT EXISTS "last_seen_at" timestamp;

-- Squadre che non si fermano in silenzio (docs/migrations/2026-12-21-squadre-non-ferme.sql)
ALTER TABLE "team_code_tasks" ADD COLUMN IF NOT EXISTS "watch_failed_since" timestamp;
ALTER TABLE "team_code_tasks" ADD COLUMN IF NOT EXISTS "watch_error_notified" boolean DEFAULT false NOT NULL;
ALTER TABLE "team_works" ADD COLUMN IF NOT EXISTS "release_blocked_since" timestamp;
ALTER TABLE "team_works" ADD COLUMN IF NOT EXISTS "release_blocked_notified" boolean DEFAULT false NOT NULL;

-- Costo parziale (docs/migrations/2026-12-22-costo-parziale.sql)
ALTER TABLE "runs" ADD COLUMN IF NOT EXISTS "cost_partial" boolean DEFAULT false NOT NULL;
ALTER TABLE "team_tasks" ADD COLUMN IF NOT EXISTS "cost_partial" boolean DEFAULT false NOT NULL;
ALTER TABLE "team_turns" ADD COLUMN IF NOT EXISTS "cost_partial" boolean DEFAULT false NOT NULL;

-- Azioni scartate per coda piena (docs/migrations/2026-12-22-coda-piena-scartate.sql)
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "queue_full_drops" integer DEFAULT 0 NOT NULL;
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "queue_full_last_at" timestamp;

-- Inizio dell'esecuzione delle run (docs/migrations/2026-12-22-inizio-run.sql)
ALTER TABLE "runs" ADD COLUMN IF NOT EXISTS "started_at" timestamp;

-- Organizzazioni (docs/migrations/2026-12-22-organizzazioni.sql): tabelle, colonne di appartenenza e di proprietà, unicità per organizzazione.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'organization_role') THEN
    CREATE TYPE "public"."organization_role" AS ENUM('admin', 'member');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'organization_invite_kind') THEN
    CREATE TYPE "public"."organization_invite_kind" AS ENUM('member', 'platform_admin');
  END IF;
END $$;

ALTER TYPE "public"."pending_action_kind" ADD VALUE IF NOT EXISTS 'catalog_change';

CREATE TABLE IF NOT EXISTS "organizations" (
	"id" serial PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"slug" text NOT NULL,
	"monthly_budget_usd" numeric(12, 2),
	"created_by" integer,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "organizations_slug_unique" UNIQUE("slug"),
	CONSTRAINT "organizations_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action
);

CREATE TABLE IF NOT EXISTS "organization_members" (
	"id" serial PRIMARY KEY NOT NULL,
	"organization_id" integer NOT NULL,
	"user_id" integer NOT NULL,
	"role" "organization_role" DEFAULT 'member' NOT NULL,
	"added_by" integer,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "organization_members_org_user_unique" UNIQUE("organization_id", "user_id"),
	CONSTRAINT "organization_members_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "organization_members_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "organization_members_added_by_users_id_fk" FOREIGN KEY ("added_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action
);

CREATE TABLE IF NOT EXISTS "organization_invites" (
	"id" serial PRIMARY KEY NOT NULL,
	"kind" "organization_invite_kind" NOT NULL,
	"organization_id" integer,
	"email" text NOT NULL,
	"role" "organization_role" DEFAULT 'member' NOT NULL,
	"invited_by" integer,
	"expires_at" timestamp NOT NULL,
	"accepted_at" timestamp,
	"revoked_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "organization_invites_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action,
	CONSTRAINT "organization_invites_invited_by_users_id_fk" FOREIGN KEY ("invited_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action
);

CREATE UNIQUE INDEX IF NOT EXISTS "organization_invites_open_unique" ON "organization_invites" USING btree (coalesce("organization_id", 0), "email", "kind") WHERE "accepted_at" IS NULL AND "revoked_at" IS NULL;

ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "platform_admin" boolean DEFAULT false NOT NULL;
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "last_organization_id" integer REFERENCES "public"."organizations"("id") ON DELETE set null;

ALTER TABLE "apps" ADD COLUMN IF NOT EXISTS "organization_id" integer REFERENCES "public"."organizations"("id") ON DELETE restrict;
ALTER TABLE "skills" ADD COLUMN IF NOT EXISTS "organization_id" integer REFERENCES "public"."organizations"("id") ON DELETE restrict;
ALTER TABLE "team_templates" ADD COLUMN IF NOT EXISTS "organization_id" integer REFERENCES "public"."organizations"("id") ON DELETE restrict;
ALTER TABLE "github_installations" ADD COLUMN IF NOT EXISTS "organization_id" integer REFERENCES "public"."organizations"("id") ON DELETE restrict;
ALTER TABLE "ai_accounts" ADD COLUMN IF NOT EXISTS "organization_id" integer REFERENCES "public"."organizations"("id") ON DELETE restrict;
ALTER TABLE "api_tokens" ADD COLUMN IF NOT EXISTS "organization_id" integer REFERENCES "public"."organizations"("id") ON DELETE restrict;
ALTER TABLE "api_tokens" ADD COLUMN IF NOT EXISTS "app_id" integer REFERENCES "public"."apps"("id") ON DELETE cascade;
ALTER TABLE "oauth_grants" ADD COLUMN IF NOT EXISTS "organization_id" integer REFERENCES "public"."organizations"("id") ON DELETE restrict;
ALTER TABLE "team_instances" ADD COLUMN IF NOT EXISTS "organization_id" integer REFERENCES "public"."organizations"("id") ON DELETE restrict;
ALTER TABLE "team_instances" ADD COLUMN IF NOT EXISTS "transfer_to_user_id" integer REFERENCES "public"."users"("id") ON DELETE set null;
-- Pausa della squadra decisa dall'admin (o da chi la guida): niente turni né compiti nuovi finché non riprende
ALTER TABLE "team_instances" ADD COLUMN IF NOT EXISTS "paused_at" timestamp;
ALTER TABLE "team_instances" ADD COLUMN IF NOT EXISTS "paused_by" integer REFERENCES "public"."users"("id") ON DELETE set null;
ALTER TABLE "runs" ADD COLUMN IF NOT EXISTS "organization_id" integer REFERENCES "public"."organizations"("id") ON DELETE restrict;
ALTER TABLE "runs" ADD COLUMN IF NOT EXISTS "started_by_user_id" integer REFERENCES "public"."users"("id") ON DELETE set null;
ALTER TABLE "runs" ADD COLUMN IF NOT EXISTS "started_by_token_id" integer REFERENCES "public"."api_tokens"("id") ON DELETE set null;
ALTER TABLE "pending_actions" ADD COLUMN IF NOT EXISTS "organization_id" integer REFERENCES "public"."organizations"("id") ON DELETE restrict;
ALTER TABLE "agent_triggers" ADD COLUMN IF NOT EXISTS "organization_id" integer REFERENCES "public"."organizations"("id") ON DELETE restrict;
ALTER TABLE "analyses" ADD COLUMN IF NOT EXISTS "organization_id" integer REFERENCES "public"."organizations"("id") ON DELETE restrict;
ALTER TABLE "bug_reports" ADD COLUMN IF NOT EXISTS "organization_id" integer REFERENCES "public"."organizations"("id") ON DELETE restrict;
ALTER TABLE "audit_events" ADD COLUMN IF NOT EXISTS "organization_id" integer REFERENCES "public"."organizations"("id") ON DELETE restrict;
ALTER TABLE "character_conversations" ADD COLUMN IF NOT EXISTS "organization_id" integer REFERENCES "public"."organizations"("id") ON DELETE set null;
ALTER TABLE "character_messages" ADD COLUMN IF NOT EXISTS "organization_id" integer REFERENCES "public"."organizations"("id") ON DELETE set null;

-- Indici per gli elenchi filtrati per organizzazione (orgScope) sulle tabelle con la copia di organization_id
CREATE INDEX IF NOT EXISTS "runs_organization_idx" ON "runs" USING btree ("organization_id");
CREATE INDEX IF NOT EXISTS "pending_actions_organization_idx" ON "pending_actions" USING btree ("organization_id");
CREATE INDEX IF NOT EXISTS "audit_events_organization_idx" ON "audit_events" USING btree ("organization_id");
CREATE INDEX IF NOT EXISTS "analyses_organization_idx" ON "analyses" USING btree ("organization_id");
CREATE INDEX IF NOT EXISTS "team_instances_organization_idx" ON "team_instances" USING btree ("organization_id");
CREATE INDEX IF NOT EXISTS "agent_triggers_organization_idx" ON "agent_triggers" USING btree ("organization_id");
CREATE INDEX IF NOT EXISTS "bug_reports_organization_idx" ON "bug_reports" USING btree ("organization_id");

-- Un account AI è personale (user_id) o dell'organizzazione (organization_id), mai entrambi né nessuno.
-- Unica eccezione: il vecchio account del gateway dismesso (provider system_gateway), senza proprietario finché non lo toglie lo script -post di pulizia.
-- NOT VALID: non riesamina le righe esistenti, vale per le scritture nuove.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ai_accounts_owner_check') THEN
    ALTER TABLE "ai_accounts" ADD CONSTRAINT "ai_accounts_owner_check" CHECK ("provider" = 'system_gateway' OR ("user_id" IS NULL) <> ("organization_id" IS NULL)) NOT VALID;
  END IF;
END $$;

-- Unicità per organizzazione (coalesce: le righe senza organizzazione, finché lo script -post non la rende obbligatoria, restano uniche fra loro): il codice di una skill e (indice nuovo accanto al vecchio, che lo script -post toglie) il nome dei modelli di squadra non archiviati
ALTER TABLE "skills" DROP CONSTRAINT IF EXISTS "skills_code_unique";
CREATE UNIQUE INDEX IF NOT EXISTS "skills_org_code_unique" ON "skills" USING btree (coalesce("organization_id", 0), "code");
CREATE UNIQUE INDEX IF NOT EXISTS "team_templates_org_name_active_unique" ON "team_templates" USING btree (coalesce("organization_id", 0), "name") WHERE "team_templates"."archived" = false;

-- Come lo script -post (docs/migrations/2026-12-22-organizzazioni-post.sql), per lo schema dei test: il nome del modello è unico per organizzazione
DROP INDEX IF EXISTS "team_templates_name_active_unique";
