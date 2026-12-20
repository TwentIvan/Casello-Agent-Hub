-- Squadre che non si fermano in silenzio: da quando la sorveglianza di una PR, o la voce «Porta in produzione» di un
-- lavoro, non riesce (errore persistente di GitHub, coda piena), e se l'avviso nel bollettino è già stato dato.
-- Additiva e idempotente: la applica il deploy.
ALTER TABLE "team_code_tasks" ADD COLUMN IF NOT EXISTS "watch_failed_since" timestamp;
ALTER TABLE "team_code_tasks" ADD COLUMN IF NOT EXISTS "watch_error_notified" boolean DEFAULT false NOT NULL;
ALTER TABLE "team_works" ADD COLUMN IF NOT EXISTS "release_blocked_since" timestamp;
ALTER TABLE "team_works" ADD COLUMN IF NOT EXISTS "release_blocked_notified" boolean DEFAULT false NOT NULL;
