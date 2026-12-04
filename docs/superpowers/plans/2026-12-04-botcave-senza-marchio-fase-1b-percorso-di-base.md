# Botcave senza marchio · fase 1b: percorso di base all'avvio — piano di implementazione

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** la stessa immagine `casello-web` serve console e pannello sotto un percorso scelto all'avvio del container
(`PUBLIC_BASE_PATH`, predefinito `/`, per esempio `/svc/agents/`): il percorso non è più fissato alla build.

**Architecture:** Vite costruisce con base relativa; `index.html` ed `embed.html` diventano modelli che un piccolo programma Node
(«web runtime», lo stesso codice usato dal server di sviluppo di Vite) completa all'avvio del container; lo stesso programma compone
la radice servita da nginx con i soli file ammessi per profilo ed esporta le variabili del modello di nginx. La console legge la base
da un `<meta>` della pagina. L'API non cambia: dietro nginx continua a ricevere `/api/…`.

**Tech Stack:** Vite 7, TypeScript, Vitest, nginx (immagine `nginx:alpine` con `envsubst`), Node del pacchetto Alpine, Docker in CI.

**Spec:** `docs/superpowers/specs/2026-12-04-botcave-senza-marchio-design.md` (sezioni 5, 16). Piano d'insieme della fase 1:
`docs/superpowers/plans/2026-12-04-botcave-senza-marchio-fase-1.md`. **Richiede** il Task 1 del piano 1a (pacchetto
`@workspace/instance-config` con `parseProfile`).

## Global Constraints

- **Invariante:** alla radice e nel profilo `standalone` le pagine, i percorsi e le intestazioni servite sono quelle di oggi. La
  «Prova dell'immagine web» di `.github/workflows/deploy.yml` (righe 244-290) continua a passare senza cambiare le sue asserzioni.
  Nessun file di test esistente si modifica.
- Un percorso di base diverso da `/` è ammesso **solo** con `INSTANCE_PROFILE=embedded`: negli altri profili il container web non
  parte. I punti legati alla radice che restano com'erano (accesso con Google e GitHub, OAuth del plugin, caricatore `botcave.js`,
  abbinamento dei nodi, segnalazioni dei visitatori) appartengono tutti a moduli spenti in `embedded`.
- Il codice dell'API (`artifacts/api-server`) non si tocca. Nessuna migrazione.
- Nessun testo di marca cambia qui: titolo, descrizione e icone delle pagine restano quelli di oggi anche in `embedded` (li rende
  neutri il piano 1c).
- Variabili nuove, solo sul container web e sul server di sviluppo di Vite: `PUBLIC_BASE_PATH` e `INSTANCE_PROFILE` (la seconda è
  la stessa dell'API). `BASE_PATH` sparisce dalla build.
- Formato di `PUBLIC_BASE_PATH`: comincia con `/`; segmenti `[A-Za-z0-9._-]` da 1 a 40 caratteri, mai `.` o `..`; al più 5
  segmenti e 100 caratteri; la barra finale è facoltativa in ingresso e sempre presente dopo la lettura.
- `corepack pnpm run typecheck` verde prima di ogni commit; commit in italiano `feat(casello): …`, con la riga `Co-Authored-By`
  della sessione che esegue. I numeri di riga valgono per `main` al commit `14a95ace`.

## Review Focus

1. Ricarica della pagina su un indirizzo profondo sotto la base (`/svc/agents/teams/3`): arriva `index.html` con gli indirizzi dei
   file assoluti e con la base (Task 4, test `pagina profonda`; Task 7).
2. `PUBLIC_BASE_PATH` scritto male (`svc/agents`, `/svc//agents/`, `/a/../b/`, con spazi o apici): il container esce con un
   messaggio fisso e nginx non parte mai con una configurazione a metà (Task 1, test `valori rifiutati`; Task 7, `valore non valido`).
3. Stringa di query e caratteri codificati attraverso il proxy dell'API sotto la base (`/svc/agents/api/skills/a%2Fb?x=1`):
   arrivano all'API identici, senza il prefisso (Task 7, prova con l'upstream finto).
4. `/svc/agents` senza barra finale: 301 verso `/svc/agents/` (Task 7).
5. Flusso `/api/live` e scarichi con `<a href>` sotto la base: partono con il prefisso (Task 2, test `withBase`).
6. Secondo avvio dello stesso container, con la radice servita già scritta dal primo: si ricompone da capo senza errori
   (Task 4, test `secondo avvio`).

