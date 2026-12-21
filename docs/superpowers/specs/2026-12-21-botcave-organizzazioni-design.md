# Botcave: organizzazioni, ruoli e visibilità

Design del 21 dicembre 2026. Chiude B6, B7 e B8 della revisione del 18 dicembre 2026 (`docs/revisioni/2026-12-18-revisione-botcave.md`),
i bloccanti «prima di ammettere un secondo utente». È coerente con il design di Botcave senza marchio
(`docs/superpowers/specs/2026-12-04-botcave-senza-marchio-design.md`): lì un'istanza serve una sola organizzazione (profilo `embedded`); qui il
Botcave centrale (profilo `hub`, `casello.fantamister.cloud`) ospita più organizzazioni nello stesso database.

## 1. Perché

Oggi App, agenti, squadre, inneschi e run sono condivisi tra tutti gli utenti di `ALLOWED_EMAILS`. Con un secondo utente:

- un utente scrive nel PLAN della squadra di un altro e il nodo dell'altro esegue le sue istruzioni sul Mac e sul repository dell'altro, con i suoi modelli (B6);
- chiunque cambia l'indirizzo di un'App e si fa mandare il segreto di servizio su un host suo; gli indirizzi non hanno filtro di rete (B7);
- chiunque legge input, output e passi delle run degli altri e manda istruzioni alle loro run; il token `runs` non è legato a un'App (B8).

Il prossimo utente sarà prima un collega, poi anche un cliente: servono organizzazioni separate e, dentro ciascuna, ruoli.

## 2. Decisioni prese

| Tema | Decisione |
|---|---|
| Separazione | Più organizzazioni nello stesso database: colonna `organization_id` sugli oggetti radice e filtro centralizzato nel codice, con un test che copre ogni route. Niente Row Level Security per ora |
| Ingresso | Entra chi è membro di un'organizzazione o ha un invito valido. `ALLOWED_EMAILS` non decide più l'accesso |
| Amministratori della piattaforma | Nel database (`users.platform_admin`), gestiti dalla console; `ALLOWED_EMAILS` solo come semina all'avvio e chiave d'emergenza |
| Ruoli | `admin` e `member` per organizzazione, controllati da un'unica funzione `can()` pronta per ruoli su misura |
| Visibilità | L'admin vede tutto dell'organizzazione; il membro vede solo le sue squadre, le sue run, le sue voci e conversazioni |
| Cataloghi | App, agenti, tool, skill e modelli di squadra: li vedono e li usano tutti i membri, li modifica solo l'admin; i membri propongono |
| Modelli | Account AI dell'organizzazione (li gestisce l'admin, li usano tutti) e account personali (solo il proprietario) insieme |
| Mac | Personali: prendono solo il lavoro delle squadre attivate dal proprietario |

## 3. Parole

- **Organizzazione**: l'account di un cliente o del nostro gruppo. Possiede i dati.
- **Membro**: un utente in un'organizzazione, con un ruolo.
- **Admin**: il responsabile dell'organizzazione (ruolo `admin`).
- **Amministratore della piattaforma**: chi gestisce Botcave stesso (organizzazioni, altri amministratori). Non vede i dati delle organizzazioni di
  cui non è membro.
- **Organizzazione attiva**: quella su cui l'utente lavora in una sessione.

## 4. Dati

### 4.1 Tabelle nuove

- `organizations`: `id`, `name` (1..80), `slug` (unico, `^[a-z0-9][a-z0-9-]{1,39}$`), `monthly_budget_usd` (null = nessuno), `created_by`, `created_at`.
- `organization_members`: `organization_id` (`CASCADE`), `user_id` (`CASCADE`), `role` (`admin|member`), `added_by` (`SET NULL`), `created_at`;
  `UNIQUE(organization_id, user_id)`.
- `organization_invites`: `id`, `kind` (`member|platform_admin`), `organization_id` (null per `platform_admin`), `email` (minuscolo), `role`,
  `invited_by`, `expires_at` (7 giorni), `accepted_at`, `revoked_at`; al più un invito aperto per email e organizzazione.
- `users.platform_admin` (boolean, default false).

### 4.2 Colonne `organization_id`

Sugli oggetti radice (FK `RESTRICT`: un'organizzazione con dati non si elimina):

- `apps`, `skills`, `team_templates`, `github_installations`;
- `ai_accounts`: `organization_id` per gli account dell'organizzazione, `user_id` per quelli personali (CHECK: esattamente uno dei due);
- `api_tokens`, `oauth_grants`: l'organizzazione a cui il token o il collegamento è legato.

Copia scritta alla creazione e mai cambiata, dove si filtra spesso: `team_instances`, `runs`, `pending_actions`, `agent_triggers`, `analyses`,
`bug_reports`, `audit_events`. Gli altri oggetti ereditano dall'App (agenti, tool, piani, cicli, collaudi) o dalla squadra (compiti, turni, eventi,
lavori) e si filtrano attraverso il loro genitore.

