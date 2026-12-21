-- Azioni scartate per «Da confermare» piena (revisione, voce I20): conteggio per utente dell'episodio in corso e
-- ultimo scarto. Additiva e idempotente, la applica il deploy.
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "queue_full_drops" integer DEFAULT 0 NOT NULL;
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "queue_full_last_at" timestamp;
