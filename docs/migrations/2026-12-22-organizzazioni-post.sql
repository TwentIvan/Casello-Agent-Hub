-- Organizzazioni (tappa 1), parte distruttiva: da applicare a mano su Neon DOPO il deploy (psql -v ON_ERROR_STOP=1 -f),
-- quando nessuna riga è senza organizzazione. Il deploy NON lo applica da solo.
--
-- 1. Riallineamento: durante il deploy il container vecchio, acceso insieme al nuovo, può aver scritto righe senza
--    organizzazione. Se esiste una sola organizzazione sono sue e lo script le assegna; con più organizzazioni non
--    indovina e il controllo che segue interrompe lo script (le righe vanno sistemate a mano).
-- 2. Controllo: lo script si ferma se resta una riga senza organizzazione nelle tabelle che diventano obbligatorie.
--    audit_events resta fuori: accessi e azioni della piattaforma non hanno un'organizzazione per scelta.
--    I token dei nodi (api_tokens.node_id) non hanno organizzazione: il nodo è personale.

DO $$
DECLARE
  t text;
  n bigint;
  only_org integer;
BEGIN
  IF (SELECT count(*) FROM organizations) = 1 THEN
    SELECT id INTO only_org FROM organizations;
    FOREACH t IN ARRAY ARRAY['apps', 'skills', 'team_templates', 'github_installations', 'oauth_grants',
      'team_instances', 'runs', 'pending_actions', 'agent_triggers', 'analyses', 'bug_reports']
    LOOP
      EXECUTE format('UPDATE %I SET organization_id = $1 WHERE organization_id IS NULL', t) USING only_org;
      GET DIAGNOSTICS n = ROW_COUNT;
      IF n > 0 THEN
        RAISE NOTICE 'tabella %: % righe assegnate all''unica organizzazione', t, n;
      END IF;
    END LOOP;
    UPDATE api_tokens SET organization_id = only_org WHERE organization_id IS NULL AND node_id IS NULL;
    GET DIAGNOSTICS n = ROW_COUNT;
    IF n > 0 THEN
      RAISE NOTICE 'tabella api_tokens: % righe assegnate all''unica organizzazione', n;
    END IF;
  END IF;

  FOREACH t IN ARRAY ARRAY['apps', 'skills', 'team_templates', 'github_installations', 'oauth_grants',
    'team_instances', 'runs', 'pending_actions', 'agent_triggers', 'analyses', 'bug_reports']
  LOOP
    EXECUTE format('SELECT count(*) FROM %I WHERE organization_id IS NULL', t) INTO n;
    IF n > 0 THEN
      RAISE EXCEPTION 'la tabella % ha % righe senza organizzazione: sistemale prima di applicare lo script', t, n;
    END IF;
  END LOOP;
  SELECT count(*) INTO n FROM api_tokens WHERE organization_id IS NULL AND node_id IS NULL;
  IF n > 0 THEN
    RAISE EXCEPTION 'la tabella api_tokens ha % token personali senza organizzazione: sistemali prima di applicare lo script', n;
  END IF;
END $$;

ALTER TABLE "apps" ALTER COLUMN "organization_id" SET NOT NULL;
ALTER TABLE "skills" ALTER COLUMN "organization_id" SET NOT NULL;
ALTER TABLE "team_templates" ALTER COLUMN "organization_id" SET NOT NULL;
ALTER TABLE "github_installations" ALTER COLUMN "organization_id" SET NOT NULL;
ALTER TABLE "oauth_grants" ALTER COLUMN "organization_id" SET NOT NULL;
ALTER TABLE "team_instances" ALTER COLUMN "organization_id" SET NOT NULL;
ALTER TABLE "runs" ALTER COLUMN "organization_id" SET NOT NULL;
ALTER TABLE "pending_actions" ALTER COLUMN "organization_id" SET NOT NULL;
ALTER TABLE "agent_triggers" ALTER COLUMN "organization_id" SET NOT NULL;
ALTER TABLE "analyses" ALTER COLUMN "organization_id" SET NOT NULL;
ALTER TABLE "bug_reports" ALTER COLUMN "organization_id" SET NOT NULL;
-- api_tokens: un token personale ha sempre l'organizzazione, un token di nodo no (abbinare un Mac o rigenerarne il token non la scrive)
ALTER TABLE "api_tokens" DROP CONSTRAINT IF EXISTS "api_tokens_owner_check";
ALTER TABLE "api_tokens" ADD CONSTRAINT "api_tokens_owner_check" CHECK ("node_id" IS NOT NULL OR "organization_id" IS NOT NULL);
-- audit_events, character_conversations e character_messages restano nullable

-- Il vecchio indice del nome dei modelli di squadra (solo nome) impedisce lo stesso nome in organizzazioni diverse
DROP INDEX IF EXISTS "team_templates_name_active_unique";

-- Convalida del vincolo dei proprietari degli account AI sulle righe esistenti (il vecchio gateway è esentato dal vincolo stesso)
ALTER TABLE "ai_accounts" VALIDATE CONSTRAINT "ai_accounts_owner_check";
