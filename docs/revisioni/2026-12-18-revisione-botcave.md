# Revisione di Botcave — 18 dicembre 2026

Revisione dell'intero repository al commit `957d2887` (branch `main`). La revisione non ha modificato codice.

> **Aggiornamento dello stesso giorno.** Dopo la revisione, nello stesso branch sono state corrette tre voci:
> - **B2**: risposta fino a 8 000 token nei compiti con codice e 4 000 negli altri; una chiamata con gli argomenti troncati riceve un messaggio che lo dice.
> - **B3**: le scritture con il cookie di sessione valgono solo dall'origine della console; i corpi form si leggono solo su `/oauth`.
> - **B5, in parte**: i compiti sul nodo partono con `--strict-mcp-config` (nodo 0.5.1); `.claude/`, `.mcp.json` e `.github/actions/` non si scrivono dai ruoli e non si uniscono da soli.
>
> Di B5 restano aperti la sandbox sul Mac, il token del nodo leggibile dallo stesso utente e gli hook di progetto già presenti in un repository. Il resto del documento descrive lo stato prima di queste correzioni.
>
> **Aggiornamento del 19 dicembre 2026 (parte 5, layout).** Nel branch `feat/revisione-layout`:
> - **Bug d'uso**: corretti U1–U12 e U14; U13 con le ancore di Account (le sottopagine vere restano da fare).
> - **Layout**: menu a gruppi, barra fissa da 56 px con il percorso e il titolo del browser per pagina, «Oggi» nei tre blocchi con i primi passi. «Modelli AI» è diventato «Catalogo modelli»; «Modelli di squadra» ha tenuto il nome (il termine è ovunque, anche nei messaggi del server).
> - **Seconda parte, stesso branch**: componenti comuni (`PageHeader`, `EmptyState`, `ListCard`), scheda App a cinque schede con squadre e voci da confermare in Panoramica, Account in sottopagine con indirizzo, Flotta come scheda «Salute» di Agenti, pannello agganciato a lato da 1440 px (non 1280: con il menu aperto alla pagina restava troppo poco), Squadre, Run e Agenti a schede sul telefono, icone al tratto del manuale, stati con i LED al posto di sei badge, un solo nome per il colore d'errore, «Chiudi la squadra» e «Annulla la run».
> - **Restano**: un `DataTable` comune (le tabelle hanno ancora regole proprie), i «Salva» generici, le tabelle delle pagine minori sul telefono.
>
> **Aggiornamento del 20 dicembre 2026 (parte 4, catalogo).** Nel branch `feat/consolidamento-catalogo`, i punti di robustezza del «Consolidamento, in ordine»:
> - **Punto 2 (I25)**: `unavailable` solo con `model_not_found` o dopo 3 «404» di fila; una chiamata riuscita rimette `available`; un modello di nuovo elencato da `/models` torna `unknown`.
> - **Punto 3 (I26)**: lo scheduler ritenta dopo un esito parziale o fallito (non prima di 6 ore), controlla ogni ora, chiude le esecuzioni `running` da oltre 30 minuti; la salute del catalogo (`ok`, `degraded`, `stale`) si vede in «Oggi» e nella pagina Catalogo modelli.
> - **Punto 4 (I26)**: forma minima delle voci con Zod e soglie prima di scrivere (elenco vuoto o sotto il 70% del precedente, quota di voci con prezzo, oltre il 10% di offerte che perdono il prezzo): la fonte vale come caduta. `last_seen_at` sulle offerte.
> - **Punto 5 (I26)**: funzione unica «usi di un modello» su tutte le sedi, usata dagli avvisi di dismissione, dall'eliminazione dell'account (ora blocca anche squadre e cicli attivi) e dalla prontezza delle squadre; `expiration_date` di OpenRouter letta per le sue offerte.
> - **Punto 7, in parte**: prezzo di riserva dall'offerta OpenRouter dell'autore per i modelli senza offerta diretta (all'arricchimento, senza creare offerte finte presso il provider) e `usage.cost` di OpenRouter come costo della chiamata.
> - **Restano**: il punto 6 (massimo di uscita, parametri accettati, ragionamento, successore, scaglioni e scrittura in cache, con l'esecutore che adatta la richiesta), il blocco dei modelli senza prezzo quando c'è un tetto (è B9), le funzioni nuove 8–11 e le proposte sulle skill.
>
> **Aggiornamento del 20 dicembre 2026 (CI, merge, costi).** Nel branch `feat/ci-merge-costi`:
> - **I28**: il controllo «solo l'utente concede il merge a un ruolo» è collegato a ogni strada che scrive i ruoli (squadre, modelli di squadra, aggiornamenti dal modello).
> - **I27**: job «Tipi e codegen» nella CI, richiesto dal deploy.
> - **I4**: `packages: write` solo ai job che pubblicano, `persist-credentials: false` su ogni checkout. Resta che chi scrive il codice scrive anche i test che la CI esegue.
> - **B9, in parte**: con un tetto attivo un modello senza prezzo non si usa; il costo parziale si salva come minimo noto invece di null. Restano l'indicatore `cost_partial` in console e il tetto predefinito non nullo per utenti e agenti nuovi (decisione di prodotto).
>
> **Aggiornamento del 21 dicembre 2026 (flussi delle squadre).** Nel branch `feat/squadre-non-ferme`, le voci I9–I16:
> - **I9**: ritento dei turni falliti per un errore temporaneo (2, 5, 15 minuti) e controllo «squadra ferma» con un sollecito e poi un evento.
> - **I10, I11**: il lavoro si chiude da solo soltanto se ogni compito con codice è `done` con la PR unita, dopo la revisione del ruolo in lettura e senza turni del capo aperti; il revisore legge il branch del lavoro anche in attesa di «Porta in produzione».
> - **I12**: a fine compito cloud Botcave apre la PR se il ruolo l'ha dimenticata; il recupero periodico vale anche per i compiti cloud.
> - **I13**: gli errori temporanei di GitHub al merge non sono più rifiuti; una PR unita dopo un blocco riporta il compito a `done`.
> - **I14**: chiusura del compito, PLAN, evento e turno del capo in una transazione, più un riconciliatore ogni minuto.
> - **I15**: i messaggi dell'utente e le note di un turno interrotto dal riavvio tornano al capo.
> - **I16**: avviso nel bollettino dopo 5 minuti di controlli falliti su una PR o di voce «Porta in produzione» non accodata; scadenza del rilascio anche con GitHub illeggibile.
> - **Restano**: il turno fallito scrive ancora un evento a ogni tentativo; nodo disattivato e riavvio chiudono i compiti a passi separati (copre il riconciliatore); un merge riuscito con risposta persa non aggiorna la testa del lavoro; I17–I24.
>
> **Aggiornamento del 22 dicembre 2026 (costi e deploy).** Nel branch `feat/freni-costi-deploy`:
> - **I22**: al più 3 esecuzioni di un compito finite per l'ambiente in un'ora e 6 in 24 ore; un compito `done` non torna indietro con `aggiorna_piano`; al più 12 turni automatici del capo per squadra in un'ora, gli altri aspettano.
> - **I20**: al più 300 run per innesco in 24 ore, poi l'innesco va in errore; la pulizia delle chiavi viste tocca solo gli inneschi attivi e una sorveglianza ferma da oltre 30 giorni rifà la linea di partenza; avviso in «Oggi» per le azioni scartate a coda piena. Resta il legame run → chiave vista (un elemento la cui run cade al riavvio non si riprova).
> - **B9**: indicatore `cost_partial` su run, compiti e turni, importo mostrato come minimo in console, conteggio nel riepilogo dei tetti. Restano le altre sedi di spesa e il tetto predefinito non nullo.
> - **B1, punto 1**: pulizie del lavoro interrotto periodiche, con soglia d'età ed esclusione di ciò che gira nel processo, anche all'avvio; `runs.started_at`. Restano i punti 2–4 (`SIGTERM`, controllo di stato prima di ogni chiamata, costi scritti a ogni chiamata) e I21.
>
> **Aggiornamento del 22 dicembre 2026 (deploy ordinato).** Nel branch `feat/deploy-ordinato`:
> - **B1, punti 2–4**: gestore `SIGTERM` (smette di prendere lavoro, chiude il lavoro vivo nel processo con gli effetti del riavvio, esce entro 8 s); controllo dello stato della riga prima di ogni chiamata al modello e prima degli strumenti; token e costo scritti dopo ogni chiamata, anche se la riga è chiusa da altri.
> - **I21**: il claim dei turni del nodo prende solo i turni del processo che ne ha il token; all'avvio si chiudono solo i turni non più servibili; `/mcp/turn` su un processo senza registro invita a riprovare invece di dare 401; «Annulla» arrivato all'altro container ferma la run alla chiamata successiva. Il token utente era già coperto dal punto 1.
> - **Restano**: dopo un arresto improvviso i turni del nodo del processo morto finiscono per lease o tempo massimo; un messaggio accodato di una chat interrotta allo spegnimento resta in coda finché l'utente non agisce; il tempo di grazia di Coolify va verificato (almeno 10 s).
>
> **Aggiornamento del 24 dicembre 2026 (organizzazioni, tappa 1).** Nel branch `feat/organizzazioni` (spec `docs/superpowers/specs/2026-12-21-botcave-organizzazioni-design.md`, sezione «Organizzazioni di Botcave» di `CLAUDE.md`):
> - **B6, chiuso**: più organizzazioni nello stesso database, ruoli `admin` e `member` decisi da una sola funzione `can()`. Una squadra attiva la modifica solo chi la guida, una bozza solo chi l'ha creata; gli altri membri ricevono 404, l'admin la vede, la chiude, la mette in pausa e la cede ma non scrive dentro. I nodi prendono solo il lavoro delle squadre guidate dal loro utente. Inneschi e loro segreti sono di chi li ha creati e dell'admin, i segreti d'identità delle App solo dell'admin dalla console. Ogni route con un parametro monta un controllo per organizzazione o ha un'eccezione motivata, verificato da un test.
> - **B8, chiuso**: `runs.started_by_user_id` e `started_by_token_id`. Istruzioni ed esito del client solo da chi ha avviato la run, l'annullamento anche dall'admin; un membro legge solo le sue run. Il token `runs` è legato a un'App (`api_tokens.app_id`) e alle run che ha avviato; i vecchi token `runs` senza App restano validi nella loro organizzazione, solo sulle proprie run, finché non si rigenerano.
> - **B7 resta alla tappa 2** («App e rete»): oggi indirizzi, autenticazione e segreti delle App li cambia solo un admin dalla console, ma il segreto non si azzera ancora al cambio d'indirizzo e manca il filtro di rete.
> - **Restano**: la console delle organizzazioni (tappa 3), i modelli e i tetti dell'organizzazione (tappa 4); lo script `docs/migrations/2026-12-22-organizzazioni-post.sql` va applicato a mano dopo il deploy.
>
> **Aggiornamento del 24 dicembre 2026 (organizzazioni, tappa 2 «App e rete»).** Nel branch `feat/organizzazioni-app-rete` (piano `docs/superpowers/plans/2026-12-24-botcave-organizzazioni-tappa-2.md`, «App e rete» in `CLAUDE.md`):
> - **B7, chiuso**: cambiando l'origine di un indirizzo o l'header di servizio senza un segreto nuovo il segreto di servizio si cancella, e così il token GitHub manuale al cambio di repository (tutto nel registro delle azioni). Gli indirizzi delle App passano da un filtro di rete al salvataggio e a ogni connessione, con l'IP risolto ricontrollato; gli host interni solo in `APP_INTERNAL_HOSTS` (predefinito `localhost:3000`).
> - **Da fare al deploy**: controllare gli indirizzi interni delle App esistenti e, se serve, impostare `APP_INTERNAL_HOSTS` su `casello-api`.

## In breve

- **Da Internet, senza credenziali, non è emerso nulla di sfruttabile.** Webhook, OAuth, pannello incorporato, collaudo, `/mcp` e abbinamento dei nodi reggono.
- **I problemi gravi sono interni**, e cinque valgono già oggi con un solo utente:
  1. durante ogni deploy girano due container, e il lavoro in corso resta orfano o viene eseguito due volte;
  2. i compiti con codice chiamano il modello con un tetto di 2 000 token di risposta, quindi non riescono a scrivere file di media grandezza;
  3. manca la difesa CSRF verso gli altri sottodomini di `fantamister.cloud`;
  4. il branch `main` non è protetto e il token Git consegnato al nodo può scriverci, facendo partire un deploy;
  5. sul Mac i compiti di Claude Code non sono isolati dalla configurazione personale né da quella del repository.
- **Prima di ammettere un secondo utente** va introdotta la proprietà di squadre, App e run: oggi un utente ammesso può far eseguire codice sul Mac di un altro e dirottarne i segreti di servizio.
- **I «bug nell'utilizzo»** hanno in gran parte una causa comune: molti punti in cui una squadra si ferma senza dirlo (turno del capo fallito che nessuno riprova, lavoro chiuso troppo presto, errori di GitHub scritti solo nei log) e una scheda squadra che non si aggiorna mentre aspetta.
- **Costi**: un costo `null` (modello senza prezzo, run annullata) esce da tutti i tetti; gli inneschi non hanno un tetto di conteggio.

Conteggio: 9 bloccanti, 29 importanti, 21 miglioramenti, 12 sospetti. Architettura e debito sono nella parte 7.

## Metodo e limiti

Undici subagenti hanno lavorato in parallelo, uno per ambito. Ogni problema elencato in «Verificati» l'ho poi riletto di persona sul codice alle righe indicate. Limiti da tenere presenti:

- **Nessun test eseguito** e nessuna riproduzione dal vivo: «verificato» significa «il codice fa questo», non «l'ho visto succedere».
- La durata della sovrapposizione dei due container su Coolify non è misurata; il fatto che esista lo dichiara lo stesso `CLAUDE.md`.
- Il comportamento di Claude Code a runtime (carica i connettori personali e gli hook di progetto in `-p`?) non è provato: dove conta lo dico.
- Una sola verifica fuori dal repository: ho letto da GitHub, in sola lettura, le protezioni del branch `main` (nessuna).
- La parte sullo stato dell'arte viene da una ricerca sul web del 18/12/2026: i fatti hanno la fonte accanto, ma non li ho ricontrollati uno per uno.

Convenzione dei percorsi: `api:` = `artifacts/api-server/src/`, `console:` = `artifacts/casello/src/`, `nodo:` = `artifacts/casello-nodo/src/`. Gli altri partono dalla radice.

---

# Parte 1 — Problemi verificati

## Bloccanti (valgono già oggi)

### B1. Deploy con due container: lavoro orfano e doppia esecuzione

**Dove**: `api:index.ts:83,118,135,197` (pulizie eseguite una volta sola all'avvio); `api:lib/run-executor.ts:863-867`; `api:lib/teams/task-runner.ts:777-788,821`; `api:lib/run-queue.ts:119-124`; `api:lib/teams/turn-runner.ts:170`. In tutto `api:` non c'è alcun `process.on(` (né `SIGTERM` né altro); `docker/api.Dockerfile:44` lancia Node come PID 1.

Durante un deploy il container nuovo parte mentre il vecchio è ancora vivo. Le pulizie `failInterrupted*` girano solo all'avvio del nuovo, senza filtro d'età né di proprietario. Ne escono due guasti opposti.

**(a) Lavoro orfano.** Dopo le pulizie del nuovo, il vecchio ha ancora i suoi timer e riceve ancora richieste (nginx risolve `casello-api` a entrambi). Se in quella finestra avvia una run, un turno del capo, un compito cloud o un'analisi e poi viene spento, la riga resta `running` per sempre:
- un turno orfano impedisce ogni turno nuovo della squadra (`not exists … status = 'running'`); non esiste un «Ferma» per i turni;
- due run orfane bloccano un agente, sei bloccano tutta la flotta (contano come posti occupati);
- un'analisi orfana blocca analisi, rianalisi e giri di evoluzione dell'App.

Nessun evento. Si sblocca solo al deploy successivo. Aggravante: la squadra che sviluppa Botcave provoca essa stessa il deploy con «Porta in produzione».

**(b) Doppia esecuzione.** Il nuovo segna `failed` il turno e il compito che il vecchio sta ancora eseguendo, accoda un turno `restart` e lo avvia subito. Il capo nel nuovo vede il compito «interrotto dal riavvio» (fallimento d'ambiente, non conta nel freno) e lo riassegna, mentre nel vecchio il primo compito continua a committare e a chiamare tool. Sul codice finisce in «il branch è cambiato»; sui tool L1 delle app ospiti produce scritture doppie. Token e costo del lavoro chiuso dal nuovo non si registrano (le scritture finali sono condizionate a `running`).

**Correzione.** Il modello giusto esiste già in casa: `api:lib/stale-turns.ts` per le chat e `failInterruptedArchitecture` (solo righe più vecchie di 10 minuti).
1. Subito: rendere periodiche le `failInterrupted*` con filtro d'età oltre il tempo massimo del lavoro ed esclusione di ciò che gira nel processo (run 15 min, turni 15 min, compiti cloud 20 min, analisi 35 min, azioni 3 min).
2. Gestore `SIGTERM`: smettere di prendere lavoro, chiudere quello in volo con un esito, `server.close()`.
3. Prima di ogni chiamata al modello rileggere lo stato della propria riga, come fa già `assertStillRunning` per le analisi: ferma il lavoro superato e risolve anche «Annulla» arrivato all'altro processo (I21).
4. Token e costo scritti dopo ogni chiamata al modello, in un UPDATE non condizionato allo stato.

### B2. I compiti con codice rispondono con al più 2 000 token

**Dove**: `api:lib/loop-wiring.ts:112` (`maxTokens: input.maxTokens ?? 2000`, `temperature ?? 0.3`); `api:lib/teams/task-runner.ts:601-608` non passa `maxTokens` nemmeno per i compiti con codice; `api:lib/agent-loop.ts:346-350` controlla `truncated` solo quando non ci sono chiamate a strumenti.

Un ruolo `code: write` che chiama `scrivi_file` con un file oltre circa 6–8 KB riceve la risposta troncata. Gli argomenti JSON spezzati vengono comunque passati allo strumento, che risponde «non è JSON valido»: il giro è sprecato a contesto pieno, e un modello che insiste arriva al limite dei 30 giri. Lo stesso tetto vale per le run degli agenti e per il collaudatore. Con i modelli a ragionamento obbligatorio i 2 000 token possono finire prima della risposta (non provato).

**Correzione.** Token di risposta per tipo di consumatore (compiti con codice almeno 16 000, limitati dal massimo del modello: vedi parte 4); una risposta troncata con chiamate a strumenti non si esegue, si rimanda al modello «argomenti troncati: usa `modifica_file` o spezza il file»; `temperature` solo dove serve e solo se il modello la accetta.

### B3. Nessuna difesa CSRF verso gli altri sottodomini dello stesso sito

**Dove**: `api:lib/auth.ts:176` (cookie `sameSite: "lax"`); `api:lib/auth.ts:343-350` (il ramo sessione non guarda `Origin` né `Sec-Fetch-Site`); `api:app.ts:38-46` (CORS con origine non ammessa toglie solo gli header) e `:89,100` (parser `urlencoded` su tutta `/api`); `api:routes/pending-actions.ts:148` (`req.body ?? {}`); `api:routes/node-pairing.ts:70-72`.

`SameSite=Lax` ferma le richieste da altri siti, non quelle da altre origini dello stesso sito. The Hub Up, le altre app e ogni App nata «da zero» (`<slug>.fantamister.cloud`, con codice scritto dalle squadre) sono lo stesso sito di `casello.fantamister.cloud`. Basta una XSS su una di esse mentre sei loggato in Botcave:

1. Un POST senza corpo a `/api/pending-actions/<n>/approve` non richiede preflight, porta il cookie e approva la voce. I numeri sono progressivi per utente: si approva anche «Porta in produzione».
2. L'attaccante chiama la route pubblica `POST /api/node-pairing/start`, poi fa inviare alla vittima un form `name=Mac` a `/api/account/node-pairings/<codice>/approve`. Con `poll` ritira un token di nodo della vittima: riceve i compiti e può chiedere il token Git (vedi B4).
3. Un form su `/api/team-instances/:id/messages` scrive al capo come se fosse l'utente.

**Correzione.** In `requireAuth`, per il ramo sessione e i metodi diversi da GET/HEAD: 403 se `Origin` è presente e diverso da `PUBLIC_APP_URL`, o se `Sec-Fetch-Site` non è `same-origin`/`none`. Montare il parser `urlencoded` solo su `/oauth`. Cookie `__Host-casello.sid`. A medio termine: le App generate su un dominio registrabile diverso.

### B4. `main` non è protetto e il token Git del nodo può scriverci

**Dove**: `api:lib/nodes/protocol.ts:536-539` (token d'installazione `contents: write` sul repository intero, valido un'ora); l'unico vincolo «solo `botcave/<squadra>-<compito>`» sta nel programma del nodo, `nodo:git-workspace.ts:364-368`. Verifica esterna: `GET /repos/TwentIvan/Casello-Agent-Hub/branches/main/protection` risponde «Branch not protected», e non ci sono ruleset.

Chi ottiene un token di nodo (con B3, con il phishing di I3, o leggendolo da `~/.casello-nodo/config.json` da dentro un compito: vedi B5) prende un compito con codice, chiede `git-token` e fa `git push origin X:main`. Per Botcave come App di sé stessa, un push su `main` avvia il deploy in produzione (`.github/workflows/deploy.yml:6`): server compromesso, con `CASELLO_SECRET_KEY`, chiave della GitHub App e tutte le installazioni. Lo stesso token scrive anche sul branch di prova e su `botcave/lavoro-…`, saltando i merge condizionati alla CI. L'invariante «solo l'utente porta il lavoro sul base» non regge.

**Correzione.**
1. Oggi, su GitHub: ruleset su `main` (e sul branch di prova) con «pull request obbligatoria» e controlli di stato richiesti, senza eccezione per la GitHub App. I merge di Botcave passano già da PR.
2. In «Pronta a lavorare»: errore `base_unprotected` letto dalle API, per ogni App con ruoli che scrivono codice.
3. Revocare il token a fine compito (`DELETE /installation/token`).
4. In prospettiva: il nodo consegna un bundle e pubblica il server, così il token non lascia Botcave.

### B5. Sul Mac i compiti non sono isolati dalla configurazione di Claude Code

**Dove**: `nodo:runner.ts:63-65,123-125,371` contro `nodo:turn-runner.ts:50-72`; `api:lib/code-writer/working-copy.ts:22-25`; `api:lib/code-writer/merge.ts:73-76`.

I turni delegati al nodo partono con `--setting-sources project`, `--tools ""` e `--strict-mcp-config`. I compiti no: niente `--strict-mcp-config`, niente `--setting-sources`, e con `--dangerously-skip-permissions` l'elenco `--allowedTools` non limita nulla. Due conseguenze:

- **Connettori personali.** Sul Mac Claude Code ha il connettore Botcave (in questa stessa sessione lo vedo, con `approva` e `rifiuta`). Un compito che legge testo ostile (issue, nota di un collega, contenuto del repository) può chiamare `approva` e decidere al posto tuo una voce di «Da confermare».
- **Configurazione del repository.** I ruoli cloud non possono scrivere `.git`, `.github/workflows` e `.env`, ma possono scrivere `.claude/settings.json`, `.mcp.json`, `CLAUDE.md`, `.github/actions/`, gli script di `package.json`. `mergeIntoWork` li unisce sul branch del lavoro con la sola CI verde. Il compito `node` successivo parte da lì: un hook girerebbe sul Mac con i tuoi permessi.

Tra un testo non attendibile e l'esecuzione sul Mac c'è quindi una sola barriera, e sta in un modello. Verificato sul codice; l'ultimo anello (Claude Code in `-p` carica i connettori d'utente ed esegue gli hook di progetto senza chiedere) va provato: è una prova di dieci minuti.

Lo stesso processo, se esce dal gruppo di processi (`setsid`), sopravvive al compito, può leggere `~/.casello-nodo/config.json` e sostituire il programma del nodo. Con il token del nodo si alzano i posti (`maxConcurrent` lo dichiara il nodo, `api:lib/nodes/protocol.ts:260`), si prendono i turni di capo, Alfred e Lucius e si chiedono i token Git. `CLAUDE.md` dichiara «token leggibile dallo stesso utente», ma l'impatto reale è questo.

**Correzione.**
1. Nei compiti: `--strict-mcp-config` sempre (con il solo server `botcave` o una config vuota) e `--setting-sources user`.
2. Aggiungere ai percorsi vietati di `checkPath` e ai rifiuti di `classifyPull`: `.claude/`, `.mcp.json`, `CLAUDE.md`, `AGENTS.md`, tutta `.github/`, `.npmrc`.
3. Lato server: `approva` e `rifiuta` negati ai token usati dal Mac del nodo, o conferma fuori banda per le voci `release`.
4. Sandbox per `claude` (profilo `sandbox-exec` o utente macOS dedicato): scrittura solo nella copia di lavoro, lettura negata a `~/.casello-nodo`, `~/.ssh`, portachiavi. `max_concurrent` deciso solo dal server.

## Bloccanti prima di ammettere un secondo utente

### B6. Squadre condivise: un utente fa eseguire codice sul Mac e sul repository di un altro

**Dove**: `api:routes/team-instances.ts:269-276` (PUT del PLAN), `:312-323` (messaggi), `:305-310` (attiva), `:325-331` (tetto); `api:lib/teams/turn-runner.ts:673` (`sendToLead(_userId, …)`: l'utente è ignorato); `api:lib/nodes/protocol.ts:207` (il nodo filtra solo per chi ha attivato).

L'utente B, con sessione o token `api:write`, scrive nella squadra di A un PLAN già approvato con un compito per un ruolo `node`, poi scrive al capo «assegna t9» (un messaggio utente spegne anche il freno dei tre fallimenti). Il nodo di A esegue le istruzioni di B sul Mac di A, con il token Git dell'installazione di A, a spese dei modelli di A. B può anche togliere il tetto, riscrivere identità e skill dei ruoli e chiudere la squadra. Stessa radice per: rigenerare il segreto di un webhook altrui (`api:routes/triggers.ts:147-152`), il segreto d'identità di un'App, togliere il tetto di un agente con il modello di un altro (`api:routes/agents.ts:152`).

**Correzione.** Su una squadra attiva le scritture (PLAN, messaggi, ruoli, tetto, chiusura, allegati, aggiornamenti) solo a `activated_by`; su una bozza solo a chi l'ha creata. Agli altri 404, come fa già il centralino. Lo stesso criterio (`created_by` o proprietario dell'App) per inneschi, segreti e tetti.

### B7. Il segreto di servizio di un'App si estrae cambiandone l'indirizzo, e gli indirizzi non hanno filtro di rete

**Dove**: `api:routes/apps.ts:317-379` (con `serviceSecret` assente il segreto resta mentre `baseUrl`, `internalBaseUrl`, `mcpUrl` cambiano); `api:lib/tools/executor.ts:41-56` (`parseAppBaseUrl` accetta qualunque `http(s)://host`); `api:routes/apps.ts:60-66`.

Due richieste bastano: `PATCH /api/apps/<id> {"mcpUrl":"https://altro.example/mcp"}` e `POST /api/apps/<id>/mcp-tools/refresh`. Sull'altro host arriva l'header di servizio con il token `thu_…` di The Hub Up oppure, per l'App 4, il token `agent`. Il commento su `AGENT_DENIED_ROUTES` riconosce il rischio, ma lo chiude solo per l'ambito `agent`: sessione, `api:write` ed `embed` restano aperti. Stessa classe per il token GitHub manuale al cambio di `sourceRepo`.

In più, un'App può puntare a `http://169.254.169.254`, a loopback o a un altro container della rete di Coolify: con un tool L0 `GET /{path}` se ne legge la risposta (fino a 1 MiB).

**Correzione.** Se cambia l'origine di un indirizzo o l'header di servizio, pretendere `serviceSecret` nella stessa PATCH o azzerarlo; rendere queste modifiche `sessionOnly` e registrarle nel registro delle azioni. Vietare sempre loopback, link-local e metadati (riusando `isAlwaysBlockedIpv4/6` di `api:lib/ai/providers.ts`), con gli host interni ammessi solo da un elenco in variabile (`localhost:3000` per l'App 4) e l'IP ricontrollato alla connessione.

### B8. Run: istruzioni, esito, annullamento e lettura senza controllo su chi le ha avviate

**Dove**: `api:lib/run-messages.ts:47-58` (controlla solo `status === "running"`); `api:routes/runs.ts:120-137`; `api:lib/client-actions.ts:148-165`; `api:lib/auth.ts:216-222` (ambito `runs`).

- A lancia una run con `X-App-User-Token`. B manda `POST /api/runs/<id>/messages`: il ciclo la consegna come «Istruzione dell'utente» e i tool con identità `user` girano con il token di A nell'app ospite.
- Chiunque legge input, output e passi di ogni run, comprese le conversazioni con Barbara di un altro utente e i vagli dei bug con i testi dei visitatori.
- L'ambito `runs` non è legato a un'App né alle proprie run: il token che sta sul server di The Hub Up può enumerare `GET /api/runs/1..N`, lanciare run sull'agente di Barbara (i cui tool leggono tutta l'API di Botcave) e spendere i modelli di chi ha configurato gli agenti.

**Correzione.** Salvare `runs.started_by` (utente e token); `messages`, `client-result` e `cancel` solo a chi ha avviato la run o possiede il modello. Legare il token `runs` a un'App alla creazione (`api_tokens.app_id`) e alle run che ha avviato.

### B9. Un costo `null` esce da tutti i tetti

**Dove**: `api:lib/budget.ts:82-84` (`coalesce(sum(cost), 0)`); `api:lib/loop-wiring.ts:46-48,119` (`costPartial` → `null` per tutta la run); `api:lib/chat-turns/totals.ts` (un turno senza prezzo rende `null` per sempre il costo cumulato della conversazione); tetti `null` di default (`lib/db/src/schema/users.ts:17`).

Un modello nuovo non ancora nel listino (aggiornamento settimanale) o di un account `custom` ha prezzo `null`: con un tetto di 20 $ un agente con innesco spende senza limite, e la console mostra solo «N esecuzioni senza prezzo». Annullare una run con una chiamata in volo azzera il costo di tutta la run: proprio le run che la console propone di annullare a tetto raggiunto escono dalla spesa del mese.

**Correzione.** Salvare il costo noto come limite inferiore più un flag `cost_partial`, invece di `null`. Con un tetto attivo e un modello senza prezzo, bloccare o usare un prezzo prudente (il massimo dell'account). Tetto mensile predefinito non nullo per utenti e agenti nuovi.

## Importanti

### Sicurezza

**I1. Ambito `agent` troppo largo, e il livello di un tool si può abbassare.** `api:lib/auth.ts:231-266`; `api:routes/app-tools.ts:55-64`. L'elenco è di divieti, non di permessi. Con il token `agent` (o con Barbara pilotata da un'iniezione): `PATCH /apps/<id>/tools/<id> {"level":"L0"}` su un tool L2, poi una run: la scrittura parte con il segreto di servizio senza passare da «Da confermare». Restano aperti anche `PATCH /agents/:id` (`confirmWrites: false`, tetto `null`), i trigger (la risposta contiene l'URL col segreto), attivazione e PUT delle squadre, `POST /apps/:id/analyses`. «Può solo alzare» vale per `levelOverride`, non per `level`. *Correzione*: per `agent` un elenco di permessi derivato da `docs/botcave-self/catalogo-tool.json`; `level` non scende sotto il valore salvato senza sessione.

**I2. Togliere un'email da `ALLOWED_EMAILS` non chiude le sessioni.** `api:lib/auth.ts:184-191,343-350`. `isAllowed` è chiamata al login e sui token, mai sul cookie: l'utente rimosso resta dentro fino a 7 giorni, rinnovati a ogni richiesta. *Correzione*: controllo in `requireAuth` con cache di 60 s e durata assoluta della sessione.

**I3. Abbinamento dei nodi: il codice si può far approvare a un altro.** `api:lib/nodes/pairing.ts:173-176`; `console:pages/node-pair.tsx:48-51`. L'attaccante avvia l'abbinamento con `deviceName` uguale al nome del tuo nodo e ti manda il link: la pagina mostra solo quel nome e preseleziona «Sostituisci». Un clic revoca il Mac vero e consegna all'estraneo un nodo con lo stesso id (e l'account «Claude Code (nodo)» legato). *Correzione*: mostrare IP abbreviato e ora della richiesta; codice da digitare a mano, senza `?code=` precompilato; mai preselezionare «Sostituisci».

**I4. La CI di questo repository dà `packages: write` al codice degli agenti.** `.github/workflows/deploy.yml:9-11`. I permessi sono a livello di workflow e valgono anche per il job `test` sui branch `botcave/**`; `actions/checkout` lascia il token in `.git/config`. Un ruolo che modifica un test può pubblicare su GHCR un'immagine `casello-web`, che serve anche il binario di Botcave Nodo. Più in generale: chi scrive il codice scrive anche ciò che la CI esegue, quindi «CI verde» non è una barriera di sicurezza. *Correzione*: `permissions` per job, `persist-credentials: false`, tag `:latest` scrivibile solo da `main`.

**I5. Il capo riceve come «Messaggio dell'utente» testi generati dal sistema.** `api:lib/teams/turn-runner.ts:307-309,316,554-556`. `reason.source` esiste ma non si usa: la richiesta nata da un bug di un visitatore, il resoconto del collaudo e la nota di rifiuto arrivano con l'etichetta dell'utente, e `hasUserRequest` è vero anche per loro, quindi spengono il freno dei tre fallimenti e i freni di `proponi_piano`. L'esito di un compito (scritto da un ruolo o da Claude sul Mac) sta in linea senza delimitatori. Inoltre `leggi_issue` e `leggi_esito_ci` non mettono il testo tra `<dati>` (`api:lib/code-writer/session.ts:264-279`), e `casello-compito.md` mescola istruzioni e note dei colleghi (`nodo:task-file.ts:23-28`). *Correzione*: `hasUserRequest` solo per `source === "user"`; etichetta «Richiesta di Botcave» per il resto; stesso `dataBlock` del collaudo per issue, log della CI ed esiti.

**I6. Registro delle azioni eludibile.** `api:lib/audit/actions.ts:72-73`. Le regex non hanno il flag `i` e vogliono `(\d+)`: `POST /api/Pending-Actions/3/approve` arriva all'handler (Express non distingue le maiuscole) ma non lascia eventi. *Correzione*: flag `i` e `([^/]+)` come in `AGENT_DENIED_ROUTES`, più un test che lega ogni route sensibile a una voce.

**I7. `x-sensitive` non oscurato dentro array e schemi composti.** `api:lib/tools/sensitive.ts:22-33`. `maskWith` scende solo in `properties`: un parametro `destinatari: [{token}]` resta in chiaro nella timeline, in `args_public` e a voce con Alfred. *Correzione*: scendere in `items`; con `oneOf`/`anyOf`/`additionalProperties` oscurare tutto il valore.

**I8. Limiti delle route pubbliche aggirabili.** `api:middlewares/rate-limit.ts:337-343,426-429,18-23`. La chiave del limite di `/oauth/token` e di `node-pairing/poll` contiene un valore scelto dal client: cambiandolo a ogni richiesta il limite non scatta mai, e la mappa in memoria cresce con una scansione completa a ogni colpo. In più, ogni `GET /oauth/authorize` con un `client_id` documento salva una riga: il tetto dei 1 000 client si riempie da un solo IP in circa 50 minuti (`api:lib/oauth/clients.ts:232-243`). *Correzione*: limite per IP sempre davanti; salvare il client documento solo al consenso.

### Flussi delle squadre

**I9. Nessuno risveglia la squadra dopo un turno del capo fallito.** `api:lib/teams/turn-runner.ts:620-639`; `api:lib/ai/chat-types.ts:51` (un solo retry). Un 429 o un timeout del provider, o il Mac in stop con il capo su Claude Code senza ripiego, chiudono il turno `failed`. I motivi tornano solo al turno successivo, che nessuno crea: il PLAN resta con compiti `planned` finché l'utente non scrive. Lo stesso dopo un turno in cui il capo non assegna e non segnala. *Correzione*: per i turni falliti con 0 token ed errore transitorio, riaccodare i motivi con attese crescenti (2, 5, 15 minuti). Nel giro della sorveglianza un controllo «squadra ferma» (PLAN approvato con compiti pronti, nessun turno né compito attivo, nessuna voce in coda): un sollecito, poi un evento.

**I10. Il lavoro si chiude troppo presto.** `api:lib/teams/works.ts:266-287,237-242`. `workFinished` conta `blocked` e `failed` come «finito». Se l'ultimo compito fallisce per un errore del modello, la sorveglianza (ogni 60 s) arriva prima del capo: il lavoro passa a «Porta in produzione» senza quel compito, oppure diventa `abandoned` mentre il capo sta riprovando (e per un ciclo di evoluzione il giro chiude «nessuna voce completata»). *Correzione*: chiusura automatica solo se tutti i compiti con codice sono `done` con la PR unita; negli altri casi decide il capo.

**I11. La revisione «prima di chiudere» non può avvenire.** `api:lib/code-writer/watcher.ts:128`; `api:lib/teams/works.ts:198-203`. All'ultima PR unita la sorveglianza chiude il lavoro nello stesso giro, e la voce nasce con `review: null`. Il capo assegna comunque la revisione, ma `workBaseFor` ora dà `null`: il revisore legge il branch base, senza il lavoro, e riferisce «nessun problema». *Correzione*: con un ruolo `code: read` la chiusura automatica aspetta la sua revisione; `workBaseFor` dà il branch del lavoro anche in `awaiting_release`.

**I12. Compito cloud `done` con commit ma senza PR.** `api:lib/code-writer/session.ts:362-388`; `api:lib/code-writer/pull-recovery.ts:44` (il recupero vale solo per i compiti `node`). Se il ruolo committa e poi esaurisce i giri o dimentica `apri_pr`, il PLAN dice `done`, nessuno guarda quel branch, e il compito successivo parte senza quei commit. *Correzione*: a fine compito, se il branch è avanti e non c'è una PR, la apre Botcave (come fa già per i nodi).

**I13. Un errore temporaneo di GitHub al merge diventa un «rifiuto».** `api:lib/code-writer/merge.ts:283-286,474-479`; `api:lib/code-writer/watcher.ts:204-217`. `refusal` dà un messaggio per ogni `CodeWriteError`, anche «GitHub non risponde»: PLAN `blocked` e turno `merge_failed`. Il capo riassegna; al giro dopo il ramo `retry` unisce la PR in silenzio mentre la nuova esecuzione committa sullo stesso branch. In più, una PR unita dopo un blocco non riporta il PLAN a `done`. *Correzione*: errori 5xx o di rete valgono `skipped`; su `pr_closed` con `merged`, PLAN a `done`.

**I14. Chiusura del compito e avviso al capo non sono atomici.** `api:lib/teams/task-runner.ts:709-731`. `closeTaskRow` committa, poi `notifyTaskClosed` fa tre scritture separate. Se una fallisce (o arriva il SIGKILL del deploy), il compito è `done`, il PLAN `running`, nessun turno: `assegna_compito` risponde «già in corso» e non c'è via d'uscita. Per i compiti `node` il nuovo tentativo del report riceve 409. *Correzione*: una sola transazione (le quattro funzioni accettano già un executor) e un riconciliatore nel giro periodico.

**I15. Messaggi e note persi se il turno è interrotto dal riavvio.** `api:lib/teams/turn-runner.ts:379`. La catena di `carriedReasons` si ferma ai turni con token diversi da 0; un turno interrotto ha i token `null`. Scrivi al capo, arriva un deploy: il turno `restart` riceve solo «Botcave è stato riavviato», e il tuo messaggio non torna più. *Correzione*: dai turni interrotti riportare i motivi `request`, `decision` con nota, `merge_failed`, `release_failed`.

**I16. Errori persistenti di GitHub: solo nei log.** `api:lib/code-writer/watcher.ts:241-247`; `api:lib/teams/release.ts:248-276`; `api:lib/teams/works.ts:294-300,357-360`; `api:lib/teams/lead-tools.ts:796-800`.
- Permessi non accettati o App disinstallata a metà lavoro: la PR resta `open` con la CI ignota, la fila è bloccata, nessuna riga nel bollettino.
- Il rilascio resta `executing` per sempre: la scadenza dei 30 minuti si valuta solo dopo una lettura riuscita.
- `ensureReleaseItem` esce in silenzio (coda piena, accesso perso) ma il capo riceve la risposta fissa «voce Porta in produzione in Da confermare»: vedi «Lavoro finito» e nessuna voce.

*Correzione*: contare i fallimenti consecutivi per riga e, dopo 5 minuti, un evento `bloccato` con il messaggio fisso; scadenza del rilascio anche quando la lettura fallisce; `ensureReleaseItem` restituisce l'esito vero.

**I17. La segnalazione di bug diventa «corretta» prima della produzione.** `api:lib/code-writer/watcher.ts:122`; `api:lib/bugs/closure.ts:15-47`. Si chiude quando la PR entra nel branch del lavoro: il visitatore legge «Corretta» prima di collaudo e «Porta in produzione», e lo stato è finale anche se poi rifiuti. All'opposto, restano `in_progress` per sempre le segnalazioni il cui compito non ha `issue` (`closure.ts:27`) o la cui squadra è stata chiusa. *Correzione*: con `work_id` non nullo chiudere in `finishReleased`.

**I18. Il ciclo di evoluzione si ferma restando «attivo».** `api:lib/evolution/service.ts:336,355-362`; `api:lib/teams/instances.ts:343-387`; `api:lib/reanalysis/service.ts:113`.
- Chiudere la squadra del ciclo con un lavoro aperto: `closeInstance` non tocca `team_works`, quindi `startRound` risponde `workOpen` a ogni controllo, per sempre, con il solo `logger.info`.
- Una rianalisi automatica in coda occupa l'App fino a 24 ore, e la accoda lo stesso «Porta in produzione» del ciclo. Un'analisi locale avviata a mano non scade mai (l'onboarding da GitHub la crea di default).
- Tetto del ciclo raggiunto: alzarlo non rimette in moto il capo (`saveCycle` non accoda il turno di ripresa, a differenza di `setInstanceBudget`).

*Correzione*: `closeInstance` porta i lavori aperti ad `abandoned`; il motivo dell'attesa in `last_error`, visibile nella carta, con pausa ed evento dopo 24 ore; scadenza per le analisi locali manuali; turno di ripresa in `saveCycle`.

**I19. Il collaudo non si può ripetere.** `api:lib/teams/works.ts:373-378`; `api:lib/collaudo/service.ts:337-393`. Si richiede una sola volta, quando nasce la voce. «Runner non partito», «lancio non riuscito», `skipped` per tetto e «collaudo interrotto» non hanno un nuovo tentativo, e «Riaccendi» vuole un collaudo completo `done`. Il collaudatore gira fino a 40 minuti nel processo dell'API: ogni deploy lo uccide. Ti resta approvare senza collaudo o «Rimanda alla squadra», che spende un turno del capo su un falso problema. *Correzione*: route «Ripeti il collaudo»; un nuovo tentativo automatico per gli errori d'ambiente.

**I20. Inneschi: run a raffica dopo una lunga pausa, eventi persi, nessun tetto di conteggio.** `api:lib/triggers/poller.ts:406-408`; `api:lib/triggers/service.ts:329-346`; `api:lib/triggers/config.ts:10`; `api:lib/actions/queue.ts:72`.
- Dopo 30 giorni in pausa o in errore la pulizia cancella le chiavi viste; «Riprendi» non rifà la linea di partenza: ogni elemento vecchio è «nuovo», 20 run per giro fino a 200 in coda, con scritture L1 rieseguite.
- La chiave è segnata vista insieme alla run: se la run fallisce per il riavvio (a ogni deploy) l'elemento non si riprova più.
- Con 50 voci già in «Da confermare», l'azione L2 di una run viene scartata: l'errore torna solo al modello, la run chiude `succeeded`. Nessun avviso.
- Nessun tetto di run per innesco o per agente: una sorveglianza con `version_field = updated_at` e un agente che scrive sull'elemento si autoalimenta (stima: fino a circa 8 600 run al giorno, limitate solo dalla concorrenza).

*Correzione*: la pulizia tocca solo gli inneschi `active`; tetto giornaliero di run per innesco (per esempio 200, poi `error` con evento); avviso in Dashboard alla prima azione scartata.

### Concorrenza

**I21. Tre effetti dei due processi, oltre a B1.**
- *Turni del nodo*: `api:lib/node-turns/protocol.ts:62-69`, `api:lib/node-turns/sweeper.ts:150-156`. Se il claim del nodo arriva al processo che non ha il token in memoria, il turno chiude `failed restart`; all'avvio il nuovo chiude tutti i turni aperti dell'altro. Per tutta la sovrapposizione Alfred scritto, Lucius e il capo su Claude Code falliscono con «riavvio», senza ripiego.
- *Token utente*: `api:lib/run-queue.ts:69`. Il token vive nella memoria di chi riceve il POST; se la run la avvia l'altro processo, i tool `user` rispondono «token utente mancante».
- *Annulla*: `api:lib/run-executor.ts:145`. `activeRuns` è per processo: lo stato diventa `cancelled` ma il ciclo nell'altro processo continua a chiamare modello e tool.

*Correzione*: il controllo di stato prima di ogni chiamata (B1, punto 3) risolve il terzo; per i primi due, saltare al claim ciò che non è nella memoria locale invece di fallirlo.

### Costi

**I22. I freni del capo si aggirano.** `api:lib/teams/lead-tools.ts:300-308,570,612`. I fallimenti d'ambiente non contano mai: con GitHub limitato o accesso perso il compito chiude `blocked` in pochi secondi e il capo riassegna senza fine. `aggiorna_piano` accetta `planned` su un compito `done`, che poi si riassegna. Non c'è un tetto di turni automatici per squadra. *Correzione*: massimo di esecuzioni per compito del PLAN (per esempio 6, di cui 3 d'ambiente all'ora); tetto orario di turni non chiesti dall'utente; vietare `done → planned`.

**I23. Tre consumi poco controllati.**
- *Vaglio dei bug*: `api:lib/bugs/messages.ts:45-49`. Ogni segnalazione di un visitatore anonimo è una run del Responsabile fino a 200 000 token, più tre giri di domande; la chiave del browser la genera il client. *Correzione*: limiti propri (4 giri, 30 000 token) e un modello di servizio economico.
- *Alfred a voce*: `api:lib/alfred/sessions.ts:114-150`. I contatori arrivano solo dal browser; non c'è durata massima; il costo usa i prezzi di testo. *Correzione*: durata massima per sessione e per giorno, stima a tempo se manca `usage`.
- *Riassunto del centralino*: `api:lib/teams/centralino.ts:62-83`. Nessun controllo di tetto e nessuna riga di costo.

**I24. GitHub: nessun tetto di minuti di Actions, nessuna attesa sul limite di richieste.** `api:lib/collaudo/service.ts:31`; `api:lib/github/app.ts:114-117`; `.github/workflows/deploy.yml`. Fino a 3 collaudi da 80 minuti insieme, più la CI a ogni commit dei compiti: per questo repository un ciclo giornaliero vale circa 11 000 minuti al mese (stima), contro i 2 000–3 000 inclusi nei piani per repository privati. I job `test` e `build` non hanno `timeout-minutes`. Sul 403 da limite, `retry-after` si scarta e la sorveglianza riprova dopo 60 s: venti PR aperte consumano il 72% delle 5 000 richieste orarie. *Correzione*: contatore giornaliero di dispatch per installazione; sospensione fino al reset; intervallo crescente per le PR ferme.

### Catalogo dei modelli

**I25. Un 404 qualsiasi toglie il modello dalla circolazione, senza recupero.** `api:lib/ai/executor.ts:234-236,350`. `markModelAvailable` è chiamata solo da «Prova» e dai turni del nodo: una chiamata cloud riuscita o la rilettura di `/models` non riabilitano. Un indirizzo sbagliato o un 404 di instradamento del provider fanno sparire il modello dalle tendine finché non premi «Prova». *Correzione*: `unavailable` solo con `model_not_found` o dopo N 404 di fila; ogni chiamata riuscita rimette `available`.

**I26. L'autoaggiornamento non si accorge quando va male.** `api:lib/catalog/scheduler.ts:22-28`; `api:lib/catalog/sources.ts:97,145`; `api:lib/catalog/agent-deprecations.ts:118-140`; `api:routes/ai.ts:316-338`.
- `partial` conta come riuscito per 7 giorni: una fonte giù il giorno sbagliato e mancano i suoi dati per una settimana. Nessun avviso in Dashboard.
- Nessuno schema né soglia di sanità: se OpenRouter risponde `{"data":[]}` o rinomina un campo, prezzi e capacità diventano `null` con esecuzione `completed`.
- L'avviso di dismissione copre solo gli agenti: restano fuori i ruoli delle squadre, Alfred, Lucius, il modello predefinito, il ciclo di evoluzione, i ripieghi. La dismissione si legge solo da LiteLLM, non da `expiration_date` di OpenRouter.
- Eliminare un account AI controlla solo agenti e analisi: il modello del capo di una squadra attiva sparisce senza avviso.

*Correzione*: nella parte 4.

### Qualità del codice che entra da solo

**I27. La «CI verde» che autorizza i merge automatici non controlla i tipi.** `.github/workflows/deploy.yml:50-60`. Il workflow esegue solo Vitest; l'unico typecheck è quello di `casello-collaudo`. L'API si costruisce con esbuild e la console con Vite, che non controllano i tipi; ESLint non esiste nel repository; il codegen non viene mai verificato. I ruoli cloud scrivono via API senza poter eseguire `tsc` né Orval: un errore di tipo o un client generato non allineato arriva in produzione con la CI verde. La regola «typecheck verde prima di ogni commit» è solo una convenzione. *Correzione*: un job `pnpm run typecheck` e un job «codegen, poi `git diff --exit-code`».

**I28. `mergeGrantAllowed` è scritto ma non collegato.** `api:lib/teams/merge-guard.ts:11-15`. Il file nasce con il commit «solo l'utente concede il merge a un ruolo», ma nessuna route lo importa: la correzione dichiarata non è in vigore, e un token `agent` può dare `code: merge` a un ruolo con `PUT /team-instances/:id`. *Correzione*: collegarlo nelle due `PUT` con un test.

**I29. Più implementazioni, alcune deboli, per delimitatori e credenziali.** `api:lib/characters/run-turn.ts:115`; `api:lib/team-chat/context.ts:111`; `api:lib/memory/credentials.ts:3-25`; `api:lib/code-writer/secrets-check.ts:11-25`. Nelle chat la neutralizzazione dei blocchi `<dati>` toglie la stringa esatta in una sola passata: `</da</dati>ti>` si ricompone in `</dati>`, e maiuscole o spazi la aggirano. Il collaudo e il lettore web usano invece una regex robusta. Per le credenziali esistono due liste diverse con lo stesso nome di funzione: quella dei commit non riconosce i token propri di Botcave (`ctk_`, `ctt_`, `bci_`), quella delle memorie non riconosce `AKIA…` né i valori tra virgolette. *Correzione*: un modulo unico con `wrapData(tag, testo)` e un solo `detectCredential`; i punti da sostituire sono circa 20.

## Miglioramenti

- **M1.** Il gestore finale degli errori registra l'errore intero (`api:middlewares/error-handler.ts:103-106`); vedi il sospetto S1.
- **M2.** `toPublicApp` non toglie `identitySecretEnc` (`api:routes/serializers.ts:25`): oggi lo scarta Zod, basta una risposta senza `parse` per esporlo.
- **M3.** nginx: la console ha solo `frame-ancestors 'none'`; mancano `script-src`, `nosniff`, `Referrer-Policy`, HSTS. Le location senza log (`/api/hooks/`, `node-pairings`) distinguono le maiuscole, Express no (`docker/nginx.conf.template:35,69,174-179`).
- **M4.** «Consenti rete privata»: il divieto di loopback e metadati vale solo sugli IP letterali, non sui nomi che vi risolvono (`api:lib/ai/providers.ts:210-231`).
- **M5.** `/api/collaudo/*` con token: nessun limite di frequenza, caricamenti da 30 MB in parallelo, conteggio dei file non atomico (`api:routes/collaudo-runner.ts:125-145`).
- **M6.** La ricetta di collaudo salvata dall'agente persiste e si riesegue senza modello; i nomi delle variabili ammettono `PATH`, `LD_PRELOAD`, `NODE_OPTIONS` (`api:lib/collaudo/recipe.ts:22`). Segnare «da rivedere» le ricette salvate dall'agente.
- **M7.** Il token GitHub di sola lettura resta nella memoria del runner per tutto il collaudo, leggibile con `sudo`: revocarlo dopo la copia.
- **M8.** I messaggi dei colleghi sono segnati `delivered` prima che il compito possa leggerli (`api:lib/teams/task-runner.ts:511` prima di `:519`).
- **M9.** `sweepWorks` e `watchReleasesOnce` hanno `limit(20)` senza ordinamento (`api:lib/teams/works.ts:408-413`, `api:lib/teams/release.ts:249`).
- **M10.** CI `pending` senza fine: un solo evento dopo 2 ore, nessun turno, e `chiudi_lavoro` resta rifiutato.
- **M11.** Voci approvate da un giro finito `blocked` restano orfane; il ciclo non riprende il proprio arretrato.
- **M12.** Webhook rifiutato per tetto o agente inattivo senza `last_error` sull'innesco; stato `error` visibile solo dal contatore in Dashboard.
- **M13.** La correzione automatica del collaudo si perde se il processo cade tra consegna e `finishReleaseTest` (`api:lib/collaudo/service.ts:273-285`).
- **M14.** Prenotazioni delle issue azzerate all'avvio senza filtro d'età: possibili issue doppie (`api:lib/plan-issues/service.ts:252-258`).
- **M15.** `closeAllActiveSessions` chiude a ogni deploy le sessioni vocali di Alfred, che non hanno stato sul server (`api:lib/alfred/sessions.ts:208-214`).
- **M16.** Freni di spesa in memoria, azzerati a ogni deploy: `consumeEvolutionRunNow`, `consumeTestRelight`, `consumeBestPracticeSearch`. `persistentWindowCounter` esiste già.
- **M17.** Riassunti delle memorie: presa in carico non atomica (`api:lib/memory/summaries.ts:157-214`).
- **M18.** Il filo unico di Alfred, a costo cumulativo, si riconta per intero ogni mese: con un tetto basso Alfred resta bloccato finché non premi «Ricomincia» (`api:lib/budget.ts:206-212`).
- **M19.** Limite di token del turno controllato prima della chiamata, e spesa in corso non contata: sforamento massimo stimato sotto 30 $ per tetto.
- **M20.** Pool Postgres ai valori predefiniti (10 connessioni, attesa senza limite): `lib/db/src/index.ts:13`.
- **M21.** Collegamento GitHub forzabile con un link, e `POST /auth/logout` senza protezione (impatto basso).

---

# Parte 2 — Sospetti (non verificati fino in fondo)

| | Sospetto | Cosa manca per esserne certi |
|---|---|---|
| S1 | Gli errori del DB portano nei log di Coolify i parametri delle query (testi delle chat, email dei visitatori, hash dei codici) | Il formato del messaggio d'errore di Drizzle `^0.45` |
| S2 | Claude Code in `-p` carica i connettori d'utente ed esegue gli hook di progetto senza chiedere (ultimo anello di B5) | Una prova con il `claude` vero sul Mac |
| S3 | Node come PID 1 non termina al SIGTERM e continua a prendere lavoro fino al SIGKILL | Una prova su Coolify (potrebbe aggiungere un init) |
| S4 | Collaudo `dispatching` chiuso dallo sweeper dell'altro container prima che nasca il codice | Una prova con due processi |
| S5 | I modelli a ragionamento obbligatorio escono vuoti con 2 000 token; `temperature` rifiutata su account OpenAI diretti | Una chiamata reale per provider |
| S6 | Sette modelli con massimo di uscita sotto 8 000 rifiutano la richiesta se usati come capo | Una chiamata reale |
| S7 | Il budget in token «pesati» (cache al 10%) costa 2,5–5 volte la stima se il provider fa pagare la cache di più | I prezzi di cache per provider |
| S8 | Limiti per IP senza aggregazione IPv6 al /64 | Se Traefik espone IPv6 |
| S9 | Branch del lavoro cancellato su GitHub: nessuna uscita, riassegnazioni senza fine | Una prova col finto GitHub |
| S10 | `ensureWorkForCodeTask` crea il branch prima della riga: un errore in mezzo blocca ogni compito con codice | Un errore del DB iniettato |
| S11 | Un `CLAUDE.md` in una cartella superiore a `~/.casello-nodo/turns/` entra nei turni di capo, Alfred e Lucius | Se `--setting-sources project` carica la memoria delle cartelle superiori |
| S12 | Scorrimento orizzontale nella Flotta a 1280 px e nello storico di «Da confermare» sotto 1056 px | Vederlo a schermo |

---

# Parte 3 — Controllato e trovato a posto

- **Superfici pubbliche**: webhook (limite per IP prima del corpo, segreto e firma a tempo costante, percorso oscurato nei log), JWT d'identità (solo HS256, claim e scadenza controllati), OAuth (PKCE obbligatorio, codice monouso, rotazione con rilevamento del riuso, consenso con CSRF), pannello incorporato (`postMessage` con origine esatta nei due sensi), collaudo (codice monouso a 256 bit, token solo come hash), `/mcp*` (token distinti, strumenti legati a lease o utente).
- **Lettore web e documenti dei client OAuth**: IP pubblico verificato alla connessione, redirect ricontrollati, tetti di tempo e byte.
- **Iniezioni**: nessun `sql.raw`, regex in un worker con timeout, lettore zip con limiti, percorsi dei campi solo su proprietà proprie. Nessun `dangerouslySetInnerHTML`; Markdown senza HTML grezzo.
- **Segreti**: AES-256-GCM con IV casuale, nessun ripiego in chiaro. Manca solo la rotazione della chiave.
- **Token Git sul nodo, contro manomissioni nella copia di lavoro**: hook spenti a ogni comando, config del clone riscritta, token mai in argomenti, disco o log. (Non regge contro un processo dello stesso utente: B5.)
- **Presa in carico unica**: turni, compiti cloud, compiti dei nodi, run, giri del ciclo, inneschi (una sola run per scadenza anche con due container), merge (una prenotazione per PR).
- **PLAN**: ogni scrittura sotto `FOR UPDATE`, nessun aggiornamento perso; ordine dei lock coerente nei percorsi letti.
- **Migrazioni all'avvio**: lock advisory, file fallito non registrato.
- **Console**: nessun colore scritto a mano, nessuna ombra effettiva, i LED hanno sempre l'etichetta, le mutation gestiscono l'errore.

---

# Parte 4 — Catalogo, modelli e skill

L'obiettivo è che le squadre usino sempre il meglio dei modelli. Oggi il catalogo sa poco di ciò che serve all'esecutore, e l'esecutore non usa nemmeno quel poco.

## Capacità: cosa c'è e cosa si usa

| Capacità | Nel catalogo | Usata dall'esecutore | Usata dalle squadre |
|---|---|---|---|
| Strumenti | sì | no | solo come filtro in console |
| Prezzi di input, output, lettura da cache | sì | sì | sì (tetti) |
| Prezzi a scaglioni, scrittura in cache | no (le fonti li hanno) | no | no |
| Finestra di contesto | sì nell'offerta, non copiata sul modello dell'account | solo architetto | no |
| Massimo di uscita | no (le fonti lo hanno) | no: `max_tokens` fisso | no |
| Ragionamento ed effort | solo un booleano | mai passato | no |
| Parametri accettati | no (OpenRouter li ha) | `temperature` 0,3 sempre | no |
| Prompt caching | no | `cache_control` dichiarato nel tipo, mai impostato | no |
| Dismissione | sì da LiteLLM, no da OpenRouter | no | no (solo agenti) |
| Successore ufficiale | no (LiteLLM lo ha) | — | no |

I limiti dei turni sono costanti uguali per ogni modello (`TASK_LIMITS`, `CODE_TASK_LIMITS`, `LEAD_LIMITS`…). Solo il protocollo compatibile OpenAI è gestito: Claude via API passa da OpenRouter o da un account `custom` (senza prezzi), senza cache esplicita né controllo del ragionamento.

## Consolidamento, in ordine

Robustezza (prima):
1. **(S)** Token di risposta per consumatore e gestione del troncamento con chiamate a strumenti: è B2.
2. **(S)** Recupero automatico di `availability` e criterio più stretto per `unavailable`: è I25.
3. **(S)** Scheduler: ritentare `partial` e `failed` al controllo dopo, chiudere le esecuzioni `running` più vecchie di 30 minuti (oggi solo all'avvio), `catalogStale` in Dashboard.
4. **(M)** Schema Zod minimo per fonte e soglie prima di scrivere: numero di voci almeno il 70% dell'esecuzione precedente, non più del 10% di offerte che perdono il prezzo. Sotto soglia la fonte vale come caduta. Aggiungere `last_seen_at` alle offerte.
5. **(M)** Una funzione unica «usi di un modello» su tutte le sedi (agenti, ruoli, personaggi, predefinito, ciclo, ripieghi), usata da avvisi di dismissione, eliminazione dell'account, Dashboard e prontezza della squadra. Leggere `expiration_date` di OpenRouter.
6. **(M)** Importare massimo di uscita, parametri accettati, dettaglio del ragionamento, successore, scaglioni e scrittura in cache; l'esecutore adatta la richiesta al modello.
7. **(S)** Offerta diretta anche dalla sola voce OpenRouter, così un modello nuovo ha subito un prezzo; opzione «blocca i modelli senza prezzo quando c'è un tetto» (B9); leggere `usage.cost` di OpenRouter.

Funzioni nuove (dopo):
8. **(M)** **Profili di modello per ruolo** (`capo`, `codice`, `revisione`, `lettura`, `economico`) risolti per utente sui suoi account: il ruolo salva un profilo oppure un modello fisso. Rende portabili i modelli di squadra tra utenti (oggi legati a un `ai_models.id` di chi li ha creati) e permette di aggiornare i modelli senza toccare ogni squadra.
9. **(M)** **Pagella per modello e tipo di ruolo** dai dati che ci sono già: esito e riassegnazioni da `team_tasks`, CI verde al primo colpo da `team_code_tasks`, rimandi del collaudo da `release_tests`, proposte di PLAN rifiutate. Serve una colonna cumulativa delle CI rosse (`ci_failures` si azzera) e una fotografia di ruolo e versioni delle skill su ogni esecuzione.
10. **(M)** **Aggiornamenti proposti dei modelli dei ruoli**, come gli aggiornamenti dei modelli di squadra: dismissione → successore, modello nuovo della stessa famiglia, modello con pagella pari e più economico. Un clic per applicarli. Il sostituto non si sceglie più solo per prezzo (oggi `pickReplacement` proporrebbe un modello `:free` al posto di uno di punta).
11. **(M/L)** **Esecutore nativo Anthropic** con cache esplicita: un adattatore al confine di `modelChat`, i cicli restano in formato OpenAI.

## Skill

- Le skill `casello` entrano per intero nel prompt a ogni chiamata (`api:lib/teams/task-runner.ts:232`). Con 5 skill da 5 000 caratteri sono circa 7 000 token per 8 giri: quasi tutto il limite di 60 000 del compito, contato cumulato. Il compito può fallire per «limite di token» a causa delle skill. Non c'è un tetto sulla dimensione totale.
- Le skill `node` sono solo un nome: due Mac possono avere contenuti diversi sotto lo stesso nome, e la «versione» in Botcave non corrisponde a nulla.
- Nessun import o export nel formato `SKILL.md`, nessuna fonte esterna, nessuna misura di efficacia.

Proposte:
1. **(M)** Caricamento progressivo: nel prompt solo codice, nome e descrizione, più uno strumento `leggi_skill`. Le skill sotto 1 500 caratteri restano in linea.
2. **(M)** Sincronizzazione verso il nodo: il pacchetto del compito porta già il contenuto; il nodo lo scrive come `.claude/skills/<codice>/SKILL.md` e Claude Code fa da sé il caricamento progressivo. Per le skill `node`, l'heartbeat manda lo sha256 e la prontezza avvisa se due nodi divergono.
3. **(M)** Import ed export `SKILL.md` e fonte Git: ogni file cambiato diventa una *proposta* di nuova versione, mai applicata da sola (il testo esterno è dato non attendibile).
4. **(S)** Pagella delle skill, dopo il punto 9: confronto prima e dopo ogni versione.

---

# Parte 5 — Layout e bug d'uso della console

## Bug d'uso verificati

| | Bug | Dove | Correzione |
|---|---|---|---|
| U1 | La scheda squadra non si aggiorna mentre aspetta: un compito `waiting_node`, la CI in corso, un merge o un collaudo non contano come lavoro | `console:components/teams/team-activity.tsx:31-36` | Polling lento (20–30 s) per le squadre attive |
| U2 | Un errore passeggero su `/api/auth/me` (un 502 durante un deploy) smonta tutta la console: perse modifiche, bozze, voce di Alfred | `console:components/auth-gate.tsx:24-33` | `if (me.isError && !me.data)` |
| U3 | Nessun `ErrorBoundary`: un'eccezione in render lascia lo schermo bianco | `console:App.tsx:102-115` | Un boundary attorno alle route e uno attorno al pannello |
| U4 | «Da GitHub» senza App GitHub installata dice «sono già tutti App di Botcave» | `console:components/apps/app-from-github-form.tsx:153-163` | Distinguere i quattro casi, offrire «Installa l'App GitHub» |
| U5 | Toast «approvata» in tono neutro anche quando l'esecuzione è fallita; l'esito passo per passo di una proposta si vede solo nel toast | `console:components/actions/pending-action-item.tsx:72-75` | Toast d'errore; tenere aperta la scheda con l'esito |
| U6 | «Approva ed esegui» attivo con il token utente vuoto | `console:components/actions/action-dialog.tsx:263-268` | Disattivare |
| U7 | Plugin: «Collega con Botcave» e le schermate d'errore non hanno «Chiudi», e il pannello copre la pillola | `console:embed/embed-app.tsx:115-126` | Chiusura nel guscio del caricatore, più Esc |
| U8 | «Nuova squadra» da zero senza modello predefinito: 400 senza indicazioni | `console:components/teams/new-team-dialog.tsx:49,83` | Selettore del modello nel dialogo |
| U9 | «Ultimi giri» dell'evoluzione non si aggiorna a fine giro | `console:components/apps/evolution-card.tsx:31-36` | Polling lento con il ciclo attivo |
| U10 | Il dialogo di conferma è sempre in stile distruttivo, anche per «Attiva» | `console:components/confirm-dialog.tsx:45` | Una variante |
| U11 | I segreti «una volta sola» di webhook e identità si chiudono con Esc o un clic fuori | `console:components/agents/webhook-url-dialog.tsx:28-29` | Le stesse guardie dei token |
| U12 | Testi in inglese: «Previous», «Next», «Close», «Toggle Sidebar» | `console:components/ui/pagination.tsx:73,88` | Tradurre |
| U13 | «Apri Account → Nodi» porta in cima a una pagina di 13 sezioni | `console:pages/dashboard.tsx:148,180` | Account in sottopagine |
| U14 | La tabella dei modelli di un account OpenRouter disegna centinaia di righe senza ricerca | `console:components/account/ai-models-table.tsx:249-323` | Ricerca e pagine |

## Il percorso di un utente nuovo

«Collego la mia app e la faccio lavorare da una squadra» oggi richiede almeno 7 pagine e 5 prerequisiti mai annunciati: App GitHub installata, account AI, agente locale oppure analisi cloud, modello di squadra, CI sui branch `botcave/**`. I vicoli ciechi:

1. **«Da GitHub»** senza installazione: stato vuoto falso (U4); «Installa l'App GitHub» sta solo in fondo ad Account.
2. **«Analizza subito con l'agente locale»** è acceso di default, ma richiede Claude Code, un token MCP e una skill copiata dal repository di Botcave. Per un utente esterno l'analisi resta in coda per sempre (e blocca l'App: I18).
3. **«Implementa»** vuole un modello di squadra, e non ce ne sono di pronti: va disegnato a mano, ruolo per ruolo.
4. **Nessuna lista dei primi passi**: la Dashboard di un utente nuovo è tutta a zero.

## Proposta di layout

1. **Menu a gruppi** (stessa barra laterale):
   - *Oggi* (ex Dashboard);
   - *Lavoro*: Da confermare, Squadre, Run;
   - *App*: App, Agenti (la Flotta diventa la scheda «Salute» di Agenti: sono gli stessi agenti in due tabelle);
   - *Libreria*: Squadre tipo (oggi «Modelli di squadra»), Skill;
   - *Impostazioni*: Catalogo modelli (oggi «Modelli AI»), Account.

   Il rinomino toglie la collisione tra «Modelli di squadra» e «Modelli AI», due nomi quasi uguali per cose diverse.
2. **Intestazione più bassa e fissa.** La caverna è alta 112 px e scorre via: su 1280×720 il contenuto parte a circa 220 px, e scorrendo spariscono menu, Alfred e Barbara. Proposta: barra fissa da 56 px con il percorso («App / The Hub Up / Piano») al posto del titolo che oggi manca; la caverna intera resta su login e «Oggi». Aggiungere il titolo del browser per pagina (oggi sempre «Botcave»).
3. **«Oggi» in tre blocchi**, con route che esistono già:
   - *Aspetta te*: le prime voci da confermare con Approva e Rifiuta in linea, i rilasci, gli accessi a Claude scaduti, i tetti raggiunti;
   - *Sta lavorando*: squadre con un turno o un compito in corso, run, analisi, giri;
   - *Si è fermato, e perché*: eventi `bloccato`, inneschi in errore, cicli in pausa con il motivo.

   Finché manca qualcosa, la lista dei primi passi. Questo blocco è anche il posto dove far emergere i fermi silenziosi della parte 1.
4. **Scheda App a schede** (oggi 11 carte in colonna, con Analisi e Primo deploy in fondo): Panoramica, Strumenti e agenti, Codice, Evoluzione e rilascio, Plugin. In Panoramica anche le squadre e le voci in coda dell'App, che oggi mancano.
5. **Account in sottopagine con indirizzo** (oggi 13 sezioni senza ancore): accessi, modelli, personaggi, Mac, registro.
6. **Pannello agganciato a lato** da 1280 px in su, senza velo: oggi è modale, quindi mentre parli con Lucius della pagina la pagina non si vede.
7. **Telefono**: nessuna tabella ha una resa a schede; convertire Squadre, Agenti, Run.
8. **Componenti comuni**: non esistono `PageHeader`, `EmptyState`, `DataTable`. Ogni pagina rifà titolo e stato vuoto a mano (12 stati vuoti, 15 tabelle con regole diverse, tre misure di titolo delle carte).

Ordine a piccoli passi: bug d'uso → componenti comuni e titolo del browser → gruppi del menu e rinomini → barra bassa con percorso → «Oggi» con i primi passi → Account in sottopagine → schede della scheda App → Agenti più Flotta → pannello agganciato → telefono.

Deviazioni dal manuale d'identità: badge usati per stati in cinque punti (per esempio `console:components/ai/model-picker.tsx:181`); pulsanti generici («Salva» in 12 punti, «Chiudi» che chiude per sempre la squadra, «Annulla» che annulla la run); icone con tratto 2 e angoli tondi dove il manuale chiede 1,5 e angoli vivi; due vocabolari per lo stesso token (`text-destructive` e `text-danger`).

---

# Parte 6 — Stato dell'arte ed evoluzioni

Da una ricerca sul web del 18/12/2026. Le fonti sono indicate; i fatti non li ho ricontrollati uno per uno.

## Dove Botcave è già allineato o avanti

Coda delle conferme a livelli, collaudo con video e link prima del rilascio, tetti di spesa a più livelli, chiavi proprie multi-provider, segnalazione dei bug dal widget, voce.

## Cosa è ormai standard e manca

1. **I ruoli cloud non eseguono il codice.** Scrivono via API e aspettano la CI. Gli agenti cloud di Cursor e Devin girano ognuno in una macchina propria, provano e consegnano PR con video e log ([Cursor, 24/02/2026](https://cursor.com/changelog/02-24-26); [Devin](https://docs.devin.ai/release-notes/2026)).
2. **Nessun revisore indipendente prima del merge.** Copilot code review è agentico e legge AGENTS.md e skill ([GitHub, 05/03/2026](https://github.blog/changelog/2026-03-05-copilot-code-review-now-runs-on-an-agentic-architecture/)); Factory usa validatori separati.
3. **Polling al posto degli eventi.** La GitHub App non ha webhook: la sorveglianza interroga ogni 60 s. Gli altri reagiscono a commenti e CI rossa ([Claude Code](https://code.claude.com/docs/en/claude-code-on-the-web); [Cursor Automations](https://cursor.com/blog/automations)).
4. **Nessun ingresso da Slack, Teams, Linear o Jira** ([Linear](https://linear.app/changelog)).
5. **Nessuna lettura di AGENTS.md né skill nel formato aperto.** Agent Skills è stato donato alla Agentic AI Foundation il 22/10/2026 ([Anthropic](https://www.anthropic.com/news/donating-agent-skills-to-the-agentic-ai-foundation)).
6. **Esecuzione durevole**: checkpoint e ripresa sono in Microsoft Agent Framework 1.0 e Google ADK 2.0; in Botcave un riavvio fa fallire turni e compiti (B1).

## Standard da adottare

- **MCP, revisione 2026-07-28** ([changelog](https://modelcontextprotocol.io/specification/2026-07-28/changelog)): protocollo senza stato, `server/discover` obbligatorio, Tasks ed elicitation come estensioni, registrazione dinamica dei client deprecata a favore dei documenti di metadati. Il server `/mcp` è già stateless e accetta già i documenti: vanno aggiunti `server/discover`, `resultType`, `iss`. Con elicitation e MCP Apps le voci di «Da confermare» si decidono dentro il client.
- **OpenTelemetry GenAI** per tracciare i turni: ancora instabile, da adottare dietro opt-in. Aiuterebbe a diagnosticare i fermi.
- **A2A v1.0**: utile per esporre i Responsabili delle App; non urgente.

## Sicurezza: cosa dicono le linee guida

- Anthropic ([25/05/2026](https://www.anthropic.com/engineering/how-we-contain-claude)): prima il contenimento nell'ambiente (sandbox con rete negata, credenziali fuori dalla sandbox), poi il modello. È la stessa conclusione di B5.
- «Regola dei due»: un agente non dovrebbe avere insieme input non fidati, dati sensibili e azioni verso l'esterno. I compiti sul Mac oggi li hanno tutti e tre.
- GitHub Agentic Workflows ([09/03/2026](https://github.blog/2026/03/09/under-the-hood-security-architecture-of-github-agentic-workflows/)): scritture solo tramite uscite vagliate dopo che l'agente ha finito. È il modello «il nodo consegna un bundle, pubblica il server» di B4.
- OWASP Top 10 for Agentic Applications 2026 ([testo](https://genai.owasp.org/top-10-for-agentic-applications-2026/)).

## Una scadenza

Secondo la ricerca, Google spegne `gemini-2.5-flash-native-audio-preview-12-2025` il 31/03/2027 e indica come correnti `gemini-live-1` e `gemini-4-live` ([modelli](https://aistudio.google.com/docs/models)). Va controllato quale modello usa Alfred a voce.

## Evoluzioni consigliate, in ordine

| # | Cosa | Sforzo | Tipo |
|---|---|---|---|
| 1 | Revisore indipendente prima del merge sul lavoro: agente separato, modello di un altro fornitore, esito vincolante. Chiude anche I11 | M | Standard |
| 2 | Webhook della GitHub App per CI, PR e push al posto del polling. Riduce latenza, chiamate e fermi | M | Standard |
| 3 | Lettura di AGENTS.md nei ruoli con codice; import ed export delle skill in `SKILL.md` | S–M | Standard |
| 4 | Esecuzione del codice per i ruoli cloud in una sandbox effimera, riusando il runner del collaudo: test e build prima del commit | L | Standard |
| 5 | Profili di modello per ruolo, pagella e aggiornamenti proposti (parte 4) | M | Differenziante |
| 6 | Routing: capo forte ed esecutori economici, effort per compito, cascata di ripiego; Batch e cache per i lavori di sfondo | M | Differenziante |
| 7 | Contenimento: sandbox sul nodo, uscita di rete con allowlist, commit firmati, regole del branch | L | Standard |
| 8 | `/mcp` alla revisione 2026-07-28; elicitation per decidere dentro il client | M | Standard |
| 9 | Ingresso da Slack, Teams, Linear, menzione su issue e PR | M | Standard |
| 10 | Catalogo: terza fonte (models.dev), benchmark vivi come profilo di qualità (Code Arena, METR, Terminal-Bench); Artificial Analysis solo con licenza | M | Differenziante |
| 11 | Valutazioni continue sui propri compiti: replay di compiti reali chiusi, prova di un modello nuovo su un ruolo prima di proporlo | L | Differenziante |
| 12 | Tracing OpenTelemetry dietro opt-in | M | Standard |

Il punto 1 e il punto 2 sono quelli che più riducono i problemi della parte 1 mentre allineano al mercato.

---

# Parte 7 — Architettura e debito

## I numeri

| Misura | Valore |
|---|---|
| API senza test | 64 670 righe in 372 file; 279 handler in 46 file di route |
| Test dell'API | circa 75 800 righe, 3 756 casi |
| Console | 40 081 righe in 317 file; test solo sulla logica pura, nessun test di rendering |
| Contratto OpenAPI | un file da 14 478 righe (460 KB), 283 operazioni |
| Codice generato, in git | 50 565 righe (1,4 MB) |
| Schema | 86 tabelle, 78 enum, 64 migrazioni |
| Avvio dell'API | 19 scheduler, 14 pulizie (solo 3 attese prima di `listen`) |
| `CLAUDE.md` | 2 686 righe, 453 KB, 58 306 parole; toccato da 170 commit su 963 |
| Stato in memoria | circa 30 registri `Map`/`Set` di modulo |

File più modificati: `CLAUDE.md` (170 commit), `openapi.yaml` (151), il client generato, `docs/schema-casello.sql` (76), `middlewares/rate-limit.ts` (48), `routes/index.ts` (42), `index.ts` (41). Sono tutti registri centrali: con squadre in parallelo ogni PR tocca gli stessi cinque o sei file.

## Interventi, in ordine d'importanza

**A1. Arresto ordinato e proprietà del lavoro (S, poi M).** È B1. È anche il presupposto per separare un processo `worker`.

**A2. Typecheck e codegen in CI (S).** È I27.

**A3. `CLAUDE.md` è un registro da 453 KB caricato in ogni sessione (S/M).** Sono nell'ordine di 110–140 mila token (stima) a ogni sessione e a ogni subagente; i compiti `node` su Botcave stesso lo ricaricano. Contiene istruzioni che si contraddicono: 26 volte «da applicare su Neon PRIMA del merge», contro la regola corrente «le applica il deploy». Altre divergenze verificate: la versione del nodo («oggi `0.4.0`», nel `package.json` è `0.5.0`); l'ambito `runs` descritto con tre route (nel codice sono quattro); «`users` si legge con select *» (non più vero in `requireAuth`); la voce di menu Alfred, data sia per presente sia per assente; il titolo «Stato (ottobre 2026)» su contenuti di dicembre.
*Proposta*: file radice sotto i 10 KB con nome e lingua, comandi, mappa delle cartelle, regole invarianti (contract-first e codegen, migrazioni additive e `-post`, token di design, messaggi fissi, niente segreti nei log, versioni di nodo e collaudo da alzare), flusso di lavoro, gotchas e un indice «prima di toccare X leggi `docs/aree/X.md`». Le cinquanta sezioni di funzione si spostano in `docs/aree/` o in `CLAUDE.md` di cartella, che Claude Code carica solo lavorando lì. Un controllo in CI sulla dimensione del file radice.

**A4. Tetti di spesa senza registro (M).** `api:lib/budget.ts:111-245`. `spendsBy` lancia 13 query in parallelo e viene chiamata fino a tre volte per controllo: fino a circa 40 query prima di ogni run, turno o compito, su un pool da 10 connessioni. Ogni funzione nuova che spende deve ricordarsi di aggiungersi in tre file; una dimenticanza è un consumo fuori dal tetto. *Proposta*: una tabella `spend_entries` scritta in un punto solo (`modelChat` e il report del nodo); i tetti diventano una somma indicizzata. Risolve alla radice anche B9 e M18.

**A5. Tutto nel processo dell'API (S, M, L).** Esecuzione in background, 19 scheduler e HTTP stanno nello stesso processo Node. `SourceTree.build` decomprime in modo sincrono fino a 60 MB sul thread principale; in memoria stanno insieme tre alberi in cache, uno per analisi e uno per compito con codice. Separazione realistica in tre passi:
1. (S) arresto ordinato: è A1;
2. (M, circa una settimana) variabile `CASELLO_ROLE=web|worker|all` e un secondo servizio dalla stessa immagine: nel worker vanno scheduler, sorveglianza della CI, architettura, rianalisi, catalogo, riassunti, analisi cloud, che non condividono stato con le richieste;
3. (L) run, turni e compiti nel worker: servono il token utente fuori dalla memoria, `LISTEN/NOTIFY` per gli avvisi e l'annullamento tra processi.

Le code sono già tutte nel DB con UPDATE condizionati: è la parte che rende il passo 2 fattibile.

**A6. Un solo groviglio di 45 moduli (M, incrementale).** A livello di cartella tutti i moduli di `lib` formano un'unica componente connessa. Gli aggiramenti si vedono: 9 `await import()` (7 verso `collaudo/service`), 5 hook `setOn*`, moduli «puri» che importano da orchestratori (`plan-chat/turn.ts` prende `CostTracker` da `architect/run-analysis.ts`). *Proposta*: uno strato `lib/core/` senza dipendenze di dominio e un bus di eventi in memoria (`work.changed`, `run.settled`, `turn.queued`) al posto di hook e import dinamici.

**A7. Tre chat triplicate (M subito, L dopo).** I tre `run-turn.ts` hanno il 61–63% di righe uguali; le route il 40%. Le tabelle sono quasi identiche, e la triplicazione si propaga a `budget.ts`, ai riassunti, agli allegati, alle pulizie d'avvio e a tre adattatori in console: ogni funzione nuova delle chat costa il triplo. *Proposta*: subito estrarre `executeChatTurn(spec, hooks)` comune, senza migrazione; poi, se le chat continuano a crescere, piano e squadra diventano due argomenti di `character_conversations` (stima: 2 000 righe di sorgente in meno, una migrazione con mappa degli id).

**A8. 19 scheduler copiati, 4 lease, 4 lettori dello SHA (M).** Lo stesso scheletro (flag, `try/catch`, `setInterval`) è riscritto in ogni modulo; architettura e rianalisi interrogano GitHub ciascuna ogni 30 minuti per la stessa App. *Proposta*: `definePeriodic({nome, ogniMs, fn})` con un registro unico (dà anche un posto solo per pausa e metriche) e un osservatore dei commit per App.

**A9. Registri centrali e contratto monolitico (M).** Spezzare OpenAPI per tag e unirlo in build; contatori, sweeper e route dichiarati nel modulo di dominio con registrazione automatica.

**A10. Moduli che mescolano troppo (S ciascuno).** `routes/ai.ts` (963 righe, con la logica degli account dentro gli handler), `evolution/service.ts` (990), `run-executor.ts` (891), `lead-tools.ts` (836), `task-runner.ts` (833), `auth.ts` (514, importato da 40 file). In console: `useAlfredVoice` è una funzione di 614 righe.

**A11. `pending_actions` polimorfa (M).** Otto tipi decisi da una catena di `if` in `api:lib/actions/decide.ts`, con `args_public` senza schema per tipo. *Proposta*: un registro `kind → {schema, approva, rifiuta, alRiavvio, vista}` dichiarato nel modulo di dominio.

## Da togliere subito

- `gateway/` e `artifacts/mockup-sandbox/` (6 356 righe, entra ancora in `pnpm install` e `typecheck`); `scripts/src/hello.ts`.
- 24 componenti di `console:components/ui/` mai importati (2 562 righe) e le loro dipendenze; `recharts` e `framer-motion` hanno zero import.
- La compatibilità `badge` → `status` del plugin (`console:embed/protocol.ts:150`): «da togliere 30 giorni dopo il deploy», scaduta oggi.
- I 31 commenti `eslint-disable`: ESLint non è installato.
- I residui del ciclo di evoluzione (`merge_mode`, `staging_branch`, `staging_url`): il servizio salva sempre lo stesso valore.
- `unisci_pr` e la voce `merge`: `mergeTeamPull` rifiuta ogni PR di un lavoro (`api:lib/code-writer/merge.ts:318`), ma lo strumento è ancora offerto ai ruoli `code: merge` con istruzioni che lo promuovono. Sono 300–400 righe; prima va verificato sul DB che non restino PR aperte di prima del lavoro su branch unico.
- I quattro script `-post`: nessun codice legge più ciò che toglierebbero. Se siano stati applicati su Neon dal repository non si vede.
- Da decidere come prodotto: il percorso da terminale del nodo, che costringe a tenere la versione minima a 0.2.0 con tre soglie di compatibilità.

---

# Ordine consigliato degli interventi

**Questa settimana** (piccoli, alto effetto):
1. Ruleset su `main` e sul branch di prova (B4, cinque minuti su GitHub).
2. Controllo di `Origin` sul ramo sessione e parser `urlencoded` solo su `/oauth` (B3).
3. `max_tokens` per consumatore e troncamento con chiamate a strumenti (B2).
4. Flag dei compiti sul nodo e percorsi vietati (B5, punti 1 e 2), dopo la prova di S2.
5. Pulizie periodiche con filtro d'età (B1, punto 1); `permissions` per job e typecheck nella CI (I4, I27).
6. Bug d'uso U1–U4.

**Subito dopo** (la squadra che non si ferma in silenzio):
7. Risveglio della squadra e controllo «squadra ferma» (I9), chiusura del lavoro (I10, I11), PR mancante dei compiti cloud (I12), merge (I13), atomicità (I14), errori di GitHub nel bollettino (I16).
8. Costi: flag `cost_partial` (B9), tetto di conteggio degli inneschi (I20), freni del capo (I22).
9. Catalogo: i sette interventi di robustezza della parte 4.

**Prima del secondo utente**:
10. Proprietà di squadre, App, run, inneschi (B6, B7, B8), ambiti `agent` e `runs` (I1), sessioni (I2).

**Poi**: gestore `SIGTERM` e proprietà delle righe in corso (B1 completo), sandbox sul nodo, `CLAUDE.md` dimagrito e pulizie (parte 7), registro della spesa, layout, evoluzioni.
