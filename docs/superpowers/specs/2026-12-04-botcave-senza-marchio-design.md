# Botcave senza marchio: lo strato agentico nativo di un prodotto ospite

Data: 2026-12-04. Stato: design approvato da Ivan in chat e documento riletto e approvato lo stesso giorno. È un design
d'insieme: ogni fase della sezione 20 ha il suo piano di implementazione e, dove serve, una spec di dettaglio. Nessun codice e
nessuna migrazione partono da questo documento.

## 1. Perché

Ivan sta costruendo utl-platform (nome provvisorio Quadrante, repository `TwentIvan/utl-platform`): un gestionale per utility
su Odoo 20 Community, con un'`api` FastAPI e un frontend React. Lo strato agentico di quel prodotto non si riscrive: è Botcave,
incorporato e senza il suo marchio, come Joule dentro i prodotti SAP. Chi usa Quadrante deve vedere «l'assistente di
Quadrante», non il plugin di un altro prodotto, e chi lo amministra deve avere la configurabilità che Botcave ha oggi.

Il design vale per qualunque prodotto ospite: Quadrante è il primo. Ciò che un ospite deve offrire è raccolto nella sezione 17.

Questo è il secondo di quattro documenti:

1. il dominio normativo dentro utl-platform (`docs/design/2026-12-04-adattabilita-normativa.md`, PR `TwentIvan/utl-platform#15`);
2. **questo**, lo strato agentico;
3. l'agente normativo, una squadra che usa le azioni di Quadrante come strumenti;
4. i flussi delle pratiche.

**Principi già decisi in utl-platform**, che questo design rispetta:

- i permessi si definiscono una sola volta, in Odoo; `api`, `engine` e agenti agiscono per conto di un utente Odoo;
- ogni funzione è un'azione dell'`api` (`GET /actions`, `POST /actions/{name}`), uguale per persone e agenti;
- dominio e strumenti stanno nel prodotto, il ragionamento nello strato agentico;
- l'agente propone e una persona decide, e lo garantiscono le autorizzazioni di Odoo, non le istruzioni dell'agente.

**Vincoli**: il plugin Botcave con il suo marchio continua a funzionare com'è; «Casello» resta il nome in codice e nessun
identificatore si rinomina; nessun segreto nel repository; costi dei modelli con stime e tetti.

**Cosa manca oggi a Botcave per sembrare nativo** (verificato sul codice):

| Tema | Stato di oggi |
|---|---|
| Marchio | Fisso nel caricatore (`embed/loader/pill.ts`, `loader/index.ts`, anche `window.Botcave`), nel pannello (`embed/embed-app.tsx`: «Collega con Botcave»), nella pagina di consenso (`lib/oauth/pages.ts`) e nei prompt («Sei Alfred, il maggiordomo di Botcave» in `lib/characters/instructions.ts`, «agente configurato in Botcave» in `run-executor.ts`). Nella console la parola compare in circa 80 file, tra testi, nomi di componenti e commenti. Esistono già i nomi dei bot per App e il tema dell'ospite |
| Accesso | Una sola regola, `isAllowed` (`lib/users.ts`): email in `ALLOWED_EMAILS`. Identità solo `google` e `github`. In produzione l'API non parte senza le variabili di Google |
| Organizzazione | App, agenti, tool, skill e squadre non hanno proprietario: sono condivisi tra gli utenti ammessi |
| Account dei modelli | Per utente (`ai_accounts.user_id`): «chi configura paga» |
| Strumenti | Nascono a mano, dall'architetto (con un modello) o dal server MCP dell'app (`lib/tools/mcp-sync.ts`, deterministico). Un importatore di un catalogo di azioni non esiste |
| Identità degli strumenti | Fissa per strumento (`user` o `service`), con un solo segreto di servizio per App. Squadre e inneschi usano solo `service` |
| Coda | Una voce ha un solo proprietario e una numerazione per utente (`UNIQUE(user_id, number)`) |
| Percorso | La console si costruisce con un `BASE_PATH` fisso (`vite.config.ts`) |
| Lingua | Testi in italiano scritti nei componenti; messaggi fissi del server in italiano |

**A lavoro finito:**

1. un prodotto ospite incorpora Botcave senza che compaia il suo marchio, in nessun testo e in nessuna pagina;
2. l'utente dell'ospite non fa un secondo accesso: l'assistente lo riconosce e agisce con i suoi permessi;
3. gli strumenti degli agenti nascono dal catalogo delle azioni dell'ospite, con i livelli ricavati dal tipo di azione;
4. agenti, squadre e skill di prodotto arrivano come pacchetti firmati; l'installazione li regola e ne aggiunge di propri;
5. i consumi di ogni installazione hanno tetti e arrivano, come numeri, al nostro centro;
6. Botcave con il suo marchio funziona come oggi, con le stesse prove.

## 2. Decisioni prese

Prese con Ivan il 2026-12-04, una alla volta.

