# Botcave senza marchio · fase 1d: testi in catalogo e codici d'errore — piano di implementazione

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** ogni testo visibile della console e del pannello passa dal catalogo dei messaggi in italiano (chiavi e segnaposto), e
ogni messaggio d'errore fisso dell'API porta un codice stabile accanto al testo (`{ error, code }`): la base per l'inglese e il
tedesco della fase 8, senza cambiare una parola di ciò che l'utente legge oggi.

**Architecture:** due parti indipendenti. **Parte A (console):** si continua il catalogo `src/i18n/` del piano 1c; una guardia a
cricchetto conta i testi ancora scritti nei componenti, file per file, e il conteggio può solo scendere fino a zero. **Parte B
(API):** un registro dà a ogni messaggio fisso il codice `namespace.chiave` senza cambiare i testi né i punti che li usano; un solo
involucro di `res.json` su `/api` aggiunge `code` ai corpi d'errore; i test esistenti restano intatti grazie a un confronto
registrato nel setup dei test.

**Tech Stack:** TypeScript, Vitest, `intl-messageformat`, compilatore TypeScript (per la guardia), Express 5, OpenAPI + Orval.

**Spec:** `docs/superpowers/specs/2026-12-04-botcave-senza-marchio-design.md` (sezioni 6, 16). Piano d'insieme della fase 1:
`docs/superpowers/plans/2026-12-04-botcave-senza-marchio-fase-1.md`. **Richiede** il piano 1c eseguito. Le due parti possono
procedere in parallelo: A tocca solo `artifacts/casello`, B solo `artifacts/api-server`, `lib/api-spec` e (Task B5) due file della console.

## Global Constraints

- **Invariante:** i testi mostrati e i testi d'errore restano identici, carattere per carattere. Nessun file di test esistente si
  modifica. Il campo `code` è solo un'aggiunta.
- Solo italiano. Fuori da questo piano: inglese e tedesco, lingua dell'utente, formati di date e numeri per lingua (restano
  quelli di oggi), traduzione dal codice nel pannello (fase 8); il caricatore `src/embed/loader/` (script senza dipendenze del
  plugin con marchio) resta con i suoi testi; i testi in inglese per i lettori di schermo dei componenti di base
  `src/components/ui/` («Close», «Toggle Sidebar»…) restano come sono e si trattano con le lingue.
- Regole del catalogo (piano 1c): chiavi `<area>.<componente>.<cosa>`; sintassi ICU; apostrofo doppio prima di una graffa;
  `t()` mai al caricamento di un modulo; costanti esportate lette dai test con la stessa forma e proprietà calcolate alla lettura;
  nessuna parola di marca nei messaggi.
- I testi si **spostano** nel catalogo copiandoli; si riscrivono solo dove una concatenazione o un ternario diventano un
  segnaposto o un plurale, e il risultato deve essere lo stesso per ogni valore.
- Codici d'errore: forma `^[a-z][a-z0-9_]*\.[a-zA-Z][A-Za-z0-9]*$`; una volta pubblicati non si rinominano né si tolgono.
  I risultati degli strumenti per i modelli (`{ ok: false, error }`), i corpi OAuth (`{ error, error_description }`) e i corpi
  JSON-RPC di `/mcp` non cambiano.
- Contract-first e file generati committati; `corepack pnpm run typecheck` verde prima di ogni commit; commit in italiano.

## Review Focus

1. Conteggi 0, 1 e molti nei testi diventati plurali («0 voci», «1 voce», «3 voci»; «1 notizia non letta», «2 notizie non
   lette»): stesso risultato di oggi per ogni valore (Task A2, test `plurali`).
2. Dati dell'utente con graffe o apostrofi dentro un messaggio (un'App chiamata «L'App {x}»): compaiono tali e quali
   (Task A2, test `dati con graffe`).
3. Corpo d'errore con altri campi (`{ error, liveLink }`) e risposta 200 che ha un campo `error` (`GET /api/runs/:id` di una run
   fallita): il codice entra nel primo e mai nella seconda (Task B2, test `solo le risposte d'errore`).