---

### Task 1: percorso di base nel pacchetto condiviso

**Files:**
- Create: `lib/instance-config/src/base-path.ts`
- Test: `lib/instance-config/src/base-path.test.ts`
- Modify: `lib/instance-config/package.json` (esportazione `"./base-path": "./src/base-path.ts"`)

**Interfaces:**
- Consumes: `InstanceProfile`, `InstanceConfigError` (piano 1a, Task 1).
- Produces:
  - `parseBasePath(raw: string | undefined): string` — `undefined` o `""` → `"/"`; valore valido → con barra iniziale e finale
    (`"/svc/agents"` → `"/svc/agents/"`); altrimenti `InstanceConfigError` con
    `BASE_PATH_INVALID = "PUBLIC_BASE_PATH non valido: usa un percorso come /svc/agents/"`.
  - `checkBaseForProfile(profile: InstanceProfile, basePath: string): void` — con `basePath !== "/"` e profilo diverso da
    `embedded` lancia `InstanceConfigError` con
    `BASE_PATH_PROFILE = "PUBLIC_BASE_PATH diverso da / è ammesso solo con INSTANCE_PROFILE=embedded"`.
  - `basePrefix(basePath: string): string` — `"/"` → `""`, `"/svc/agents/"` → `"/svc/agents"`.

- [ ] **Step 1: test** — `parseBasePath(undefined)`, `("")`, `("/")` → `"/"`; `("/svc/agents")` e `("/svc/agents/")` →
  `"/svc/agents/"`; `("/a.b/c-d_e/")` invariato; `valori rifiutati`: `"svc/agents"`, `"/svc//agents/"`, `"/a/../b/"`, `"/./a/"`,
  `"/a b/"`, `"/a'b/"`, `"/a\"b/"`, `"/à/"`, `"/a/b/c/d/e/f/"` (6 segmenti), un segmento di 41 caratteri, `"//"` → tutti
  `InstanceConfigError` con `BASE_PATH_INVALID`; `checkBaseForProfile("standalone", "/x/")` e `("hub", "/x/")` lanciano
  `BASE_PATH_PROFILE`, `("embedded", "/x/")` e `("standalone", "/")` no; `basePrefix` per i due casi.
- [ ] **Step 2:** `corepack pnpm --filter @workspace/instance-config run test` → FAIL.
- [ ] **Step 3:** implementazione.
- [ ] **Step 4:** test → PASS; typecheck verde.
- [ ] **Step 5:** commit `feat(casello): lettura del percorso di base`.

### Task 2: la console legge la base dalla pagina

**Files:**
- Create: `artifacts/casello/src/lib/base-path.ts`
- Test: `artifacts/casello/src/lib/base-path.test.ts`, `artifacts/casello/src/no-base-url.test.ts`
- Modify: `artifacts/casello/package.json` (devDependency `"@workspace/instance-config": "workspace:*"`), `artifacts/casello/tsconfig.json`
  (riferimento a `../../lib/instance-config`), `src/main.tsx`, `src/App.tsx:106`, `src/components/live/live-updates.tsx:32`,
  `src/pages/alfred.tsx:24,32`, `src/embed/embed-app.tsx:41`, `src/embed/embed-location.ts:10-11`, `src/embed/panel-helpers.ts:57-59`,
  `src/components/layout/user-menu.tsx:28`, `src/components/actions/release-test-section.tsx:33`,
  `src/components/teams/team-attachments.tsx:131`, `src/components/account/node-status-list.tsx:131`,
  `src/components/teams/roles-editor.tsx:128,348`, `src/components/characters/chat-attachments.tsx:147`,
  `src/components/account/node-download-card.tsx:28`

**Interfaces:**
- Consumes: `parseBasePath`, `basePrefix` da `@workspace/instance-config/base-path` (solo questo sottopercorso: la console non
  importa mai altri file del pacchetto).