| Domanda | Scelta |
|---|---|
| Distribuzione | **Ibrido**: uno strato agentico dentro ogni installazione dell'ospite, più un centro nostro che distribuisce le definizioni e raccoglie i consumi |
| Chi configura | Le definizioni di prodotto nascono nel centro e nelle installazioni sono in sola lettura; l'amministratore dell'installazione le regola e crea definizioni locali nello studio |
| Identità | In conversazione l'assistente agisce come la persona che gli parla; gli agenti autonomi hanno ciascuno un utente tecnico dell'ospite |
| Modelli e costi | Account dell'installazione: chiave nostra (una per installazione) o chiave del cliente; lista dei modelli ammessi; consumi al centro |
| Decisioni | Le decisioni di dominio si prendono nelle pagine del prodotto; nella coda «Da confermare» restano solo le conferme |
| Pannello | Riquadro sulla stessa origine del prodotto, più punti di contatto nativi nel frontend dell'ospite |
| Isolamento | L'unità è l'organizzazione (l'account del cliente). L'azienda (`res.company`) è un dato interno al cliente: lo strato agentico non separa nulla per azienda |
| SaaS | Non ancora deciso se più organizzazioni condivideranno uno stack: il design assume un'istanza per organizzazione (sezione 22) |
| Assistente | L'operatore parla con un solo assistente; progettista e coordinatore stanno nello studio; la voce è spenta |

## 3. Parole

- **Ospite**: il prodotto che incorpora lo strato agentico (Quadrante).
- **Strato agentico**: un'istanza di Botcave con il profilo `embedded`.
- **Centro**: il nostro Botcave centrale (`casello.fantamister.cloud`), con il profilo `hub`. È anche l'officina dove si
  progettano le definizioni di prodotto.
- **Organizzazione**: l'account del cliente. Oggi coincide con un'installazione dell'ospite.
- **Studio**: la console di configurazione, senza marchio.
- **Assistente**: l'unico interlocutore dell'operatore. È l'agente `general` dell'App ospite (in console «Responsabile di
  prodotto»).
- **Attore**: l'identità dell'ospite con cui gira un'esecuzione: una persona o l'utente tecnico di un agente.

## 4. Profili d'istanza e moduli

Un solo codice e le stesse immagini. La variabile `INSTANCE_PROFILE`, letta all'avvio, dice come gira l'istanza:

| Profilo | Che cos'è |
|---|---|
| `standalone` | Botcave di oggi. È il valore predefinito: senza la variabile non cambia nulla |
| `hub` | `standalone` più il modulo di distribuzione (sezione 13). È il nostro Botcave centrale |
| `embedded` | Dentro un prodotto ospite, senza marchio |

Un valore sconosciuto ferma l'avvio. Il profilo cambia il comportamento solo in sei punti, ognuno dietro una sola funzione:

1. **marchio e testi** (sezione 6);
2. **identità**: Google e GitHub con `ALLOWED_EMAILS`, oppure la sessione dell'ospite (sezione 7);
3. **proprietà degli account dei modelli**: dell'utente, oppure dell'installazione (sezione 14);
4. **destinatari della coda**: un utente, oppure chi ha il permesso dell'azione (sezione 9);
5. **moduli accesi** (elenco sotto);
6. **origine delle definizioni**: solo locali, oppure di prodotto e locali (sezione 12).

Nel profilo `embedded` esiste una sola App, l'ospite: la crea l'istanza al primo avvio dalle variabili `HOST_SLUG`, `HOST_NAME`
e `HOST_API_URL`, con il suo assistente. Non c'è registrazione di app.

**Moduli nel profilo `embedded`.** Un modulo spento non monta le sue route (404) e non avvia i suoi controlli periodici.

Accesi:

- agenti, tool e run, con coda delle run, flotta e aggiornamenti in tempo reale;
- assistente (`lead-chat`), coda «Da confermare», proposte a più passi;
- squadre con ruoli `cloud`, skill, modelli di squadra, relazioni tra i ruoli;
- inneschi di sorveglianza e a orario;
- progettista e coordinatore nello studio (personaggi, memorie, istruzioni personali) e chat di squadra;
- account e catalogo dei modelli, tetti di spesa, registro delle azioni;
- i moduli nuovi: sessione dell'ospite, identità degli agenti, catalogo delle azioni, pacchetti, invio dei consumi.

Spenti:

- accesso con Google e GitHub, token personali, connettore OAuth, server `/mcp`, plugin con OAuth;
- registrazione di app, onboarding da GitHub, nuova app da zero;
- architetto, piano e issue, sintesi dell'architettura, rianalisi, ciclo di evoluzione;
- strumenti GitHub delle squadre, lavoro su branch unico, collaudo;
- nodi e Claude Code sul Mac;
- webhook in entrata, perché sono un endpoint pubblico;
- voce, lettura di pagine web, best practice, lettura del codice, segnalazione dei bug.

Alternative scartate: una copia separata del codice per il senza-marchio (due codici che divergono); estrarre prima il motore
come servizio senza interfaccia e costruirci sopra due interfacce (una grande ristrutturazione prima di consegnare qualcosa).

## 5. Topologia

```text
Installazione dell'ospite (un'organizzazione)                      Centro (nostro, profilo hub)
+----------------------------------------------------------+      +---------------------------+
| browser -> nginx del frontend                            |      | officina: definizioni di  |
|     /svc/api/     -> api  ----------------> Odoo         |      |   prodotto, prove         |
|     /svc/agents/  -> agents-web, agents-api              |      | registro installazioni    |
|                                                          |      | elenco dei pacchetti      |
|   api  -- /api/host/* (rete interna) --> agents-api      |      | consumi                   |
|   agents-api -- /actions (rete interna) --> api          |      +-------------^-------------+
|   agents-api -> agents-db (Postgres proprio)             |                    |
+---------------------------+------------------------------+                    |
                            | solo in uscita: provider dei modelli ammessi,     |
                            +-- elenco dei pacchetti e consumi -----------------+
```

- **Tre servizi in più nello stack dell'ospite**: `agents-api` e `agents-web` (le immagini `casello-api` e `casello-web`,
  fissate per digest come ogni immagine di utl-platform) e `agents-db` (un Postgres proprio: Botcave usa `pg` con
  `DATABASE_URL`, non è legato a Neon). Le migrazioni le applica l'istanza all'avvio, come oggi.
- **Stessa origine.** Il nginx del frontend dell'ospite inoltra `/svc/agents/` allo strato agentico. Niente popup, niente
  cookie di terze parti, una sola politica CSP. Richiede che la console di Botcave accetti un **percorso di base scelto
  all'avvio** (`PUBLIC_BASE_PATH`): oggi è fissato alla build.
- **Rete interna.** L'istanza chiama le azioni su `HOST_API_URL` (per Quadrante `http://api:8000`): l'`api` non va esposta
  a nessun servizio esterno. L'`api` chiama l'istanza su `/api/host/*`, che il nginx dell'ospite non inoltra mai al browser.
- **In uscita** solo verso i provider dei modelli ammessi e verso il centro. Nulla entra dall'esterno se non dal nginx
  dell'ospite. Il centro non chiama mai un'installazione.
- **Un'istanza e un database per organizzazione.** L'isolamento tra clienti è per costruzione. L'istanza conosce il codice
  della propria organizzazione (`ORGANIZATION_CODE`) e lo scrive nei consumi, nelle richieste al centro e nel registro delle
  azioni. Non si aggiunge una colonna «organizzazione» a ogni tabella: senza filtri non proteggerebbe nulla, e il costo vero
  sono i filtri e le prove (sezione 22).
- **Un solo container dell'API per istanza**: limiti, avanzamento dei turni e avvisi in tempo reale stanno in memoria, come
  oggi. Per un'installazione basta.
- **Versione.** Il software dello strato agentico cambia solo con un rilascio dell'ospite (digest nuovi). Il centro porta
  definizioni e politiche, mai codice.
- **Risorse** (stima da misurare alla fase 2): tra 0,5 e 1 GB di memoria per installazione, in tutto, per i tre servizi.

## 6. Marchio e lingue

**Regola verificabile.** Nel profilo `embedded` nessun testo, titolo, immagine o messaggio d'errore contiene «Botcave»,
«Casello», «Alfred», «Lucius» o «Barbara», e nessun prompt di sistema li nomina. La controlla una prova automatica sul
pacchetto costruito, sulle pagine servite e sui prompt.

**Catalogo del marchio.** Un file dell'installazione (`BRAND_FILE`, fuori dal codice e dal repository di Botcave), letto
all'avvio:

| Voce | Uso | Esempio |
|---|---|---|
| `productName` | titoli, frasi che nominano il prodotto | «Quadrante» |
| `assistantName` | scheda e messaggi dell'assistente (oggi `apps.lead_name`) | «Assistente» |
| `designerName`, `coordinatorName` | nomi nello studio di Lucius e Alfred (oggi `apps.lucius_name`, `apps.alfred_name`) | «Progettista», «Coordinatore» |
| `studioTitle` | intestazione dello studio | «Studio degli agenti» |
| `logo`, `logoDark`, `favicon` | file accanto al catalogo; se mancano resta il solo nome | |

- Nel profilo `standalone` il catalogo ha i valori di oggi: stesso codice, nessuna differenza visibile.
- **Colori e font** non stanno nel catalogo: arrivano dal tema che il frontend dell'ospite passa al pannello (sezione 10). Così
  seguono il marchio dell'azienda corrente, che Quadrante ricava già da `company.branding`.
- **Segni dei personaggi** (papillon, occhiali, chiave), volta della caverna e logo di Botcave non compaiono: icone neutre e
  un'intestazione con logo e nome dell'ospite.
- **Prompt.** I nomi nei prompt di sistema vengono dal catalogo. Oggi sono scritti nel codice e un modello potrebbe ripeterli
  all'utente.
- **Testi.** Ogni testo visibile del pannello e dello studio passa da un catalogo con chiavi e segnaposto (`{product}`,
  `{assistant}`), in italiano, inglese e tedesco: sono le lingue di Quadrante. La lingua è quella dell'utente dell'ospite,
  ricevuta con la sessione. I messaggi fissi del server prendono un codice stabile accanto al testo (`{error, code}`): il
  pannello traduce dal codice.
