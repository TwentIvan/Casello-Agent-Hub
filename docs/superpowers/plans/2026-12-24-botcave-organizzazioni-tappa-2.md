# Botcave: organizzazioni, tappa 2 «App e rete» (B7) — piano

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** chiudere B7 della revisione: il segreto di servizio di un'App non si estrae più cambiandone l'indirizzo e gli indirizzi delle App non raggiungono loopback, link-local, metadati e reti private, salvo un elenco di host interni ammessi.

**Architecture:** un modulo unico `lib/tools/app-network.ts` decide se un indirizzo di App è ammesso, al salvataggio (forma e IP letterali) e a ogni connessione (indirizzo risolto, con un `fetch` di undici il cui `lookup` è guardato). Tutte le chiamate verso le App (tool HTTP, client MCP, contratto OpenAPI) usano quel `fetch` per default. La PATCH dell'App azzera il segreto di servizio quando cambia l'origine di un indirizzo o l'header di servizio senza un segreto nuovo, e il token manuale quando cambia `sourceRepo`.

**Tech Stack:** Express 5, Drizzle, Vitest con PGlite, `undici` (nuova dipendenza, versione allineata a quella di Node 24: 7.18.2).

**Spec:** `docs/superpowers/specs/2026-12-21-botcave-organizzazioni-design.md` §6.4 e §13 punto 2; problema descritto in `docs/revisioni/2026-12-18-revisione-botcave.md` §B7. Base: branch `feat/organizzazioni` (tappa 1), qui `feat/organizzazioni-app-rete`.

## Global Constraints

- Già fatto nella tappa 1 e da non rifare: indirizzi, autenticazione, header, segreto di servizio, sorgente GitHub e token manuale si cambiano solo con `edit_secrets` (admin, sessione), nel registro delle azioni come `app.update`.
- «Se cambia l'origine di un indirizzo o l'header di servizio, nella stessa richiesta va dato un segreto nuovo, altrimenti quello salvato si cancella. Lo stesso per il token manuale al cambio di `source_repo`. Tutto nel registro delle azioni.» (spec §6.4)
- «Filtro di rete per gli indirizzi delle App, al salvataggio e a ogni connessione (indirizzo risolto ricontrollato, come `guardedLookup`): mai loopback, link-local, metadati, reti private, salvo gli host di `APP_INTERNAL_HOSTS`.» (spec §6.4)
- `APP_INTERNAL_HOSTS`: elenco `host:porta` separato da virgole, confronto esatto su nome (minuscolo, senza punto finale) e porta effettiva (80/443 se assente). **Non impostata = `localhost:3000`** (Botcave stessa, App 4: `internal_base_url http://localhost:3000`); impostata a stringa vuota = nessun host interno. Letta a ogni chiamata, come `EMBED_ALLOWED_ORIGINS`.
- Deroga dei test: con `CASELLO_TEST_ALLOW_LOOPBACK=1` e `NODE_ENV` diverso da `production` il loopback è ammesso (la regola già usata da `lib/ai/providers.ts`, da esportare e riusare, non duplicare). In produzione la variabile è ignorata.
- Messaggi fissi in italiano, mai l'indirizzo risolto né il testo dell'errore di rete nelle risposte; nei log solo id dell'App, host e motivo.
- Commenti, documentazione e commit in italiano; identificatori in inglese. `corepack pnpm`. Nessuna migrazione (nessuna colonna nuova). Niente modifiche ai file `docs/migrations/*-post.sql`.
- Console: token di design, LED, niente scroll orizzontale a 1280 px, niente punti esclamativi; solo hook generati da Orval.

## Review Focus

1. Un nome DNS pubblico che risolve a `127.0.0.1` o `169.254.169.254` (DNS rebinding, `nip.io`): deve fallire alla connessione anche se al salvataggio era ammesso — test nel Task 1 con un resolver finto.
2. IP letterali scritti in forme alternative (`http://2130706433/`, `http://0x7f000001/`, `http://[::ffff:127.0.0.1]/`, `http://[::1]:3000/`): rifiutati al salvataggio — il parser URL li normalizza, il test li elenca (Task 1).
3. `localhost:3000` ammesso ma `localhost:3001` no, e `LOCALHOST:3000.`/`localhost.:3000` trattati come `localhost:3000` — test nel Task 1.
4. PATCH che cambia solo il percorso dell'indirizzo (stessa origine) o solo lo schema dell'header di servizio (stesso nome): il segreto resta; cambio da `http` a `https` sullo stesso host o di porta: il segreto si cancella — test nel Task 3.
5. App già in produzione con un indirizzo che ora è vietato: non si cancella nulla, le chiamate falliscono con il messaggio fisso e all'avvio un avviso nel log ne elenca gli id — test nel Task 2.