- Produces (`src/lib/base-path.ts`):
  - `readBasePath(doc: { querySelector(sel: string): { getAttribute(name: string): string | null } | null } | undefined): string` —
    legge `<meta name="app-base-path" content="…">`; documento assente (test in Node), tag assente o valore non valido → `"/"`.
  - `basePath(): string` (letta una volta da `document`), `routerBase(): string` (`basePrefix(basePath())`),
    `withBase(path: string): string` — `path` comincia con `/`: alla radice torna uguale, altrimenti `routerBase() + path`.
  - Usi: `<WouterRouter base={routerBase()}>`; `new EventSource(withBase("/api/live"))`; in `main.tsx` ed `embed-app.tsx`
    `setBaseUrl(routerBase() || null)` prima del primo render; manifest di `/alfred` con `withBase("/alfred.webmanifest")`;
    `consoleLinkHref` e `consoleUrl` compongono `origin + withBase(path)`; `window.location.assign(withBase("/"))` al logout;
    ogni `href`/`src` costruito a mano verso `/api/…` o `/downloads/…` (i sette punti dell'elenco) passa da `withBase(…)`.
  - `lib/api-client-react/src/custom-fetch.ts` non cambia: `setBaseUrl` esiste già (righe 30-32) e antepone la base a ogni
    percorso che comincia con `/`; le chiavi delle query restano `/api/…`.
  - Non si toccano, perché validi solo alla radice (moduli spenti in `embedded`): `src/lib/auth.ts`, `src/lib/pair-code.ts`,
    `src/embed/auth.ts`, `src/embed/callback.ts`, `src/embed/loader/*`, `src/embed/bugs/visitor-request.ts`,
    `app-from-github-form.tsx:161`, `app-bootstrap-form.tsx:165`, `oauth-grants-section.tsx:26`, `api-tokens-section.tsx:210-258`.

- [ ] **Step 1: test** — `base-path.test.ts`: `readBasePath(undefined)` → `"/"`; con un documento finto il cui meta ha
  `content="/svc/agents/"` → `"/svc/agents/"`; con `content="svc"` o senza meta → `"/"`; `withBase`: con la base `"/"`
  `withBase("/api/live")` → `"/api/live"`; con una funzione di prova `withBaseFor("/svc/agents/")("/api/live")` →
  `"/svc/agents/api/live"` e `("/")` → `"/svc/agents/"` (il modulo esporta `withBaseFor(base: string)` e definisce
  `withBase = withBaseFor(basePath())`). `no-base-url.test.ts`: nessun file di `src/**/*.{ts,tsx}` (test esclusi) contiene il testo `import.meta.env.BASE_URL`.
- [ ] **Step 2:** `corepack pnpm install`, poi `corepack pnpm --filter @workspace/casello exec vitest run src/lib/base-path.test.ts src/no-base-url.test.ts` → FAIL.
- [ ] **Step 3:** implementazione e sostituzioni.
- [ ] **Step 4:** i due test → PASS; tutta la suite della console → PASS (in particolare `embed-location.test.ts` e
  `panel-helpers.test.ts`, intatti: in Node la base è `/`).
- [ ] **Step 5:** commit `feat(casello): console che legge il percorso di base dalla pagina`.

### Task 3: build con base relativa e pagine a modello

**Files:**
- Modify: `artifacts/casello/vite.config.ts:22-28,62-80,106-121`, `artifacts/casello/index.html`, `artifacts/casello/embed.html`,
  `package.json` (radice, script `dev:web`), `docker/web.Dockerfile:11-12`
- Create: `artifacts/casello/web-runtime/src/head.ts`, `artifacts/casello/web-runtime/src/render-html.ts`
- Test: `artifacts/casello/web-runtime/src/head.test.ts`, `artifacts/casello/web-runtime/src/render-html.test.ts`
- Modify: `artifacts/casello/vitest.config.ts` (`include` anche `web-runtime/src/**/*.test.ts`), `artifacts/casello/tsconfig.json`
  (`include` anche `web-runtime/src/**/*`)

**Interfaces:**
- Consumes: `parseBasePath` (Task 1).
- Produces:
  - `head.ts`: `type PageName = "index" | "embed"`; `pageHead(page: PageName, opts: { basePath: string }): string` — le righe che
    oggi stanno in `index.html:6-18` (titolo, descrizione, robots, og, twitter, tre icone) o in `embed.html:6-10` (titolo, robots
    `noindex`, referrer, icona), con gli `href` delle icone `${basePath}favicon.svg` ecc., più
    `<meta name="app-base-path" content="${basePath}" />`. I testi sono quelli di oggi, carattere per carattere.
  - `render-html.ts`: `HEAD_MARKER = "<!--casello:head-->"`;
    `renderHtml(template: string, opts: { basePath: string; head: string }): string` — sostituisce il marcatore con `head` e ogni
    `="./` negli attributi `src` e `href` con `="${basePath}`; marcatore assente o ripetuto → `Error("modello della pagina senza marcatore")`.
  - `index.html` ed `embed.html`: al posto delle righe passate a `pageHead` resta una sola riga `<!--casello:head-->`
    (subito dopo il `<meta name="viewport">`); restano fissi charset, viewport, `color-scheme`, i `preconnect`, lo script del tema
    e lo script d'ingresso.
  - `vite.config.ts`: `defineConfig(({ command }) => …)`; `BASE_PATH` non si legge più; `const devBase = parseBasePath(process.env.PUBLIC_BASE_PATH)`;
    `base: command === "serve" ? devBase : "./"`; plugin nuovo `instancePages()` con `apply: "serve"` e `transformIndexHtml` che,
    solo per `index.html` ed `embed.html` (le pagine di sola prova `embed-demo.html` ed `embed-host-demo.html` passano com'erano),
    restituisce `renderHtml(html, { basePath: devBase, head: pageHead(<pagina dal nome del file>, { basePath: devBase }) })`;
    `botcaveIcons` ed `embedPages` usano `devBase`; proxy di sviluppo con le chiavi `${devBase}api` e `${devBase}oauth/` e, fuori
    dalla radice, `rewrite: (p) => p.slice(devBase.length - 1)`.
  - Script: `"dev:web": "PORT=${WEB_PORT:-5173} pnpm --filter @workspace/casello run dev"`; in `docker/web.Dockerfile` si toglie
    `ENV BASE_PATH=/` (resta `ENV PORT=5173`).

- [ ] **Step 1: test** — `head.test.ts`: `pageHead("index", { basePath: "/" })` contiene, ognuna una volta, le tredici righe
  `<title>Botcave</title>`, `<meta name="description" content="Botcave: squadre di agenti che lavorano sulle tue applicazioni, sotto la tua regia" />`,
  `<meta name="robots" content="index, follow" />`, `<meta property="og:title" content="Botcave" />`,
  `<meta property="og:description" content="Botcave: squadre di agenti che lavorano sulle tue applicazioni, sotto la tua regia" />`,
  `<meta property="og:type" content="website" />`, `<meta name="twitter:card" content="summary_large_image" />`,
  `<meta name="twitter:title" content="Botcave" />`,
  `<meta name="twitter:description" content="Botcave: squadre di agenti che lavorano sulle tue applicazioni, sotto la tua regia" />`,
  `<link rel="icon" type="image/svg+xml" href="/favicon.svg" />`, `<link rel="icon" type="image/png" sizes="32x32" href="/favicon-32.png" />`,
  `<link rel="apple-touch-icon" href="/apple-touch-icon.png" />`, `<meta name="app-base-path" content="/" />`;
  `pageHead("embed", { basePath: "/" })` contiene `<title>Botcave</title>`, `<meta name="robots" content="noindex" />`,
  `<meta name="referrer" content="no-referrer" />`, `<link rel="icon" type="image/svg+xml" href="/favicon.svg" />` e il meta della
  base; con `basePath: "/svc/agents/"` le icone puntano a `/svc/agents/favicon.svg` e il meta vale `/svc/agents/`.
  `render-html.test.ts`: un modello con il marcatore e `<script type="module" crossorigin src="./assets/a.js">` più
  `<link rel="stylesheet" crossorigin href="./assets/b.css">` reso con `/svc/agents/` contiene `src="/svc/agents/assets/a.js"`,
  `href="/svc/agents/assets/b.css"` e la testa, e non contiene più il marcatore; `href="https://fonts.googleapis.com"` resta
  uguale; senza marcatore e con due marcatori lancia.
- [ ] **Step 2:** `corepack pnpm --filter @workspace/casello exec vitest run web-runtime` → FAIL.
- [ ] **Step 3:** implementazione.
- [ ] **Step 4:** test → PASS; `PORT=5173 corepack pnpm --filter @workspace/casello run build` → riuscita senza `BASE_PATH`;
  `grep -c -- "<!--casello:head-->" artifacts/casello/dist/public/index.html artifacts/casello/dist/public/embed.html` → `1` per
  ciascun file; `grep -c 'src="./assets/' artifacts/casello/dist/public/index.html` → `1`.
- [ ] **Step 5:** prova a mano: `AUTH_DISABLED=true corepack pnpm run dev` → console alla radice come oggi (titolo «Botcave»,
  icona, `/embed`); `AUTH_DISABLED=true INSTANCE_PROFILE=embedded PUBLIC_BASE_PATH=/svc/agents/ corepack pnpm run dev` →
  `http://localhost:5173/svc/agents/` apre la console, la navigazione resta sotto `/svc/agents/`, le chiamate vanno a
  `/svc/agents/api/…` e rispondono.
- [ ] **Step 6:** commit `feat(casello): build con base relativa e pagine completate all'avvio`.

### Task 4: web runtime (radice servita e variabili di nginx)

**Files:**
- Create: `artifacts/casello/web-runtime/src/docroot.ts`, `artifacts/casello/web-runtime/src/nginx-vars.ts`,
  `artifacts/casello/web-runtime/src/prepare.ts`, `artifacts/casello/vite.web-runtime.config.ts`
- Test: `artifacts/casello/web-runtime/src/docroot.test.ts`, `artifacts/casello/web-runtime/src/nginx-vars.test.ts`,
  `artifacts/casello/web-runtime/src/prepare.test.ts`
- Modify: `artifacts/casello/package.json` (script `build`: in coda `&& vite build --config vite.web-runtime.config.ts`)

**Interfaces:**
- Consumes: `parseProfile`, `parseBasePath`, `checkBaseForProfile`, `basePrefix`, `InstanceConfigError`; `pageHead`, `renderHtml` (Task 3).
- Produces:
  - `docroot.ts`: `buildDocroot(opts: { source: string; target: string; basePath: string; profile: InstanceProfile; pages: Record<"index.html" | "embed.html", string> }): void` —
    cancella e ricrea `target`; crea la cartella `target + basePath`; vi scrive le due pagine; vi crea un collegamento simbolico
    verso ogni voce ammessa di `source`: in `standalone` e `hub` **tutte** le voci di primo livello tranne `index.html` ed
    `embed.html`; in `embedded` solo `assets`. Rifiuta (`Error`) un `target` non assoluto, uguale a `/`, uguale a `source` o che
    contiene `source`.
  - `nginx-vars.ts`: `nginxVars(opts: { profile: InstanceProfile; basePath: string; embedOriginsCsp: string }): Record<string, string>` con:

    | Variabile | Alla radice | Con `/svc/agents/` |
    |---|---|---|
    | `CASELLO_BASE` | `` (vuota) | `/svc/agents` |
    | `CASELLO_BASE_RE` | `` | `/svc/agents` con ogni `.` scritto `\.` |
    | `CASELLO_PROXY_URI` | `` | `$casello_upstream_uri` |
    | `CASELLO_BASE_REDIRECT` | `` | `absolute_redirect off; location = /svc/agents { return 301 /svc/agents/; }` |

    (`absolute_redirect off` fa scrivere a nginx `Location: /svc/agents/`: senza, il redirect porterebbe schema e porta interni
    del container. Alla radice la variabile è vuota e nginx si comporta come oggi.)

    | Variabile | `standalone`, `hub` | `embedded` |
    |---|---|---|
    | `CASELLO_STANDALONE_ONLY` | `` | `return 404;` |
    | `CASELLO_EMBED_FRAME_ANCESTORS` | `embedOriginsCsp` | `'self'` |
    | `CASELLO_EMBED_CONNECT_SRC` | `'self' wss://generativelanguage.googleapis.com` | `'self'` |

    `toShellExports(vars: Record<string, string>): string` — una riga `export NOME='valore'` per variabile, con ogni `'` del valore scritto `'\''`.
  - `prepare.ts`: `prepare(env: Record<string, string | undefined>): string` — legge `INSTANCE_PROFILE`, `PUBLIC_BASE_PATH`,
    `EMBED_ALLOWED_ORIGINS_CSP` (predefinito `'none'`), `CASELLO_WEB_SOURCE` (predefinito `/usr/share/nginx/html`),
    `CASELLO_WEB_ROOT` (predefinito `/var/www/casello`); valida con `parseProfile`, `parseBasePath`, `checkBaseForProfile`; legge i
    due modelli da `source`, li rende, chiama `buildDocroot`, restituisce `toShellExports(nginxVars(…))`. Se il file è eseguito
    come programma: stampa il risultato su stdout; su `InstanceConfigError` stampa il messaggio su stderr ed esce con 1.
  - `vite.web-runtime.config.ts`: build `ssr` dell'entrata `web-runtime/src/prepare.ts` in `dist/web-runtime/prepare.mjs`
    (`publicDir: false`, `ssr: { noExternal: true }`, `build.target: "node20"`, `rollupOptions.output.entryFileNames: "prepare.mjs"`):
    un solo file senza dipendenze da `node_modules`.

- [ ] **Step 1: test** — `docroot.test.ts` (cartelle temporanee con `fs.mkdtempSync`; `source` con `index.html`, `embed.html`,
  `assets/a.js`, `favicon.svg`, `embed/v1/botcave.js`, `downloads/nodo/x.zip`): `standalone` alla radice → in `target` ci sono le
  due pagine rese, e `assets/a.js`, `favicon.svg`, `embed/v1/botcave.js`, `downloads/nodo/x.zip` si leggono attraverso i
  collegamenti; `embedded` con `/svc/agents/` → esistono solo `svc/agents/index.html`, `svc/agents/embed.html` e
  `svc/agents/assets/a.js`, mentre `svc/agents/favicon.svg`, `svc/agents/embed/v1/botcave.js` e qualunque voce alla radice di
  `target` non esistono; `pagina profonda`: la pagina scritta contiene `src="/svc/agents/assets/`; `secondo avvio`: due chiamate
  di fila con profili diversi lasciano solo il risultato della seconda; `target` uguale a `source` o `/` → lancia.
  `nginx-vars.test.ts`: le due tabelle sopra, più `toShellExports({ A: "'self'" })` → `export A=''\''self'\'''`.
  `prepare.test.ts`: con `INSTANCE_PROFILE=embedded` e `PUBLIC_BASE_PATH=/svc/agents` il risultato contiene
  `export CASELLO_BASE='/svc/agents'` e la radice è composta; con `PUBLIC_BASE_PATH=svc` lancia `InstanceConfigError`
  (`BASE_PATH_INVALID`); con `standalone` e `/x/` lancia `BASE_PATH_PROFILE`; senza variabili `CASELLO_BASE=''` e
  `CASELLO_STANDALONE_ONLY=''`.
- [ ] **Step 2:** vitest dei tre file → FAIL.
- [ ] **Step 3:** implementazione.
- [ ] **Step 4:** test → PASS; `PORT=5173 corepack pnpm --filter @workspace/casello run build` produce
  `artifacts/casello/dist/web-runtime/prepare.mjs`; prova: `CASELLO_WEB_SOURCE=artifacts/casello/dist/public CASELLO_WEB_ROOT=/tmp/casello-root INSTANCE_PROFILE=embedded PUBLIC_BASE_PATH=/svc/agents/ node artifacts/casello/dist/web-runtime/prepare.mjs`
  stampa le sette righe `export CASELLO_…` e `/tmp/casello-root/svc/agents/index.html` esiste.
- [ ] **Step 5:** commit `feat(casello): programma di avvio del container web`.

### Task 5: nginx e immagine

**Files:**
- Modify: `docker/nginx.conf.template`, `docker/web.Dockerfile:31-46`
- Create: `docker/17-casello-instance.envsh`

**Interfaces:**
- Consumes: `prepare.mjs` (Task 4), `EMBED_ALLOWED_ORIGINS_CSP` di `docker/15-embed-origins.envsh` (invariato).
- Produces:
  - `17-casello-instance.envsh` (solo `sh`, letto dopo il 15 e prima di `20-envsubst-on-templates.sh`):
    ```sh
    _casello_out=$(node /opt/casello/prepare.mjs) || { echo "casello-web: configurazione dell'istanza non valida, il container si ferma" >&2; exit 1; }
    eval "$_casello_out"
    unset _casello_out
    ```
  - `web.Dockerfile` (stage `runtime`): `RUN apk add --no-cache nodejs`; copia di `dist/web-runtime/prepare.mjs` in
    `/opt/casello/prepare.mjs`; copia eseguibile dell'envsh; `ENV INSTANCE_PROFILE=""`, `ENV PUBLIC_BASE_PATH="/"`;
    `ENV NGINX_ENVSUBST_FILTER="^CASELLO_"`. La copia di `dist/public` in `/usr/share/nginx/html` e dei download resta com'è.
  - `nginx.conf.template`:
    - in testa, accanto alla `map` esistente:
      ```nginx
      map $request_uri $casello_upstream_uri {
          default $request_uri;
          "~^${CASELLO_BASE_RE}(?<casello_rest>/.*)$" $casello_rest;
      }
      ```
    - `root /var/www/casello;` al posto di `root /usr/share/nginx/html;`; subito dopo `index`, la riga `${CASELLO_BASE_REDIRECT}`;
    - `location ${CASELLO_BASE}/api/` con `proxy_pass $api_upstream${CASELLO_PROXY_URI};` (alla radice resta
      `proxy_pass $api_upstream;`, identico a oggi); il resto del blocco non cambia;
    - `location = ${CASELLO_BASE}/embed` con `try_files ${CASELLO_BASE}/embed.html =404;` e, nella CSP,
      `frame-ancestors ${CASELLO_EMBED_FRAME_ANCESTORS}` e `connect-src ${CASELLO_EMBED_CONNECT_SRC}` al posto dei valori fissi;
      `location = /embed/callback` usa `${CASELLO_EMBED_FRAME_ANCESTORS}` allo stesso modo;
    - `location ${CASELLO_BASE}/assets/` e `location ${CASELLO_BASE}/` con `try_files $uri $uri/ ${CASELLO_BASE}/index.html;`;
    - `location = /health` e le `location` di soli file (`/embed/v1/`, `/downloads/nodo/`, `/downloads/collaudo/`) restano alla
      radice e invariate: in `embedded` quei file non sono nella radice servita e rispondono 404 da soli.
    Le `location` con proxy riservate a `standalone` le regola il Task 6.

- [ ] **Step 1:** modifiche ai tre file.
- [ ] **Step 2:** `docker build -f docker/web.Dockerfile -t web-smoke .` → riuscita.
- [ ] **Step 3:** `docker run --rm -d --name w -p 8088:80 web-smoke`; `curl -sI localhost:8088/` → `200` con
  `frame-ancestors 'none'`; `curl -s localhost:8088/ | grep -c '<title>Botcave</title>'` → `1`;
  `curl -sI localhost:8088/embed/v1/botcave.js` → `200`; `docker exec w nginx -T | grep -c 'proxy_pass $api_upstream;'` → `6`,
  come oggi; `docker rm -f w`.
- [ ] **Step 4:** commit `feat(casello): nginx e immagine web con il percorso di base scelto all'avvio`.

### Task 6: percorsi riservati a `standalone` nel container web

**Files:**
- Modify: `docker/nginx.conf.template` (le `location` con proxy riservate ai moduli spenti in `embedded`)

**Interfaces:**
- Consumes: `CASELLO_STANDALONE_ONLY` (Task 4).
- Produces: la riga `${CASELLO_STANDALONE_ONLY}` come **prima** direttiva di: `location ^~ /api/hooks/`,
  `location ^~ /api/account/node-pairings/`, `location /mcp`, `location ^~ /.well-known/oauth-`, `location ^~ /oauth/`,
  `location = /embed/callback`, `location = /nodes/pair`. In `standalone` e `hub` la riga è vuota (configurazione uguale a oggi);
  in `embedded` diventa `return 404;`.

- [ ] **Step 1:** modifica del modello.
- [ ] **Step 2:** `docker build …`; `docker run --rm -d --name w -e INSTANCE_PROFILE=embedded -p 8088:80 web-smoke`;
  `curl -s -o /dev/null -w '%{http_code}' localhost:8088/mcp` → `404`; lo stesso per `/oauth/authorize`,
  `/.well-known/oauth-authorization-server`, `/api/hooks/1/x`, `/nodes/pair`, `/embed/callback`, `/embed/v1/botcave.js`,
  `/downloads/nodo/nodo-manifest.json`; `/` → `200`; `curl -sI localhost:8088/favicon.svg` e
  `curl -sI localhost:8088/alfred.webmanifest` rispondono con `Content-Type: text/html` (la pagina della console, come per ogni
  percorso sconosciuto: l'icona e il manifest non sono nella radice servita); `curl -sI localhost:8088/embed` contiene
  `frame-ancestors 'self'` e non contiene `generativelanguage`; `docker rm -f w`.
- [ ] **Step 3:** senza `INSTANCE_PROFILE`: `docker exec w nginx -T | grep -c 'return 404;'` → `0`.
- [ ] **Step 4:** commit `feat(casello): percorsi dei moduli spenti non serviti dal container web`.

### Task 7: prova dell'immagine in CI

**Files:**
- Modify: `.github/workflows/deploy.yml:244-290` (passo «Prova dell'immagine web»: si aggiungono casi, le asserzioni esistenti non cambiano)
- Create: `docker/test/echo-upstream.conf`

**Interfaces:**
- Consumes: immagine `web-smoke` (Task 5 e 6).
- Produces, in coda al passo, dopo il caso con le origini vuote:
  - rete `web-smoke-net` con un upstream finto che risponde con la richiesta ricevuta, fatto con la stessa immagine appena
    costruita (nessuna immagine di terzi): file nuovo `docker/test/echo-upstream.conf` con
    `server { listen 3000; location / { default_type text/plain; return 200 "$request_method $request_uri\n"; } }` e
    `docker run -d --name web-smoke-api --network web-smoke-net --network-alias casello-api --entrypoint nginx -v "$PWD/docker/test/echo-upstream.conf:/etc/nginx/conf.d/default.conf:ro" web-smoke -g 'daemon off;'`;
  - funzione `run_web_env` che avvia `web-smoke-run` sulla stessa rete con le variabili passate e attende `/health`;
  - caso «radice»: senza variabili, `curl -s 'localhost:8088/api/healthz?x=1'` contiene `GET /api/healthz?x=1`;
  - caso «base» (`INSTANCE_PROFILE=embedded`, `PUBLIC_BASE_PATH=/svc/agents/`): `/svc/agents/` → 200 e il corpo contiene
    `src="/svc/agents/assets/` e `<meta name="app-base-path" content="/svc/agents/" />`; `/svc/agents/teams/3` → 200 con lo stesso
    corpo; `/svc/agents` → 301 con `Location: /svc/agents/` (relativa); `curl -s 'localhost:8088/svc/agents/api/skills/a%2Fb?x=1'`
    contiene `GET /api/skills/a%2Fb?x=1`; `/svc/agents/embed` ha `frame-ancestors 'self'`; rispondono 404
    `/embed/v1/botcave.js`, `/favicon.svg`, `/mcp`, `/downloads/nodo/nodo-manifest.json`; `/svc/agents/favicon.svg` e
    `/svc/agents/embed/v1/botcave.js` rispondono con `Content-Type: text/html` (la pagina della console, mai l'icona né il
    caricatore); `/health` → 200; il primo file `assets/*.js` citato nella pagina risponde 200 con `immutable`;
  - caso «valore non valido»: con `INSTANCE_PROFILE=embedded` e `PUBLIC_BASE_PATH=svc/agents` il container esce entro 20 s con
    codice diverso da zero (`docker wait`) e `docker logs` contiene `PUBLIC_BASE_PATH non valido`;
  - caso «profilo sbagliato»: senza `INSTANCE_PROFILE` e con `PUBLIC_BASE_PATH=/svc/agents/` il container esce con codice diverso
    da zero e i log contengono `solo con INSTANCE_PROFILE=embedded`;
  - pulizia di container e rete.

- [ ] **Step 1:** modifica del workflow.
- [ ] **Step 2:** esegui in locale gli stessi comandi del passo (copiati in uno script temporaneo) contro l'immagine `web-smoke`:
  tutti i casi passano. (Il meccanismo è già stato provato scrivendo questo piano con `nginx:1.30.8-alpine`: proxy sotto la
  base con l'URI intatta, pagina profonda, redirect, e uscita del container con codice 1 quando lo script letto dall'entrypoint esce con 1.)
- [ ] **Step 3:** push del branch: il job `Build web` della CI è verde.
- [ ] **Step 4:** commit `ci(casello): prova dell'immagine web con percorso di base e profilo embedded`.

### Task 8: documentazione

**Files:**
- Modify: `CLAUDE.md` («Comandi»: `BASE_PATH` non serve più, `PUBLIC_BASE_PATH` per provare un prefisso in sviluppo; «Deploy»:
  variabili `PUBLIC_BASE_PATH` e `INSTANCE_PROFILE` del container web, come nasce la radice servita, `NGINX_ENVSUBST_FILTER`;
  «Gotchas»: la riga su `PORT` e `BASE_PATH`, il marcatore `<!--casello:head-->`, i punti validi solo alla radice;
  «Dove stanno le cose»: `artifacts/casello/web-runtime/`, `docker/17-casello-instance.envsh`)

- [ ] **Step 1:** aggiorna le sezioni; aggiungi in «Botcave incorporabile» la riga: il nginx dell'ospite inoltra `/svc/agents/`
  **senza riscrivere il percorso** (`proxy_pass http://agents-web;`), perché il container conosce la propria base.
- [ ] **Step 2:** typecheck e suite verdi.
- [ ] **Step 3:** commit `docs(casello): percorso di base scelto all'avvio`; PR verso `main` con: cosa cambia, come si è provato
  (suite, prova dell'immagine), nessuna migrazione, variabili nuove del container web (`PUBLIC_BASE_PATH`, `INSTANCE_PROFILE`:
  in produzione non vanno impostate), immagine web più grande di circa 50 MB per Node.