- **Lingua delle risposte.** I prompt restano in italiano, con una riga in più: rispondere nella lingua dell'utente.
- **Non è un obiettivo** nascondere il nome in codice a chi ispeziona la rete o lo stack: nomi delle immagini, del cookie di
  sessione e dei campi interni del protocollo restano quelli di oggi.

## 7. Accesso e identità

### 7.1 Sessione dell'ospite

Niente Google, niente `ALLOWED_EMAILS`, niente popup: l'utente è già entrato nell'ospite. La sessione dello strato agentico
si apre da server a server.

1. Il frontend dell'ospite chiama la sua `api` con il cookie dell'utente (per Quadrante `POST /svc/api/auth/agent-session`).
2. L'`api` verifica l'utente e chiama l'istanza: `POST /api/host/sessions`, con `Authorization: Bearer <HOST_SESSION_SECRET>`
   (segreto condiviso tra `api` e istanza, da variabile d'ambiente, confronto a tempo costante). Il corpo porta:
   - `user`: `id` (identificativo nell'ospite), `login`, `name`, `lang`, `tz`;
   - `permissions`: le autorizzazioni dell'ospite che l'utente possiede (per Quadrante gli id dei gruppi `auth_*`);
   - `credential`: la credenziale delegata (7.2), con la sua scadenza.
3. L'istanza crea o aggiorna l'utente locale e risponde con un token di sessione (`cah_…`; nel database solo l'hash).
4. L'`api` mette il token in un cookie `HttpOnly`, `Secure`, `SameSite=Strict`, con `Path=/svc/agents`. Il browser non lo
   legge mai.
5. Il pannello chiama `/svc/agents/api/…` con quel cookie.

- `POST /api/host/sessions/refresh` rinnova credenziale e autorizzazioni; `DELETE /api/host/sessions` chiude la sessione al
  logout dell'ospite. Le tre route accettano solo il segreto condiviso e stanno fuori da `requireAuth`.
- **Utente locale.** È un'ombra dell'utente dell'ospite: identità di tipo `host`, chiave l'identificativo nell'ospite. Nome,
  login e lingua si aggiornano a ogni sessione. Non si crea e non si cancella a mano.
- **Durata.** La sessione scade dopo 30 minuti senza rinnovi e comunque dopo 12 ore.
- **Richieste dal browser.** Con il cookie, le richieste che scrivono sono accettate solo con `Origin` uguale all'origine
  dell'ospite e corpo JSON.
- **Autorizzazioni in sessione.** Servono solo a decidere cosa mostrare (studio, voci della coda, strumenti offerti) e hanno
  al più l'età dell'ultimo rinnovo. Cosa si può fare lo decide sempre l'ospite, a ogni azione.

Il plugin con marchio continua a usare «Collega con Botcave» (OAuth con popup, ambito `embed`): la sessione dell'ospite esiste
solo nel profilo `embedded`.

### 7.2 Credenziale delegata

È una stringa opaca per lo strato agentico, che l'`api` dell'ospite accetta come `Authorization: Bearer` per conto
dell'utente. Regole:

- vale al più 15 minuti; il client la rinnova quando mancano meno di 5 minuti, solo a pannello aperto o all'invio di un
  messaggio: fuori dalla presenza della persona non esiste;
- resta **solo nella memoria** dell'istanza, mai nel database né nei log; un riavvio la perde e il pannello chiede il rinnovo;
- non passa mai dal browser;
- al logout dell'ospite si revoca.

**Per Quadrante** la raccomandazione è una chiave API Odoo a breve scadenza, emessa per l'utente corrente da un metodo di un
modulo `utl_*`. Verificato sull'immagine `odoo:20.0-20261123`:

- `res.users.apikeys._generate(scope, name, expiration_date)` crea la chiave per l'utente corrente (`res_users.py`);
- per chi non è amministratore la scadenza è obbligatoria e limitata dai gruppi (`_check_expiration_date`,
  `res.groups.api_key_duration`: 90 giorni per gli utenti normali, 1 giorno se nessun gruppo la definisce);
- le chiavi scadute si cancellano da sole (`_gc_user_apikeys`);
- JSON-2 accetta le chiavi con ambito `rpc` (`rpc/controllers/json2.py`), quelle che l'`api` usa già.

Incapsulare la sessione web del browser sarebbe fragile: Odoo 20 ruota l'identificativo di sessione ogni 3 ore
(`SESSION_ROTATION_INTERVAL` in `http/session.py`), e una rotazione provocata da una chiamata dell'agente lascerebbe il browser
con un cookie superato.

### 7.3 Attore di un'esecuzione

Ogni esecuzione ha un attore, e ogni chiamata a un'azione porta la sua credenziale:

| Esecuzione | Attore |
|---|---|
| Messaggio all'assistente nel pannello | la persona (credenziale delegata della sua sessione) |
| Conferma di una voce della coda | la persona che conferma |
| Run avviata da un innesco (sorveglianza o orario) | l'identità dell'agente |
| Compito di una squadra, turno del capo | l'identità del ruolo |
| Passi di una proposta a più passi | la persona che approva |

- Gli strumenti nati dal catalogo hanno identità **`actor`**: usano la credenziale dell'attore. Oggi l'identità è fissa per
  strumento; `user` e `service` restano per il profilo `standalone`.
- All'invio di un messaggio la credenziale deve valere ancora almeno 5 minuti, altrimenti il pannello la rinnova prima di
  inviare. La run la tiene in memoria per la sua durata, come oggi il token dell'utente (`lib/user-tokens.ts`).
- Senza credenziale valida l'esito è un messaggio fisso: «sessione scaduta: riapri il pannello» per una persona, «identità
  dell'agente non configurata» o «identità dell'agente scaduta» per un agente. Mai un ripiego su un'altra identità.
- A ogni azione l'istanza manda anche `X-Agent-Run` (identificativo della run) e `X-Agent` (codice dell'agente): l'ospite può
  annotare nel suo storico che l'azione è passata dall'assistente.

### 7.4 Identità degli agenti

Un'**identità** è un utente tecnico dell'ospite, con il ruolo minimo che serve all'agente, e la sua chiave. Esempio dal
documento normativo: l'utente «Analista normativo», che lavora la normativa e non può approvare i delta.

- L'amministratore crea l'utente e la prima chiave nell'ospite e la incolla una volta nello studio (pagina «Identità degli
  agenti»). L'istanza la verifica chiamando `user.whoami`, la cifra (AES-256-GCM con `CASELLO_SECRET_KEY`, come ogni segreto)
  e non la mostra più.
- Ogni identità ha un **codice** (es. `regulatory-analyst`). I pacchetti di prodotto dichiarano di quale codice ha bisogno
  ogni agente e ogni ruolo; l'installazione associa il codice all'utente tecnico. Un agente senza identità non parte.
- **Rinnovo.** Odoo 20 impone una scadenza anche a queste chiavi. L'istanza le rinnova da sola 14 giorni prima della scadenza
  con un'azione dell'ospite (`agent.key_renew`), chiamata con la chiave corrente; poi revoca la vecchia. Se il rinnovo
  fallisce l'identità passa in errore, chi amministra riceve una novità e gli agenti che la usano si fermano con il messaggio
  fisso. Odoo 20 offre due strade: `_generate` chiamato da un metodo del modulo, oppure i metodi pubblici
  `res.users.apikeys.generate` e `revoke`, che però chiedono di accendere `base.enable_programmatic_api_keys` per tutti.
- Le autorizzazioni dell'identità si rileggono con `user.whoami` alla verifica, a ogni rinnovo e una volta al giorno.

### 7.5 Autorizzazioni che l'ospite aggiunge

| Autorizzazione | Permette nello strato agentico |
|---|---|
| Configurare gli agenti (per Quadrante `auth_agent_config`) | aprire lo studio; creare e modificare definizioni locali; regolare agenti, squadre e inneschi; guidare le squadre senza un permesso proprio |
| Amministrare lo strato agentico (`auth_agent_admin`) | in più: account e chiavi dei modelli, modelli ammessi, tetti, identità degli agenti, approvazione dei pacchetti |

Lo strato agentico non ha ruoli propri: legge queste due autorizzazioni dalla sessione, come ogni altra.

## 8. Strumenti dal catalogo delle azioni

**Catalogo, formato 2.** L'ospite dichiara il tipo di ogni azione. Ricavarlo dal nome del permesso sarebbe fragile.

```json
{ "format": 2, "product": { "version": "1.4.0" },
  "actions": [ { "name": "customer.create", "summary": "Crea un cliente", "permission": "utl_base.auth_master_write",
                 "effect": "write", "area": "customer", "agent": true,
                 "input": { "type": "object" }, "output": { "type": "object" } } ] }
```

| `effect` | Significato | Esempi | Livello | Per gli agenti |
|---|---|---|---|---|
| `read` | legge | `customer.search`, `regulatory.trace` | L0 | eseguita |
| `write` | scrive dati interni, anche una proposta | `customer.create`, `regulatory.delta_propose` | L1 | eseguita, o con conferma (sezione 9) |
| `external` | ha effetti verso terzi | invii al distributore o al SII | L2 | sempre in coda |
| `decide` | prende una decisione di dominio | `regulatory.delta_approve` | L3 | mai offerta |
| `configure` | cambia la configurazione | `config.matrix_save`, `regulatory.channel_save` | L3 | mai offerta |

- `area` è facoltativa (se manca vale la parte del nome prima del punto); `agent: false` nasconde un'azione agli agenti; un
  campo dell'input con `x-sensitive: true` è oscurato nei passi, nella coda e nei log, come oggi.
- Un catalogo senza `effect` (formato 1) dà L2 a ogni azione: il valore prudente, lo stesso degli strumenti MCP senza
  indicazioni.
- Chi amministra può alzare un livello (`levelOverride`), mai abbassarlo: è la regola di oggi.

**Sincronizzazione**, deterministica e senza modelli, sul modello di quella MCP: all'avvio, ogni 10 minuti e a richiesta dallo
studio; se l'impronta del catalogo non è cambiata non fa nulla.

- azione nuova → strumento in **bozza**; cambiata → aggiornato; sparita → disattivato, mai cancellato;
- uno strumento in bozza lo attiva il pacchetto di prodotto che lo usa (sezione 12), oppure chi configura nello studio:
  un'azione nuova non arriva da sola agli agenti;
- un nome già usato da uno strumento non del catalogo è un conflitto, segnalato e lasciato fuori.

**Come un'azione diventa uno strumento.** Tipo nuovo `action`, con definizione `{action: "<nome>"}`: l'esecutore chiama
`POST <HOST_API_URL>/actions/<nome>` con gli argomenti come corpo JSON e l'identità `actor`. Tre adattamenti, verificati sul
codice e sul catalogo di oggi (30 azioni):

1. **Nome.** I nomi degli strumenti ammettono solo `[a-zA-Z0-9_-]` (`TOOL_NAME`): `area.verbo` diventa `area__verbo`
   (`installation__set_state`).
2. **Schema.** Botcave rifiuta `$ref` negli schemi (`checkParamsSchema`), e 7 azioni su 30 lo usano: l'importatore scioglie i
   riferimenti, toglie `$defs` e i `title`. Uno schema ricorsivo è un conflitto.
3. **Errori.** Oggi di un errore passa al modello solo il testo (`errorSnippet`). Per gli strumenti `action` passa il corpo
   JSON dell'errore, oscurato e limitato a 2.000 caratteri: all'agente servono i codici per campo (`fields`) e i doppioni
   (`duplicates`) per correggersi.

**Cosa riceve il modello.** Uno strumento non si offre se l'attore non ha il permesso dell'azione (`permission`): meno token e
meno rifiuti. È un controllo anticipato, come quello dell'`api`: decide comunque Odoo.

**Contesto del prodotto.** La descrizione funzionale (già oggi nel prompt degli agenti, fino a 12.000 caratteri), le azioni
della pagina e i **modelli di collegamento** alle pagine del prodotto (tipo di oggetto → indirizzo, per esempio
`delta → /normativa/delta/{id}`) arrivano con il pacchetto di prodotto. L'assistente li usa per citare la pagina giusta.

## 9. Decisioni e coda «Da confermare»

**Decisioni di dominio.** Le azioni `decide` e `configure` non si offrono mai agli agenti, in nessuna modalità. Se l'operatore
chiede «approva il delta», l'assistente risponde con il collegamento alla pagina del prodotto: lì si vedono la simulazione e le
segnalazioni che il documento normativo chiede di prendere in visione. La garanzia è doppia: lo strumento non esiste per il
modello, e all'utente tecnico dell'agente manca l'autorizzazione in Odoo.

**Cosa resta nella coda:**

| Voce | Quando nasce | Chi la vede | Chi la esegue |
|---|---|---|---|
| Conferma in conversazione | l'assistente prepara una scrittura (`write`) per la persona che gli parla | quella persona, come scheda nella chat e nella scheda «Da confermare» | lei, con la sua identità |
| Azione di un agente autonomo | un agente con la conferma delle scritture prepara una scrittura, o qualunque agente un'azione `external` | chi ha il permesso di quell'azione | chi conferma, con la propria identità |
| Proposta a più passi | un agente propone più azioni collegate | come sopra, con il permesso di ogni passo | chi approva, per tutti i passi |
| Piano di una squadra | il capo propone o cambia il piano | chi ha il permesso di guida della squadra | nessuna azione dell'ospite |

- **Chi conferma esegue.** L'azione parte con la credenziale delegata di chi conferma: il permesso lo controlla l'ospite. Se
  l'ospite nega, chi ha provato legge «non hai il permesso per questa azione»; la voce di un agente autonomo resta in attesa
  per un'altra persona, la conferma in conversazione si chiude come non riuscita.
- **L'assistente chiede sempre conferma per le scritture.** È la regola di oggi per l'agente `general` (`confirm_writes`
  sempre vero). Per gli altri agenti è una regolazione, che l'installazione può solo rendere più severa.
- **`external` va sempre in coda**, anche in conversazione e anche senza la conferma delle scritture.
- **Conferma nella chat.** Sotto la risposta dell'assistente la voce compare con «Conferma» e «Annulla». L'esito resta sulla
  scheda ed entra nella cronologia del messaggio successivo. Oggi la scheda rimanda solo alla coda.
- **Permesso di guida.** Ogni squadra dichiara l'autorizzazione dell'ospite che serve per guidarla (approvare il piano,
  scrivere al capo, leggerne le novità). Se non la dichiara vale «Configurare gli agenti». Sostituisce ciò che oggi è
  «dell'utente che ha attivato la squadra».
- **Numerazione e limite** sono dell'istanza, non più dell'utente: un solo insieme di numeri per organizzazione, al più 200
  voci in attesa.
- **Niente doppioni con il prodotto.** Un delta proposto non compare nella coda: ha già la sua pagina e la sua attività in
  Odoo.

## 10. Pannello e punti di contatto

**Il riquadro.** Il pannello è la pagina `/svc/agents/embed`, in un riquadro sulla stessa origine. Lo crea un piccolo client
nel frontend dell'ospite: non serve lo script `botcave.js`, che resta per il plugin con marchio.

**Protocollo.** Resta quello di oggi (`embed/protocol.ts`: `theme`, `context`, `open`, `status`, `close`, `ready`), con tre
aggiunte:

| Messaggio | Direzione | A cosa serve |
|---|---|---|
| `session_request` | pannello → ospite | la sessione è scaduta o sta per scadere: l'ospite la rinnova (7.1) e risponde `session_ready` |
| `open` con `draft` | ospite → pannello | apre l'assistente con un testo già scritto e non inviato: i pulsanti «Chiedi all'assistente» |
| `open` con `number` | ospite → pannello | apre la scheda «Da confermare» su una voce precisa |

**Schede dell'operatore**: Assistente, Da confermare, Novità. Restano la barra «Stai guardando» e le azioni della pagina, che
oggi si definiscono in Botcave per tipo di pagina e nel profilo `embedded` arrivano con il pacchetto di prodotto. «Novità»
compare a chi può guidare almeno una squadra. Non ci sono le schede di progettista e coordinatore, né le segnalazioni dei bug.

**Tema esplicito.** Il client passa colori, raggio e font letti dai token dell'ospite. Oggi il caricatore li cerca per
convenzione nelle variabili di shadcn (`--background`, `--primary`…), che Quadrante non usa. I font sono ammessi anche dalla
stessa origine, non solo da Google Fonts.

**Punti di contatto nativi**, tutti codice dell'ospite sopra il client:

- voce «Assistente» nella barra laterale, con il contatore delle voci da confermare (dal messaggio `status`);
- pulsanti «Chiedi all'assistente» nelle pagine;
- contesto della pagina a ogni navigazione (`context`: tipo di pagina, identificativo, titolo);
- collegamento allo studio per chi ha l'autorizzazione.

**Accessibilità.** Stesso obiettivo di Quadrante, WCAG 2.2 AA: il fuoco entra nel riquadro all'apertura e torna al pulsante
alla chiusura, Esc chiude, ogni controllo ha un'etichetta, il contrasto viene dai token dell'ospite. Sotto i 640 px il pannello
è a schermo intero, come oggi.

## 11. Studio

È la console di oggi, sulla stessa origine (`/svc/agents/`), con il marchio dell'ospite e solo i moduli accesi. La apre chi
ha «Configurare gli agenti».

- **Pagine che restano**: Agenti (con i loro inneschi), Squadre, Modelli di squadra, Skill, Run, Flotta, Da confermare,
  Modelli AI, Registro delle azioni.
- **Pagine nuove**: Prodotto (collegamento con l'ospite, stato e conflitti del catalogo), Identità degli agenti, Pacchetti,
  Tetti e consumi.
- **Definizioni di prodotto**: in sola lettura, con l'etichetta «di prodotto», le regolazioni modificabili e «Duplica come
  locale».
- **Progettista e coordinatore** (Lucius e Alfred, con i nomi del catalogo) lavorano qui, sulle definizioni locali e sulle
  squadre.
- **Lingua**: italiano all'inizio; inglese e tedesco dopo il pannello (fase 8).
- Niente scorrimento orizzontale a 1280 px, come nel resto della console.

## 12. Definizioni a tre strati e pacchetti agentici

**Tre strati** per agenti, modelli di squadra, skill, inneschi e azioni della pagina:

| Strato | Chi lo scrive | Un pacchetto nuovo |
|---|---|---|
| **Prodotto** | noi, nel centro; arriva con un pacchetto | lo aggiorna |
| **Regolazioni** dell'installazione | chi configura o amministra | non le tocca mai |
| **Locale** | chi configura, nello studio | non lo tocca mai |

- **Regolazioni**: acceso o spento, modello, tetto mensile, istruzioni aggiuntive dell'installazione (in fondo a quelle di
  prodotto, come le istruzioni personali dei personaggi), identità assegnata, orario e stato degli inneschi, conferma delle
  scritture (solo per renderla più severa).
- È lo schema prodotto/locale della conoscenza normativa: **l'installazione vince**. Una definizione di prodotto non si modifica
  sul posto: si regola, oppure si duplica come locale.
- Per le squadre lo strato esiste già: un'istanza nasce da un modello e riceve gli **aggiornamenti proposti** quando il modello
  cambia. Nel profilo `embedded` il modello può essere di prodotto.

**Il pacchetto agentico** segue le regole dei pacchetti normativi:

- un file JSON in forma canonica, con versione del formato, codice (`AG-2026-00001`), titolo, impronta SHA-256 e firma Ed25519;
- **immutabile**: una correzione è un pacchetto nuovo; lo stesso codice con un'impronta diversa è un errore;
- riferimenti **per chiave** (codice della skill, chiave dell'agente, nome dell'azione, codice dell'identità), mai per
  identificativo del database;
- dichiara la versione minima dello strato agentico e le azioni che usa: se un'azione manca nel catalogo dell'installazione,
  la simulazione lo segnala e il pacchetto non si applica;
- i modelli sono **profili** (`fast`, `balanced`, `deep`), che ogni installazione associa ai modelli dei suoi account: il
  pacchetto non dipende dal provider e funziona anche con la chiave del cliente;
- può contenere: skill, agenti (prompt, strumenti, profilo del modello, codice dell'identità), modelli di squadra (ruoli,
  relazioni, permesso di guida), inneschi, azioni della pagina, modelli di collegamento, descrizione funzionale, nomi
  predefiniti e la **politica dei modelli** (lista dei modelli ammessi, associazione consigliata dei profili).

**Arriva spento.** Un agente nuovo arriva inattivo e un innesco nuovo in pausa: li accende chi amministra. È la regola 4 di
Quadrante («ogni funzione nuova arriva spenta»). L'aggiornamento di un agente già acceso non lo spegne.

**Tre canali, un solo percorso.**

| Canale | Come arriva |
|---|---|
| Cartella del rilascio | i pacchetti stanno nel repository dell'ospite e sono montati nell'istanza (`PACKAGES_DIR`); si leggono all'avvio, in ordine |
| Centro | l'istanza interroga l'elenco dei pacchetti una volta al giorno e a richiesta (sezione 13) |
| A mano | chi amministra carica il file nello studio |

Poi, sempre:

1. **verifica** dell'impronta e della firma. Con la chiave pubblica configurata (`PACKAGE_PUBLIC_KEY`) la firma è obbligatoria
   su ogni canale; senza, si accettano solo i pacchetti della cartella del rilascio;
2. **simulazione**, senza effetti: cosa crea, cambia o disattiva; conflitti con codici locali; azioni o identità mancanti;
   profili senza modello associato;
3. stato **proposto**: chi amministra vede la simulazione e approva o respinge;
4. **applicazione** in una sola transazione; se nel frattempo qualcosa è cambiato la simulazione si ripete.

Un'opzione dell'installazione applica da soli i pacchetti senza segnalazioni, come `auto_apply_packages` per quelli normativi.

## 13. Il centro

È il nostro Botcave centrale con il profilo `hub`: tutto ciò che fa oggi, più il modulo «Distribuzione».

- **Officina.** Quadrante è registrato come App, collegata alla nostra installazione del prodotto. Agenti, squadre e skill si
  progettano e si provano lì, con Lucius. «Esporta pacchetto» produce il file dalle definizioni scelte.
- **Registro delle installazioni**: codice, nome dell'organizzazione, token (`cai_…`, solo l'hash), ultimo contatto, versione
  dello strato agentico, pacchetti applicati.
- **Elenco dei pacchetti**: l'installazione chiede i pacchetti pubblicati dopo l'ultimo che conosce e li scarica. La stessa
  chiamata porta versione e pacchetti applicati. Sempre in uscita dall'installazione.
- **Consumi**: una volta al giorno l'installazione manda le righe dei giorni non ancora inviati.

| Cosa parte dall'installazione | Cosa non parte mai |
|---|---|
| giorno, codice dell'agente o della squadra, modello, provider, se la chiave è nostra o del cliente | testi di conversazioni, prompt, risultati degli strumenti |
| numero di run, token in ingresso, in uscita e in cache, costo | nomi, login o identificativi delle persone |
| numero di persone attive nel giorno | dati dei clienti finali |
| versione, pacchetti applicati, formato del catalogo | chiavi e credenziali |

- **La firma sta fuori dal centro.** Il pacchetto si firma con la chiave di prodotto, la stessa dei pacchetti normativi, prima
  della pubblicazione; il centro verifica la firma con la chiave pubblica e non possiede quella privata. Un centro compromesso
  non può far accettare definizioni a un'installazione.
- **Senza il centro** l'installazione funziona: riceve i pacchetti con il rilascio o a mano e non invia consumi (`HUB_URL` e
  `HUB_TOKEN` non impostate).
