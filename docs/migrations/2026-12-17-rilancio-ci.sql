-- Rilancio automatico della CI fallita per la rete o il runner, una volta per testa della PR.
-- Additiva e idempotente: la applica il deploy.
ALTER TABLE "team_code_tasks" ADD COLUMN IF NOT EXISTS "ci_retried_sha" text;
ALTER TABLE "team_code_tasks" ADD COLUMN IF NOT EXISTS "ci_retried_at" timestamp;
