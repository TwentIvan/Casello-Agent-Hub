# Organizzazioni e permessi (tappa 1) — piano d'implementazione

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** i dati di Botcave appartengono a un'organizzazione; i membri vedono e fanno solo ciò che il loro ruolo consente (B6 e B8 della revisione).

**Architecture:** tabelle `organizations`, `organization_members`, `organization_invites`; colonna `organization_id` sugli oggetti radice e copie
sulle tabelle filtrate spesso; `requireAuth` mette organizzazione e ruolo in `req.auth`; ogni lettura passa da `orgScope`, ogni oggetto singolo da
`requireOrgObject`, ogni decisione da `can()` in `lib/org/`; un test di copertura impedisce route senza controllo. Le API minime di organizzazioni,
membri, inviti e piattaforma nascono qui; la console arriva nella tappa 3.

**Tech Stack:** Express 5, Drizzle ORM su Postgres (Neon; test con PGlite), OpenAPI + Orval, Vitest.

**Spec:** `docs/superpowers/specs/2026-12-21-botcave-organizzazioni-design.md` (sezioni 4–8, 10, 11, 13 tappa 1).

## Global Constraints

- Commenti, messaggi e documentazione in italiano; identificatori in inglese; messaggi d'errore fissi in `ORG_MESSAGES`, mai nomi di oggetti di altre organizzazioni.
- `corepack pnpm` (il `pnpm` nudo non c'è). Test: `corepack pnpm --filter @workspace/api-server exec vitest run <file>`; Postgres in memoria condiviso tra i file: ogni test pulisce le proprie righe.
- Contract-first: ogni route nuova o campo nuovo prima in `lib/api-spec/openapi.yaml`, poi `corepack pnpm --filter @workspace/api-spec run codegen`; i file generati non si toccano a mano.
- Migrazione additiva e idempotente `docs/migrations/2026-12-22-organizzazioni.sql` (applicata dal deploy), riportata in `docs/schema-casello.sql`; i `NOT NULL` vanno in `docs/migrations/2026-12-22-organizzazioni-post.sql`, che NON si applica da solo.
- `apps.slug` resta unico globale; `skills.code` e nomi dei modelli di squadra non archiviati unici per organizzazione.
- Ruoli: `admin`, `member`. Oggetto non visibile → 404; visibile ma non modificabile → 403.
- `ALLOWED_EMAILS`: solo semina degli amministratori della piattaforma all'avvio; non toglie mai nessuno.
- Una riga senza `organization_id` (prima dello script `-post`) è invisibile a tutti.
- Ogni task chiude con `corepack pnpm -w run typecheck:libs` e `corepack pnpm --filter @workspace/api-server exec tsc --noEmit -p .` verdi.

## Review Focus

- Utente con due organizzazioni e un token creato nella prima: dopo il cambio d'organizzazione attiva in sessione il token deve continuare a vedere solo la prima (Task 4).
- Membro tolto dall'organizzazione con una squadra attiva: la squadra resta, i suoi token e la sua sessione smettono di vedere l'organizzazione, l'admin la vede e la chiude (Task 4, Task 7).
- Giri in background che creano righe (inneschi, ciclo di evoluzione, segnalazioni dei bug, nuova app da zero): la riga nuova eredita l'organizzazione dal genitore, mai null (Task 9).
- Plugin incorporato su un'App ospite di un'organizzazione di cui l'utente non è membro: 404 su tutto, non 500 (Task 4).
- Utente che esisteva prima della migrazione ma non è in `ALLOWED_EMAILS`: al login entra come membro dell'organizzazione iniziale (Task 3).

---

### Task 1: schema e migrazione

**Files:**
- Create: `lib/db/src/schema/organizations.ts` (tre tabelle, enum `organization_role` = `admin|member`, enum `organization_invite_kind` = `member|platform_admin`); valore `catalog_change` di `pending_action_kind` (`ALTER TYPE … ADD VALUE IF NOT EXISTS`, fuori da una transazione esplicita)
- Modify: `lib/db/src/schema/index.ts`, `users.ts` (`platformAdmin`, `lastOrganizationId`), `apps.ts`, `skills.ts`, `team-templates.ts`, `github-installations.ts`, `ai-accounts.ts`, `api-tokens.ts` (`organizationId`, `appId`), `oauth.ts` (`oauth_grants.organizationId`), `team-instances.ts` (`organizationId`, `transferToUserId`), `runs.ts` (`organizationId`, `startedByUserId`, `startedByTokenId`), `pending-actions.ts`, `agent-triggers.ts`, `analyses.ts`, `bug-reports.ts`, `audit-events.ts`
- Create: `docs/migrations/2026-12-22-organizzazioni.sql`, `docs/migrations/2026-12-22-organizzazioni-post.sql`
- Modify: `docs/schema-casello.sql` (in fondo)
- Test: `artifacts/api-server/test/migration-organizzazioni.test.ts`

**Interfaces:**
- Produces: `organizationsTable`, `organizationMembersTable`, `organizationInvitesTable`, tipi `Organization`, `OrganizationRole`; colonne `organizationId` (nullable) sulle tabelle elencate; `ai_accounts` con `userId` nullable e CHECK `ai_accounts_owner_check` (`(user_id IS NULL) <> (organization_id IS NULL)`).

- [ ] **Step 1: test della migrazione** — applica `docs/schema-casello.sql` senza le righe nuove, inserisce un utente, un'App, una skill, una squadra, una run; applica la migrazione due volte. Asserzioni: esiste una sola organizzazione «Fantamister» con slug `fantamister`; ogni riga di `apps`, `skills`, `team_templates`, `github_installations`, `ai_accounts` (con `user_id` già valorizzato: `organization_id` resta null per gli account personali), `api_tokens`, `oauth_grants`, `team_instances`, `runs`, `pending_actions`, `agent_triggers`, `analyses`, `bug_reports`, `audit_events` ha `organization_id` = quella; l'utente è `member`; `skills.code` duplicato in due organizzazioni è ammesso, nella stessa no.
- [ ] **Step 2:** eseguire il test → FAIL (tabelle mancanti).
- [ ] **Step 3: scrivere la migrazione** — `CREATE TABLE IF NOT EXISTS`, `ADD COLUMN IF NOT EXISTS`, l'organizzazione iniziale con `INSERT … WHERE NOT EXISTS (SELECT 1 FROM organizations)`, gli `UPDATE … SET organization_id = (SELECT min(id) FROM organizations) WHERE organization_id IS NULL` (per `ai_accounts` solo dove `user_id IS NULL`, cioè mai oggi), i membri per ogni utente, le copie di `runs`/`pending_actions` ecc. ricavate dall'App o dalla squadra dove esistono; unicità: `DROP CONSTRAINT IF EXISTS skills_code_unique` e indice unico `(organization_id, code)`; per i modelli di squadra ricreare `team_templates_name_active_unique` su `(organization_id, name)`. Lo script `-post` mette `NOT NULL` e controlla prima (`DO $$ … RAISE EXCEPTION` se resta una riga null).
- [ ] **Step 4:** test → PASS; `migrations-auto.test.ts` → PASS (il file nuovo è additivo).
- [ ] **Step 5: commit** `feat(casello): tabelle e migrazione delle organizzazioni`

### Task 2: permessi (`lib/org/`)

**Files:**
- Create: `artifacts/api-server/src/lib/org/types.ts`, `permissions.ts`, `messages.ts`
- Test: `artifacts/api-server/src/lib/org/permissions.test.ts`

**Interfaces:**
- Produces:
  - `type OrgRole = "admin" | "member"`; `interface OrgActor { userId: number; organizationId: number; role: OrgRole; channel: "session" | "token" | "embed" | "run" }`
  - `type OrgAction = "view" | "use" | "edit" | "edit_secrets" | "run" | "guide" | "close" | "decide" | "manage_members"`
  - `type OrgObject = { type: "app" | "agent" | "tool" | "skill" | "team_template" | "trigger"; organizationId: number; createdBy?: number | null } | { type: "team"; organizationId: number; createdBy: number | null; activatedBy: number | null; status: string } | { type: "run"; organizationId: number; startedByUserId: number | null; triggerCreatedBy: number | null } | { type: "pending_action"; organizationId: number; userId: number } | { type: "bug_report"; organizationId: number; teamGuideId: number | null }`
  - `can(actor: OrgActor, action: OrgAction, object: OrgObject): "allow" | "hidden" | "forbidden"` (pura)
  - `ORG_MESSAGES` con almeno: `teamGuide(name)`, `catalogAdminOnly`, `secretsConsoleOnly`, `notMember`, `invited`, `lastAdmin`, `lastPlatformAdmin`

- [ ] **Step 1: test di `can()`**, una `it` per riga della tabella 6.2 della spec, per esempio: membro + `edit` su `agent` → `forbidden`; membro + `view` su `team` attivata da un altro → `hidden`; admin + `guide` su `team` altrui → `forbidden`, + `close` → `allow`; membro + `decide` su `pending_action` di un altro → `hidden`; admin + `decide` su `pending_action` altrui → `forbidden`, + `view` → `allow`; `edit_secrets` con `channel: "token"` → `forbidden` anche per l'admin; oggetto di un'altra organizzazione → `hidden` per tutti.
- [ ] **Step 2:** test → FAIL.
- [ ] **Step 3:** implementare `can` come tabella esplicita (nessuna regola implicita: un'azione non elencata per un tipo vale `forbidden`).
- [ ] **Step 4:** test → PASS.
- [ ] **Step 5: commit** `feat(casello): permessi per organizzazione`

### Task 3: ingresso, inviti e amministratori della piattaforma

**Files:**
- Create: `artifacts/api-server/src/lib/org/membership.ts`, `invites.ts`, `platform.ts`
- Modify: `artifacts/api-server/src/lib/users.ts` (`resolveLogin`), `lib/auth.ts` (callback Google, `sessionUserAllowed`), `lib/github/oauth-routes.ts`, `src/index.ts` (semina all'avvio)
- Modify: `lib/api-spec/openapi.yaml` + codegen; Create: `artifacts/api-server/src/routes/organizations.ts`, `routes/platform.ts`; Modify: `routes/index.ts`
- Test: `lib/org/membership.test.ts`, `lib/org/invites.test.ts`, `routes/organizations.test.ts`, `routes/platform.test.ts`

**Interfaces:**
- Produces:
  - `listMemberships(userId): Promise<{ organizationId: number; role: OrgRole; name: string; slug: string }[]>`
  - `membership(userId, organizationId): Promise<OrgRole | null>`
  - `acceptPendingInvites(userId, emails: string[]): Promise<number>` (accetta gli inviti aperti per email verificate; registro delle azioni)
  - `canEnter(userId): Promise<boolean>` (membro di almeno un'organizzazione o amministratore della piattaforma)
  - `seedPlatformAdmins(emails: string[]): Promise<void>` (avvio: promuove o crea inviti `platform_admin` senza scadenza; promuove anche ad `admin` dell'organizzazione iniziale chi ne è membro)
  - Route (solo sessione): `GET /api/account/organizations`, `POST /api/account/organizations/:id/activate`, `GET|POST /api/organizations/current/members`, `PATCH|DELETE /api/organizations/current/members/:userId`, `GET|POST /api/organizations/current/invites`, `DELETE /api/organizations/current/invites/:id`; piattaforma: `GET|POST /api/platform/organizations` (POST `{name, slug, adminEmail}`), `GET|POST /api/platform/admins`, `DELETE /api/platform/admins/:userId`
  - `req.session.currentOrganizationId?: number`

- [ ] **Step 1: test** — login di un'email con invito aperto → membro col ruolo dell'invito, invito `accepted_at`; login senza appartenenza né invito → 403 «account non abilitato: chiedi un invito»; utente già membro entra; `seedPlatformAdmins(["a@x"])` su utente esistente → `platform_admin` e admin dell'organizzazione iniziale; non toglie chi non è nella lista; togliere l'ultimo admin dell'organizzazione → 409 `lastAdmin`; togliere l'ultimo amministratore della piattaforma → 409 `lastPlatformAdmin`; un membro chiama le route dei membri in scrittura → 403; un non amministratore della piattaforma chiama `/api/platform/*` → 404; invito scade dopo 7 giorni.
- [ ] **Step 2:** test → FAIL.
- [ ] **Step 3:** implementare; `isAllowed` resta solo per la semina; `resolveLogin` non rifiuta più per email: decide `canEnter` dopo `acceptPendingInvites`. La sessione riceve `currentOrganizationId` = `users.last_organization_id` se ancora membro, altrimenti la prima; `activate` lo aggiorna e scrive `last_organization_id`. Eventi nel registro: `org.member.add|update|remove`, `org.invite.create|revoke|accept`, `platform.admin.add|remove`, `platform.org.create`, `org.activate`.
- [ ] **Step 4:** test → PASS.
- [ ] **Step 5: commit** `feat(casello): ingresso con inviti e amministratori della piattaforma`

### Task 4: contesto dell'organizzazione in ogni richiesta

**Files:**
- Modify: `artifacts/api-server/src/lib/auth.ts` (`requireAuth`, tipo `req.auth`), `lib/api-tokens.ts` (`createApiToken` con `organizationId`, `appId` obbligatorio per l'ambito `runs`), `lib/oauth/authorize.ts`/`tokens.ts`/`grants.ts` (organizzazione del collegamento), `lib/mcp/auth.ts`, `routes/api-tokens.ts` (`appId` nel corpo per `runs`) + OpenAPI
- Test: `lib/auth-org.test.ts`

**Interfaces:**
- Consumes: `membership` (Task 3)
- Produces: `req.auth.organizationId: number`, `req.auth.role: OrgRole`, `req.auth.appId?: number` (token `runs`); `orgActor(req): OrgActor`

- [ ] **Step 1: test** — sessione con organizzazione attiva → `req.auth.organizationId` giusto; utente tolto dall'organizzazione attiva ma membro di un'altra → la sessione passa all'altra; non più membro di nessuna → 401; token creato nell'organizzazione A vale per A anche dopo il cambio d'organizzazione attiva; utente tolto da A → il token risponde 401; collegamento OAuth dell'app Claude legato all'organizzazione attiva al consenso; pannello incorporato: organizzazione dell'App ospite, utente non membro → 404 sulle route dell'embed; token `runs` senza `appId` alla creazione → 400.
- [ ] **Step 2:** test → FAIL.
- [ ] **Step 3:** implementare; il controllo di I2 (cache di 60 s) diventa «membro dell'organizzazione» con la stessa cache, chiave `(userId, organizationId)`.
- [ ] **Step 4:** test → PASS; rieseguire `auth.test.ts`, `auth-agent-scope.test.ts`, `token-access.test.ts`, test di OAuth ed embed → PASS (aggiornare le fixture: ogni utente di test diventa membro di un'organizzazione con un helper `test/org-fixtures.ts`: `createOrgWithMember(role)`).
- [ ] **Step 5: commit** `feat(casello): organizzazione e ruolo in ogni richiesta`

### Task 5: `orgScope`, `requireOrgObject` e test di copertura

**Files:**
- Create: `artifacts/api-server/src/lib/org/scope.ts`, `lib/org/route-guards.ts`
- Test: `lib/org/scope.test.ts`, `test/org-route-coverage.test.ts`

**Interfaces:**
- Consumes: `can`, `orgActor`
- Produces:
  - `loadOrgObject(type, id): Promise<OrgObject & { id: number } | null>` (una query per tipo, con i campi che `can` usa)
  - `requireOrgObject(req, res, type, id, action): Promise<(OrgObject & { id: number }) | null>` (risponde 404/403 e restituisce null)
  - `orgScope(req, type): SQL` (condizioni per gli elenchi: organizzazione; per i membri su `team`, `run`, `pending_action`, `trigger` solo le proprie)
  - `guarded(type, action)` e registro `ROUTE_GUARDS` (metodo + percorso → `{type, action}` o `{exempt: motivo}`)

- [ ] **Step 1: test di copertura** — elenca le route registrate nel router di `routes/index.ts` (stack di Express) e asserisce che ogni route sotto `requireAuth` con un parametro d'oggetto (`:id`, `:number`, `:code`, `:taskId`…) compaia in `ROUTE_GUARDS`; le route pubbliche e quelle di nodo, collaudo, hooks, embed-bugs stanno nell'elenco `exempt` con il motivo. Test di `orgScope`: un membro elenca le squadre e vede solo le sue; l'admin tutte; nessuno vede quelle di un'altra organizzazione.
- [ ] **Step 2:** test → FAIL (registro vuoto).
- [ ] **Step 3:** implementare helper e registro. Il registro si riempie nei Task 6–8: fino ad allora il test di copertura fallisce elencando le route scoperte (non va saltato né marcato `todo`).
- [ ] **Step 4:** `scope.test.ts` → PASS; `org-route-coverage.test.ts` resta FAIL con l'elenco delle route scoperte (atteso).
- [ ] **Step 5: commit** `feat(casello): filtri e controlli per organizzazione`

### Task 6: cataloghi (App, agenti, tool, skill, modelli di squadra) e proposte dei membri

**Files:**
- Modify: `routes/apps.ts`, `routes/app-tools.ts`, `routes/agents.ts`, `routes/skills.ts`, `routes/team-templates.ts`, `routes/app-architecture.ts`, `routes/evolution.ts`, `routes/app-bugs.ts`, `routes/app-bootstraps.ts`, `routes/analyses.ts`, `routes/plan-chat.ts`, `routes/plan-issues.ts`, `routes/release-tests.ts`, `routes/github.ts`; servizi che creano oggetti radice (`organizationId` alla creazione)
- Create: `lib/org/catalog-proposals.ts`, `routes/catalog-proposals.ts`; valore `catalog_change` di `pending_action_kind` (creato nel Task 1)
- Test: `routes/org-catalogs.test.ts`, `lib/org/catalog-proposals.test.ts`

**Interfaces:**
- Produces: `proposeCatalogChange(actor, { method, path, body, summary }): Promise<{ numbers: number[] }>` — una voce `catalog_change` per ogni admin dell'organizzazione con `args_enc` = la richiesta e `proposal_group` (uuid, in `args_public`); `executeCatalogChange(adminActor, voce)` riesegue la richiesta con l'admin come attore attraverso le stesse funzioni di servizio della route (non con una chiamata HTTP), poi chiude `stale` le altre voci dello stesso gruppo. `POST /api/catalog-proposals` `{method, path, body, summary}` (solo membri; percorsi ammessi = quelli dei cataloghi in `ROUTE_GUARDS` con azione `edit`).

- [ ] **Step 1: test** — membro: `GET /apps`, `/agents`, `/skills`, `/team-templates` vedono solo l'organizzazione; `PATCH /agents/:id` → 403 `catalogAdminOnly`; `POST /api/catalog-proposals` crea una voce per ciascuno dei due admin; il primo admin approva → la modifica è applicata e la voce dell'altro admin è `stale`; un oggetto di un'altra organizzazione → 404 ovunque; `POST /apps` crea l'App nell'organizzazione attiva; lo stesso slug di App in un'altra organizzazione → 409 (slug globale), la stessa `code` di skill → ammessa.
- [ ] **Step 2:** test → FAIL.
- [ ] **Step 3:** implementare: ogni route dei cataloghi registra la sua guardia in `ROUTE_GUARDS` e chiama `requireOrgObject`/`orgScope`; le scritture `edit` vogliono `admin`. Le scritture dei segreti (indirizzi, autenticazione, segreto di servizio, segreto d'identità, token manuale) usano `edit_secrets` (sessione + admin); il resto di B7 è la tappa 2.
- [ ] **Step 4:** test → PASS; rieseguire i test esistenti delle route toccate (aggiornando le fixture con `createOrgWithMember("admin")`).
- [ ] **Step 5: commit** `feat(casello): cataloghi per organizzazione e proposte dei membri`

### Task 7: squadre (visibilità, guida, cessione)

**Files:**
- Modify: `routes/team-instances.ts` (tutte le route, `/team-events`), `lib/teams/instances.ts`, `lib/teams/centralino.ts`, `routes/team-chat.ts`, `lib/nodes/protocol.ts` (claim: stessa organizzazione del token del nodo), `lib/teams/readiness.ts`
- Create: route `POST /api/team-instances/:id/transfer` `{userId}` e `POST /api/team-instances/:id/transfer/accept`, `POST /api/team-instances/:id/pause` (admin) + OpenAPI; colonna `team_instances.transfer_to_user_id` (creata nel Task 1)
- Test: `routes/org-teams.test.ts`

**Interfaces:**
- Produces: `teamGuideId(instance): number | null` (`activated_by` per le attive, `created_by` per le bozze).

- [ ] **Step 1: test** — membro B: `GET /team-instances` non mostra la squadra di A; `GET /team-instances/:id` di A → 404; admin: la vede, `PUT …/plan` → 403 `teamGuide`, `POST …/close` → 200, `POST …/pause` → 200; A cede a B, B accetta → `activated_by` = B, B scrive al capo, A riceve 404; il nodo di B non prende i compiti di una squadra guidata da A; `squadre_stato` del centralino per B non mostra la squadra di A; `team_events` di A invisibili a B.
- [ ] **Step 2:** test → FAIL.
- [ ] **Step 3:** implementare; la pausa dell'admin riusa la chiusura dei turni e dei compiti in coda (come «Ferma» del ciclo di evoluzione) senza chiudere la squadra.
- [ ] **Step 4:** test → PASS; rieseguire `lib/teams/`, `test/code-team-flow`, `node-turn-flow`, `release-test-flow`.
- [ ] **Step 5: commit** `feat(casello): squadre visibili a chi le guida e all'admin`

### Task 8: run, coda «Da confermare», inneschi, token `runs`

**Files:**
- Modify: `routes/runs.ts`, `lib/run-queue.ts` (`createQueuedRun` con `organizationId`, `startedByUserId`, `startedByTokenId`), `lib/run-messages.ts`, `lib/client-actions.ts`, `routes/pending-actions.ts`, `lib/actions/queue.ts` (`organizationId` sulle voci), `routes/triggers.ts`, `lib/triggers/service.ts`, `routes/lead-chat.ts`, `routes/live.ts`, `routes/dashboard.ts`, `routes/fleet.ts`, `routes/audit-events.ts`, `lib/auth.ts` (`RUNS_SCOPE_ROUTES` con il controllo dell'App)
- Test: `routes/org-runs.test.ts`

- [ ] **Step 1: test** — membro B non vede le run di A (404 su `GET /runs/:id`, assenti in `GET /runs`); admin le vede e le annulla, `POST /runs/:id/messages` dell'admin → 403; B non manda istruzioni né esito del client a una run di A; run di un innesco: la vede chi ha creato l'innesco e l'admin; voci in coda: B vede solo le sue, l'admin vede tutte (`GET /pending-actions?all=true`) ma `approve` su una voce altrui → 403; token `runs` legato all'App X: `POST /agents/:id/runs` su un agente dell'App Y → 403, `GET /runs/:id` di una run non avviata da lui → 404; `/api/live` manda a B solo gli avvisi delle sue run; dashboard e flotta contano solo ciò che l'attore vede; una segnalazione di bug la vede l'admin e chi guida la squadra designata per i bug, non un altro membro (404).
- [ ] **Step 2:** test → FAIL.
- [ ] **Step 3:** implementare; completare `ROUTE_GUARDS` per tutte le route rimaste.
- [ ] **Step 4:** test → PASS; `test/org-route-coverage.test.ts` → PASS.
- [ ] **Step 5: commit** `feat(casello): run, coda e inneschi per organizzazione`

### Task 9: lavoro in background e strumenti dei personaggi

**Files:**
- Modify: chi crea righe senza richiesta (`lib/triggers/queue-run.ts`, `lib/evolution/service.ts`, `lib/bugs/reports.ts` e `triage.ts`, `lib/app-bootstrap/service.ts`, `lib/escalation.ts`, `lib/collaudo/service.ts`, `lib/actions/propose.ts`), strumenti che leggono più oggetti (`lib/product-leads.ts` `elenca_app`/`chiedi_al_responsabile`/`leggi_run`, `lib/alfred/tools.ts`, `lib/characters/subjects/*.ts` con `elenca_*`, `lib/teams/centralino.ts`, `lib/architecture/tool.ts` `leggi_architettura`, `lib/code-reader/tools.ts`)
- Create: `lib/org/context.ts` (`OrgContext = { organizationId: number; userId: number; role: OrgRole }`, `orgContextForRun(runId)`, `orgContextForTeam(instanceId)`)
- Test: `lib/org/background.test.ts`

- [ ] **Step 1: test** — un innesco dell'organizzazione A crea run con `organization_id` = A; una segnalazione di bug di un'App di A e il vaglio hanno A; `elenca_app` per un utente di A non elenca le App di B; `chiedi_al_responsabile` con lo slug di un'App di B → «app non trovata»; `leggi_architettura` con lo slug di un'App di B → «app non trovata»; Lucius `elenca_agenti` in A non vede agenti di B; una run del Responsabile di A (token `agent` di A) non legge oggetti di B.
- [ ] **Step 2:** test → FAIL.
- [ ] **Step 3:** implementare passando `OrgContext` dalla riga di partenza; rivedere con `grep -rn "from(appsTable)\|from(agentsTable)\|from(teamInstancesTable)\|from(runsTable)" artifacts/api-server/src/lib` ogni lettura multi-riga fuori dalle route e aggiungere il filtro o un commento che spiega perché la query attraversa le organizzazioni (solo scheduler che poi elaborano riga per riga).
- [ ] **Step 4:** test → PASS.
- [ ] **Step 5: commit** `feat(casello): lavoro in background dentro l'organizzazione`

### Task 10: prova di flusso, suite e documentazione

**Files:**
- Create: `artifacts/api-server/test/organizations-flow.test.ts`
- Modify: `CLAUDE.md` (nuova sezione «Organizzazioni», aggiornare «Autenticazione», «Token personali su `/api`», «Squadre (esecuzione)», «Deploy» con lo script `-post`), `docs/revisioni/2026-12-18-revisione-botcave.md` (nota)

- [ ] **Step 1: prova di flusso** — gli scenari della sezione 11 della spec, con route vere: due organizzazioni, nella prima un admin e due membri; ogni asserzione della sezione 11 tranne quelle della tappa 2 (indirizzi delle App) e della tappa 4 (modelli personali).
- [ ] **Step 2:** eseguire → PASS.
- [ ] **Step 3:** suite completa `corepack pnpm --filter @workspace/api-server exec vitest run` → tutti verdi; console `corepack pnpm --filter @workspace/casello run test` → verde (la console usa i campi nuovi solo dove il codegen li rende obbligatori).
- [ ] **Step 4:** aggiornare `CLAUDE.md` e la nota della revisione.
- [ ] **Step 5: commit** `docs(casello): organizzazioni, prova di flusso`