- Lo stesso canale potrà portare i pacchetti normativi: è il «servizio di aggiornamento» che il documento normativo lascia
  fuori (sezione 22).

## 14. Modelli, costi e tetti

- **Account dell'installazione.** Gli account AI non sono più del singolo utente: li gestisce chi ha «Amministrare lo strato
  agentico», e paga l'organizzazione. L'operatore non vede mai chiavi né account.
- **Chiave nostra o del cliente.** Di default una chiave del provider intestata a noi, **una per installazione**, con il suo
  limite presso il provider: una chiave sottratta vale un solo cliente e ha un tetto anche fuori da Botcave. Chi amministra può
  sostituirla con chiavi del cliente.
- **Modelli ammessi.** La lista arriva con la politica dei modelli (sezione 12): provider con un accordo sul trattamento dei
  dati e, dove esiste, elaborazione nell'Unione Europea. L'installazione può restringerla. Con una chiave propria il cliente
  può aggiungere modelli, segnati «non provati».
- **Profili.** `fast`, `balanced` e `deep` si associano ai modelli una volta per installazione; ogni agente può avere una
  regolazione propria.

**Tetti mensili**, in dollari, sul mese di calendario italiano come oggi:

| Tetto | Predefinito | Note |
|---|---|---|
| Organizzazione | obbligatorio con la chiave nostra | a tetto raggiunto si ferma tutto, con il messaggio fisso |
| Agente, squadra | dal pacchetto, regolabile | esistono già |
| Persona | 10 $ | le sue conversazioni con l'assistente; regolabile per installazione |