Restano personali (con `user_id`, nessuna organizzazione): nodi, conversazioni dei personaggi, del piano, di squadra e del Responsabile, memorie,
istruzioni personali, sessioni di Alfred, impostazioni dei personaggi. Una conversazione su un oggetto dell'organizzazione si apre solo finché
l'utente vede quell'oggetto.

### 4.3 Nuove colonne di proprietà

- `runs.started_by_user_id` e `runs.started_by_token_id` (chi ha avviato: sessione, token o innesco con il suo `created_by`).
- `api_tokens.app_id` per i token d'ambito `runs` (obbligatorio per quell'ambito).
- `team_instances.created_by` esiste; `activated_by` esiste. Si aggiunge la cessione (sezione 6.2).

### 4.4 Unicità

- `apps.slug` resta unico in tutto Botcave (compare negli indirizzi del plugin e del connettore).
- `skills.code` e il nome dei modelli di squadra non archiviati diventano unici per organizzazione.

## 5. Ingresso, organizzazioni e amministratori della piattaforma

- **Login** (Google o GitHub): se l'utente è membro di almeno un'organizzazione entra. Altrimenti, se esiste un invito aperto per una sua email
  verificata, l'invito si accetta (membro o amministratore della piattaforma) e l'utente entra. Altrimenti 403 «account non abilitato: chiedi un
  invito». Un amministratore della piattaforma senza organizzazioni entra solo nella pagina «Piattaforma».
- **`ALLOWED_EMAILS`**: all'avvio, ogni email della variabile diventa amministratore della piattaforma (se l'utente esiste) o riceve un invito
  `platform_admin` senza scadenza (se non esiste). La variabile può restare vuota. Non toglie mai nessuno.
- **Ultimo amministratore**: non si toglie l'ultimo amministratore della piattaforma, né l'ultimo admin di un'organizzazione.
- **Organizzazione attiva**: in sessione (`currentOrganizationId`). Al login è l'ultima usata (`users.last_organization_id`) o la prima. Cambiarla
  ricarica la console. Token, collegamenti OAuth (app Claude e pannello incorporato) e nodi portano la loro organizzazione; per il pannello
  incorporato è quella dell'App ospite, e l'utente deve esserne membro.
- **Sessioni**: il controllo di I2 (utente ancora ammesso, cache di 60 s) diventa «ancora membro dell'organizzazione attiva»; se non lo è più, la
  sessione passa a un'altra sua organizzazione o finisce.

## 6. Permessi

### 6.1 Regola unica

Ogni controllo passa da `can(actor, action, object)` in `lib/org/permissions.ts`. `actor` = utente, organizzazione, ruolo, canale (sessione, token
e ambiti, embed, nodo, run). `action` è un elenco chiuso (`view`, `edit`, `run`, `decide`, `close`, `manage_members`, `manage_secrets`…). Due ruoli
predefiniti; i ruoli su misura si aggiungono qui senza toccare le route.

### 6.2 Tabella

| Oggetto | Admin | Membro |
|---|---|---|
| App, agenti, tool, skill, modelli di squadra | vede, usa, modifica | vede e usa; «Proponi una modifica» crea una voce in «Da confermare» per gli admin |
| Indirizzi, autenticazione, segreti, header, segreto d'identità dell'App | solo dalla console (sessione) | no |
| Squadra in bozza | vede, modifica | solo le sue (create da lui): vede, modifica |
| Squadra attiva | vede tutto; chiude, mette in pausa; non scrive dentro | solo quelle attivate da lui o cedute a lui: le guida (PLAN, messaggi, ruoli, tetto, allegati, aggiornamenti, chiusura) |
| Cessione di una squadra attiva | sì, a un membro che accetta | chi la guida, a un altro membro che accetta: da allora guida e paga lui |
| Run avviata a mano | vede tutto; annulla | solo le sue: vede tutto, istruzioni, esito del client, annulla |
| Run di un innesco o programmata | vede tutto | solo se ha creato l'innesco |
| Inneschi (segreti dei webhook compresi) | tutto | solo i suoi |
| Voci «Da confermare» | vede quelle di tutti; decide solo le sue | solo le sue |
| Segnalazioni dei bug | tutto | le vede se è nella squadra designata per i bug (cioè la guida) |
| Spesa | dell'organizzazione e di ogni membro | la sua |
| Account AI dell'organizzazione | gestisce | usa, non vede chiavi né impostazioni |
| Account AI personali | i suoi | i suoi |
| Membri, inviti, tetto dell'organizzazione | gestisce | vede l'elenco dei membri |