---

### Task 1: politica di rete degli indirizzi delle App

**Files:**
- Create: `artifacts/api-server/src/lib/tools/app-network.ts`
- Modify: `artifacts/api-server/src/lib/ai/providers.ts` (esportare `testLoopbackAllowed` e le funzioni IP già presenti che servono: `isPublicIp` c'è già), `artifacts/api-server/package.json` (dipendenza `undici` `7.18.2`), `pnpm-lock.yaml`
- Test: `artifacts/api-server/src/lib/tools/app-network.test.ts`

**Interfaces:**
- Produces:
  - `appInternalHosts(): Set<string>` — voci normalizzate `host:porta`.
  - `checkAppAddress(raw: string): string | null` — controllo al salvataggio, dopo `parseAppBaseUrl`: `null` se ammesso, altrimenti `APP_NETWORK_MESSAGES.notAllowed`. Rifiuta: IP letterale non pubblico (`isPublicIp` falso) e nomi interni (`localhost`, `*.localhost`, etichetta singola, `.local`, `.internal`, `metadata.google.internal`), salvo che `host:porta` sia in `appInternalHosts()` o valga la deroga dei test per il loopback. Nessuna risoluzione DNS.
  - `appLookup(resolve?)` — come `guardedLookup` di `lib/oauth/clients.ts`, ma con la porta della richiesta: ammette se `host:porta` è interno, altrimenti tutti gli indirizzi risolti devono essere pubblici; il socket riceve gli indirizzi verificati (niente seconda risoluzione).
  - `appFetch: typeof fetch` — `fetch` di undici con un `Agent` il cui `connect.lookup` è `appLookup` e che ricontrolla anche gli IP letterali (il lookup non è chiamato per gli IP): una richiesta verso un indirizzo non ammesso rifiuta con `AppNetworkError` (messaggio `APP_NETWORK_MESSAGES.notAllowed`). Nessun redirect cambiato: i chiamanti già usano `redirect: "manual"`.
  - `APP_NETWORK_MESSAGES = { notAllowed: "indirizzo dell'app non ammesso: rete privata, loopback o metadati (gli host interni vanno in APP_INTERNAL_HOSTS)" }`, `class AppNetworkError extends Error`.

- [ ] **Step 1: test** `app-network.test.ts`:
  - `checkAppAddress` rifiuta `http://127.0.0.1:3000`, `http://2130706433/`, `http://0x7f000001/`, `http://[::1]:3000/`, `http://[::ffff:127.0.0.1]/`, `http://169.254.169.254/latest`, `http://10.0.0.5/`, `http://metadata.google.internal/`, `http://casello-api:3000/`, `http://foo.internal/` con `APP_INTERNAL_HOSTS` non impostata e senza deroga;
  - ammette `https://hubup.fantamister.cloud`, `http://localhost:3000` (default), e con `APP_INTERNAL_HOSTS="casello-api:3000,localhost:3000"` ammette `http://casello-api:3000/api` e rifiuta `http://casello-api:3001/`; `LOCALHOST:3000` e `localhost.:3000` valgono come `localhost:3000`; con `APP_INTERNAL_HOSTS=""` rifiuta `http://localhost:3000`;
  - con `CASELLO_TEST_ALLOW_LOOPBACK=1` e `NODE_ENV=test` ammette `http://127.0.0.1:4567`; con `NODE_ENV=production` no;
  - `appLookup` con un resolver finto: `evil.example` → `127.0.0.1` rifiuta, → `93.184.216.34` ammette e consegna quell'indirizzo; un host interno di `APP_INTERNAL_HOSTS` che risolve a `172.18.0.4` ammette;
  - `appFetch` verso un server di prova su `127.0.0.1` senza deroga rifiuta con `AppNetworkError`; con la deroga risponde.
- [ ] **Step 2:** eseguire il file → FAIL (modulo assente).
- [ ] **Step 3:** aggiungere `undici` con `corepack pnpm --filter @workspace/api-server add undici@7.18.2` e implementare il modulo.
- [ ] **Step 4:** eseguire il file e il typecheck → PASS.
- [ ] **Step 5: commit** `feat(casello): filtro di rete per gli indirizzi delle App`

### Task 2: filtro al salvataggio e a ogni connessione

**Files:**
- Modify: `artifacts/api-server/src/routes/apps.ts` (`connectionError`: anche `openapiUrl`, poi `checkAppAddress` dopo `parseAppBaseUrl`), `artifacts/api-server/src/lib/app-bootstrap/service.ts` (passo `register`: `base_url` con `checkAppAddress`), `artifacts/api-server/src/lib/tools/executor.ts` (default `fetchImpl` = `appFetch`; `AppNetworkError` → `ToolError` col messaggio fisso), `artifacts/api-server/src/lib/tools/mcp-client.ts` (default = `appFetch`, stesso errore), `artifacts/api-server/src/lib/architect/sources.ts` (`fetchOpenApi` default = `appFetch`; un candidato non ammesso si salta come uno non raggiungibile), `artifacts/api-server/src/index.ts` (avviso all'avvio)
- Create: `artifacts/api-server/src/lib/tools/app-network-scan.ts` (`scanAppAddresses(): Promise<number[]>`, id delle App con un indirizzo `base_url`/`internal_base_url`/`mcp_url`/`openapi_url` che non passa `checkAppAddress`; in `index.ts` dopo le migrazioni: `logger.warn({ appIds }, "App con indirizzi non ammessi dal filtro di rete")` se non vuoto, mai bloccante)
- Test: `artifacts/api-server/src/routes/apps.test.ts` (o un file nuovo `src/routes/app-network.test.ts`), `src/lib/tools/executor.test.ts`, `src/lib/tools/mcp-client.test.ts`, `src/lib/tools/app-network-scan.test.ts`

**Interfaces:**
- Consumes: `checkAppAddress`, `appFetch`, `AppNetworkError`, `APP_NETWORK_MESSAGES` (Task 1).
- Produces: nessuna interfaccia nuova per gli altri task.

- [ ] **Step 1: test**:
  - `PATCH /api/apps/:id` da admin in sessione con `{"internalBaseUrl":"http://169.254.169.254"}` → 400 `internalBaseUrl: indirizzo dell'app non ammesso…`; lo stesso per `mcpUrl`, `baseUrl`, `openapiUrl` e per `POST /api/apps`; `{"internalBaseUrl":"http://localhost:3000"}` → 200;
  - un tool HTTP di un'App con `internal_base_url` `http://127.0.0.1:<porta>` (scritto direttamente nel DB, senza deroga) → l'esecutore risponde `ToolError` col messaggio fisso e il server di prova non riceve richieste;
  - `tools/list` del client MCP verso un indirizzo vietato → errore col messaggio fisso;
  - `scanAppAddresses` restituisce l'id di un'App con `mcp_url` `http://10.0.0.1/mcp` e non quello di un'App con indirizzi pubblici.
- [ ] **Step 2:** eseguire i file → FAIL.
- [ ] **Step 3:** implementare. I test esistenti che parlano con server di prova su loopback senza passare `fetchImpl` devono attivare la deroga `CASELLO_TEST_ALLOW_LOOPBACK` come fa `test/fake-provider.ts` (aiuto condiviso nei file di test, non nel codice di produzione).
- [ ] **Step 4:** eseguire i file toccati (uno alla volta) e il typecheck → PASS.
- [ ] **Step 5: commit** `feat(casello): indirizzi delle App filtrati al salvataggio e a ogni chiamata`

### Task 3: segreto cancellato al cambio d'indirizzo

**Files:**
- Modify: `artifacts/api-server/src/routes/apps.ts` (`updateAppService`), `artifacts/api-server/src/lib/audit/actions.ts` (dettaglio di `app.update`), `artifacts/casello/src/components/apps/app-form-dialog.tsx` (avviso), `artifacts/casello/src/lib/` (logica pura dell'avviso, file nuovo `app-secret-reset.ts`)
- Test: `artifacts/api-server/src/routes/app-secret-reset.test.ts`, `artifacts/api-server/src/lib/audit/actions.test.ts`, `artifacts/casello/src/lib/app-secret-reset.test.ts`

**Interfaces:**
- Produces (esportate da `routes/apps.ts`, pure): `serviceSecretResetNeeded(body, current: AppRow): boolean` — vero se `baseUrl`, `internalBaseUrl` o `mcpUrl` nel corpo hanno un'origine (schema, host minuscolo, porta effettiva) diversa da quella salvata (anche da null a valore o viceversa) oppure se `serviceAuth.header` (confronto senza maiuscole) è diverso da quello salvato, e il corpo non porta `serviceSecret`; `sourceTokenResetNeeded(body, current): boolean` — vero se `sourceRepo` cambia e il corpo non porta un `sourceToken` non vuoto.
- Console: `secretResetWarning(form, app): "service" | "source" | "both" | null` in `artifacts/casello/src/lib/app-secret-reset.ts`, con le stesse regole lato client.

- [ ] **Step 1: test**:
  - con segreto salvato: PATCH `{"mcpUrl":"https://altro.example/mcp"}` → 200, `serviceSecretSet: false`; poi `POST /api/apps/:id/mcp-tools/refresh` non manda l'header di servizio (server finto che registra gli header, con la deroga di loopback);
  - PATCH `{"mcpUrl":"https://altro.example/mcp","serviceSecret":"nuovo"}` → `serviceSecretSet: true`;
  - stessa origine con percorso diverso (`https://hubup.example/api` → `https://hubup.example/v2`) → il segreto resta; `http://` → `https://` sullo stesso host → si cancella; cambio di porta → si cancella;
  - `serviceAuth` con lo stesso header e scheme diverso → resta; header diverso → si cancella;
  - `sourceRepo` cambiato senza `sourceToken` → `sourceTokenSet: false`; con un `sourceToken` nuovo → resta impostato;
  - evento `app.update` del registro con `serviceSecretCleared: true` / `sourceTokenCleared: true` (booleani, mai valori);
  - console: `secretResetWarning` per i casi sopra.
- [ ] **Step 2:** eseguire → FAIL.
- [ ] **Step 3:** implementare: nella stessa UPDATE di `updateAppService`, `serviceSecretEnc: null` e/o `sourceTokenEnc: null` quando le funzioni lo dicono. Console: sotto i campi d'indirizzo e d'autenticazione di servizio, quando `secretResetWarning` non è null, una riga «Il segreto di servizio verrà cancellato: inseriscilo di nuovo nel campo qui sotto» (e l'analoga per il token di GitHub), con il colore d'avviso dei token di design.
- [ ] **Step 4:** eseguire i file (uno alla volta), test della console e typecheck → PASS.
- [ ] **Step 5: commit** `feat(casello): segreto dell'App cancellato al cambio d'indirizzo`

### Task 4: prova di flusso e documentazione

**Files:**
- Modify: `artifacts/api-server/test/organizations-flow.test.ts` (scenario della §11 rimasto alla tappa 2), `CLAUDE.md` (sezione «Organizzazioni di Botcave»: tappa 2 fatta; «Modello di dominio» App; «Deploy»: variabile `APP_INTERNAL_HOSTS` su `casello-api`, default `localhost:3000`, e controllo prima del deploy degli indirizzi interni delle App esistenti; «Agenti operativi»: l'esecutore raggiunge solo indirizzi ammessi), `docs/revisioni/2026-12-18-revisione-botcave.md` (nota: B7 chiuso)

- [ ] **Step 1: test** nella prova di flusso: l'admin cambia l'indirizzo di un'App senza segreto nuovo → il segreto si cancella; un indirizzo verso `169.254.169.254` → 400.
- [ ] **Step 2:** eseguire la prova di flusso → PASS (le funzioni ci sono dai Task 2–3).
- [ ] **Step 3:** aggiornare `CLAUDE.md` (descrivere il codice com'è) e la nota della revisione.
- [ ] **Step 4:** typecheck e prova di flusso → PASS. La suite completa la esegue la CI.
- [ ] **Step 5: commit** `docs(casello): App e rete, prova di flusso`
