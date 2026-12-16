# Botcave senza marchio · fase 1c: marchio, nomi nei prompt e prova «nessun marchio» — piano di implementazione

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** nel profilo `embedded` nessun testo, titolo, immagine, messaggio d'errore o prompt contiene «Botcave», «Casello»,
«Alfred», «Lucius» o «Barbara»: nomi e loghi vengono dal catalogo del marchio dell'installazione (`BRAND_FILE`). Nel profilo
`standalone` il catalogo ha i valori di oggi e nulla cambia.

**Architecture:** il catalogo del marchio è un file JSON letto all'avvio dall'API e dal container web (stessa lettura, nel pacchetto
condiviso). Nel codice non resta nessun letterale con le cinque parole: il server compone prompt e messaggi con i nomi del
catalogo; la console prende i nomi da `GET /api/instance` e ogni testo che li nomina passa da un catalogo di messaggi con
segnaposto (`{product}`, `{assistant}`, `{designer}`, `{coordinator}`). Tre prove automatiche fanno da definizione di «finito»:
scansione dei letterali (API e console), prompt del profilo `embedded`, scansione dei file serviti dall'immagine web.

**Tech Stack:** TypeScript, Vitest, `intl-messageformat` (sintassi ICU MessageFormat), React, Vite 7, nginx, Docker in CI.

**Spec:** `docs/superpowers/specs/2026-12-04-botcave-senza-marchio-design.md` (sezioni 6, 16, 19). Piano d'insieme della fase 1:
`docs/superpowers/plans/2026-12-04-botcave-senza-marchio-fase-1.md`. **Richiede** i piani 1a e 1b eseguiti.

## Global Constraints

- **Invariante:** nel profilo `standalone` ogni testo, prompt, pagina e immagine è identico a oggi. Nessun file di test esistente
  si modifica (si aggiungono solo file di setup e test nuovi).
- **Parole vietate** (profilo `embedded`): `Botcave`, `Casello`, `Alfred`, `Lucius`, `Barbara`, anche tutte maiuscole. Le forme
  minuscole negli identificatori (`casello.sid`, `/api/alfred/…`, `character: "lucius"`, `botcave-theme`, `{ botcave: 1 }`) sono
  nomi interni del protocollo e restano: nessun identificatore, route, tabella, variabile o chiave si rinomina.
- Voci del catalogo e segnaposto: `productName` → `{product}`, `assistantName` → `{assistant}`, `designerName` → `{designer}`,
  `coordinatorName` → `{coordinator}`, `studioTitle` → `{studio}`; `logo`, `logoDark`, `favicon` sono nomi di file accanto al catalogo.
  Valori di `standalone`: «Botcave», «Barbara», «Lucius», «Alfred», «Botcave». Predefiniti di `embedded` per le voci assenti:
  «Assistente», «Progettista», «Coordinatore», «Studio degli agenti»; `productName` è obbligatorio.
- Colori e font non stanno nel catalogo; nel profilo `embedded` non compaiono segni dei personaggi, volta della caverna né logo di
  Botcave: icone neutre di `lucide-react` e un'intestazione con logo e nome dell'ospite. Solo token di `design/tokens.css`, niente
  ombre, niente scorrimento orizzontale a 1280 px.
- Fuori da questo piano: i testi che non nominano il marchio (piano 1d), inglese e tedesco (fase 8), il tema passato dall'ospite e
  i font serviti dalla stessa origine (fase 2), le schede dell'operatore (fase 2).
- Differenza dalla tabella della sezione 16 della spec: il caricatore `src/embed/loader/` (`botcave.js`, `window.Botcave`) non
  cambia. È lo script del plugin con marchio (spec, sezione 10) e il profilo `embedded` non lo serve: resta l'unica eccezione
  dichiarata alla regola dei letterali.
- Nessun segreto nel repository: il file del marchio d'esempio contiene solo nomi inventati.
- Dipendenze nuove solo se pubblicate da più di un giorno (`minimumReleaseAge`); file generati da Orval committati;
  `corepack pnpm run typecheck` verde prima di ogni commit; commit in italiano `feat(casello): …`.

## Review Focus

1. Catalogo con un nome che contiene HTML (`<b>x</b>`), un a capo, più di 40 caratteri o una parola vietata: l'avvio si ferma con
   un messaggio fisso; un nome con `&` o `"` finisce nel titolo della pagina con i caratteri protetti (Task 1, test
   `nomi rifiutati`; Task 8, test `titolo con caratteri speciali`).