Ordine dei controlli: persona, agente o squadra, modello, account, organizzazione. Avviso all'80%.

**Stima per l'assistente.** Ipotesi:

- 55 strumenti offerti, cioè le azioni di oggi più quelle normative, senza `decide` e `configure`. Le 30 azioni di oggi pesano
  come strumenti circa 4.600 token in tutto, 150 in media (stima a 4 caratteri per token su `registry/actions.json`);
- a ogni chiamata circa 2.500 token di istruzioni e descrizione del prodotto, 8.000 di strumenti e 3.000 di cronologia, più
  1.500 per ogni risultato di uno strumento;
- 3 chiamate al modello per messaggio: in tutto circa 46.000 token in ingresso e 800 in uscita;
- nessuna cache del prompt: dove il provider la offre, il costo scende.

| | Classe economica (0,28 e 0,42 $ per milione di token) | Classe intermedia (3 e 15 $ per milione) |
|---|---|---|
| Un messaggio | 0,013 $ | 0,15 $ |
| Un operatore al mese (20 messaggi per 21 giorni) | 5,5 $ | 63 $ |
| Dieci operatori al mese | 55 $ | 630 $ |
| Massimo per messaggio (limite di 200.000 token per run) | 0,06 $ | 0,6 $ |

La classe economica usa i prezzi di DeepSeek già nel codice (`lib/ai/price-seed.ts`, settembre 2025). Quella intermedia è un
ordine di grandezza: i numeri si ricalcolano con il catalogo dei modelli quando si sceglie la politica. Ne seguono tre scelte:

