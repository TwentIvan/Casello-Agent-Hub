-- Consolidamento del catalogo dei modelli: quando un'offerta è stata vista l'ultima volta nelle fonti.
-- Additiva e idempotente: la applica il deploy.
ALTER TABLE "model_offers" ADD COLUMN IF NOT EXISTS "last_seen_at" timestamp;
