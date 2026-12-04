# Botcave senza marchio · fase 1 — piano d'insieme

Spec: `docs/superpowers/specs/2026-12-04-botcave-senza-marchio-design.md` (sezione 20, riga «1. Profilo e marchio»; sezioni 4, 5, 6,
16, 19). Questo file è l'indice: i piani da eseguire sono i quattro file qui sotto, scritti il 4 e 5 dicembre 2026. Nessun codice
di produzione nasce da questo indice.

**Obiettivo della fase:** un'istanza locale con `INSTANCE_PROFILE=embedded` mostra pannello e studio senza marchio; nel profilo
`standalone` Botcave resta com'è oggi, con le stesse prove.

## I quattro piani

La fase 1 non sta in un solo piano: circa 2.500 testi della console, 336 risposte d'errore dell'API, 46 file di route da
classificare per modulo. Ivan ha scelto la divisione in quattro (4 dicembre 2026).

| Piano | File | Contenuto | Richiede | Si vede quando |
|---|---|---|---|---|
| **1a** profilo e moduli | `2026-12-04-botcave-senza-marchio-fase-1a-profilo-moduli.md` (11 task) | `INSTANCE_PROFILE`, 22 moduli, route e controlli periodici per modulo, identità per profilo, strumenti e regole, console che nasconde i moduli spenti, pannello senza OAuth | — | un'istanza `embedded` locale gira con i soli moduli accesi (ancora con il marchio) |
| **1b** percorso di base | `…-fase-1b-percorso-di-base.md` (8 task) | `PUBLIC_BASE_PATH` all'avvio: build relativa, pagine a modello, programma di avvio del container web, nginx, prova dell'immagine | Task 1 di 1a | la stessa immagine serve la console sotto `/svc/agents/` |
| **1c** marchio | `…-fase-1c-marchio.md` (10 task) | catalogo del marchio (`BRAND_FILE`), nomi nei prompt, intestazione e icone neutre, testi che nominano il marchio, prova «nessun marchio» | 1a e 1b | pannello e studio senza marchio: **obiettivo della fase raggiunto** |
| **1d** testi e codici | `…-fase-1d-testi-codici.md` (15 task) | tutti i testi visibili nel catalogo (italiano); codice stabile negli errori dell'API | 1c | nessun testo fuori dal catalogo; ogni errore con `code` |

Ordine: 1a → 1b → 1c → 1d. 1b può partire appena il Task 1 di 1a è su `main`. Le due parti di 1d (console, API) sono
indipendenti tra loro. La fase 2 (ospite in sola lettura) ha bisogno di 1a, 1b e 1c; 1d può procedere in parallelo alla fase 2.

Dove sta ogni punto del perimetro:

| Punto del perimetro | Piano e task |
|---|---|
| 1. `INSTANCE_PROFILE`, valore sconosciuto che ferma l'avvio, moduli accesi e spenti | 1a, Task 1-8 (API) e 9-10 (console) |
| 2. Catalogo del marchio da `BRAND_FILE` | 1c, Task 1, 2, 6, 8 |
| 3. Nomi dal catalogo nei prompt di sistema | 1c, Task 3 e 4 |
| 4. Testi in catalogo; codice stabile accanto al testo degli errori | 1c, Task 5 e 7 (motore e testi di marca); 1d (tutti gli altri testi e i codici) |
| 5. Percorso di base scelto all'avvio | 1b |
| 6. Prova automatica «nessun marchio» (pacchetto, pagine, prompt) | 1c, Task 3 (prompt), 4 e 7 (letterali), 9 (file serviti) |

## Decisioni di Ivan (4 dicembre 2026)

1. Quattro piani, scritti tutti insieme in una sola PR.
2. Codici d'errore: `code` nel corpo di ogni risposta d'errore, con i test esistenti intatti: un confronto registrato nel setup dei
   test fa valere le verifiche `toEqual({ error })` anche quando la risposta ha in più `code` (piano 1d, Task B2; provato con Vitest 5.0.5).

## Contratti tra i piani

- **Pacchetto condiviso** `lib/instance-config` (`@workspace/instance-config`), importato per sottopercorso: `./profile` e
  `./modules` (1a), `./base-path` (1b), `./brand` e `./brand-scan` (1c). La console importa solo `./base-path` e i tipi: i valori
  predefiniti del marchio non devono entrare nel pacchetto del browser.
- **Variabili:** `INSTANCE_PROFILE` (API e container web; predefinito `standalone`), `PUBLIC_BASE_PATH` (container web e Vite;
  predefinito `/`; diverso da `/` solo con `embedded`), `BRAND_FILE` (API e container web, la stessa cartella montata in entrambi;
  obbligatorio con `embedded`). In produzione su `casello.fantamister.cloud` non se ne imposta nessuna.
- **`GET /api/instance`** (pubblica): `{ modules }` da 1a, più `brand` da 1c. La console non riceve il nome del profilo: decide
  dalle capacità (moduli accesi, stile del marchio).
- **Avvio del container web:** `docker/17-casello-instance.envsh` lancia `prepare.mjs` (Node), che valida le variabili, completa
  `index.html` ed `embed.html`, compone la radice servita `/var/www/casello<base>` con i soli file ammessi per profilo ed esporta
  le variabili `CASELLO_*` per il modello di nginx. Nasce in 1b; 1c vi aggiunge marchio e immagini.
- **Catalogo dei testi della console:** `artifacts/casello/src/i18n/` con `intl-messageformat`; nasce in 1c (motore e testi che
  nominano il marchio), si completa in 1d.
