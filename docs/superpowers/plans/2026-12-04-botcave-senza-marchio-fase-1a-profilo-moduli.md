# Botcave senza marchio · fase 1a: profilo d'istanza e moduli — piano di implementazione

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** la variabile `INSTANCE_PROFILE` (`standalone` predefinito, `hub`, `embedded`) decide quali moduli girano: nel profilo
`embedded` i moduli spenti non montano le route, non avviano i controlli periodici, non offrono strumenti ai modelli e non
compaiono nella console; nel profilo `standalone` nulla cambia.

**Architecture:** un pacchetto condiviso `@workspace/instance-config` definisce profili e moduli (funzioni pure). L'API legge il
profilo al caricamento (`lib/instance/`), monta router e lavori di sfondo solo per i moduli accesi ed espone `GET /api/instance`;
la console legge quell'elenco una volta all'avvio e nasconde ciò che appartiene ai moduli spenti. Ogni punto di scelta chiama una
sola funzione (`moduleEnabled` nell'API, `useModule` nella console): nessun `if (profilo === …)` sparso.

**Tech Stack:** TypeScript, Express 5, Vitest con PGlite, OpenAPI + Orval, React + wouter + React Query.

**Spec:** `docs/superpowers/specs/2026-12-04-botcave-senza-marchio-design.md` (sezioni 4, 16, 19, 20). Piano d'insieme della fase
1: `docs/superpowers/plans/2026-12-04-botcave-senza-marchio-fase-1.md`.

## Global Constraints

- **Invariante:** nel profilo `standalone` (variabile assente) il comportamento è quello di oggi. Nessun file di test esistente si
  modifica; dopo ogni task `corepack pnpm --filter @workspace/api-server run test` e `corepack pnpm --filter @workspace/casello run test` restano verdi.
- «Casello» resta il nome in codice: nessun identificatore, tabella, route o variabile esistente si rinomina.
- Fuori da questo piano: sessione dell'ospite, attore, catalogo delle azioni, creazione dell'App ospite all'avvio, schede
  dell'operatore (fase 2); marchio e testi (piano 1c); percorso di base e container web (piano 1b). In questo piano il container
  web e nginx non si toccano.
- Nessuna migrazione, nessuna variabile oltre `INSTANCE_PROFILE`. Nessun segreto nel repository.
- Messaggi fissi in italiano, senza testo del DB o di terzi; nei log solo id, nomi di modulo e conteggi.
- Contract-first: ogni route nuova in `lib/api-spec/openapi.yaml`, poi `corepack pnpm --filter @workspace/api-spec run codegen`;
  la console usa solo hook generati. I file generati si committano.
- Console: solo token di `design/tokens.css`, stati con `Led`, niente scorrimento orizzontale a 1280 px.
- `corepack pnpm run typecheck` verde prima di ogni commit; commit piccoli in italiano `feat(casello): …`, con la riga
  `Co-Authored-By` della sessione che esegue.
- I numeri di riga citati valgono per `main` al commit `14a95ace`: prima di ogni modifica si ritrova il punto con il testo citato.

## Review Focus

1. `INSTANCE_PROFILE=Embedded`, con spazi o con un valore inventato: l'avvio si ferma con il messaggio fisso; non diventa mai
   `standalone` in silenzio (Task 1, test `valore fuori elenco`; Task 2, test `un profilo sconosciuto ferma l'importazione`).
2. Database preparato in `standalone` e poi avviato come `embedded` (squadra con un ruolo `node` o con il codice, innesco
   `webhook`, account Claude Code): niente eccezioni; il compito chiude con il messaggio fisso, l'innesco resta fermo, il modello
   non si offre (Task 8, test `dati nati in un altro profilo`).
3. Richiesta con `Authorization: Bearer …` a un'istanza `embedded`: 401, mai l'utente di sviluppo né un cookie (Task 5, test
   `nessun token accettato`).
4. Un modello che chiama comunque uno strumento di un modulo spento (`leggi_pagina_web` inventato): riceve un errore dello
   strumento, non un'esecuzione (Task 7, test `strumento spento chiamato lo stesso`).
5. Collegamento diretto a una pagina di un modulo spento (`/alfred`, `/apps/3/plan`): «Pagina non trovata», non una pagina
   vuota con errori (Task 9, test `routeModule`).
6. `GET /api/instance` non raggiungibile all'avvio della console: schermata con «Riprova»; la console non si disegna a metà
   (Task 9, test `stato dell'istanza`).

---

## Moduli

Ventidue moduli, tutti accesi in `standalone` e `hub`, tutti spenti in `embedded`. Ciò che non è in tabella è sempre acceso
(agenti, tool, run, coda delle run, flotta, tempo reale, assistente, «Da confermare», proposte, squadre con ruoli `cloud`, skill,
modelli di squadra, relazioni tra i ruoli, inneschi di sorveglianza e a orario, personaggi, memorie, istruzioni personali, chat di
squadra, allegati delle chat, account e catalogo dei modelli, tetti, registro delle azioni).

| Id | Che cosa spegne | Route (sotto `/api` salvo indicazione) |
|---|---|---|
| `login` | accesso con Google e GitHub, sessione di Botcave | `/auth/login`, `/auth/callback`, `/auth/providers`, `/auth/logout`, `/auth/github/*` |
| `api_tokens` | token personali | `/account/tokens*`; `Bearer cas_…` su `/api` |
| `oauth_connector` | connettore OAuth | `/.well-known/oauth-*` e `/oauth/*` (fuori da `/api`), `/account/oauth-grants*` |
| `mcp` | server MCP | `/mcp` (fuori da `/api`) |
| `embed_oauth` | plugin con OAuth | `/embed/config`; `Bearer cao_…` con ambito `embed` |
| `app_registration` | creare ed eliminare App | `POST /apps`, `DELETE /apps/:id` |
| `github` | integrazione GitHub | `/github/*` |
| `app_bootstrap` | nuova app da zero | `/app-bootstraps*`, `/apps/:id/bootstrap` |
| `architect` | analisi dell'architetto | `/apps/:id/analyses*`, `/analyses/*`, `/analysis-items/*`, `/ai/estimate` |
| `plan` | piano, chat del piano, issue | `/apps/:id/plan*`, `/plan-conversations/*`, `/plan-proposals/*` |
| `architecture` | sintesi dell'architettura | `/apps/:id/architecture*` |
| `reanalysis` | rianalisi a ogni commit | nessuna route propria |
| `evolution` | ciclo di evoluzione | `/apps/:id/evolution*` |
| `team_code` | strumenti GitHub delle squadre, lavoro su branch unico | `/team-instances/:id/works` |
| `release_tests` | collaudo del lavoro | `/release-tests*`, `/collaudo/*`, `/apps/:id/test-recipe` |
| `nodes` | nodi e Claude Code sul Mac | `/node/*`, `/node-pairing/*`, `/account/nodes*`, `/account/node-pairings/*`, `/team-instances/:id/attachments*`, `/team-instances/:id/readiness`; `/mcp/turn`, `/mcp/task` |
| `webhooks` | webhook in entrata | `/hooks/*`, `/triggers/:id/secret`, `/triggers/:id/signing-secret` |
| `voice` | voce | `/alfred/*`, `/account/alfred` |
| `web_reader` | lettura di pagine web | nessuna |
| `best_practice` | best practice | nessuna |
| `code_reader` | lettura del codice nelle chat | nessuna |
| `bug_reports` | segnalazione dei bug | `/embed/bugs*`, `/apps/:id/bug*`, `/apps/:id/identity-*` |

Una route non montata risponde come ogni percorso inesistente: dentro `/api` il controllo dell'accesso viene prima, quindi senza
sessione 401 e con la sessione 404; fuori da `/api` sempre 404.

---

### Task 1: pacchetto condiviso `@workspace/instance-config` (profilo e moduli)

**Files:**
- Create: `lib/instance-config/package.json`, `lib/instance-config/tsconfig.json`, `lib/instance-config/src/profile.ts`,
  `lib/instance-config/src/modules.ts`
- Test: `lib/instance-config/src/profile.test.ts`, `lib/instance-config/src/modules.test.ts`
- Modify: `tsconfig.json` (radice: riferimento a `./lib/instance-config`), `artifacts/api-server/package.json` (dipendenza
  `"@workspace/instance-config": "workspace:*"`), `artifacts/api-server/tsconfig.json` (riferimento), `pnpm-lock.yaml`,
  `.github/workflows/deploy.yml` (job `test`, dopo la riga dei test della console: `- if: matrix.shard == 1` /
  `run: pnpm --filter @workspace/instance-config run test`)

**Interfaces:**
- Produces (nessuna importazione di Node: solo funzioni pure, usabili anche dal browser):
  - `package.json`: `"name": "@workspace/instance-config"`, `"type": "module"`, `"exports": { "./profile": "./src/profile.ts", "./modules": "./src/modules.ts" }`
    (nessuna esportazione `"."`: si importa sempre per sottopercorso), `"scripts": { "test": "vitest run" }`, `devDependencies`
    `vitest` `^5.0.5`. `tsconfig.json` uguale a `lib/api-zod/tsconfig.json`.
  - `profile.ts`: `INSTANCE_PROFILES = ["standalone", "hub", "embedded"] as const`; `type InstanceProfile`;
    `class InstanceConfigError extends Error` (`name = "InstanceConfigError"`);
    `parseProfile(raw: string | undefined): InstanceProfile` — `undefined` o `""` → `"standalone"`; un valore dell'elenco, scritto
    esattamente → quel valore; ogni altro (maiuscole, spazi, altro testo) → `InstanceConfigError` con il messaggio fisso
    `INSTANCE_PROFILE_INVALID = "INSTANCE_PROFILE non valido: i valori ammessi sono standalone, hub, embedded"` (il valore ricevuto non entra nel messaggio).
  - `modules.ts`: `MODULE_IDS` (i 22 id della tabella, in quell'ordine) `as const`; `type ModuleId`;
    `modulesFor(profile: InstanceProfile): readonly ModuleId[]` — `standalone` e `hub` → `MODULE_IDS`; `embedded` → `[]`.

- [ ] **Step 1: test** — `profile.test.ts`: `parseProfile(undefined)` e `parseProfile("")` → `"standalone"`; i tre valori validi
  tornano uguali; `valore fuori elenco`: `"Embedded"`, `" embedded"`, `"embedded "`, `"prod"` lanciano `InstanceConfigError` con
  `message === INSTANCE_PROFILE_INVALID`. `modules.test.ts`: `MODULE_IDS` ha 22 voci senza ripetizioni e ogni id rispetta
  `^[a-z][a-z_]*$`; `modulesFor("standalone")` e `modulesFor("hub")` sono uguali a `MODULE_IDS`; `modulesFor("embedded")` è `[]`.
- [ ] **Step 2:** `corepack pnpm install` poi `corepack pnpm --filter @workspace/instance-config run test` → FAIL (moduli mancanti).
- [ ] **Step 3:** implementazione.
- [ ] **Step 4:** test → PASS; `corepack pnpm run typecheck` → verde.
- [ ] **Step 5:** commit `feat(casello): pacchetto condiviso con profili d'istanza e moduli`.

### Task 2: profilo e moduli nell'API

**Files:**
- Create: `artifacts/api-server/src/lib/instance/profile.ts`, `artifacts/api-server/src/lib/instance/modules.ts`
- Test: `artifacts/api-server/src/lib/instance/modules.test.ts`
- Modify: `artifacts/api-server/src/index.ts` (prima importazione del file)

**Interfaces:**
- Consumes: `parseProfile`, `modulesFor`, `ModuleId`, `InstanceProfile` (Task 1).
- Produces:
  - `profile.ts`: `export const PROFILE: InstanceProfile = parseProfile(process.env["INSTANCE_PROFILE"])` (letta al caricamento del
    modulo: un valore sconosciuto fa fallire l'importazione, quindi l'avvio); `instanceProfile(): InstanceProfile`.
  - `modules.ts`: `moduleEnabled(id: ModuleId): boolean`; `enabledModules(): readonly ModuleId[]`;
    `requireModule(id: ModuleId): RequestHandler` — modulo acceso → `next()`, spento → `next("route")` (la route si comporta come
    non montata; vale solo dentro `router.METHOD`, mai in `router.use`);
    `MODULE_MESSAGES = { nodeRoles: "i ruoli sul nodo locale non sono disponibili in questa installazione", codeRoles: "gli strumenti del codice non sono disponibili in questa installazione", webhookTriggers: "gli inneschi webhook non sono disponibili in questa installazione", nodeAccounts: "gli account Claude Code (nodo) non sono disponibili in questa installazione", bestPractice: "le best practice non sono disponibili in questa installazione", bugTeam: "le segnalazioni dei bug non sono disponibili in questa installazione" } as const`.
  - `index.ts`: come prima istruzione `import { instanceProfile } from "./lib/instance/profile";` e, subito dopo il controllo di
    `PORT`, `logger.info({ profile: instanceProfile() }, "Profilo d'istanza")`.

- [ ] **Step 1: test** — in `modules.test.ts`, ogni caso imposta `process.env.INSTANCE_PROFILE`, chiama `vi.resetModules()` e
  importa i moduli con `await import(…)`: senza variabile `moduleEnabled("nodes")` è `true` ed `enabledModules()` ha 22 voci;
  con `embedded` `moduleEnabled("nodes")` è `false` ed `enabledModules()` è `[]`; con `hub` 22 voci; `un profilo sconosciuto
  ferma l'importazione`: con `INSTANCE_PROFILE=prod`, `await expect(import("./profile")).rejects.toThrow("INSTANCE_PROFILE non valido")`;
  `requireModule("nodes")` in `embedded` chiama `next` con `"route"`, in `standalone` senza argomenti. `afterEach` ripristina la variabile.
- [ ] **Step 2:** `corepack pnpm --filter @workspace/api-server exec vitest run src/lib/instance/modules.test.ts` → FAIL.
- [ ] **Step 3:** implementazione.
- [ ] **Step 4:** test → PASS; typecheck verde.
- [ ] **Step 5:** commit `feat(casello): profilo d'istanza letto all'avvio dell'API`.

### Task 3: `GET /api/instance`

**Files:**
- Modify: `lib/api-spec/openapi.yaml` (tag `instance`, path `/instance` subito dopo `/healthz`, schemi `InstanceInfo` e `InstanceModule`)
- Create: `artifacts/api-server/src/routes/instance.ts`
- Modify: `artifacts/api-server/src/routes/index.ts` (montata subito dopo `healthRouter`, prima di ogni controllo dell'accesso)
- Generated: `lib/api-zod/src/generated/**`, `lib/api-client-react/src/generated/**`
- Test: `artifacts/api-server/test/instance-routes.test.ts`

**Interfaces:**
- Consumes: `enabledModules()` (Task 2).
- Produces: `GET /api/instance`, pubblica, `operationId: getInstance`, risposta 200 `InstanceInfo = { modules: InstanceModule[] }`
  (`required: [modules]`), `InstanceModule` = enum dei 22 id nell'ordine di `MODULE_IDS`, intestazione `Cache-Control: no-store`.
  Client generato: `useGetInstance`, `getGetInstanceQueryKey`, tipi `InstanceInfo`, `InstanceModule`. Il piano 1c aggiunge `brand` allo stesso schema.

- [ ] **Step 1: test** — `instance-routes.test.ts` (senza `AUTH_DISABLED`, con le variabili di Google finte come in
  `src/routes/embed.test.ts:6-24`: il login vero è attivo e la route deve restare pubblica): `GET /api/instance` senza cookie → 200, `modules` uguale a `MODULE_IDS`,
  `cache-control: no-store`; `l'enum del contratto è allineato`: le opzioni dell'enum generato (`GetInstanceResponse.shape.modules.element.options`
  da `@workspace/api-zod`) sono uguali a `MODULE_IDS`.
- [ ] **Step 2:** vitest del file → FAIL (route e schema mancanti).
- [ ] **Step 3:** contratto, `corepack pnpm --filter @workspace/api-spec run codegen`, route.
- [ ] **Step 4:** test → PASS; typecheck verde.
- [ ] **Step 5:** commit `feat(casello): GET /api/instance con i moduli accesi`.

### Task 4: route per modulo

**Files:**
- Modify: `artifacts/api-server/src/routes/index.ts`, `artifacts/api-server/src/app.ts:72-78,103-104`
- Modify (route singole dentro router sempre accesi): `routes/apps.ts:232` (`POST /apps`) e `:397` (`DELETE /apps/:id`);
  `routes/triggers.ts:147` e `:154`; `routes/team-instances.ts:141,149,164,178,193` e `:204`; `routes/ai.ts` (`GET /ai/estimate`)
- Create: `artifacts/api-server/test/embedded-env.ts`, `artifacts/api-server/test/fixtures/brand/brand.json`
- Test: `artifacts/api-server/test/instance-embedded-routes.test.ts`

**Interfaces:**
- Consumes: `moduleEnabled`, `requireModule` (Task 2).
- Produces (per le prove): `test/embedded-env.ts` esporta `embeddedEnv(extra?: Record<string, string | undefined>): { apply(): void; restore(): void }` —
  `apply` salva e imposta `INSTANCE_PROFILE=embedded`, `AUTH_DISABLED=true`, `ALLOWED_EMAILS=dev@localhost`, `CASELLO_SECRET_KEY`
  (64 caratteri esadecimali) e `BRAND_FILE` = percorso assoluto di `test/fixtures/brand/brand.json`, più le voci di `extra`
  (`undefined` toglie la variabile); `restore` rimette i valori di prima. Ogni test del profilo `embedded` di questo piano e dei
  successivi parte da qui. La fixture vale
  `{"productName":"Quadrante","assistantName":"Assistente","designerName":"Progettista","coordinatorName":"Coordinatore","studioTitle":"Studio degli agenti","logo":"logo.svg"}`:
  in questo piano nessuno la legge, la userà il piano 1c senza toccare i test scritti qui.
- Produces: in `routes/index.ts` ogni `router.use(…)` di un modulo della tabella diventa `if (moduleEnabled("<id>")) router.use(…)`:
  `embedRouter` → `embed_oauth`; `embedBugsRouter`, `appBugsRouter` → `bug_reports`; `"/node"` e i due router di `node-pairing`,
  `createNodesRouter()` → `nodes`; `"/collaudo/setup"`, `"/collaudo"`, `createReleaseTestsRouter()` → `release_tests`;
  `appArchitectureRouter` → `architecture`; `appEvolutionRouter` → `evolution`; `appBootstrapsRouter` → `app_bootstrap`;
  `githubRouter` → `github`; `createAnalysesRouter()` → `architect`; `createPlanChatRouter()`, `createPlanIssuesRouter()` → `plan`;
  `createApiTokensRouter()` → `api_tokens`; `createOAuthGrantsRouter()` → `oauth_connector`; `createAlfredRouter()` → `voice`.
  In `app.ts`: `/mcp/turn` e `/mcp/task` → `nodes`; `/mcp` → `mcp`; `/api/hooks` → `webhooks`; `oauthRouter()` e il suo gestore
  d'errore su `/oauth` → `oauth_connector`. Route singole: `requireModule("<id>")` come PRIMO gestore della route (prima di
  `attachmentUpload()` e di `sessionOnly`): `app_registration` (le due di `apps.ts`), `webhooks` (le due di `triggers.ts`),
  `nodes` (le quattro degli allegati e `readiness`), `team_code` (`works`), `architect` (`/ai/estimate`).
  `authRouter()` e `sessionMiddleware()` restano montati: li regola il Task 5.

- [ ] **Step 1: test** — `instance-embedded-routes.test.ts`: `beforeAll` chiama `embeddedEnv().apply()`, poi
  `await import("../src/app")` e apre il server (stessa forma di `test/embed-status-routes.test.ts:23-36`); `afterAll` chiude e
  chiama `restore()`. Caso `route dei moduli spenti`: ognuna risponde 404 —
  `GET /mcp`, `GET /oauth/authorize`, `GET /.well-known/oauth-authorization-server`, `POST /api/hooks/1/abc`,
  `POST /api/node/heartbeat`, `POST /api/node-pairing/start`, `GET /api/embed/config?origin=https://x.example`, `GET /api/embed/bugs`,
  `GET /api/account/tokens`, `GET /api/account/oauth-grants`, `GET /api/account/nodes`, `GET /api/account/alfred`,
  `POST /api/alfred/sessions`, `GET /api/github/repos`, `POST /api/apps`, `DELETE /api/apps/1`, `GET /api/apps/1/analyses`,
  `GET /api/apps/1/plan`, `GET /api/apps/1/architecture`, `GET /api/apps/1/evolution`, `GET /api/apps/1/bugs`,
  `GET /api/apps/1/bootstrap`, `GET /api/app-bootstraps/config`, `GET /api/release-tests?appId=1`, `GET /api/collaudo/setup`,
  `GET /api/team-instances/1/attachments`, `GET /api/team-instances/1/readiness`, `GET /api/team-instances/1/works`,
  `POST /api/triggers/1/secret`, `GET /api/ai/estimate`. Caso `route sempre accese`: rispondono 200 — `/api/healthz`,
  `/api/instance` (con `modules: []`), `/api/apps`, `/api/agents`, `/api/runs`, `/api/fleet`, `/api/skills`, `/api/team-templates`,
  `/api/team-instances`, `/api/pending-actions`, `/api/ai/accounts`, `/api/catalog/status`, `/api/budget`,
  `/api/account/audit-events`, `/api/account/characters`, `/api/dashboard/stats`, `/api/lead-chat`.
- [ ] **Step 2:** vitest del file → FAIL (le route rispondono ancora 200, 400 o 401).
- [ ] **Step 3:** implementazione.
- [ ] **Step 4:** test → PASS; l'intera suite dell'API → PASS senza modifiche ai test esistenti.
- [ ] **Step 5:** commit `feat(casello): route montate solo per i moduli accesi`.

### Task 5: identità per profilo

**Files:**
- Modify: `artifacts/api-server/src/lib/auth.ts` (`loadConfig` :104, `sessionMiddleware` :168, `sessionUserId` :205, `requireAuth` :282, `authRouter` :380)
- Test: `artifacts/api-server/test/instance-embedded-auth.test.ts`

**Interfaces:**
- Consumes: `moduleEnabled` (Task 2).
- Produces (nessuna firma esportata cambia):
  - `loadConfig()`: con `AUTH_DISABLED` come oggi; altrimenti, con `login` spento, restituisce `null` senza chiedere le variabili di
    Google e registra una volta l'avviso «Accesso con Google e GitHub spento per questo profilo: /api risponde 401 finché non
    arriva la sessione dell'ospite».
  - `sessionMiddleware()`: con `login` spento restituisce un gestore che chiama solo `next()` (nessuna sessione, nessun cookie).
  - `sessionUserId(req)`: `AUTH_DISABLED` → utente di sviluppo (come oggi); `login` spento → `null`; altrimenti come oggi.
  - `requireAuth`: il ramo `cao_…` vale solo con `embed_oauth` acceso e il ramo dei token personali solo con `api_tokens` acceso;
    con il modulo spento la risposta è 401 `TOKEN_MESSAGES.invalid`, senza interrogare il database.
  - `authRouter()`: `/auth/me` sempre; `/auth/providers`, `/auth/logout`, il router di GitHub, `/auth/login` e `/auth/callback`
    solo con `login` acceso.
  - In produzione con `embedded` l'API parte (resta obbligatoria `CASELLO_SECRET_KEY`) e risponde 401 a tutto `/api` tranne
    `/healthz` e `/instance`: la sessione dell'ospite arriva con la fase 2.

- [ ] **Step 1: test** — `instance-embedded-auth.test.ts`, con `embeddedEnv({ AUTH_DISABLED: undefined })` e senza variabili di
  Google: l'importazione di `../src/app` riesce; `GET /api/apps` → 401 `{ error: "Login richiesto" }`; `GET /api/auth/me` → 401;
  `nessun token accettato`: `GET /api/apps` con `Authorization: Bearer cas_qualunque` e con `Bearer cao_qualunque` → 401
  `{ error: TOKEN_MESSAGES.invalid }`; nessuna risposta ha l'intestazione `set-cookie`; `GET /api/healthz` e `GET /api/instance` → 200;
  `GET /api/auth/login` → 401 (percorso non montato, senza sessione). Secondo `describe` con `vi.resetModules()`,
  `NODE_ENV=production` e `CASELLO_SECRET_KEY` valida: l'importazione di `../src/app` riesce anche senza `GOOGLE_CLIENT_ID`.
- [ ] **Step 2:** vitest del file → FAIL (l'importazione chiede `PUBLIC_APP_URL`/`GOOGLE_CLIENT_ID`).
- [ ] **Step 3:** implementazione.
- [ ] **Step 4:** test → PASS; `test/instance-embedded-routes.test.ts` e l'intera suite → PASS.
- [ ] **Step 5:** commit `feat(casello): nessun accesso Google né token nel profilo embedded`.

### Task 6: lavori di sfondo per modulo

**Files:**
- Create: `artifacts/api-server/src/lib/instance/background.ts`
- Test: `artifacts/api-server/src/lib/instance/background.test.ts`
- Modify: `artifacts/api-server/src/index.ts:83-245`

**Interfaces:**
- Consumes: `moduleEnabled`, `modulesFor` (Task 1 e 2).
- Produces:
  - `BACKGROUND_JOBS` (`as const satisfies Record<string, ModuleId | null>`, `null` = sempre acceso), con queste voci e la chiamata
    di `index.ts` che ciascuna protegge:

    | Voce | Modulo | Chiamata in `index.ts` |
    |---|---|---|
    | `interruptedRuns`, `runQueue`, `triggerPoller` | `null` | `failInterruptedRuns`, `startRunQueue`, `startTriggerPoller` |
    | `bugSweeper`, `bugTriage` | `bug_reports` | `startBugSweeper`, `setOnRunSettled(finalizeTriage)` |
    | `architectureScheduler`, `interruptedArchitecture` | `architecture` | `startArchitectureScheduler`, `failInterruptedArchitecture` |
    | `reanalysisScheduler` | `reanalysis` | `startReanalysisScheduler` |
    | `evolutionScheduler` | `evolution` | `startEvolutionScheduler` |
    | `codeWatcher` | `team_code` | `startCodeWatcher` |
    | `releaseTestScheduler` | `release_tests` | `startCollaudoScheduler` |
    | `bootstrapHealthChecker`, `interruptedBootstraps` | `app_bootstrap` | `startBootstrapHealthChecker`, `failInterruptedBootstraps` |
    | `leadTurns`, `interruptedTeamWork`, `interruptedActions` | `null` | `setOnTurnQueued`, `failInterruptedTeamWork` con `resumeQueuedTurns`, `failInterruptedActions` |
    | `interruptedNodeTurns`, `nodeTaskSweeper`, `nodeTurnSweeper` | `nodes` | `failInterruptedNodeTurns`; `sweepNodeTasks` con `startNodeSweeper`; `startNodeTurnSweeper` |
    | `interruptedPlanTurns`, `staleIssueReservations` | `plan` | `failInterruptedPlanTurns`, `resetStaleIssueReservations` |
    | `interruptedTeamChatTurns`, `interruptedCharacterTurns`, `staleTurnSweeper` | `null` | le due chiusure e `startStaleTurnSweeper` |
    | `interruptedAnalyses`, `localLeaseJob` | `architect` | `failInterruptedAnalyses`, `startLocalLeaseJob` |
    | `catalog`, `providerRegistry`, `memorySweeper`, `auditSweeper` | `null` | `failInterruptedCatalogRuns` con `startCatalogScheduler`, `ensureProviderRegistry`, `startMemorySweeper`, `startAuditSweeper` |
    | `oauthSweeper` | `oauth_connector` | `startOAuthSweeper` |
    | `embedClients` | `embed_oauth` | `ensureEmbedClients` |
    | `voiceSessions` | `voice` | `closeAllActiveSessions` con `startAlfredSweeper` |
    | `codeCacheSweeper` | `code_reader` | `startCodeCacheSweeper` |

  - `type BackgroundJob = keyof typeof BACKGROUND_JOBS`; `jobsFor(profile: InstanceProfile): BackgroundJob[]`;
    `jobEnabled(job: BackgroundJob): boolean`.
  - `index.ts`: ogni chiamata della tabella sta dentro `if (jobEnabled("<voce>")) { … }`, senza cambiare ordine né concatenazioni:
    dove una promessa spenta apriva una catena (`failInterruptedBootstraps().then(…)`) la catena parte da `Promise.resolve(0)`.
    `startStaleTurnSweeper` riceve `plan: jobEnabled("interruptedPlanTurns") ? failInterruptedPlanTurns : async () => 0`.

- [ ] **Step 1: test** — `background.test.ts`: `jobsFor("standalone")` e `jobsFor("hub")` contengono tutte le chiavi di
  `BACKGROUND_JOBS`; `jobsFor("embedded")` è esattamente, in qualunque ordine, `interruptedRuns, runQueue, triggerPoller, leadTurns,
  interruptedTeamWork, interruptedActions, interruptedTeamChatTurns, interruptedCharacterTurns, staleTurnSweeper, catalog,
  providerRegistry, memorySweeper, auditSweeper`; `ogni voce protegge una chiamata`: letto `src/index.ts` come testo, per ogni chiave
  compare esattamente una volta `jobEnabled("<chiave>")` (due volte solo per `interruptedPlanTurns`) e il numero totale di `jobEnabled(`
  è il numero delle chiavi più uno.
- [ ] **Step 2:** vitest del file → FAIL.
- [ ] **Step 3:** implementazione.
- [ ] **Step 4:** test → PASS; `corepack pnpm --filter @workspace/api-server run build` → riuscita; avvio locale
  `AUTH_DISABLED=true INSTANCE_PROFILE=embedded corepack pnpm run dev:api`: nel log compare «Profilo d'istanza» con `embedded` e
  nessun messaggio di nodi, collaudo, architettura o evoluzione.
- [ ] **Step 5:** commit `feat(casello): controlli periodici avviati solo per i moduli accesi`.

### Task 7: strumenti e istruzioni per modulo

**Files:**
- Modify: `artifacts/api-server/src/lib/characters/run-turn.ts:160-170,437-446,484-493`, `lib/team-chat/run-turn.ts:194-239`,
  `lib/team-chat/context.ts:211-220`, `lib/plan-chat/run-turn.ts:279,334-362`, `lib/plan-chat/context.ts:89-109`,
  `lib/run-executor.ts:223,255-258,279-280`, `lib/teams/turn-runner.ts:58-74,113-115,196-215,417`,
  `lib/teams/role-links-runtime.ts:360-366`, `lib/characters/handoff.ts` (`resolveExtra`), `lib/embed/status.ts` (`bugsToTriage`),
  `routes/dashboard.ts:72-94`
- Test: `artifacts/api-server/src/lib/teams/lead-prompt.golden.test.ts`, `artifacts/api-server/test/instance-embedded-tools.test.ts`

**Interfaces:**
- Consumes: `moduleEnabled` (Task 2).
- Produces:
  - Turni delle tre chat: `leggi_pagina_web` e `WEB_INSTRUCTIONS` solo con `web_reader`; strumenti del codice, `CODE_INSTRUCTIONS*`
    e `CODE_TURN_LIMITS` solo con `code_reader`; `ARCHITECTURE_CHAT_TOOL` solo con `architecture`; `cerca_best_practice`, le sue
    istruzioni e i suoi dati solo con `best_practice` (oltre all'interruttore della conversazione). `buildCharacterMessages`,
    `buildTeamChatMessages` e `planSystemPrompt` ricevono un campo facoltativo `web?: boolean` con predefinito `true`: chi non lo
    passa ottiene il testo di oggi.
  - `run-executor.ts`: blocco dell'architettura nel prompt e `architectureTool()` solo con `architecture`; `triageReportForRun`
    solo con `bug_reports`.
  - `turn-runner.ts`: `export function leadSystemPrompt(…)` (la funzione locale `systemPrompt`, stessa firma, esportata per le
    prove); `LEAD_TOOLS` senza `leggi_piano_app` con `plan` spento; `MERGE_TOOL` solo con `team_code`; `codeInstruction(roles)`
    restituisce `""` con `team_code` spento. `LEAD_TOOLS_INSTRUCTION` diventa una funzione che compone le righe di oggi con
    queste varianti. Con `plan` spento: la riga «appena l'utente approva il PLAN…» perde «non rileggere il piano dell'App per
    riscriverlo e»; la riga di `leggi_esito` perde «; `leggi_piano_app` legge le voci approvate del piano dell'App (con le issue)
    per dare ai compiti il campo `issue`»; la riga «un lavoro finito non chiude la squadra» perde «(per esempio di implementare
    voci del piano dell'App)». Con `team_code` spento: la riga «usa `proponi_piano` solo per…» finisce con «dall'esito di un
    compito;» (senza «, della CI o di una PR»). Con `nodes` spento: le ultime due righe (comandi sul Mac, compito `node`
    bloccato) non compaiono. Con tutti i moduli accesi il testo è quello di oggi, carattere per carattere.
  - `role-links-runtime.ts`: `codeRunnerFor` restituisce `null` con `team_code` spento. `handoff.ts`: l'argomento `plan` è
    «non disponibile» (`HANDOFF_MESSAGES.unknownSubject("plan")`) con `plan` spento. `embed/status.ts`: `bugs` vale 0 senza
    interrogare il database con `bug_reports` spento. `dashboard.ts`: `recentlyPairedNodes: 0` e `nodeClaudeWarnings: []` con
    `nodes` spento, `evolutionCyclesPaused: 0` con `evolution` spento, senza le relative query.

- [ ] **Step 1: prova dorata, prima di ogni modifica** — esporta `leadSystemPrompt` e scrivi `lead-prompt.golden.test.ts`:
  `expect(leadSystemPrompt(instance, lead, roles, skills)).toMatchSnapshot()` per tre squadre costruite a mano (solo ruoli `cloud`
  senza codice; un ruolo `cloud` con `code: "write"`; capo con `code: "merge"` più un ruolo `node`). Esegui il test: scrive
  l'istantanea. Commit dell'istantanea da sola: `test(casello): istantanea del prompt del capo`.
- [ ] **Step 2: test del profilo embedded** — `instance-embedded-tools.test.ts` (`embeddedEnv()`, finto provider di
  `test/fake-provider.ts`, preparazione copiata da `src/lib/characters/run-turn.test.ts` e
  `src/lib/team-chat/run-turn.test.ts`): (a) un messaggio a Lucius sull'argomento `agent`: nella richiesta ricevuta dal finto
  provider (`fake.requests`) i nomi degli strumenti non comprendono `leggi_pagina_web`, `cerca_best_practice`, `elenca_cartella`,
  `leggi_file`, `cerca_nel_codice`, `leggi_architettura` e comprendono `ricorda` e `passa_a`; il messaggio di sistema non contiene
  `WEB_INSTRUCTIONS`; (b) lo stesso per un turno della chat di squadra; (c) `strumento spento chiamato lo stesso`: il finto
  provider risponde con una chiamata a `leggi_pagina_web`; il risultato che riceve al giro dopo è un errore dello strumento e
  nessuna richiesta di rete parte; (d) `buildSystemPrompt` di un agente `general` con una riga di architettura salvata non contiene
  «Architettura dell'app»; (e) `leadSystemPrompt` della squadra con soli ruoli `cloud` senza codice non contiene `leggi_piano_app`,
  `unisci_pr`, «Mac», «nodo», «PR», «CI» né «piano dell'App»; quello delle altre due squadre (dati nati in un altro profilo) non
  contiene `leggi_piano_app`, `unisci_pr` né «Mac».
- [ ] **Step 3:** vitest dei due file → il dorato PASS, l'embedded FAIL.
- [ ] **Step 4:** implementazione.
- [ ] **Step 5:** vitest dei due file → PASS, con l'istantanea del Step 1 intatta (mai `-u`); intera suite → PASS.
- [ ] **Step 6:** commit `feat(casello): strumenti e istruzioni offerti solo per i moduli accesi`.

### Task 8: regole per modulo

**Files:**
- Modify: `artifacts/api-server/src/lib/teams/rules.ts:74-112` (`validateRoles`), `lib/teams/task-runner.ts:344-357,492-515`,
  `lib/triggers/service.ts:103-104` (`checkConfig`), `routes/ai.ts:476-492,508-517`, `lib/characters/settings.ts:74`
  (`luciusBestPracticeDefault`), `lib/characters/conversations.ts:26`, `routes/characters.ts:174-190`, `routes/team-chat.ts:151,189-197`,
  `lib/teams/instances.ts:274,301`, `lib/ai/choice.ts:65-66`
- Test: `artifacts/api-server/test/instance-embedded-rules.test.ts`

**Interfaces:**
- Consumes: `moduleEnabled`, `MODULE_MESSAGES` (Task 2).
- Produces:
  - `validateRoles`: con `nodes` spento un ruolo `runsOn: "node"` → `TeamRuleError` `MODULE_MESSAGES.nodeRoles`; con `team_code`
    spento un ruolo con `code` diverso da `none` → `MODULE_MESSAGES.codeRoles`. I due controlli stanno in testa, prima degli altri.
  - `startTask`: ruolo `node` con `nodes` spento → il compito nasce e chiude subito `failed` con `MODULE_MESSAGES.nodeRoles`
    (PLAN, evento `bloccato`, turno del capo: la strada di `finishTaskExecution`). `executeTask`: ruolo con codice e `team_code`
    spento → `blocked` con `MODULE_MESSAGES.codeRoles`, senza aprire la sessione del codice.
  - `checkConfig` degli inneschi: `kind: "webhook"` con `webhooks` spento → errore 400 `MODULE_MESSAGES.webhookTriggers`
    (`validateTriggerConfig` resta pura e non cambia). Un innesco `webhook` già salvato resta com'è: senza route non riceve nulla.
  - `GET /ai/providers`: con `nodes` spento esclude i provider con `protocol === "claude_code_node"`; `POST /ai/accounts` con quel
    provider → 400 `MODULE_MESSAGES.nodeAccounts`. `chooseOwnModel`/`chooseNodeModel` (`lib/ai/choice.ts`): un modello di un account
    nodo con `nodes` spento → `ModelChoiceError` con `MODEL_UNAVAILABLE`.
  - Best practice: `luciusBestPracticeDefault` → `false` con `best_practice` spento; creare una conversazione con
    `bestPractice: true` o metterlo a `true` con un PATCH → 400 `MODULE_MESSAGES.bestPractice`.
  - `saveInstance` con `bugTeam: true` e `bug_reports` spento → `InstanceError` 400 `MODULE_MESSAGES.bugTeam`.

- [ ] **Step 1: test** — `instance-embedded-rules.test.ts` (`embeddedEnv()`): `POST /api/team-templates`
  con un ruolo `node` → 400 `MODULE_MESSAGES.nodeRoles`; con un ruolo `code: "write"` → 400 `MODULE_MESSAGES.codeRoles`; un modello
  con soli ruoli `cloud` senza codice → 201; `POST /api/agents/:id/triggers` con `kind: "webhook"` → 400
  `MODULE_MESSAGES.webhookTriggers`, con `kind: "schedule"` → 201; `GET /api/ai/providers` non contiene `claude_code_node`;
  `POST /api/ai/accounts` con quel provider → 400 `MODULE_MESSAGES.nodeAccounts`; `POST /api/character-conversations` di Lucius con
  `bestPractice: true` → 400 `MODULE_MESSAGES.bestPractice`; `PUT /api/team-instances/:id` con `bugTeam: true` → 400
  `MODULE_MESSAGES.bugTeam`. Caso `dati nati in un altro profilo`: squadra attiva inserita direttamente nel database con un ruolo
  `node` e un PLAN approvato; `startTask` del compito di quel ruolo → la riga del compito è `failed` con
  `MODULE_MESSAGES.nodeRoles`, esiste un evento `bloccato` e nessuna eccezione; lo stesso con un ruolo `cloud` con `code: "write"` →
  `blocked` con `MODULE_MESSAGES.codeRoles` e nessuna chiamata a GitHub (finto GitHub con zero richieste).
- [ ] **Step 2:** vitest del file → FAIL.
- [ ] **Step 3:** implementazione.
- [ ] **Step 4:** test → PASS; intera suite → PASS.
- [ ] **Step 5:** commit `feat(casello): ruoli, inneschi e account dei moduli spenti rifiutati`.

### Task 9: console, istanza e moduli

**Files:**
- Create: `artifacts/casello/src/lib/instance.ts`, `artifacts/casello/src/components/instance/instance-context.tsx`,
  `artifacts/casello/src/pages/session-missing.tsx`
- Test: `artifacts/casello/src/lib/instance.test.ts`
- Modify: `src/App.tsx`, `src/components/auth-gate.tsx`, `src/components/layout/user-menu.tsx`, `src/components/panel/tabs.ts`,
  `src/components/ai/model-picker.tsx`, più i punti della tabella qui sotto

**Interfaces:**
- Consumes: `useGetInstance`, `InstanceInfo`, `InstanceModule` (Task 3).
- Produces:
  - `lib/instance.ts` (puro): `moduleOn(info: Pick<InstanceInfo, "modules"> | undefined, id: InstanceModule): boolean`
    (`undefined` → `false`); `routeModule(path: string): InstanceModule | null` — `/alfred` → `voice`, `/nodes/pair` → `nodes`,
    `/analyses/<id>` → `architect`, `/apps/<id>/plan` → `plan`, `/apps/<id>/bugs/<n>` → `bug_reports`, ogni altro percorso → `null`;
    `instanceState(query: { isLoading: boolean; isError: boolean; data?: InstanceInfo }): "loading" | "error" | "ready"`;
    `createModes(info): ("github" | "manual" | "bootstrap")[]` — `github` con `app_registration` e `github`, `manual` con
    `app_registration`, `bootstrap` con `app_bootstrap`.
  - `instance-context.tsx`: `InstanceProvider` (una sola lettura di `/api/instance`, `staleTime: Infinity`; `loading` → lo stesso
    spinner di `AuthGate`; `error` → «Impossibile leggere la configurazione dell'istanza.» con «Riprova»); `useInstance(): InstanceInfo`;
    `useModule(id): boolean`; `<ModuleGate module="…">{children}</ModuleGate>` (non disegna nulla con il modulo spento).
  - `App.tsx`: `InstanceProvider` avvolge `WouterRouter`; ogni `<Route>` con `routeModule(path) !== null` si monta solo con il modulo acceso
    (altrimenti il percorso cade su `NotFound`).
  - `auth-gate.tsx`: su un 401 mostra `<Login />` con `login` acceso, `<SessionMissing />` altrimenti («Sessione non attiva.» e
    «Riprova»). `user-menu.tsx`: «Esci» solo con `login`.
  - `tabs.ts`: `tabOrder(surface, info?)` — con `info` toglie `bugs` se `bug_reports` è spento; senza `info` il risultato di oggi.
  - `model-picker.tsx:85-94`: con `nodes` spento si comporta come con `cloudOnly`.

  Punti da avvolgere in `ModuleGate` (o da nascondere con `useModule`):

  | Dove | Modulo |
  |---|---|
  | `pages/account.tsx`: `ApiTokensSection` :231 | `api_tokens` |
  | `pages/account.tsx`: `OAuthGrantsSection` :232 | `oauth_connector` |
  | `pages/account.tsx`: `NodesSection` :233 | `nodes` |
  | `pages/account.tsx`: `CollaudoSetupCard` :234 | `release_tests` |
  | `pages/account.tsx`: `AccessCard` :224 | `login` |
  | `pages/account.tsx`: righe GitHub di `AccessCard` :103-136, `InstallationsCard` :236, toast `?github=` :44-58 | `github` |
  | `components/account/characters-section.tsx`: `AlfredVoiceBlock` :410 | `voice` |
  | `components/account/characters-section.tsx`: `BestPracticeBlock` :426 | `best_practice` |
  | `pages/app-detail.tsx`: `AppArchitectureCard` :81 | `architecture` |
  | `pages/app-detail.tsx`: `EvolutionCard` :82 | `evolution` |
  | `pages/app-detail.tsx`: `ReleaseTestCard` :83 | `release_tests` |
  | `pages/app-detail.tsx`: `BugReportsCard` :84 | `bug_reports` |
  | `pages/app-detail.tsx`: `AnalysesCard` :87 | `architect` |
  | `pages/app-detail.tsx`: `FirstDeployCard` :88 | `app_bootstrap` |
  | `pages/app-detail.tsx`: «Piano e chat» :63-68 e soggetto `plan` di Lucius :37 | `plan` |
  | `components/apps/app-sources-card.tsx`: opzione «GitHub» :165 e blocchi :182-360 | `github` |
  | `components/apps/app-sources-card.tsx`: branch e indirizzo di prova :243-276 | `team_code` |
  | `components/apps/analyses-card.tsx`: interruttore della rianalisi :189-204 | `reanalysis` |
  | `components/apps/analyses-card.tsx`: casella delle best practice :214-222 | `best_practice` |
  | `pages/apps.tsx`: «Nuova app» :87-90, «Registra la prima app» :104-110, «Elimina» :156-162 | `app_registration` |
  | `components/apps/app-form-dialog.tsx`: pulsanti di modalità :302-314 (da `createModes`) | vedi `createModes` |
  | `components/agents/trigger-dialog.tsx`: opzione «Webhook» :329 | `webhooks` |
  | `pages/team-detail.tsx`: `TeamReadinessCard` :362 e la sua query :218-224 | `nodes` oppure `team_code` |
  | `pages/team-detail.tsx`: «Spazio di lavoro sul nodo» :442-472, `TeamAttachments` :371 | `nodes` |
  | `pages/team-detail.tsx`: casella «Squadra per i bug» :423-438, riga «Bug» :156-161 | `bug_reports` |
  | `components/teams/roles-editor.tsx`: campo «Codice» :188-215 | `team_code` |
  | `components/teams/roles-editor.tsx`: voce «Claude Code sul Mac» e suggerimento :172-185; `SkillPicker nodeAllowed` :272 | `nodes` |
  | tipo di skill «Nodo locale»: `skill-form-dialog.tsx:179-190`, `local-skills-editor.tsx:87-97`, filtro di `pages/skills.tsx:60-70` | `nodes` |
  | `components/panel/tabs/alfred-tab.tsx`: `AlfredVoiceBar` :74 | `voice` |
  | `components/characters/chat-toolbar.tsx`: interruttore «Best practice» :74-89 | `best_practice` |
  | soggetto `plan` di Lucius in `pages/analysis-detail.tsx:350` e `pages/app-bug-detail.tsx:53` | `plan` |

- [ ] **Step 1: test** — `instance.test.ts`: `moduleOn(undefined, "voice")` falso; `moduleOn({ modules: ["voice"] }, "voice")` vero;
  `routeModule` per i sei percorsi dell'elenco più `/apps/3` e `/` (entrambi `null`), `/apps/3/plan/` con la barra finale → `plan`;
  `stato dell'istanza`: `instanceState` dà `loading`, `error`, `ready` nei tre casi e `error` vince su `data` assente;
  `createModes({ modules: [] })` → `[]`, con tutti i moduli → `["github", "manual", "bootstrap"]`, con il solo `app_registration` → `["manual"]`;
  `tabOrder("embed", { modules: [] })` non contiene `bugs`, `tabOrder("embed")` resta l'elenco di oggi.
- [ ] **Step 2:** `corepack pnpm --filter @workspace/casello exec vitest run src/lib/instance.test.ts` → FAIL.
- [ ] **Step 3:** implementazione di `lib/instance.ts`, del contesto, di `App.tsx`, `auth-gate.tsx`, `user-menu.tsx`, `tabs.ts`, `model-picker.tsx`.
- [ ] **Step 4:** i punti della tabella, una pagina per commit se servono più commit.
- [ ] **Step 5:** test → PASS; typecheck verde; prova a mano: `corepack pnpm run dev` (profilo predefinito) → la console è identica a
  oggi; poi `INSTANCE_PROFILE=embedded AUTH_DISABLED=true corepack pnpm run dev` sullo stesso database → nessuna richiesta 404 nella
  scheda Rete aprendo Dashboard, App, scheda App, Agenti, scheda agente, Squadre, scheda squadra, Account; `/alfred` mostra «Pagina non trovata».
- [ ] **Step 6:** commit `feat(casello): console che mostra solo i moduli accesi`.

### Task 10: pannello incorporato senza OAuth

**Files:**
- Create: `artifacts/casello/src/embed/session-host.ts`; `artifacts/casello/embed-host-demo.html` (solo sviluppo, come
  `embed-demo.html`: un riquadro verso `embed?app=<slug>` sulla stessa origine e tre pulsanti che mandano al riquadro, con
  `postMessage` verso la propria origine, i messaggi `open`, `context` e `theme` del protocollo; non entra nella build)
- Test: `artifacts/casello/src/embed/session-host.test.ts`
- Modify: `artifacts/casello/src/embed/use-host.ts:95-150`, `artifacts/casello/src/embed/embed-app.tsx:41-45,225-300`

**Interfaces:**
- Consumes: `InstanceProvider`, `useModule`, `tabOrder(surface, info)` (Task 9).
- Produces:
  - `session-host.ts` (puro): `sessionHostConfig(ownOrigin: string): { allowed: true; clientId: null; appName: null; origin: string; bugs: { enabled: false; identity: false } }`;
    `acceptsMessage(event: { origin: string; fromParent: boolean }, ownOrigin: string): boolean` — vero solo con `fromParent` e `origin === ownOrigin`.
  - `useHost(opts: { oauth: boolean })`: con `oauth: true` come oggi; con `false` non chiama `getEmbedConfig`, usa
    `sessionHostConfig(window.location.origin)`, accetta i messaggi con `acceptsMessage`, manda `ready` al genitore sulla propria origine.
  - `EmbedApp`: `InstanceProvider` attorno a tutto; con `embed_oauth` spento chiama una volta `setAuthTokenGetter(null)` e
    `setRequestCredentials("same-origin")`, non mostra mai la schermata di collegamento né il pannello del visitatore, e su un 401 di
    `getCurrentUser()` mostra `<Led state="ko" label="Sessione non attiva" />` con «Riprova». Con `embed_oauth` acceso nulla cambia.

- [ ] **Step 1: test** — `session-host.test.ts`: `sessionHostConfig("https://q.example")` ha `allowed: true`, `clientId: null`,
  `origin: "https://q.example"`, `bugs.enabled: false`; `acceptsMessage({ origin: "https://q.example", fromParent: true }, "https://q.example")`
  vero; origine diversa falso; stessa origine ma `fromParent: false` falso.
- [ ] **Step 2:** vitest del file → FAIL.
- [ ] **Step 3:** implementazione.
- [ ] **Step 4:** test → PASS (anche `src/embed/*.test.ts` esistenti, intatti); prova a mano con
  `INSTANCE_PROFILE=embedded AUTH_DISABLED=true corepack pnpm run dev`: `http://localhost:5173/embed-host-demo.html?app=<slug di un'App esistente>`
  mostra nel riquadro le schede senza «Collega con Botcave», e i tre pulsanti aprono una scheda, cambiano il contesto e il tema;
  con il profilo predefinito `artifacts/casello/embed-demo.html` funziona come oggi.
- [ ] **Step 5:** commit `feat(casello): pannello incorporato senza OAuth quando il modulo è spento`.

### Task 11: documentazione

**Files:**
- Modify: `CLAUDE.md` (sezione nuova «Profili d'istanza e moduli» dopo «Modello di dominio»; riga in «Stato»; `lib/instance-config`
  e `lib/instance/` in «Dove stanno le cose»; `INSTANCE_PROFILE` in «Deploy»; comando di test del pacchetto in «Comandi»)

- [ ] **Step 1:** scrivi la sezione: i tre profili, la tabella dei moduli, la regola «una route non montata risponde come un
  percorso inesistente», l'identità nel profilo `embedded` (401 fino alla fase 2, `AUTH_DISABLED=true` in locale), come provare
  un'istanza `embedded` locale (dati preparati in `standalone`, poi riavvio sullo stesso database con `INSTANCE_PROFILE=embedded`).
- [ ] **Step 2:** `corepack pnpm run typecheck` e le due suite → verdi.
- [ ] **Step 3:** commit `docs(casello): profili d'istanza e moduli`; PR verso `main` con: cosa cambia, come si è provato, nessuna
  migrazione, variabile nuova `INSTANCE_PROFILE` (facoltativa, predefinito `standalone`: in produzione non va impostata).