4. Lo stesso testo in due cataloghi («squadra chiusa» in tre): un solo codice, scelto con un alias dichiarato; una collisione non
   dichiarata fa fallire la prova (Task B1, test `collisioni`; Task B3).
5. Messaggio calcolato (voce funzione, testo di Zod con il percorso, tetto di spesa con gli importi): prende il codice del suo
   modello; un testo mai registrato esce con `error.unregistered` e fa fallire il file di test che lo incontra (Task B1, test
   `testi calcolati`; Task B2, test `testo senza codice`).
6. Corpi OAuth, JSON-RPC e risultati degli strumenti: nessun campo in più (Task B2, test `forme non toccate`).

---

## Parte A — testi della console in catalogo

### Task A1: guardia a cricchetto

**Files:**
- Create: `artifacts/casello/scripts/literal-scan.mjs`, `artifacts/casello/src/i18n/literal-baseline.json`
- Test: `artifacts/casello/src/i18n/literal-texts.test.ts`, `artifacts/casello/src/i18n/literal-scan.test.ts`

**Interfaces:**
- Produces:
  - `literal-scan.mjs` (JavaScript, usa il pacchetto `typescript` della radice): `export function scanLiteralTexts(root: string): { file: string; line: number; kind: "jsx" | "attr" | "string"; text: string }[]`
    e, se eseguito come programma, `node scripts/literal-scan.mjs <cartella o file>…` stampa `file:riga  tipo  testo` e un totale per file.
    Che cosa conta come testo ancora da spostare, in ogni `.ts`/`.tsx` (esclusi i test, `src/i18n/`, `src/test/`, `src/embed/loader/`, `src/components/ui/`):
    1. `jsx`: un testo JSX con almeno una lettera;
    2. `attr`: un letterale di stringa o un template come valore di uno di questi attributi JSX: `title`, `placeholder`,
       `aria-label`, `alt`, `label`, `description`, `emptyHint`, `subjectLabel`, `confirmLabel`, `cancelLabel`, `tooltip`, `hint`;
    3. `string`: ogni altro letterale di stringa o parte di template con uno spazio e una lettera minuscola, tranne: specificatori
       di `import`/`export`; valori degli attributi `className`, `class`, `style`, `d`, `viewBox`, `id`, `key`, `type`, `role`,
       `href`, `src`, `name`, `htmlFor`, `variant`, `size`, `side`, `align` e di ogni `data-*`; argomenti di `cn(…)`, `cva(…)`,
       `clsx(…)`, `console.*(…)`, `new Error(…)`, `new RegExp(…)`; argomenti di `t(…)` e `tRich(…)`.
    Una riga che finisce con il commento `// i18n-ignore: <motivo>` non si conta.
  - `literal-baseline.json`: `{ "<file relativo a src>": <numero> }`, generato una volta con lo scanner sullo stato del branch.
  - `literal-texts.test.ts`: per ogni file il conteggio attuale è minore o uguale a quello del registro; un file assente dal
    registro deve avere zero; se un file scende sotto il suo numero, il test fallisce chiedendo di abbassare il registro (così il
    registro è sempre esatto).

- [ ] **Step 1: test** — `literal-scan.test.ts` su una cartella temporanea con un file che contiene: `<p>Salva le modifiche</p>`
  (jsx), `<input placeholder="Cerca per nome" />` (attr), `toast({ title: "Modello salvato" })` (string),
  `<div className="flex gap-2 text-ink" />`, `cn("px-2 py-1", a && "bg-surface-2")`, `import x from "./a b"`,
  `throw new Error("stato non valido")`, `t("shell.openCoordinator")`, `const s = "riga da ignorare" // i18n-ignore: prova` →
  esattamente tre risultati, con tipo e riga giusti.
- [ ] **Step 2:** vitest del file → FAIL.
- [ ] **Step 3:** scanner; poi `node artifacts/casello/scripts/literal-scan.mjs artifacts/casello/src` e scrittura del registro
  (atteso: circa 2.300 testi in circa 210 file; la stima fatta prima del piano 1c era 2.500).