1. l'assistente parte sul profilo `fast`;
2. ogni persona ha un tetto predefinito;
3. quando gli strumenti offerti supereranno circa 80, l'assistente riceverà solo quelli dell'area della pagina aperta, più uno
   strumento per cercarne altri (fase 8).

- **Concorrenza.** L'assistente è un solo agente per tutti gli operatori: i limiti di oggi (2 run insieme per agente, 6 in
  tutto) lo metterebbero in fila. Nel profilo `embedded` i predefiniti diventano 10 e 20.
- **Senza modelli**: sincronizzazione del catalogo, pacchetti, sessioni, rinnovo delle chiavi e invio dei consumi non chiamano
  modelli.
- **Agenti autonomi**: le stime dell'agente normativo stanno nel documento 3; qui ci sono i tetti che le fanno rispettare.

## 15. Sicurezza e dati

- **Lo strato agentico non ha permessi propri.** Ogni chiamata a un'azione porta la credenziale di una persona o di un utente
  tecnico: un agente compromesso può fare al più ciò che può il suo attore. Nessuna credenziale di servizio con poteri ampi.
- **Segreti**:

| Segreto | Dove sta | Durata |
|---|---|---|
| Credenziale delegata | memoria dell'istanza | al più 15 minuti |
| Token di sessione dell'ospite | cookie `HttpOnly` del browser; nel database solo l'hash | 30 minuti senza rinnovi, 12 ore al più |
| Chiavi degli agenti | cifrate nel database dell'istanza | rinnovo programmato |
| Chiavi dei modelli | cifrate nel database dell'istanza | finché valgono |
| Segreto tra `api` e istanza, chiave di cifratura | variabili d'ambiente dell'installazione | dell'installazione |
| Token del centro | variabile d'ambiente; nel centro solo l'hash | revocabile dal centro |

- **Stessa origine, stessa zona di fiducia.** Ospite e strato agentico sono un solo prodotto: uno script ostile nel frontend
  dell'ospite potrebbe usare il pannello con la sessione della persona, come può già usare l'`api`. Per questo nessuna
  credenziale è leggibile da JavaScript, e il riquadro si può incorporare solo dalla stessa origine (`frame-ancestors 'self'`).
- **Contenuti letti dal prodotto** (testi dei documenti, campi delle anagrafiche) sono dati, mai istruzioni. Le difese sono
  strutturali: `decide` e `configure` mai offerte, scritture con conferma, `external` in coda, livelli che l'installazione può
  solo alzare.
- **Dati verso i provider.** I prompt contengono dati dei clienti finali della utility. La lista dei modelli ammessi limita a
  chi li riceve; il trattamento va dichiarato nel registro del cliente. I campi `x-sensitive` sono oscurati in passi, coda e
  log, ma il modello li vede quando servono all'azione: è un rischio dichiarato.