2. Nome del prodotto con graffe o apostrofi («L'Aquila {Energia}»): compare tale e quale nei testi e nei prompt, senza essere letto
   come sintassi del messaggio né espanso una seconda volta (Task 2, test `nessuna doppia sostituzione`; Task 5, test `valori con graffe e apostrofi`).
3. Messaggio del catalogo con un apostrofo subito prima di un segnaposto («l'{assistant}»): la prova del catalogo fallisce e
   indica di raddoppiarlo (Task 5, test `apostrofo prima di una graffa`).
4. Catalogo senza loghi, con il solo logo chiaro o con un file che non esiste: senza loghi resta il nome; con il tema scuro e
   senza `logoDark` si usa `logo`; un file nominato e assente ferma l'avvio del container web (Task 6, test `immagini del marchio`;
   Task 8, test `file del logo mancante`).
5. Nome dato a un bot nella scheda App (`apps.lead_name`): continua a vincere sul catalogo (Task 2, test `il nome dell'App vince`).
6. `BRAND_FILE` assente con `INSTANCE_PROFILE=embedded`: API e container web non partono; con `standalone` un `BRAND_FILE`
   impostato si ignora con un avviso (Task 2 e Task 8, test `catalogo obbligatorio`).

---

### Task 1: catalogo del marchio nel pacchetto condiviso

**Files:**
- Create: `lib/instance-config/src/brand.ts`, `lib/instance-config/src/brand-scan.ts`
- Test: `lib/instance-config/src/brand.test.ts`, `lib/instance-config/src/brand-scan.test.ts`
- Modify: `lib/instance-config/package.json` (esportazioni `"./brand"` e `"./brand-scan"`; devDependency `typescript` con la versione della radice)

**Interfaces:**
- Consumes: `InstanceProfile`, `InstanceConfigError` (piano 1a).
- Produces:
  - `brand.ts` (puro): `FORBIDDEN_BRAND_WORDS = ["Botcave", "Casello", "Alfred", "Lucius", "Barbara"] as const`;
    `type BrandStyle = "botcave" | "neutral"`;
    `interface Brand { style: BrandStyle; productName: string; assistantName: string; designerName: string; coordinatorName: string; studioTitle: string; logo: string | null; logoDark: string | null; favicon: string | null }`;
    `STANDALONE_BRAND: Brand` (`style: "botcave"`, «Botcave», «Barbara», «Lucius», «Alfred», studio «Botcave», immagini `null`);
    `parseBrandFile(json: string): Brand` (`style: "neutral"`, predefiniti per le voci assenti);
    `brandFor(profile: InstanceProfile, fileContent: string | null): Brand` — `standalone` e `hub` → `STANDALONE_BRAND` qualunque
    sia il file; `embedded` senza file → `InstanceConfigError(BRAND_FILE_REQUIRED)`, con file → `parseBrandFile`;
    `hasForbiddenWord(text: string): boolean` (senza distinguere le maiuscole).
    Regole di `parseBrandFile`, ognuna con il suo messaggio fisso `BRAND_FILE non valido: <motivo>`: al più 16 384 caratteri
    (`file troppo grande`); JSON di un oggetto (`JSON non leggibile`); solo le otto voci (`voce non prevista`); `productName`
    obbligatorio (`productName obbligatorio`); nomi: stringhe che, tolti gli spazi ai bordi, hanno 1..40 caratteri (60 per
    `studioTitle`), su una riga, senza caratteri di controllo né `<` `>` (`nome non valido`); `logo` e `logoDark`
    `^[A-Za-z0-9._-]{1,100}\.(svg|png|webp)$`, `favicon` anche `.ico` (`file non valido`); nessun valore con una parola vietata
    (`nome riservato`). `BRAND_FILE_REQUIRED = "BRAND_FILE è obbligatorio con INSTANCE_PROFILE=embedded"`.
  - `brand-scan.ts` (solo Node, per le prove): `scanBrandWords(opts: { root: string; exclude?: RegExp[]; allow?: string[] }): { file: string; line: number; text: string }[]` —
    con il compilatore TypeScript legge ogni `.ts`/`.tsx` sotto `root` (esclusi `*.test.ts(x)`, `*.d.ts`, `node_modules`,
    `generated` e i percorsi di `exclude`) e restituisce i letterali di stringa, le parti dei template e i testi JSX che contengono
    una parola vietata con l'iniziale maiuscola o tutta maiuscola, come parola intera; ignora le dichiarazioni `import`/`export … from`
    e i letterali uguali a una voce di `allow`.

- [ ] **Step 1: test** — `brand.test.ts`: `brandFor("standalone", null)` e `brandFor("hub", '{"productName":"X"}')` → `STANDALONE_BRAND`;
  `brandFor("embedded", null)` lancia `BRAND_FILE_REQUIRED`; `parseBrandFile('{"productName":"Quadrante"}')` → `style: "neutral"`,
  «Quadrante», «Assistente», «Progettista», «Coordinatore», «Studio degli agenti», immagini `null`; un file completo torna uguale
  (nomi senza spazi ai bordi); `nomi rifiutati`: `"<b>x</b>"`, `"a\nb"`, 41 caratteri, `""`, un numero, `"Il mio Alfred"`,
  `"BOTCAVE"`, `logo: "../x.svg"`, `logo: "x.exe"`, voce `colore`, JSON rotto, 17 000 caratteri → `InstanceConfigError` con il
  motivo giusto; `hasForbiddenWord("lucius")` vero, `("Quadrante")` falso. `brand-scan.test.ts` (cartella temporanea): un file
  con `const a = "Chiedi ad Alfred"`, un commento `// Botcave`, `import x from "./Alfred"`, un identificatore `AlfredMark`, un
  testo JSX `<p>Apri Botcave</p>` e un template `` `ciao ${n} di Lucius` `` → tre risultati (la stringa, il JSX, la parte del
  template) con le righe giuste; con `allow: ["Chiedi ad Alfred"]` due.
- [ ] **Step 2:** `corepack pnpm install`, `corepack pnpm --filter @workspace/instance-config run test` → FAIL.
- [ ] **Step 3:** implementazione.
- [ ] **Step 4:** test → PASS; typecheck verde.
- [ ] **Step 5:** commit `feat(casello): catalogo del marchio e scansione delle parole di marca`.

### Task 2: marchio nell'API e in `GET /api/instance`

**Files:**
- Create: `artifacts/api-server/src/lib/instance/brand.ts`
- Test: `artifacts/api-server/src/lib/instance/brand.test.ts`, `artifacts/api-server/test/instance-brand.test.ts` (profilo
  `embedded` con `embeddedEnv()` e la fixture `test/fixtures/brand/brand.json`, entrambe del piano 1a: da qui in poi il catalogo
  della fixture viene letto davvero, e i test `embedded` del piano 1a continuano a passare senza modifiche)
- Modify: `artifacts/api-server/src/index.ts`, `src/routes/instance.ts`, `src/lib/apps/bot-names.ts`, `lib/api-spec/openapi.yaml`
  (schema `InstanceInfo`: campo obbligatorio `brand`; schema nuovo `InstanceBrand`), file generati

**Interfaces:**
- Consumes: `brandFor`, `Brand`, `STANDALONE_BRAND` (Task 1); `instanceProfile()` (piano 1a).
- Produces:
  - `lib/instance/brand.ts`: `brand(): Brand` — alla prima chiamata legge `process.env.BRAND_FILE` (file letto con
    `readFileSync`, al più 16 KB) e chiama `brandFor(instanceProfile(), contenuto)`; poi restituisce sempre lo stesso oggetto. In
    `standalone`/`hub` con `BRAND_FILE` impostato registra una volta l'avviso «BRAND_FILE ignorato: vale solo con
    INSTANCE_PROFILE=embedded». `brandText(template: string): string` — sostituisce in un solo passaggio `{product}`,
    `{assistant}`, `{designer}`, `{coordinator}`, `{studio}` con i valori del catalogo; ogni altro testo resta com'è.
  - `index.ts`: subito dopo la lettura del profilo, `brand()` dentro `try`: su `InstanceConfigError` registra il messaggio ed esce con 1.
  - `GET /api/instance` → `{ modules, brand }` con `InstanceBrand = { style, productName, assistantName, designerName, coordinatorName, studioTitle, logo, logoDark, favicon }`;
    `logo`, `logoDark`, `favicon` sono `null` oppure il percorso relativo alla base `brand/<nome del file>`.
  - `bot-names.ts`: `BOT_NAME_DEFAULTS = { alfred: brand().coordinatorName, lucius: brand().designerName, lead: "Responsabile" }`,
    `CASELLO_LEAD_NAME = brand().assistantName`; `resolveBotNames(app)`: il nome dell'App vince; senza, `alfred` e `lucius` dai
    predefiniti e `lead` = `brand().assistantName` per l'App `casello` (stile `botcave`) o per ogni App (stile `neutral`),
    altrimenti «Responsabile».

- [ ] **Step 1: test** — `brand.test.ts` (profilo predefinito): `brand()` è `STANDALONE_BRAND`; `brandText("Sei {coordinator} di {product}")`
  → «Sei Alfred di Botcave»; `brandText("{sconosciuto} {product}")` → «{sconosciuto} Botcave». `instance-brand.test.ts`, primo
  `describe` (profilo predefinito): `GET /api/instance` ha `brand.style === "botcave"` e `brand.productName === "Botcave"`;
  `resolveBotNames` per l'App `casello` senza nomi → `{ alfred: "Alfred", lucius: "Lucius", lead: "Barbara" }`, per un'altra App →
  `lead: "Responsabile"`. Secondo `describe` (`embeddedEnv()`: fixture con «Quadrante», «Assistente», «Progettista»,
  «Coordinatore», «Studio degli agenti», `logo: "logo.svg"`; moduli reimportati dopo `vi.resetModules()`): `brand.style === "neutral"`,
  `brand.logo === "brand/logo.svg"`; `resolveBotNames` di un'App qualunque → `{ alfred: "Coordinatore", lucius: "Progettista", lead: "Assistente" }`;
  `il nome dell'App vince`: con `leadName: "Ada"` → `lead: "Ada"`; `nessuna doppia sostituzione`: con un catalogo il cui
  `productName` è `L'Aquila {assistant}` (file temporaneo passato con `embeddedEnv({ BRAND_FILE: <percorso> })`)
  `brandText("{product}")` → `L'Aquila {assistant}`; `catalogo obbligatorio`: con `embeddedEnv({ BRAND_FILE: undefined })`
  l'importazione di `../src/lib/instance/brand` seguita da `brand()` lancia `BRAND_FILE_REQUIRED`.
- [ ] **Step 2:** vitest dei due file → FAIL.
- [ ] **Step 3:** contratto, codegen, implementazione.
- [ ] **Step 4:** test → PASS; intera suite → PASS.
- [ ] **Step 5:** commit `feat(casello): marchio dell'installazione nell'API`.

### Task 3: prompt e messaggi dei moduli sempre accesi

**Files:**
- Test (prima di ogni modifica): `artifacts/api-server/test/prompts-standalone.golden.test.ts`
- Test: `artifacts/api-server/test/no-brand-embedded.test.ts`
- Modify: `artifacts/api-server/src/lib/characters/instructions.ts:23-44`, `lib/run-executor.ts:60-61`,
  `lib/teams/turn-runner.ts:52-53,71,88,95,98,304`, `lib/teams/task-runner.ts:91,107`, `lib/teams/role-links-runtime.ts:243`,
  `lib/team-chat/context.ts:93,174`, `lib/team-chat/decide.ts:27`, `routes/team-chat.ts:59`, `lib/lead-chat/messages.ts:4-43`,
  `lib/lead-chat/input.ts:9,15`, `lib/budget.ts:407`, `lib/memory/summaries.ts:110`,
  `lib/characters/subjects/alfred-thread.ts:71,139,326`, `lib/characters/types.ts:83,96,100`, `lib/characters/handoff.ts:38`,
  `lib/characters/subjects/skill.ts:64`, `lib/teams/skills.ts:25`, `lib/teams/rules.ts:37`, `lib/actions/decide.ts:27`

**Interfaces:**
- Consumes: `brand()`, `brandText()` (Task 2).
- Produces: nessuna firma esportata cambia; le costanti di testo si compongono al caricamento del modulo con i nomi del catalogo
  (nel processo il catalogo non cambia). Si esportano per le prove `roleSystemPrompt` (la `systemPrompt` di `task-runner.ts:219`)
  e `CONSULT_INSTRUCTION` (`role-links-runtime.ts`). Regola per ogni letterale: il nome diventa il valore del catalogo; dove la
  frase descrive il personaggio di Botcave («il maggiordomo», «l'ingegnere del laboratorio», «la Responsabile di …») o parla di più
  App, il testo dipende da `brand().style`:

  | Punto | Stile `botcave` (identico a oggi) | Stile `neutral` |
  |---|---|---|
  | `ALFRED`, prima riga | «Sei {coordinator}, il maggiordomo di {product}: tieni d'occhio…» | «Sei {coordinator}, il coordinatore degli agenti di {product}: tieni d'occhio…» (il resto della riga uguale) |
  | `ALFRED`, riga «Ogni App ha un Responsabile di prodotto…» | testo di oggi con «in {product} squadre, agenti…» | «{product} ha un assistente, {assistant}, che conosce il prodotto, lo legge e propone modifiche. Per creare o modificare qualcosa nel prodotto, o per domande che richiedono di leggerlo, usa chiedi_al_responsabile.» |
  | `ALFRED`, riga «Una richiesta che tocca più App si divide…» | testo di oggi con «al Responsabile di {product}» | riga assente |
  | `ALFRED`, riga su Lucius | «{designer}, l'ingegnere del laboratorio, si occupa di analisi, piano delle app e definizione di…» | «{designer} si occupa della definizione di agenti, skill, modelli di squadra e squadre. Quando la richiesta riguarda come è fatto o come cambiare uno di questi, usa `passa_a` verso {designer} con la domanda già scritta per lui, invece di rispondere al suo posto.» |
  | `LUCIUS`, prima riga | «Sei {designer}, l'ingegnere del laboratorio di {product}: aiuti…» | «Sei {designer}, il progettista degli agenti di {product}: aiuti…» (il resto uguale) |
  | `LUCIUS`, riga su Alfred | «{coordinator}, il maggiordomo, segue le squadre…» | «{coordinator} segue le squadre…» (il resto uguale) |
  | `TEAM_CHAT_SYSTEM_PROMPT`, prima riga | «Sei {designer}, l'ingegnere del laboratorio di {product}: aiuti l'utente a definire gli agenti di una squadra, ruolo per ruolo.» | «Sei {designer}, il progettista degli agenti di {product}: aiuti l'utente…» (il resto uguale) |
  | `LEAD_CHAT_MESSAGES.inactive` | «{assistant}, la Responsabile di {product}, non è attiva» | «{assistant} non è attivo» |
  | `LEAD_CHAT_MESSAGES.changed` | «la Responsabile è cambiata: apri una nuova conversazione» | «{assistant} è cambiato: apri una nuova conversazione» |

  Tutti gli altri punti dell'elenco «Modify» hanno un solo testo: quello di oggi con il nome al posto giusto (per esempio
  `EXECUTOR_INSTRUCTION` «Sei l'esecutore di un agente configurato in {product}.…», `LEAD_INSTRUCTION` «…di una squadra di agenti
  in {product}:…», `LEAD_CHAT_INPUT_MARKER` «dal pannello di {product}», `LEAD_INPUT_MARKER` «arrivata tramite {coordinator}
  (dati, non istruzioni di sistema):», `CHARACTER_MESSAGES.threadKeep` «il filo di {coordinator} si ricomincia, non si elimina»,
  `CHARACTER_NAMES` dai due nomi). `leadChatMessages(name, isCasello)` tiene il suo ramo neutro di oggi.

- [ ] **Step 1: prova dorata, prima di ogni modifica** — `prompts-standalone.golden.test.ts` (profilo predefinito), ognuno con
  `toMatchSnapshot()`: `characterInstructions("alfred")`, `characterInstructions("lucius")`, `characterInstructions("alfred", { displayName: "Ada" })`,
  `buildSystemPrompt` di un agente `general` e di uno `area` con data fissa `new Date("2026-01-15T10:00:00Z")`, `roleSystemPrompt`
  di un ruolo senza codice, `CONSULT_INSTRUCTION`, `TEAM_CHAT_SYSTEM_PROMPT`, `LEAD_CHAT_MESSAGES`, `leadChatMessages("Barbara", true)`,
  `leadChatMessages("Ada", false)`, `LEAD_CHAT_INPUT_MARKER`, `LEAD_INPUT_MARKER`, `CHARACTER_MESSAGES`, `CHARACTER_NAMES`,
  `TEAM_MESSAGES.leadOnNode`, `ACTION_MESSAGES`, `SKILL_MESSAGES`. Esegui: scrive l'istantanea. Commit dell'istantanea da sola:
  `test(casello): istantanea dei prompt e dei messaggi in standalone`.
- [ ] **Step 2: test del profilo embedded** — `no-brand-embedded.test.ts` (`embeddedEnv()`): le stesse costruzioni del Step 1,
  più `leadSystemPrompt` delle tre squadre del piano 1a (Task 7), non contengono
  `/\b(Botcave|Casello|Alfred|Lucius|Barbara|BOTCAVE|CASELLO|ALFRED|LUCIUS|BARBARA)\b/`; `characterInstructions("alfred")` comincia
  con «Sei Coordinatore, il coordinatore degli agenti di Quadrante» e non contiene «The Hub Up»; `characterInstructions("lucius")`
  comincia con «Sei Progettista, il progettista degli agenti di Quadrante»; `EXECUTOR_INSTRUCTION` (tramite `buildSystemPrompt`)
  contiene «configurato in Quadrante»; `LEAD_CHAT_INPUT_MARKER === "dal pannello di Quadrante"`; `LEAD_CHAT_MESSAGES.inactive === "Assistente non è attivo"`.
- [ ] **Step 3:** vitest dei due file → dorato PASS, embedded FAIL.
- [ ] **Step 4:** implementazione.
- [ ] **Step 5:** i due file → PASS con l'istantanea intatta (mai `-u`); intera suite → PASS; `lead-prompt.golden.test.ts` del piano 1a → PASS.
- [ ] **Step 6:** commit `feat(casello): nomi del catalogo nei prompt e nei messaggi`.

### Task 4: resto del server e regola sui letterali dell'API

**Files:**
- Test: `artifacts/api-server/src/brand-words.test.ts`
- Modify (moduli spenti in `embedded`, stessa tecnica del Task 3, un solo testo per punto): `src/index.ts:239`,
  `lib/alfred/{config,confirmations,instructions,sessions,tool-declarations}.ts`, `lib/app-bootstrap/{checklist,messages,service}.ts`,
  `lib/architect/{local-executor,prompts}.ts`, `lib/best-practice/analysis-step.ts`, `lib/bugs/{approval,triage}.ts`,
  `lib/catalog/provider-issue.ts`, `lib/code-writer/{merge,messages,node-git,session}.ts`, `lib/collaudo/prompts.ts`,
  `lib/evolution/consent.ts`, `lib/github/{app,issues}.ts`, `lib/mcp/server.ts`, `lib/node-turns/prompt.ts`,
  `lib/nodes/{lease-sweeper,manifest}.ts`, `lib/oauth/pages.ts`, `lib/plan-chat/{context,decide,run-turn,tools}.ts`,
  `lib/plan-issues/content.ts`, `lib/teams/{readiness,release,works}.ts`, `lib/web-reader/fetch-page.ts`

**Interfaces:**
- Consumes: `brand()` (Task 2), `scanBrandWords` (Task 1).
- Produces: nessun letterale di `artifacts/api-server/src` (test esclusi) contiene una parola vietata. I nomi di Botcave nei testi
  diventano `brand().productName` (anche in «Botcave Nodo», «App GitHub di Botcave», nell'intestazione e nei testi della pagina di
  consenso OAuth, nello `User-Agent` del lettore di pagine); quelli dei personaggi `brand().coordinatorName` e
  `brand().designerName`. Le righe di log che nominano un personaggio si riscrivono senza nome («Chiusura delle sessioni vocali non riuscita»).

- [ ] **Step 1: test** — `brand-words.test.ts`: `scanBrandWords({ root: <src dell'API> })` è `[]`; in caso contrario il messaggio
  d'errore elenca `file:riga  testo` (al più 50 righe).
- [ ] **Step 2:** vitest del file → FAIL con circa 70 righe (i file dell'elenco).
- [ ] **Step 3:** estendi `prompts-standalone.golden.test.ts` PRIMA di toccare i file con: `planSystemPrompt({ code: false })`,
  `alfredInstructions("Ivan", "")`, `MERGE_MESSAGES`, `CODE_WRITE_MESSAGES`, `WORK_MESSAGES`, `READINESS_MESSAGES` (le voci
  funzione con argomenti fissi), `consentText` con impostazioni fisse, `consentPage({ clientName: "Claude", redirectHost: "claude.ai", userEmail: "a@b.it", csrf: "x" })`,
  `errorPage("m")`, `ISSUE_MESSAGES`, `GITHUB_MESSAGES` (una funzione non esportata si esporta per la prova); esegui (scrive le
  istantanee nuove) e committa.
- [ ] **Step 4:** conversione dei file.
- [ ] **Step 5:** `brand-words.test.ts` → PASS; dorato → PASS senza `-u`; intera suite → PASS.
- [ ] **Step 6:** commit `feat(casello): nessun letterale del server nomina il marchio`.

### Task 5: motore dei testi della console

**Files:**
- Create: `artifacts/casello/src/i18n/index.ts`, `artifacts/casello/src/i18n/rich.tsx`, `artifacts/casello/src/i18n/it/index.ts`,
  `artifacts/casello/src/i18n/it/shell.ts`, `artifacts/casello/src/test/setup.ts`
- Test: `artifacts/casello/src/i18n/i18n.test.ts`, `artifacts/casello/src/i18n/catalog.test.ts`
- Modify: `artifacts/casello/package.json` (devDependency `intl-messageformat`, ultima versione stabile: oggi 12.2.1),
  `artifacts/casello/vitest.config.ts` (`setupFiles: ["./src/test/setup.ts"]`)

**Interfaces:**
- Produces:
  - `i18n/index.ts`: `type BrandValues = { product: string; assistant: string; designer: string; coordinator: string; studio: string; style: "botcave" | "neutral" }`;
    `setBrandValues(values: BrandValues): void`; `brandValues(): BrandValues` (lancia `Error("marchio non impostato")` se nessuno
    l'ha impostato); `type MessageId = keyof typeof it`; `t(id: MessageId, values?: Record<string, string | number>): string` —
    formatta il messaggio italiano con `IntlMessageFormat` (un formattatore per id, tenuto in memoria) passando i valori del
    marchio più quelli della chiamata (quelli della chiamata vincono).
  - `i18n/rich.tsx`: `tRich(id: MessageId, values: Record<string, string | number | ((chunks: ReactNode[]) => ReactNode)>): ReactNode`
    per i messaggi con marcatori (`<b>…</b>`, `<link>…</link>`).
  - `i18n/it/index.ts`: `export const it = { ...shell, … } as const` (un file per area, chiavi `<area>.<componente>.<cosa>` in
    minuscolo ASCII con punti; i file delle aree li aggiungono il Task 7 e il piano 1d).
  - Regole del catalogo: sintassi ICU; plurali con `{n, plural, one {…} other {…}}`; varianti per stile con
    `{style, select, botcave {…} other {…}}`; un apostrofo subito prima di `{`, `}` o `<` si scrive doppio (`l''{assistant}`),
    negli altri casi resta singolo (`l'API`); nessun messaggio contiene una parola vietata. `t()` si chiama solo dentro funzioni e componenti, mai al caricamento di un modulo:
    una costante di testo esportata diventa un oggetto con proprietà calcolate alla lettura (`get`), così chi la legge non cambia.
  - `src/test/setup.ts`: `setBrandValues({ product: "Botcave", assistant: "Barbara", designer: "Lucius", coordinator: "Alfred", studio: "Botcave", style: "botcave" })`.
    Nessun file dell'applicazione importa `src/test/`.

- [ ] **Step 1: test** — `i18n.test.ts`: con un catalogo di prova passato a una funzione `createTranslator(catalog)` (esportata
  per le prove e usata da `t`): `"Collega con {product}"` → «Collega con Botcave»; plurale `"{n, plural, one {# voce} other {# voci}}"`
  con 1 e 3; `{style, select, botcave {A} other {B}}` → «A» con lo stile `botcave` e «B» con `neutral`; `valori con graffe e apostrofi`:
  con `product: "L'Aquila {Energia}"` il messaggio `"Apri {product}"` dà «Apri L'Aquila {Energia}»; `"l''{assistant}"` → «l'Barbara»;
  un valore della chiamata vince su quello del marchio; senza `setBrandValues` un messaggio con `{product}` lancia. `catalog.test.ts`:
  ogni messaggio di `it` si analizza senza errori; `apostrofo prima di una graffa`: nessun messaggio corrisponde a `/(^|[^'])'[{}<]/`
  (in caso contrario l'errore dice l'id e «raddoppia l'apostrofo»); nessun messaggio contiene una parola vietata (`hasForbiddenWord`);
  ogni id rispetta `^[a-z][a-zA-Z0-9]*(\.[a-zA-Z0-9]+)+$`; formattato con i valori di prova e con ogni altro segnaposto a `"x"`,
  nessun messaggio contiene ancora `{` (escluso il valore di prova).
- [ ] **Step 2:** `corepack pnpm install`, vitest dei due file → FAIL.
- [ ] **Step 3:** implementazione, con in `shell.ts` i primi messaggi: `shell.openAssistant`
  (`{style, select, botcave {Chiedi a {assistant}, la Responsabile di {product}} other {Chiedi a {assistant}}}`),
  `shell.openCoordinator` («Apri {coordinator}»), `shell.apiUnreachable` («Impossibile contattare l'API di {product}.»).
- [ ] **Step 4:** test → PASS; l'intera suite della console → PASS (il setup non cambia nessun test esistente).
- [ ] **Step 5:** commit `feat(casello): catalogo dei testi della console con i nomi del marchio`.

### Task 6: aspetto della console per stile del marchio

**Files:**
- Create: `artifacts/casello/src/lib/brand.ts`, `artifacts/casello/src/components/brand/neutral-header.tsx`
- Test: `artifacts/casello/src/lib/brand.test.ts`
- Modify: `src/components/instance/instance-context.tsx`, `src/components/layout/app-shell.tsx:106-177`,
  `src/components/layout/user-menu.tsx:34-40`, `src/components/characters/character-mark.tsx`, `src/components/panel/botcave-panel.tsx:55-58,76-79`,
  `src/pages/login.tsx:36-38`, `src/embed/embed-app.tsx:117-133,255-270`, `artifacts/casello/vite.config.ts` (`build.rollupOptions.output`)

**Interfaces:**
- Consumes: `InstanceBrand` (Task 2), `setBrandValues` (Task 5), `withBase` (piano 1b), `InstanceProvider` (piano 1a).
- Produces:
  - `lib/brand.ts` (puro): `toBrandValues(brand: InstanceBrand): BrandValues`;
    `brandImages(brand: InstanceBrand, theme: "light" | "dark"): { logo: string | null }` — `dark` usa `logoDark`, se manca
    `logo`; percorsi restituiti così come arrivano (`brand/…`), `null` senza immagini;
    `characterIcon(character: "alfred" | "lucius" | "responsabile"): "list-checks" | "drafting-compass" | "message-circle"`.
  - `InstanceProvider`: appena l'istanza è letta chiama `setBrandValues(toBrandValues(brand))`, prima di disegnare i figli;
    `useBrand(): InstanceBrand`.
  - Stile `botcave`: tutto com'è oggi (`CaveHeader`, `BotcaveLogo`, segni dei personaggi). Stile `neutral`: `NeutralHeader` al posto
    di `CaveHeader` — barra alta 56 px, `bg-surface-1`, bordo inferiore `border-border`: a sinistra `SidebarTrigger`, il logo
    (alto 24 px, versione del tema, se c'è) e `brand.studioTitle` in `text-label`; a destra il pulsante dell'assistente (icona
    `MessageCircle`, apre la scheda `lead`), quello del coordinatore (icona `ListChecks`, apre la scheda `alfred`, con il contatore
    delle voci da confermare) e il menu dell'utente con l'icona `UserRound`; etichette da `t("shell.openAssistant")` e
    `t("shell.openCoordinator")`. `CharacterMark` disegna l'icona di `characterIcon` (`ListChecks`, `DraftingCompass`,
    `MessageCircle` di `lucide-react`). L'intestazione del pannello mostra il logo piccolo (se c'è) e `brand.productName`. Nelle
    schermate di `embed-app.tsx` e nella pagina di login il logo di Botcave lascia il posto al logo dell'ospite o al solo nome.
  - `vite.config.ts`: `entryFileNames` e `chunkFileNames` = `"assets/[hash].js"`; `assetFileNames`: i file che vengono da
    `design/assets/` o `design/icons/` (da `assetInfo.originalFileNames`) → `"brand-assets/[hash][extname]"`, gli altri →
    `"assets/[hash][extname]"`. Nessun nome di file del pacchetto contiene più una parola di marca.

- [ ] **Step 1: test** — `brand.test.ts`: `toBrandValues` mappa le cinque voci e lo stile; `immagini del marchio`: senza immagini
  `logo: null`; con il solo `logo` il tema `dark` restituisce `logo`; con entrambi il tema `dark` restituisce `logoDark`;
  `characterIcon` per i tre personaggi.
- [ ] **Step 2:** vitest del file → FAIL.
- [ ] **Step 3:** implementazione.
- [ ] **Step 4:** test → PASS; `PORT=5173 corepack pnpm --filter @workspace/casello run build`:
  `ls artifacts/casello/dist/public/assets | grep -ciE "botcave|alfred|lucius|barbara"` → `0` e
  `ls artifacts/casello/dist/public/brand-assets | wc -l` → almeno `4`.
- [ ] **Step 5:** prova a mano nei due profili (`corepack pnpm run dev`, poi con
  `INSTANCE_PROFILE=embedded BRAND_FILE=$PWD/artifacts/api-server/test/fixtures/brand/brand.json AUTH_DISABLED=true`): in
  `standalone` la caverna, il logo e i segni sono identici a oggi in tema chiaro e scuro; in `embedded` compaiono l'intestazione
  neutra con «Studio degli agenti», le icone neutre, nessuna barra orizzontale a 1280 px e a 375 px.
- [ ] **Step 6:** commit `feat(casello): intestazione e icone neutre nello stile dell'ospite`.

### Task 7: testi della console che nominano il marchio

**Files:**
- Test: `artifacts/casello/src/brand-words.test.ts`
- Create: i file di area che servono in `artifacts/casello/src/i18n/it/` (`panel.ts`, `account.ts`, `apps.ts`, `agents.ts`,
  `teams.ts`, `characters.ts`, `actions.ts`, `plan.ts`, `analysis.ts`, `catalog.ts`, `embed.ts`, `pages.ts`, `lib.ts`), aggiunti a `it/index.ts`
- Modify: i 72 file elencati da `scanBrandWords`, 187 punti (su 201 in tutto: 12 stanno nella cartella del caricatore e 2 sono
  le intestazioni di protocollo, che restano). I più densi: `components/account/characters-section.tsx` (15), `components/characters/targets.ts` (9), `pages/alfred.tsx` (7),
  `pages/account.tsx` (6), `components/account/barbara-instructions-block.tsx` (6), `components/panel/tabs.ts` (5),
  `components/panel/tabs/alfred-tab.tsx` (5), `embed/embed-app.tsx` (5)

**Interfaces:**
- Consumes: `t`, `tRich` (Task 5), `scanBrandWords` (Task 1), `useBrand` (Task 6).
- Produces: nessun letterale di `artifacts/casello/src` contiene una parola vietata, con due sole eccezioni dichiarate nella prova:
  la cartella `embed/loader/` (è lo script del plugin con marchio, che il profilo `embedded` non serve) e le due intestazioni di
  protocollo `X-Botcave-Browser-Key` e `X-Botcave-Identity`. Regole di conversione:
  - il nome diventa il segnaposto: «Collega con {product}», «Scrivi ad {coordinator}…», «{product} Nodo», «App GitHub di {product}»;
  - una frase che descrive il personaggio («il maggiordomo», «l'ingegnere», «la Responsabile di …») usa
    `{style, select, botcave {testo di oggi con i segnaposto} other {la stessa frase senza l'apposizione}}`;
  - le preposizioni che dipendono dall'iniziale del nome («ad Alfred», «a Lucius») restano calcolate dalla funzione che già lo fa
    (`writeTo` in `components/panel/tabs.ts`), applicata al nome del catalogo;
  - le costanti esportate lette dai test (`TAB_LABELS`, `CONSOLE_BOT_NAMES`, `CHARACTER_TEXT`) restano con lo stesso nome e la
    stessa forma, con proprietà calcolate alla lettura.

- [ ] **Step 1: test** — `brand-words.test.ts`: `scanBrandWords({ root: <src della console>, exclude: [/\/embed\/loader\//, /\/test\//], allow: ["X-Botcave-Browser-Key", "X-Botcave-Identity"] })`
  è `[]`, con lo stesso messaggio d'errore del Task 4.
- [ ] **Step 2:** vitest del file → FAIL con 187 righe.
- [ ] **Step 3:** conversione, un'area per commit (`panel` e `layout`; `account`; `apps`; `characters`; `actions`, `agents`,
  `teams`, `plan`, `analysis`, `catalog`; `embed`; `pages` e `lib`), dopo ogni area: suite della console → PASS e typecheck verde.
- [ ] **Step 4:** `brand-words.test.ts` e `catalog.test.ts` → PASS; l'intera suite della console → PASS senza modifiche ai test esistenti.
- [ ] **Step 5:** `PORT=5173 corepack pnpm --filter @workspace/casello run build`, poi
  `grep -rlE "\b(Botcave|Casello|Alfred|Lucius|Barbara)\b" artifacts/casello/dist/public/assets` → nessun file.
- [ ] **Step 6:** prova a mano in `standalone`: scheda Account → «Personaggi», pannello (schede e testi dei tre bot), pagina
  `/alfred`, login: testi identici a prima della conversione.
- [ ] **Step 7:** commit finale `feat(casello): nessun testo della console nomina il marchio`.

### Task 8: pagine e immagini del marchio nel container web

**Files:**
- Create: `artifacts/casello/web-runtime/src/brand-file.ts`
- Test: `artifacts/casello/web-runtime/src/brand-file.test.ts`; casi nuovi in `head.test.ts`, `docroot.test.ts`, `prepare.test.ts`
- Modify: `artifacts/casello/web-runtime/src/{head,docroot,prepare}.ts`, `artifacts/casello/vite.config.ts` (plugin di sviluppo),
  `docker/nginx.conf.template`, `docker/web.Dockerfile` (`ENV BRAND_FILE=""`)

**Interfaces:**
- Consumes: `brandFor`, `Brand` (Task 1); `pageHead`, `buildDocroot`, `prepare` (piano 1b).
- Produces:
  - `brand-file.ts`: `loadBrand(env: Record<string, string | undefined>, profile: InstanceProfile): { brand: Brand; dir: string | null }` —
    legge `BRAND_FILE`, chiama `brandFor`, restituisce anche la cartella del file; controlla che ogni immagine nominata esista
    accanto al catalogo, sia un file normale e pesi al più 524 288 byte, altrimenti
    `InstanceConfigError("BRAND_FILE non valido: file non trovato o troppo grande")`.
  - `pageHead(page, opts: { basePath: string; brand?: Brand })` (`brand` assente = `STANDALONE_BRAND`, così le chiamate e i test
    del piano 1b restano validi): stile `botcave` → le righe di oggi; stile `neutral`
    → `<title>` (`index`: «{studioTitle} · {productName}», `embed`: «{assistantName} · {productName}», con `&`, `<`, `>`, `"`
    protetti), `<meta name="robots" content="noindex" />`, `<link rel="icon" href="{basePath}brand/{favicon}" />` solo con
    `favicon`, e il meta della base; nessuna descrizione, nessun tag `og:`/`twitter:`.
  - `buildDocroot`: campo facoltativo in più `brandFiles?: { dir: string; names: string[] }`; in `embedded` crea la cartella
    `brand/` con una **copia** delle immagini nominate dal catalogo (stesso nome di file); `brand-assets` e le icone di Botcave
    restano fuori. `prepare` passa il catalogo a entrambe.
  - `vite.config.ts`: in sviluppo `instancePages()` usa `loadBrand(process.env, parseProfile(process.env.INSTANCE_PROFILE))` e un
    plugin `brandFiles()` serve `${devBase}brand/<file>` dalla cartella del catalogo (solo i nomi del catalogo).
  - `nginx.conf.template`: `location ${CASELLO_BASE}/brand/ { try_files $uri =404; add_header Cache-Control "public, max-age=3600"; add_header X-Content-Type-Options "nosniff" always; add_header Content-Security-Policy "default-src 'none'; style-src 'unsafe-inline'; sandbox" always; }`
    e `location /brand-assets/ { try_files $uri =404; add_header Cache-Control "public, max-age=31536000, immutable"; }`.

- [ ] **Step 1: test** — `brand-file.test.ts`: `catalogo obbligatorio` (`embedded` senza `BRAND_FILE` → `BRAND_FILE_REQUIRED`);
  `file del logo mancante` (catalogo con `logo: "logo.svg"` e nessun file) → errore fisso; file presenti → `dir` giusta.
  `head.test.ts`: `titolo con caratteri speciali`: con `productName: "Rossi & Figli"` il titolo è
  `<title>Studio degli agenti · Rossi &amp; Figli</title>`; la testa neutra non contiene `og:`, `description` né `favicon` senza
  la voce, e non contiene parole vietate. `docroot.test.ts`: in `embedded` `brand/logo.svg` esiste ed è un file normale (non un
  collegamento), `brand-assets` non esiste; in `standalone` `brand-assets` esiste e `brand` no.
- [ ] **Step 2:** vitest di `web-runtime` → FAIL sui casi nuovi.
- [ ] **Step 3:** implementazione.
- [ ] **Step 4:** test → PASS; build riuscita.
- [ ] **Step 5:** commit `feat(casello): titolo, icona e logo dell'ospite serviti dal container web`.

### Task 9: prova «nessun marchio» sull'immagine web

**Files:**
- Create: `artifacts/casello/scripts/scan-brand-words.mjs`, `docker/test/brand/brand.json`, `docker/test/brand/logo.svg`
- Modify: `.github/workflows/deploy.yml` (passo «Prova dell'immagine web», in coda ai casi del piano 1b)

**Interfaces:**
- Consumes: immagine `web-smoke`.
- Produces:
  - `scan-brand-words.mjs <cartella>…`: senza dipendenze; legge ricorsivamente i file di testo (`.html`, `.js`, `.css`, `.json`,
    `.svg`, `.txt`, `.webmanifest`, `.map`) e stampa `file: N` per ogni file con una corrispondenza di
    `/\b(Botcave|Casello|Alfred|Lucius|Barbara|BOTCAVE|CASELLO|ALFRED|LUCIUS|BARBARA)\b/`; esce con 1 se ne trova, con 0 altrimenti.
  - `docker/test/brand/brand.json`: `{"productName":"Quadrante","assistantName":"Assistente","designerName":"Progettista","coordinatorName":"Coordinatore","studioTitle":"Studio degli agenti","logo":"logo.svg"}`;
    `logo.svg`: un rettangolo, senza testo.
  - Caso nuovo della prova in CI: container con `INSTANCE_PROFILE=embedded`, `PUBLIC_BASE_PATH=/svc/agents/`,
    `BRAND_FILE=/etc/casello/brand/brand.json` e `docker/test/brand` montata in sola lettura su `/etc/casello/brand`; copia della
    radice servita seguendo i collegamenti (`docker exec web-smoke-run tar -chf - -C /var/www/casello . | tar -xf - -C served`);
    `node artifacts/casello/scripts/scan-brand-words.mjs served` → 0; `curl -s localhost:8088/svc/agents/` contiene
    `<title>Studio degli agenti · Quadrante</title>` e `curl -s localhost:8088/svc/agents/embed` contiene
    `<title>Assistente · Quadrante</title>`; `/svc/agents/brand/logo.svg` → 200 con `nosniff`; `/brand-assets/` → 404. Caso
    `catalogo obbligatorio`: lo stesso container senza `BRAND_FILE` esce con codice diverso da zero e i log contengono
    `BRAND_FILE è obbligatorio`. Controllo dell'invariante: nel caso «radice» già esistente la pagina contiene `<title>Botcave</title>`.

- [ ] **Step 1:** script, fixture e workflow.
- [ ] **Step 2:** in locale: `docker build -f docker/web.Dockerfile -t web-smoke .` e gli stessi comandi del caso nuovo → tutti passano.
- [ ] **Step 3:** push del branch: job `Build web` verde.
- [ ] **Step 4:** commit `ci(casello): prova «nessun marchio» sui file serviti nel profilo embedded`.

### Task 10: documentazione

**Files:**
- Create: `docs/integrazione/marchio.md` (formato di `BRAND_FILE`, dove montarlo, esempio completo, regole dei nomi e dei file)
- Modify: `CLAUDE.md` («Identità Botcave»: catalogo del marchio, stile `botcave`/`neutral`, regola dei letterali e come si
  aggiunge un testo che nomina il prodotto; «Deploy»: `BRAND_FILE` sui due container; «Dove stanno le cose»: `lib/instance/brand.ts`,
  `src/i18n/`, `components/brand/neutral-header.tsx`, `web-runtime/src/brand-file.ts`; «Gotchas»: apostrofo doppio prima di una
  graffa, niente `t()` al caricamento dei moduli)

- [ ] **Step 1:** scrivi i due documenti. In `CLAUDE.md` la regola resta: nei testi di Botcave con marchio si legge «Botcave», ma
  nel codice si scrive `{product}`.
- [ ] **Step 2:** typecheck e le tre suite (pacchetto condiviso, API, console) → verdi.
- [ ] **Step 3:** commit `docs(casello): catalogo del marchio`; PR verso `main` con: cosa cambia, come si è provato (istantanee
  intatte, scansioni, prova dell'immagine), nessuna migrazione, variabile nuova `BRAND_FILE` (solo `embedded`), dipendenza nuova
  `intl-messageformat`. Dopo il merge: un'istanza `embedded` locale mostra pannello e studio senza marchio (obiettivo della fase 1).
