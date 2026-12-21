-- Organizzazioni (tappa 1), parte distruttiva: da applicare a mano su Neon DOPO il deploy (psql -v ON_ERROR_STOP=1 -f),
-- quando nessuna riga è senza organizzazione. Il deploy NON lo applica da solo.
-- Il controllo interrompe lo script se resta una riga null.

DO $$
DECLARE
  t text;
  n bigint;
BEGIN
  FOREACH t IN ARRAY ARRAY['apps', 'skills', 'team_templates', 'github_installations', 'api_tokens', 'oauth_grants',
    'team_instances', 'runs', 'pending_actions', 'agent_triggers', 'analyses', 'bug_reports', 'audit_events']
  LOOP
    EXECUTE format('SELECT count(*) FROM %I WHERE organization_id IS NULL', t) INTO n;
    IF n > 0 THEN
      RAISE EXCEPTION 'la tabella % ha % righe senza organizzazione: sistemale prima di applicare lo script', t, n;
    END IF;
  END LOOP;
END $$;

ALTER TABLE "apps" ALTER COLUMN "organization_id" SET NOT NULL;
ALTER TABLE "skills" ALTER COLUMN "organization_id" SET NOT NULL;
ALTER TABLE "team_templates" ALTER COLUMN "organization_id" SET NOT NULL;
ALTER TABLE "github_installations" ALTER COLUMN "organization_id" SET NOT NULL;
ALTER TABLE "api_tokens" ALTER COLUMN "organization_id" SET NOT NULL;
ALTER TABLE "oauth_grants" ALTER COLUMN "organization_id" SET NOT NULL;
ALTER TABLE "team_instances" ALTER COLUMN "organization_id" SET NOT NULL;
ALTER TABLE "runs" ALTER COLUMN "organization_id" SET NOT NULL;
ALTER TABLE "pending_actions" ALTER COLUMN "organization_id" SET NOT NULL;
ALTER TABLE "agent_triggers" ALTER COLUMN "organization_id" SET NOT NULL;
ALTER TABLE "analyses" ALTER COLUMN "organization_id" SET NOT NULL;
ALTER TABLE "bug_reports" ALTER COLUMN "organization_id" SET NOT NULL;
-- audit_events resta nullable: le azioni fuori da un'organizzazione (accesso, amministrazione della piattaforma) non ne hanno una

-- Il vecchio indice del nome dei modelli di squadra (solo nome) impedisce lo stesso nome in organizzazioni diverse
DROP INDEX IF EXISTS "team_templates_name_active_unique";

-- Convalida del vincolo dei proprietari degli account AI sulle righe esistenti (il vecchio gateway è esentato dal vincolo stesso)
ALTER TABLE "ai_accounts" VALIDATE CONSTRAINT "ai_accounts_owner_check";