Un oggetto che l'attore non vede risponde 404 (come un oggetto di un'altra organizzazione); un oggetto che vede ma non può modificare risponde 403
con un messaggio fisso (es. «squadra di <nome>: solo chi la guida la modifica», «solo l'admin modifica i cataloghi: usa Proponi una modifica»).

### 6.3 Chi paga

- Un modello personale si usa solo per conto del suo proprietario: un ruolo, un agente o una squadra con un modello personale gira solo se chi
  attiva o avvia è il proprietario del modello; altrimenti 409 «il modello <nome> è personale di <nome>: scegli un modello dell'organizzazione».
- Un modello dell'organizzazione lo usano tutti i membri; la spesa conta per l'organizzazione e per il membro che ha attivato o avviato.
- Tetti nell'ordine: squadra o ciclo, agente, modello, account AI, membro, organizzazione.
- I nodi (Mac) prendono solo compiti e turni di squadre guidate dal loro proprietario, nella stessa organizzazione del token del nodo.

### 6.4 App e rete (B7)

- Indirizzi (`base_url`, `internal_base_url`, `mcp_url`), autenticazione, header, segreto di servizio, sorgente GitHub e token manuale: solo admin,
  solo sessione. Se cambia l'origine di un indirizzo o l'header di servizio, nella stessa richiesta va dato un segreto nuovo, altrimenti quello
  salvato si cancella. Lo stesso per il token manuale al cambio di `source_repo`. Tutto nel registro delle azioni.
- Filtro di rete per gli indirizzi delle App, al salvataggio e a ogni connessione (indirizzo risolto ricontrollato, come `guardedLookup`): mai
  loopback, link-local, metadati, reti private, salvo gli host di `APP_INTERNAL_HOSTS` (variabile, es. `localhost:3000` per Botcave stessa e i
  servizi interni di Coolify che servono).

### 6.5 Token

- Ogni token personale è legato all'organizzazione attiva alla creazione e ne vede solo i dati, con il ruolo che l'utente ha lì (ricontrollato a
  ogni richiesta: se l'utente esce dall'organizzazione il token smette di valere).
- Il token d'ambito `runs` è legato anche a un'App: avvia run solo sui suoi agenti e legge solo le run che ha avviato.
- Il token d'ambito `agent` (Barbara) è legato all'organizzazione della sua App; le sue scritture sui cataloghi sono proposte, come per un membro.

## 7. Applicazione nel codice

- **Contesto**: `requireAuth` aggiunge a `req.auth` `organizationId` e `role` (e `appId` per i token `runs`).
- **Letture**: `orgScope(req, tipo)` restituisce le condizioni Drizzle (organizzazione, più «solo le proprie» per i membri dove la tabella lo
  prevede). Ogni elenco passa da qui.
- **Oggetto singolo**: `requireOrgObject(req, tipo, id, azione)` carica l'oggetto, controlla organizzazione e `can()`, risponde 404 o 403.
- **Test di copertura**: un test elenca le route registrate in Express e fallisce se una route con parametri d'oggetto non dichiara il suo
  controllo (registro accanto alle route) o non è in un elenco di eccezioni motivate (route pubbliche, `/api/node/*`, `/api/hooks/*`,
  `/api/collaudo/*`, `/api/embed/bugs*`).
- **Lavoro in background**: scheduler e giri leggono righe di tutte le organizzazioni ma ogni lavoro gira con l'organizzazione della sua riga
  (`OrgContext` passato a strumenti, code e servizi). Strumenti di agenti, ruoli e personaggi ricevono il contesto della run (utente, organizzazione,
  ruolo), mai permessi globali: per esempio `chiedi_al_responsabile` vede solo le App dell'organizzazione, `squadre_stato` solo le squadre visibili.
- **Centralino `/mcp`** e pannello incorporato: stesso contesto del token.
- **Errori**: messaggi fissi in `ORG_MESSAGES`; mai nomi di oggetti di altre organizzazioni nelle risposte o nei log.

## 8. Migrazione

Additiva, applicata dal deploy, in un file (`docs/migrations/AAAA-MM-GG-organizzazioni.sql`):

1. tabelle nuove, colonne `organization_id` e di proprietà nullable, indici;
2. un'organizzazione iniziale (nome «Fantamister», modificabile) se non esistono organizzazioni; tutte le righe esistenti la ricevono;
   tutti gli utenti esistenti ne diventano membri: admin gli utenti di `ALLOWED_EMAILS` (la variabile la legge il codice all'avvio, non la SQL:
   la migrazione crea i membri come `member`, l'avvio promuove ad admin e amministratore della piattaforma le email della variabile);
3. unicità di `skills.code` e dei nomi dei modelli di squadra rifatte per organizzazione.

Poi uno script `…-organizzazioni-post.sql`, da applicare a mano dopo il deploy e dopo aver verificato che nessuna riga sia senza organizzazione:
`NOT NULL` sulle colonne `organization_id` e sulle copie. Fino ad allora il codice tratta una riga senza organizzazione come invisibile.

## 9. Console

- Menu dell'account: organizzazione attiva e «Cambia organizzazione» (se più d'una).
- Account → «Organizzazione» (admin): membri con ruolo (cambia, togli), inviti (nuovo, revoca, scadenza), account AI dell'organizzazione, tetto
  mensile, spesa per membro. I membri vedono l'elenco dei membri.
- «Piattaforma» (amministratori della piattaforma): organizzazioni con numero di membri e data, «Nuova organizzazione» con l'email del primo admin
  (invito), amministratori della piattaforma (aggiungi per email, togli).
- Cataloghi per i membri: niente pulsanti di modifica, «Proponi una modifica» che apre lo stesso modulo e crea la voce per gli admin.
- Squadre: «Cedi la squadra» per chi la guida; per l'admin sulle squadre altrui solo «Chiudi» e «Metti in pausa».
- Scelta del modello: gruppi «Dell'organizzazione» e «Personali».
- Pagine e percorsi nuovi aggiunti a `crumbsFromPath` e a `account-sections.ts`.

## 10. Sicurezza e registro

- Registro delle azioni: membri, ruoli, inviti, amministratori della piattaforma, cambio di organizzazione attiva, cessione di squadre,
  modifiche di indirizzi e segreti delle App. Ogni evento porta l'organizzazione.
- Nessuna risposta né log contiene dati di un'altra organizzazione; i 404 non distinguono «non esiste» da «non visibile».
- Rischi accettati: senza Row Level Security un filtro dimenticato in una query di background può leggere oltre; il test di copertura vale per le
  route, non per le query interne, che vanno riviste una per una nella tappa 1.

## 11. Prove

- Test unitari di `can()` per ogni riga della tabella 6.2.
- Test di copertura delle route (sezione 7).
- Prova di flusso con due organizzazioni e, nella prima, un admin e due membri:
  - nessuna route restituisce righe dell'altra organizzazione;
  - un membro non vede la squadra del collega (404) e non la guida;
  - l'admin la vede, la chiude, non scrive nel PLAN (403);
  - un membro che modifica un agente ottiene una proposta per l'admin;
  - un modello personale non si usa in una squadra attivata da un altro;
  - il nodo di un membro non prende i compiti delle squadre del collega;
  - un token `runs` legato a un'App non avvia agenti di un'altra App e non legge run altrui;
  - cambiare l'indirizzo di un'App senza segreto nuovo cancella il segreto; un indirizzo verso `169.254.169.254` è rifiutato;
  - invito accettato al primo login; ultimo admin non rimovibile.
- Prova della migrazione su `docs/schema-casello.sql` con dati di esempio.

## 12. Fuori ambito

Ruoli su misura (la struttura c'è), Row Level Security, fatturazione e consumi verso un centro, spostamento di oggetti tra organizzazioni, SSO
aziendale, il profilo `embedded` del design senza marchio, la semplificazione dei personaggi (spec a parte: nomi e personalità per organizzazione e
per App ne faranno parte).

## 13. Tappe

Ognuna con piano e PR propri; le prime due chiudono B6–B8.

1. **Organizzazioni e permessi**: tabelle, migrazione, ingresso con inviti e amministratori della piattaforma (senza console), `requireAuth`, `can()`,
   `orgScope`, `requireOrgObject`, test di copertura, regole di squadre, run, voci e cataloghi (proposte comprese), token legati, contesto nei giri.
2. **App e rete (B7)**: indirizzi e segreti solo admin e sessione, segreto cancellato al cambio d'origine, filtro di rete con `APP_INTERNAL_HOSTS`.
3. **Console**: pagina Organizzazione, pagina Piattaforma, inviti, cambio d'organizzazione, «Proponi una modifica», «Cedi la squadra».
4. **Modelli e tetti dell'organizzazione**: account AI dell'organizzazione, regola del modello personale, tetto e spesa dell'organizzazione.