- [ ] **Step 4:** `literal-scan.test.ts` e `literal-texts.test.ts` → PASS.
- [ ] **Step 5:** commit `test(casello): guardia a cricchetto sui testi fuori dal catalogo`.

### Task A2: regole di conversione, testi comuni, prima area

**Files:**
- Create: `artifacts/casello/src/i18n/it/common.ts`
- Test: `artifacts/casello/src/i18n/conversion.test.ts`
- Modify: `src/i18n/it/index.ts`, `src/i18n/it/shell.ts`, `src/i18n/it/panel.ts`, e i file di `src/components/layout/`,
  `src/components/panel/`, `src/components/brand/`, `src/components/live/`, `src/components/budget/`, `src/components/runs/`,
  `src/components/ai/`, `src/components/alfred/`, `src/components/instance/`, `src/components/*.tsx`; `src/i18n/literal-baseline.json`

**Interfaces:**
- Consumes: `t`, `tRich`, `MessageId` (piano 1c); `scanLiteralTexts` (Task A1).
- Produces:
  - `common.ts`: i testi ripetuti in più aree, con chiavi `common.<cosa>`: almeno `common.cancel` («Annulla»), `common.save`
    («Salva»), `common.delete` («Elimina»), `common.close` («Chiudi»), `common.retry` («Riprova»), `common.loading`
    («Caricamento…»), `common.edit` («Modifica»), `common.copy` («Copia»), `common.notFound` («Pagina non trovata»),
    `common.apiUnreachable` («Impossibile contattare l'API.»), `common.tooManyRequests` («Troppe richieste: riprova tra poco.»),
    `common.serverError` («Errore del server ({status}).»). Un testo va in `common` solo se è identico in almeno due aree.
  - Procedura per ogni file (vale per tutti i task della parte A):
    1. `node scripts/literal-scan.mjs <file>` elenca i testi;
    2. ogni testo va nel file dell'area (`src/i18n/it/<area>.ts`) con una chiave nuova, copiato com'è; concatenazioni e template
       diventano un messaggio con segnaposto; `n === 1 ? "voce" : "voci"` diventa `{n, plural, one {# voce} other {# voci}}`;
       un testo con grassetti o collegamenti in mezzo usa `tRich` con marcatori;
    3. nel componente resta `t("chiave", { … })`; le funzioni pure di `src/lib/` tengono firma e risultato;
    4. una stringa che non è testo per l'utente (un formato di data, un valore tecnico) prende `// i18n-ignore: <motivo>`;
    5. il numero del file in `literal-baseline.json` scende (a zero, salvo le righe ignorate, che non contano).

- [ ] **Step 1: test** — `conversion.test.ts`: `plurali`: `t("shell.pendingCount", { n })` dà «0 voci da confermare»,
  «1 voce da confermare», «3 voci da confermare» e `t("shell.unreadNews", { n })` dà «1 notizia non letta nel bollettino» e
  «2 notizie non lette nel bollettino» (i testi di `app-shell.tsx:85,96-98` di oggi); `dati con graffe`:
  `t("common.serverError", { status: 502 })` → «Errore del server (502).» e un messaggio con un nome passato come valore
  `L'App {x}` lo mostra tale e quale.
- [ ] **Step 2:** vitest del file → FAIL (chiavi mancanti).
- [ ] **Step 3:** `common.ts` e conversione dell'area (circa 230 testi) con la procedura.
- [ ] **Step 4:** `conversion.test.ts`, `catalog.test.ts`, `literal-texts.test.ts` e tutta la suite della console → PASS; typecheck verde.
- [ ] **Step 5:** prova a mano in `standalone`: intestazione, menu, pannello nelle cinque schede, pagina di una run: testi identici a prima.
- [ ] **Step 6:** commit `feat(casello): testi di intelaiatura e pannello nel catalogo`.

### Task A3–A9: le altre aree

Ogni task applica la procedura del Task A2 a un'area, crea o completa il file del catalogo dell'area e abbassa il registro. Ogni
task ha gli stessi passi: (1) `node scripts/literal-scan.mjs <cartelle>`; (2) conversione; (3) `catalog.test.ts`,
`literal-texts.test.ts`, suite della console e typecheck → verdi; (4) prova a mano delle pagine dell'area in `standalone`, in
tema chiaro e scuro, a 1280 px: testi identici, nessuna barra orizzontale; (5) commit `feat(casello): testi di <area> nel catalogo`.
La PR di ogni area elenca i soli messaggi riscritti (plurali, varianti, marcatori).

| Task | Cartelle e file | Catalogo | Testi (stima) |
|---|---|---|---|
| A3 | `src/components/apps/` | `it/apps.ts` | 415 |
| A4 | `src/components/account/` | `it/account.ts` | 330 |
| A5 | `src/components/teams/` | `it/teams.ts` | 315 |
| A6 | `src/components/agents/`, `src/components/actions/` | `it/agents.ts`, `it/actions.ts` | 235 |
| A7 | `src/components/plan/`, `src/components/analysis/`, `src/components/catalog/` | `it/plan.ts`, `it/analysis.ts`, `it/catalog.ts` | 205 |
| A8 | `src/components/characters/`, `src/embed/` (senza `loader/`), `src/lib/` | `it/characters.ts`, `it/embed.ts`, `it/lib.ts` | 370 |
| A9 | `src/pages/` | `it/pages.ts` | 400 |

Note per area:
- **A8, `src/lib/`**: molte funzioni hanno test che fissano il testo (`turn-reasons.test.ts`, `team-status-bar.test.ts`,
  `audit-events`, `release-test`…): sono la prova che il risultato non cambia. Le tabelle di etichette esportate
  (`TEAM_TAB_LABELS`, le etichette di `audit-events.ts`) restano oggetti con lo stesso nome e proprietà calcolate alla lettura.
- **A6, `actions/`**: i testi dei tipi di voce (`plan-proposal.tsx:3-12`) e dei dettagli (`merge-detail`, `release-detail`,
  `bug-detail`, `app-bootstrap-detail`) si spostano anche se il loro modulo è spento in `embedded`: il pacchetto è lo stesso.
- **A9**: `pages/login.tsx` e `pages/session-missing.tsx` comprese.

### Task A10: guardia definitiva e documentazione

**Files:**
- Modify: `artifacts/casello/src/i18n/literal-texts.test.ts`, `CLAUDE.md`
- Delete: `artifacts/casello/src/i18n/literal-baseline.json`

- [ ] **Step 1:** con il registro vuoto (`{}`), il test diventa: `scanLiteralTexts(src)` è `[]`; si toglie il file del registro.
- [ ] **Step 2:** `node artifacts/casello/scripts/literal-scan.mjs artifacts/casello/src` → totale 0; `grep -rc "i18n-ignore" artifacts/casello/src | awk -F: '{s+=$2} END {print s}'`
  → il numero finisce nella descrizione della PR con i motivi più frequenti.
- [ ] **Step 3:** `CLAUDE.md`, «Identità Botcave»: ogni testo visibile sta in `src/i18n/it/<area>.ts`; come si aggiunge un
  testo; il commento `i18n-ignore`; il caricatore escluso.
- [ ] **Step 4:** suite e typecheck verdi; commit `feat(casello): nessun testo visibile fuori dal catalogo`.

---

## Parte B — codici d'errore dell'API

### Task B1: registro dei codici

**Files:**
- Create: `artifacts/api-server/src/lib/errors/codes.ts`
- Test: `artifacts/api-server/src/lib/errors/codes.test.ts`

**Interfaces:**
- Produces:
  - `defineMessages<const T extends Record<string, string | ((...args: never[]) => string)>>(namespace: string, messages: T, opts?: { aliases?: Partial<Record<keyof T, string>> }): T`
    — restituisce un oggetto con le stesse chiavi e gli stessi tipi. Una voce stringa registra `testo → namespace.chiave`; una
    voce funzione è sostituita da una funzione con la stessa firma che, a ogni chiamata, registra `testo prodotto → namespace.chiave`
    in una memoria limitata (5 000 testi, si scarta il più vecchio). Con `aliases: { chiave: "altro.codice" }` la voce registra
    il proprio testo sotto il codice indicato e non ne crea uno nuovo. Lo stesso `namespace.chiave` definito due volte → `Error`.
  - `defineMessage(code: string, text: string): string` (una costante singola: registra e restituisce il testo);
    `coded(code: string, text: string): string` (un testo calcolato sul posto: registra nella memoria limitata e restituisce il testo);
    `codeFor(text: string): string | null`; `registeredCodes(): string[]` (ordinati, senza ripetizioni, alias esclusi);
    `codeCollisions(): { text: string; codes: string[] }[]` (lo stesso testo fisso registrato con due codici diversi senza alias:
    vale il primo registrato); `UNREGISTERED_CODE = "error.unregistered"`.

- [ ] **Step 1: test** — voce stringa: `defineMessages("team", { closed: "squadra chiusa" }).closed === "squadra chiusa"` e
  `codeFor("squadra chiusa") === "team.closed"`; `testi calcolati`: con una voce funzione `nodeOnly` nello spazio `skill`, che
  dato un codice restituisce «la skill <codice> gira solo sul nodo locale», `nodeOnly("x")` restituisce il testo e `codeFor` di
  quel testo è `skill.nodeOnly`, mentre `codeFor` di un testo mai prodotto è
  `null`; `coded("budget.userCap", "Tetto di spesa mensile raggiunto: spesi 3,00 su 2,00 USD.")` registra; memoria limitata: dopo
  5 001 testi calcolati diversi il primo non ha più codice; `collisioni`: lo stesso testo in due spazi senza alias compare in
  `codeCollisions()` e `codeFor` dà il primo; con `aliases` non compare e `codeFor` dà il codice dell'alias; un codice con forma
  non valida (`"Team.closed"`, `"team"`) e uno ripetuto lanciano; `registeredCodes()` è ordinato.
- [ ] **Step 2:** vitest del file → FAIL.
- [ ] **Step 3:** implementazione (le mappe sono del modulo: un `vi.resetModules()` ricrea registro e cataloghi insieme).
- [ ] **Step 4:** test → PASS.
- [ ] **Step 5:** commit `feat(casello): registro dei codici dei messaggi d'errore`.

### Task B2: codice nelle risposte, contratto e setup dei test

**Files:**
- Create: `artifacts/api-server/src/lib/errors/response.ts`, `artifacts/api-server/test/error-code-tester.ts`
- Test: `artifacts/api-server/src/lib/errors/response.test.ts`
- Modify: `artifacts/api-server/src/app.ts` (subito dopo `pinoHttp`: `app.use("/api", errorCodes())`),
  `artifacts/api-server/vitest.config.ts` (`setupFiles: ["./test/reset-rate-limits.ts", "./test/error-code-tester.ts"]`),
  `lib/api-spec/openapi.yaml:7675` (`ErrorResponse`: proprietà `code`, `required: [error, code]`; `CollaudoDelivered`: `code`), file generati

**Interfaces:**
- Consumes: `codeFor`, `UNREGISTERED_CODE` (Task B1).
- Produces:
  - `errorCodes(): RequestHandler` — avvolge `res.json` della richiesta: se `res.statusCode >= 400` e il corpo è un oggetto
    semplice con `error` stringa, senza `code` e senza `error_description`, risponde `{ ...corpo, code }` con
    `code = codeFor(corpo.error) ?? UNREGISTERED_CODE`; in ogni altro caso il corpo passa com'è. Un testo senza codice si annota
    (al più 100) in `globalThis.__caselloUnregisteredErrors` solo quando `process.env.VITEST` è impostata, e in produzione si
    registra nel log con stato e percorso (mai il testo).
  - `takeUnregisteredErrors(): string[]` (legge e svuota l'elenco).
  - `test/error-code-tester.ts` (setup di ogni file di test; non importa codice dell'applicazione): il confronto qui sotto,
    provato con Vitest 5.0.5, e un `afterAll` che legge e svuota `globalThis.__caselloUnregisteredErrors` e fa fallire il file se
    non è vuoto, elencando i testi.
    ```ts
    const isPlain = (v: unknown): v is Record<string, unknown> =>
      typeof v === "object" && v !== null && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;

    expect.addEqualityTesters([
      // Un corpo d'errore con `code` vale come lo stesso corpo senza, quando chi confronta non nomina `code`
      function errorBodyWithCode(this: { equals(a: unknown, b: unknown, testers?: unknown[]): boolean }, received: unknown, expected: unknown, customTesters: unknown[]) {
        if (!isPlain(received) || !isPlain(expected)) return undefined;
        if (typeof received.error !== "string" || typeof received.code !== "string") return undefined;
        if (typeof expected.error !== "string" || "code" in expected) return undefined;
        const { code: _code, ...rest } = received;
        return this.equals(rest, expected, customTesters);
      },
    ]);
    ```
    L'`afterAll` del setup nasce disattivato dietro la costante `STRICT = false`: lo accende il Task B4.

- [ ] **Step 1: test** — `response.test.ts` con una piccola app Express che monta `errorCodes()`: `solo le risposte d'errore`:
  409 `{ error: "squadra chiusa" }` (registrato) → `{ error: "squadra chiusa", code: "team.closed" }`; 410
  `{ error: "collaudo consegnato", liveLink: true }` → più `code`; 200 `{ id: 1, error: "fallita" }` → invariato;
  `testo senza codice`: 400 `{ error: "mai registrato" }` → `code: "error.unregistered"` e `takeUnregisteredErrors()` lo contiene
  una volta; `forme non toccate`: 400 `{ error: "invalid_grant", error_description: "x" }`, 200 `{ ok: false, error: "x" }`,
  400 con un array, con una stringa e con `{ error: { code: -32000, message: "m" } }` passano invariati; un corpo che ha già `code` resta com'è.
  In coda allo stesso file: `expect({ error: "a", code: "b.c" }).toEqual({ error: "a" })` e
  `expect({ error: "a", code: "b.c" }).not.toEqual({ error: "z" })` (il confronto del setup è attivo).
- [ ] **Step 2:** vitest del file → FAIL.
- [ ] **Step 3:** implementazione, contratto, `corepack pnpm --filter @workspace/api-spec run codegen`.
- [ ] **Step 4:** test → PASS; intera suite dell'API → PASS senza toccare i test esistenti (ogni errore esce con
  `error.unregistered` finché i Task B3 e B4 non registrano i messaggi); typecheck verde anche per la console.
- [ ] **Step 5:** commit `feat(casello): codice accanto al testo nelle risposte d'errore`.

### Task B3: registrazione degli 81 cataloghi

**Files:**
- Create: `artifacts/api-server/src/lib/errors/common.ts`, `artifacts/api-server/src/lib/errors/codes.snapshot.json`
- Test: `artifacts/api-server/test/error-codes.test.ts`
- Modify: gli 81 file che esportano una costante `*_MESSAGES` (elenco: `grep -rnE "^export const [A-Z_]*_MESSAGES\b" artifacts/api-server/src --include=*.ts | grep -v "\.test\."`)

**Interfaces:**
- Consumes: `defineMessages` (Task B1).
- Produces:
  - Ogni `export const X_MESSAGES = { … } as const` diventa `export const X_MESSAGES = defineMessages("<namespace>", { … })`
    (per `PROVIDER_MESSAGES`, che ha un tipo esplicito, e `WEB_MESSAGES`, che non ha `as const`, vale lo stesso: i tipi restano
    quelli di oggi). Il namespace è il nome della costante senza `_MESSAGES`, in minuscolo: `TEAM_MESSAGES` → `team`,
    `ALFRED_SESSION_MESSAGES` → `alfred_session`, `RELEASE_TEST_ROUTE_MESSAGES` → `release_test_route`. Unica eccezione, per il
    nome ripetuto: `AGENT_MESSAGES` di `lib/agents.ts` → `agent`, quella di `lib/characters/subjects/agent.ts` → `character_agent`.
  - `common.ts`: `COMMON_MESSAGES = defineMessages("common", { tooManyRequests: "Troppe richieste: riprova tra poco", internal: "errore interno", internalError: "Errore interno", loginRequired: "Login richiesto", notFound: "non trovato" })`.
  - Le collisioni tra cataloghi si chiudono con `aliases` nel catalogo che arriva dopo nell'ordine alfabetico dei namespace
    (per esempio `turn.closed` e `close.closed` → `team.closed`; i «Troppe richieste…» → `common.tooManyRequests`).
  - `codes.snapshot.json`: l'elenco ordinato di `registeredCodes()` dopo il caricamento dell'app.

- [ ] **Step 1: test** — `error-codes.test.ts`: dopo `await import("../src/app")`, `codeCollisions()` è `[]` (in caso contrario
  l'errore elenca testo e codici); ogni codice usato come alias è tra i codici registrati; `registeredCodes()` è uguale a
  `codes.snapshot.json` — un codice in più fa fallire con «aggiungi il codice all'istantanea», uno in meno con «un codice
  pubblicato non si toglie né si rinomina»; `codeFor("squadra chiusa") === "team.closed"` e `codeFor(TOKEN_MESSAGES.invalid) === "token.invalid"`.
- [ ] **Step 2:** vitest del file → FAIL.
- [ ] **Step 3:** conversione dei cataloghi, alias fino a zero collisioni, scrittura dell'istantanea (circa 675 codici).
- [ ] **Step 4:** test → PASS; intera suite → PASS; typecheck verde (i tipi letterali delle voci restano: dove il codice usa
  `(typeof X_MESSAGES)[keyof typeof X_MESSAGES]` deve compilare come prima).
- [ ] **Step 5:** commit `feat(casello): codici per i cataloghi dei messaggi`.

### Task B4: costanti singole, letterali e testi calcolati

**Files:**
- Test: `artifacts/api-server/src/lib/errors/no-literal-errors.test.ts`
- Modify: `artifacts/api-server/test/error-code-tester.ts` (`STRICT = true`), `src/lib/errors/codes.snapshot.json`, e i file con
  risposte d'errore non ancora registrate: i 74 letterali (`routes/analyses.ts` 15, `routes/agents.ts` 11, `routes/app-tools.ts` 6,
  `routes/apps.ts` 5, `routes/runs.ts` 4, `routes/alfred.ts` 4, `middlewares/rate-limit.ts` 4, `lib/auth.ts` 4,
  `routes/team-instances.ts` 3, `routes/plan-chat.ts` 3, `middlewares/error-handler.ts` 3, gli altri con 1 o 2), le costanti
  singole usate nelle risposte (circa 47, per esempio `AGENT_WITHOUT_MODEL`, `CONVERSATION_NOT_FOUND`, `MODEL_NOT_FOUND`,
  `MCP_UNAUTHORIZED`, `BUSY_MESSAGE`, `BOT_NAME_ERROR`) e i testi calcolati (`zodErrorMessage`, i messaggi dei tetti in
  `lib/budget.ts`, i messaggi costruiti negli oggetti `{ status, error }` di `lib/app-bootstrap/service.ts`, `lib/teams/release.ts`,
  `lib/code-writer/merge.ts`, `lib/triggers/webhook.ts`)

**Interfaces:**
- Consumes: `defineMessages`, `defineMessage`, `coded`, `COMMON_MESSAGES` (Task B1 e B3).
- Produces:
  - un letterale in una risposta diventa una voce del catalogo del suo dominio (nuovo se manca: per esempio
    `ANALYSIS_ROUTE_MESSAGES` → `analysis_route`, `AGENT_ROUTE_MESSAGES` → `agent_route`, `APP_ROUTE_MESSAGES` → `app_route`) o di
    `COMMON_MESSAGES`, con lo stesso testo; i punti che rispondono usano la voce;
  - una costante singola diventa `export const NOME = defineMessage("<namespace>.<chiave>", "<testo di oggi>")`;
  - un testo calcolato passa da `coded("<namespace>.<chiave>", testo)` nel punto in cui nasce (`request.invalid` per i messaggi
    di Zod, `request.malformedJson`, `request.tooLarge`, `budget.agentCap`, `budget.modelCap`, `budget.accountCap`,
    `budget.userCap`, `budget.characterCap`, `budget.teamCap`);
  - con `STRICT = true` ogni file di test fallisce se una risposta è uscita con `error.unregistered`.

- [ ] **Step 1: test** — `no-literal-errors.test.ts`: in nessun file di `src` (test esclusi) una chiamata `.json({ error: … })`
  ha come valore di `error` un letterale (virgolette doppie, singole o accento grave), anche con la chiamata su più righe:
  espressione `` /\.json\(\s*\{\s*error:\s*["'`]/ ``.
- [ ] **Step 2:** metti `STRICT = true` ed esegui l'intera suite: i file falliscono elencando i testi senza codice. Quell'elenco è
  la lista di lavoro.
- [ ] **Step 3:** registrazione, un dominio per commit; a ogni commit la suite del dominio è verde.
- [ ] **Step 4:** intera suite → PASS con `STRICT = true`; `no-literal-errors.test.ts` → PASS; istantanea dei codici aggiornata;
  `codeCollisions()` ancora vuoto.
- [ ] **Step 5:** commit finale `feat(casello): ogni messaggio d'errore fisso ha il suo codice`.

### Task B5: la console usa il codice

**Files:**
- Modify: `artifacts/casello/src/lib/api-errors.ts`, `src/components/apps/evolution-consent-dialog.tsx:78-80`,
  `src/components/alfred/use-alfred-voice.ts:606`, `CLAUDE.md`
- Test: `artifacts/casello/src/lib/api-errors.test.ts`

**Interfaces:**
- Consumes: `ErrorResponse.code` (Task B2), i codici di `EVOLUTION_MESSAGES` e `ALFRED_SESSION_MESSAGES` (Task B3).
- Produces:
  - `apiErrorCode(error: unknown): string | null` — il campo `code` del corpo di un `ApiError`, altrimenti `null`.
    `apiErrorMessage` non cambia: in italiano il testo resta quello del server.
  - `evolution-consent-dialog.tsx`: al posto di `/consenso/i.test(message)`, `CONSENT_CODES.has(apiErrorCode(error) ?? "")`, dove
    `CONSENT_CODES` contiene i codici delle voci di `EVOLUTION_MESSAGES` il cui testo contiene «consenso» (i nomi delle chiavi si
    leggono in `lib/evolution/messages.ts`).
  - `use-alfred-voice.ts`: al posto di `/modello di Alfred/i.test(message)`, il confronto con il codice della voce di
    `ALFRED_SESSION_MESSAGES` «scegli il modello di … in Account» (`alfred_session.<chiave>`).

- [ ] **Step 1: test** — `api-errors.test.ts`: `apiErrorCode` di un `ApiError` con corpo `{ error: "x", code: "team.closed" }` →
  `"team.closed"`; senza `code`, con corpo non JSON e con un errore qualunque → `null`; `apiErrorMessage` degli stessi casi dà i
  testi di oggi («x», «Errore del server (500).», «Impossibile contattare l'API.»).
- [ ] **Step 2:** vitest del file → FAIL.
- [ ] **Step 3:** implementazione; `CLAUDE.md`: sezione breve «Codici d'errore» (forma, registro, alias, istantanea, `STRICT`,
  come si aggiunge un messaggio) e riga in «Dove stanno le cose» per `lib/errors/`.
- [ ] **Step 4:** suite della console e dell'API e typecheck → verdi.
- [ ] **Step 5:** commit `feat(casello): la console decide dal codice d'errore, non dal testo`; PR verso `main` con: cosa cambia
  (campo `code` in più in ogni risposta d'errore di `/api`), come si è provato, nessuna migrazione, nessuna variabile.