- **Niente filtro per azienda.** Una voce della coda la vede chi ha il permesso dell'azione, anche se lavora per un'altra
  azienda dello stesso cliente. L'esecuzione resta protetta da Odoo. È la conseguenza accettata della decisione
  sull'isolamento.
- **Traccia.** Lo storico di Odoo dice chi ha agito, persona o utente tecnico; `X-Agent-Run` lega l'azione alla run; il
  registro delle azioni dell'istanza tiene ciò che accade nello studio, con il canale «ospite».
- **Centro.** Riceve solo numeri e non può spingere nulla: l'installazione chiede, e accetta solo pacchetti firmati.
- **Log**: identificativi, codici e conteggi, come oggi. Mai credenziali, testi o contenuti.

## 16. Cosa cambia in Botcave

| Area | Cosa cambia | Dove |
|---|---|---|
| Profilo e moduli | `INSTANCE_PROFILE`; route e controlli periodici accesi per modulo | nuovo `lib/instance/`; `src/index.ts`, `routes/index.ts` |
| Marchio | catalogo del marchio; intestazione e icone neutre; nomi dal catalogo nei prompt | `components/brand/`, `components/layout/app-shell.tsx`, `embed/embed-app.tsx`, `embed/loader/`, `lib/oauth/pages.ts`, `lib/characters/instructions.ts`, `lib/run-executor.ts`, `lib/teams/turn-runner.ts` |
| Testi e lingue | catalogo dei testi con chiavi (it, en, de); codice stabile nei messaggi del server | console e pannello; `{error, code}` nelle risposte |
| Percorso di base | scelto all'avvio, non alla build | `vite.config.ts`, `App.tsx`, `lib/api-client-react/src/custom-fetch.ts`, `docker/nginx.conf.template`, `docker/web.Dockerfile` |
| Sessione dell'ospite | route `/api/host/*`; identità `host`; credenziali in memoria; controllo dell'origine | nuovo `lib/host/`; `lib/auth.ts`, `lib/users.ts` |
| Attore | identità `actor`; attore della run, del compito, dell'innesco e della conferma | `lib/tools/executor.ts`, `lib/user-tokens.ts`, `lib/run-queue.ts`, `lib/run-executor.ts`, `lib/teams/role-tools.ts`, `lib/teams/task-runner.ts`, `lib/triggers/eligibility.ts`, `lib/actions/decide.ts`, `lib/actions/proposal-exec.ts` |
| Identità degli agenti | archivio cifrato, verifica, rinnovo programmato | nuovo `lib/host/identities.ts`; studio |
| Catalogo delle azioni | tipo `action`; sincronizzazione; scioglimento di `$ref`; errori strutturati; filtro per permesso | nuovo `lib/tools/actions-sync.ts`; `lib/tools/definition.ts`, `lib/tools/executor.ts`, `routes/app-tools.ts` |
| Coda | destinatari per permesso; numerazione dell'istanza; conferma nella chat; permesso di guida delle squadre | `lib/actions/queue.ts`, `routes/pending-actions.ts`, `components/characters/lead-run-card.tsx`, `lib/teams/` |
| Account e tetti | account dell'installazione; tetto dell'organizzazione e predefinito per persona; profili dei modelli; concorrenza | `lib/ai/accounts.ts`, `lib/ai/choice.ts`, `lib/budget.ts`, `lib/lead-chat/service.ts`, `lib/fleet/policy.ts` |
| Definizioni | strato di prodotto in sola lettura, regolazioni, «Duplica come locale» | `lib/agents.ts`, `lib/teams/skills.ts`, `lib/teams/templates.ts`, `lib/triggers/service.ts` |
| Pacchetti | formato, firma, simulazione, applicazione, tre canali | nuovo `lib/packages/`; studio |
| Centro | registro, elenco dei pacchetti, consumi, «Esporta pacchetto» | nuovo `lib/distribution/` (solo `hub`); invio dall'installazione |
| Pannello | schede per profilo; messaggi nuovi; tema esplicito; sessione dell'ospite al posto di OAuth | `components/panel/tabs.ts`, `embed/protocol.ts`, `embed/theme.ts`, `embed/embed-app.tsx` |
| Studio | menu per moduli; quattro pagine nuove | `pages/`, `components/layout/` |

Ogni modifica a `lib/api-spec/openapi.yaml` rigenera il client, come sempre.

**Invariante.** Nel profilo `standalone` il comportamento è quello di oggi: le prove esistenti passano senza modificarle, e
il plugin con marchio su The Hub Up non cambia.

## 17. Contratto dell'ospite: cosa deve offrire Quadrante

| # | Cosa | Dove in utl-platform |
|---|---|---|
| 1 | I servizi `agents-db`, `agents-api`, `agents-web` nello stack, con immagini fissate per digest; variabili in `.env.example`, segreti fuori dal repository | `deploy/docker-compose.yml`, `deploy/.env.example` |
| 2 | Inoltro di `/svc/agents/` allo strato agentico; `/svc/agents/api/host/` mai inoltrato | `frontend/nginx.conf`, proxy di Vite |
| 3 | Catalogo delle azioni in formato 2: `effect` obbligatorio, `area`, `agent`, `x-sensitive`, versione del prodotto | `api/utl_api/actions/base.py`, `registry/actions.json`, il suo test |
| 4 | Sessione agentica: rotta che apre e rinnova la sessione e mette il cookie; chiusura al logout | `api` (`/auth/agent-session`, `/auth/logout`) |
| 5 | Credenziale delegata: chiave API Odoo a breve scadenza per l'utente corrente, una attiva per sessione, revocata al logout | un modulo `utl_*`, `api` |
| 6 | Due autorizzazioni nuove e i ruoli che le includono | `utl_base` |
| 7 | Utenti tecnici degli agenti con il ruolo minimo; azioni `agent.key_renew` e `agent.key_revoke` | moduli `utl_*`, `api` |
| 8 | Client del pannello: riquadro, sessione, tema dai token, contesto per pagina, contatori | `frontend/src` |
| 9 | Punti di contatto: voce «Assistente», pulsanti nelle pagine, collegamento allo studio; i loro testi nelle tre lingue | `frontend/src` |
| 10 | File del marchio dell'installazione (nomi e loghi) | `deploy/`, fuori dal codice |
| 11 | Cartella dei pacchetti agentici, montata nell'istanza; la CI li importa su un'istanza nuova | repository e CI |
| 12 | Registrazione di `X-Agent-Run` e `X-Agent` (consigliato) | `api` |
| 13 | Aggiornamento delle regole e della documentazione | `docs/README.md`, `docs/api-odoo.md` |

L'ospite ha già: errori con codici stabili, `user.whoami` con i gruppi dell'utente, marchio dell'azienda (`company.branding`).

**Per un altro ospite** il contratto è lo stesso, con i suoi mezzi: un catalogo di azioni con schemi JSON e tipo, una rotta di
sessione, una credenziale delegata a breve durata, utenti tecnici per gli agenti, il client del pannello.

## 18. Dati e migrazioni

Tutto additivo e applicato dal deploy, con i file `YYYY-MM-DD-slug.sql` di sempre. Non è previsto nessuno script `-post`.
L'elenco esatto di tabelle e colonne lo fissa il piano di ogni fase; qui i dati nuovi:

