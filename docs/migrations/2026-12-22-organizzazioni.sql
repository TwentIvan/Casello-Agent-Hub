-- Organizzazioni (tappa 1): tabelle, colonne di appartenenza e di proprietà, unicità per organizzazione.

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
-- Conversazioni dei personaggi: organizzazione in cui lavora il personaggio (quella della richiesta; per il filo di Alfred l'ultima da cui l'utente ha scritto)
ALTER TABLE "character_conversations" ADD COLUMN IF NOT EXISTS "organization_id" integer REFERENCES "public"."organizations"("id") ON DELETE set null;
-- Messaggi dei personaggi: organizzazione da cui l'utente ha scritto (il messaggio messo in coda con «Accoda» parte con quella)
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

-- Organizzazione iniziale: tutte le righe esistenti ne fanno parte (nome modificabile; l'avvio promuove ad admin le email di ALLOWED_EMAILS).
INSERT INTO "organizations" ("name", "slug")
SELECT 'Fantamister', 'fantamister' WHERE NOT EXISTS (SELECT 1 FROM "organizations");

-- Tutti gli utenti esistenti ne diventano membri (solo alla prima applicazione, con una sola organizzazione)
INSERT INTO "organization_members" ("organization_id", "user_id", "role")
SELECT (SELECT min("id") FROM "organizations"), u."id", 'member'
FROM "users" u
WHERE (SELECT count(*) FROM "organizations") = 1
ON CONFLICT ("organization_id", "user_id") DO NOTHING;

UPDATE "apps" SET "organization_id" = (SELECT min("id") FROM "organizations") WHERE "organization_id" IS NULL;
UPDATE "skills" SET "organization_id" = (SELECT min("id") FROM "organizations") WHERE "organization_id" IS NULL;
UPDATE "team_templates" SET "organization_id" = (SELECT min("id") FROM "organizations") WHERE "organization_id" IS NULL;
UPDATE "github_installations" SET "organization_id" = (SELECT min("id") FROM "organizations") WHERE "organization_id" IS NULL;
UPDATE "api_tokens" SET "organization_id" = (SELECT min("id") FROM "organizations") WHERE "organization_id" IS NULL;
UPDATE "oauth_grants" SET "organization_id" = (SELECT min("id") FROM "organizations") WHERE "organization_id" IS NULL;
UPDATE "team_instances" SET "organization_id" = (SELECT min("id") FROM "organizations") WHERE "organization_id" IS NULL;
UPDATE "runs" SET "organization_id" = (SELECT min("id") FROM "organizations") WHERE "organization_id" IS NULL;
UPDATE "pending_actions" SET "organization_id" = (SELECT min("id") FROM "organizations") WHERE "organization_id" IS NULL;
UPDATE "agent_triggers" SET "organization_id" = (SELECT min("id") FROM "organizations") WHERE "organization_id" IS NULL;
UPDATE "analyses" SET "organization_id" = (SELECT min("id") FROM "organizations") WHERE "organization_id" IS NULL;
UPDATE "bug_reports" SET "organization_id" = (SELECT min("id") FROM "organizations") WHERE "organization_id" IS NULL;
UPDATE "audit_events" SET "organization_id" = (SELECT min("id") FROM "organizations") WHERE "organization_id" IS NULL;
UPDATE "character_conversations" SET "organization_id" = (SELECT min("id") FROM "organizations") WHERE "organization_id" IS NULL;
-- ai_accounts: gli account esistenti sono tutti personali (user_id valorizzato), organization_id resta null