- **Prove dorate:** le istantanee dei prompt in `standalone` si scrivono e si committano prima di ogni modifica (1a Task 7, 1c
  Task 3 e 4) e non si rigenerano mai.

## Scelte tecniche da rivedere

Le ho prese scrivendo i piani; ognuna ha un'alternativa ragionevole.

| # | Scelta | Perché | Alternativa scartata |
|---|---|---|---|
| 1 | Con `embedded` in produzione l'API parte e risponde 401 a tutto `/api` (tranne `/healthz` e `/instance`) finché non arriva la sessione dell'ospite (fase 2); in locale `AUTH_DISABLED=true` | parte chiusa, quindi è sicura; utl-platform può già aggiungere i servizi allo stack e i controlli di stato | rifiutare l'avvio fino alla fase 2 |
| 2 | Percorso di base diverso da `/` solo con `embedded`; l'API non conosce la base | i circa 30 punti dell'API legati alla radice (redirect del login, cookie, OAuth, webhook, download) sono tutti di moduli spenti in `embedded` | rendere tutta l'API consapevole della base |
| 3 | Node nell'immagine web (circa 50 MB in più) | un solo programma di avvio, provato con Vitest e condiviso con il server di sviluppo | script di shell con `jq`, da tenere allineato a mano |
| 4 | `BRAND_FILE` montato in entrambi i container | titolo, icona e logo serviti da nginx già nella prima risposta, senza passare dall'API | marchio solo nell'API e titolo impostato da JavaScript |
| 5 | `intl-messageformat` (sintassi ICU) con un involucro di circa 60 righe | è la sintassi dei segnaposto della spec (`{product}`), ha plurali e varianti, funziona anche nelle funzioni pure | i18next o react-intl (più API, tipi più lenti con migliaia di chiavi) |
| 6 | Regola «nessun marchio» su tutto il codice, non solo sui moduli accesi | una sola regola semplice da verificare, senza elenchi di eccezioni da mantenere | convertire solo i moduli accesi in `embedded` |
| 7 | Codice d'errore ricavato dal registro dei messaggi e aggiunto in un solo punto (`res.json` su `/api`) | i 336 punti che rispondono non cambiano; i testi restano stringhe | passare il codice in ognuno dei 336 punti |

## Come si prova la fase (dopo 1c)

1. Profilo predefinito: `AUTH_DISABLED=true corepack pnpm run dev`; registra un'App con il suo Responsabile, un agente e una squadra.
2. Stesso database, profilo `embedded`:
   `AUTH_DISABLED=true INSTANCE_PROFILE=embedded PUBLIC_BASE_PATH=/svc/agents/ BRAND_FILE=$PWD/docker/test/brand/brand.json corepack pnpm run dev`.
3. `http://localhost:5173/svc/agents/` è lo studio; `http://localhost:5173/svc/agents/embed-host-demo.html?app=<slug>` mostra il
   pannello in un riquadro della stessa origine. Nessuna delle cinque parole compare; nessuna richiesta risponde 404.
4. Si torna al profilo predefinito senza variabili: tutto come oggi.

La creazione dell'App ospite all'avvio (`HOST_SLUG`, `HOST_NAME`, `HOST_API_URL`) è della fase 2: per questo i dati di prova si
preparano in `standalone`.

## Per i piani di utl-platform

Cose decise qui che toccano il contratto dell'ospite (spec, sezione 17, punti 1, 2 e 10):

- il nginx dell'ospite inoltra `/svc/agents/` **senza riscrivere il percorso** (`proxy_pass http://agents-web;`): il container
  conosce la propria base;
- `agents-web`: `INSTANCE_PROFILE=embedded`, `PUBLIC_BASE_PATH=/svc/agents/`, `BRAND_FILE`; `agents-api`: `INSTANCE_PROFILE=embedded`,
  `BRAND_FILE`, `CASELLO_SECRET_KEY`, `DATABASE_URL`; la cartella del marchio è montata in sola lettura in entrambi;
- controllo di stato: `GET /api/healthz` sull'API (porta 3000) e `GET /health` sul web; fino alla fase 2 ogni altra chiamata a
  `/api` risponde 401.

## Fuori dalla fase 1, da non perdere

- **Google Fonts.** `design/tokens.css:2` importa i font da `fonts.googleapis.com` su ogni pagina, anche in `embedded`: il browser
  degli utenti dell'ospite farebbe una richiesta a terzi. Va chiuso con il tema e i font serviti dalla stessa origine (fase 2).
- Il blocco di `/svc/agents/api/host/` nel nginx del container web e le schede dell'operatore (Assistente, Da confermare, Novità)
  sono della fase 2.
- La riga «rispondi nella lingua dell'utente» nei prompt arriva con le lingue (fase 8).
- La pagina `Account` e la scheda App restano quelle di oggi, senza le sezioni dei moduli spenti: le pagine nuove dello studio
  sono della fase 5.

## Misure di partenza (commit `14a95ace`)

- Console: 317 file, circa 2.500 testi visibili in 219 file (stima); 201 punti con le parole di marca in 76 file; il pacchetto
  costruito oggi ne contiene 203 (Botcave 94, Alfred 47, Lucius 42, Barbara 20).
- API: 369 file; 120 punti con le parole di marca in 57 file; 336 risposte d'errore scritte in 49 file; 81 cataloghi di messaggi
  con 675 voci; 167 verifiche dei test che confrontano esattamente `{ error }`.
- Prova del meccanismo di 1b con `nginx:1.30.8-alpine`: proxy sotto la base con l'URI intatta, pagina profonda, redirect relativo,
  uscita del container con codice 1 su una variabile non valida.
