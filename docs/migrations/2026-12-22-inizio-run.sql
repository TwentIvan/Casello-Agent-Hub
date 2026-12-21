-- Inizio dell'esecuzione delle run (revisione del 18 dicembre 2026, B1): la pulizia periodica del lavoro interrotto chiude
-- le run `running` o `awaiting_client` partite da oltre la soglia (`RUN_STALE_MS`), contando dall'inizio dell'esecuzione e
-- non dalla creazione (una run può restare a lungo in coda). Null per le run partite prima: vale `created_at`.
-- Additiva e idempotente: la applica il deploy.
ALTER TABLE "runs" ADD COLUMN IF NOT EXISTS "started_at" timestamp;