| Dato | Contenuto |
|---|---|
| Sessioni dell'ospite | utente, hash del token, autorizzazioni, lingua, scadenze. La credenziale non si salva |
| Identità `host` | valore nuovo del tipo di identità degli utenti. Oggi `users.email` è obbligatoria e unica: il piano decide come rappresentare un utente senza email |
| Identità degli agenti | codice, nome, chiave cifrata, scadenza, stato, autorizzazioni lette |
| Strumenti | tipo `action`, identità `actor`, tipo di azione e permesso dell'ospite; sull'App l'indirizzo e l'impronta del catalogo |
| Agenti e ruoli | codice dell'identità; profilo del modello |
| Coda | persona destinataria oppure permesso richiesto; numerazione dell'istanza |
| Squadre | permesso di guida |
| Definizioni | strato (`product` o `local`), pacchetto di origine; regolazioni dell'installazione |
| Pacchetti | codice, impronta, firma, origine, stato, simulazione, chi ha approvato |
| Organizzazione | tetto mensile, modelli ammessi, associazione dei profili, consumi già inviati |
| Centro (solo `hub`) | installazioni, pacchetti pubblicati, consumi ricevuti |

Variabili nuove: `INSTANCE_PROFILE`, `PUBLIC_BASE_PATH`, `ORGANIZATION_CODE`, `HOST_SLUG`, `HOST_NAME`, `HOST_API_URL`,
`HOST_SESSION_SECRET`, `BRAND_FILE`, `PACKAGES_DIR`, `PACKAGE_PUBLIC_KEY`, `HUB_URL`, `HUB_TOKEN`. Nel profilo `embedded` non
servono `GOOGLE_*`, `ALLOWED_EMAILS` né le variabili di GitHub. `CASELLO_SECRET_KEY` resta obbligatoria.

## 19. Prove

- **Invariante**: tutta la suite di oggi, senza modifiche, nel profilo `standalone`.
- **Ospite finto** per i test dell'API (`test/fake-host.ts`): catalogo, azioni con errori strutturati, `user.whoami`, rinnovo
  della chiave. Nessun Odoo nella CI di Botcave.
- **Nessun marchio**: la build `embedded` e le pagine servite non contengono le parole vietate; i prompt di sistema nemmeno.
- **Sessione**: segreto sbagliato, sessione scaduta, rinnovo, logout, richiesta che scrive senza `Origin`, credenziale mai nel
  database né nei log.
- **Attore**: la stessa azione come persona e come agente; conferma eseguita con l'identità di chi conferma; rifiuto dell'ospite
  che lascia la voce in attesa; nessun ripiego su un'altra identità.
- **Catalogo**: formato 1 e 2, `$ref` sciolti, schema ricorsivo, azione nuova in bozza, azione sparita disattivata, livelli
  dal tipo, strumento non offerto senza permesso.
- **Pacchetti**: firma valida e non valida, impronta diversa rifiutata, simulazione senza effetti, importazione ripetuta che
  non fa nulla, regolazioni e definizioni locali conservate dopo un aggiornamento.
- **Centro**: elenco, consumi senza testi né persone, token revocato.
- **Prova di flusso** (`test/embedded-flow.test.ts`, API in memoria e ospite finto): sessione → domanda all'assistente →
  lettura come la persona → scrittura preparata → conferma nella chat → esecuzione come la persona; poi un agente autonomo con
  la sua identità → voce in coda → una persona senza permesso non la vede → una con il permesso la conferma.
- **Lato Quadrante** (nei piani di utl-platform): la prova dal vivo `deploy/test-api-odoo.sh` estesa a sessione agentica,
  credenziale delegata e catalogo; lo stack completo in CI con i servizi agentici e il loro controllo di stato.

## 20. Fasi

Ogni fase è software che funziona e si prova da solo, con il suo piano.

| Fase | Contenuto | Si vede quando |
|---|---|---|
| 1. Profilo e marchio | `INSTANCE_PROFILE` e moduli; catalogo del marchio; testi in catalogo (italiano); nomi nei prompt; percorso di base all'avvio; prova «nessun marchio» | un'istanza `embedded` locale mostra pannello e studio senza marchio |
| 2. Ospite in sola lettura | sessione dell'ospite con le autorizzazioni; credenziale delegata; attore persona; tipo `action` e sincronizzazione del catalogo (nello studio si attivano i soli strumenti `read`); errori strutturati; account dell'installazione con i tetti di organizzazione e persona; schede dell'operatore. In Quadrante: servizi, inoltro, catalogo in formato 2, sessione, chiave delegata, le due autorizzazioni, client del pannello | l'assistente risponde dentro Quadrante leggendo i dati con i permessi della persona |
| 3. Scritture con conferma | strumenti `write` ed `external`; conferma nella chat; coda per permesso; esecuzione di chi conferma; proposte a più passi con `actor` | un operatore crea un cliente dall'assistente, confermando |
| 4. Autonomia | identità degli agenti e rinnovo; inneschi e squadre con `actor`; permesso di guida; concorrenza. In Quadrante: utenti tecnici e rinnovo della chiave | un agente con il suo utente tecnico lavora a orario e mette in coda le sue proposte |
| 5. Studio e tre strati | pagine nuove dello studio; strato di prodotto, regolazioni, locale; profili dei modelli | chi amministra regola un agente di prodotto e ne crea uno locale |
| 6. Pacchetti | formato, firma, simulazione, cartella del rilascio, caricamento a mano | un pacchetto del repository arriva proposto e si applica |
| 7. Centro | profilo `hub`: registro, elenco dei pacchetti, consumi, «Esporta pacchetto» | un pacchetto pubblicato arriva a un'installazione senza rilascio |
| 8. Lingue e rifiniture | inglese e tedesco; accessibilità; strumenti per area | pannello nelle tre lingue |

Dalla fase 2 lo studio è la console con il marchio neutro, aperta a chi ha «Amministrare lo strato agentico»; le definizioni di
prodotto e le regolazioni arrivano con la fase 5. Il documento 3 (agente normativo) ha bisogno delle fasi da 1 a 4; le sue
definizioni diventano un pacchetto con la fase 6.

## 21. Fuori ambito

- L'agente normativo e il censimento (documento 3); i flussi delle pratiche (documento 4).
- La voce; gli allegati nelle conversazioni con l'assistente; le notifiche fuori dal prodotto.
- Webhook in entrata, nodi e Claude Code, strumenti GitHub e collaudo dentro un'installazione: lo sviluppo di Quadrante con le
  squadre resta nel Botcave centrale, con il suo marchio.
- Più organizzazioni nella stessa istanza.
- Un gateway centrale per i modelli; la fatturazione dei consumi.
- Lettura di pagine web e PDF da parte degli agenti: in Quadrante la raccolta dei documenti è un'azione del prodotto.
- Il passaggio di The Hub Up e delle altre app al profilo `embedded`: restano sul plugin con marchio.

## 22. Punti aperti

1. **Forma del SaaS.** Se più organizzazioni condivideranno uno stack, la prima strada è un'istanza dello strato agentico per
   organizzazione anche dentro lo stack condiviso (due container piccoli e un database). L'isolamento per organizzazione dentro
   una sola istanza sarebbe un progetto a sé, con un suo documento.
2. **Chiave di firma dei pacchetti**: custodia, chi firma e rotazione. È lo stesso punto aperto del documento normativo e si
   decide una volta, prima della prima installazione presso un cliente.
3. **Superamento del tetto con la chiave nostra**: blocco fino al mese dopo, o estensione a pagamento. È una scelta
   commerciale; il design prevede il blocco.
4. **Nomi definitivi** del prodotto e dell'assistente: stanno nel file del marchio, non nel codice.
5. **Pacchetti normativi dal centro**: se e quando il canale del centro porterà anche quelli.
6. **Valori predefiniti** da confermare con i primi usi reali: tetto per persona, durata della credenziale delegata, limiti di
   concorrenza.
