-- Costo parziale: il costo salvato di una run, di un compito o di un turno del capo è un minimo (una chiamata senza
-- prezzo o interrotta in volo). Falso anche quando il costo è null («senza prezzo»).
-- Additiva e idempotente: la applica il deploy.
ALTER TABLE "runs" ADD COLUMN IF NOT EXISTS "cost_partial" boolean DEFAULT false NOT NULL;
ALTER TABLE "team_tasks" ADD COLUMN IF NOT EXISTS "cost_partial" boolean DEFAULT false NOT NULL;
ALTER TABLE "team_turns" ADD COLUMN IF NOT EXISTS "cost_partial" boolean DEFAULT false NOT NULL;
