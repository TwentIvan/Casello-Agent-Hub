import dns from "node:dns";
import { isIP } from "node:net";
import { Agent, buildConnector, fetch as undiciFetch } from "undici";
import { isInternalHostname, isLoopback, isPublicIp, testLoopbackAllowed } from "../ai/providers";
import { logger } from "../logger";

/**
 * Politica di rete per gli indirizzi delle App (spec delle organizzazioni, §6.4): mai loopback, link-local,
 * metadati o reti private, salvo gli host di `APP_INTERNAL_HOSTS`. Vale al salvataggio (`checkAppAddress`, senza
 * DNS) e a ogni connessione (`appFetch`: l'indirizzo risolto si ricontrolla e il socket si collega proprio a quello,
 * come `guardedLookup` di `lib/oauth/clients.ts`).
 */

export const APP_NETWORK_MESSAGES = {
  notAllowed:
    "indirizzo dell'app non ammesso: rete privata, loopback o metadati (gli host interni vanno in APP_INTERNAL_HOSTS)",
} as const;

/**
 * Motivo del rifiuto, solo per il log: IP letterale non ammesso, nome che risolve verso indirizzi non ammessi, nome
 * senza indirizzi.
 */
export type AppNetworkReason = "ip_not_allowed" | "resolved_not_allowed" | "no_address";

/**
 * Connessione verso un indirizzo che la politica di rete delle App non ammette. Il messaggio è sempre fisso; host e
 * motivo servono solo al log (`logAppNetworkBlock`), mai alle risposte né al modello. L'indirizzo risolto non c'è.
 */
export class AppNetworkError extends Error {
  readonly host: string;
  readonly reason: AppNetworkReason;
  constructor(host: string, reason: AppNetworkReason) {
    super(APP_NETWORK_MESSAGES.notAllowed);
    this.name = "AppNetworkError";
    this.host = host;
    this.reason = reason;
  }
}

/**
 * Verifica un indirizzo dell'app (baseUrl, internalBaseUrl, mcpUrl): http/https, niente credenziali, query o
 * frammento. Restituisce l'URL o il motivo (in italiano) per cui non è valido. Usata dall'esecutore, dal controllo di
 * rete e dalle route delle app, così le regole sono le stesse al salvataggio.
 */
export function parseAppBaseUrl(raw: string): { ok: true; url: URL } | { ok: false; error: string } {
  let base: URL;
  try {
    base = new URL(raw.trim());
  } catch {
    return { ok: false, error: "indirizzo dell'app non valido" };
  }
  if (base.protocol !== "http:" && base.protocol !== "https:") {
    return { ok: false, error: "indirizzo dell'app non valido: serve http o https" };
  }
  // Un "?" o "#" finali lasciano search/hash vuoti ma restano nel testo
  if (base.search || base.hash || base.username || base.password || /[?#]/.test(raw)) {
    return { ok: false, error: "indirizzo dell'app non valido: niente credenziali, query o frammento" };
  }
  return { ok: true, url: base };
}

/** Valore di `APP_INTERNAL_HOSTS` quando la variabile non è impostata (l'API che chiama sé stessa: App 4). */
const DEFAULT_INTERNAL_HOSTS = "localhost:3000";

/** Nome normalizzato: minuscolo, senza parentesi degli IPv6 né punto finale. */
function normalizeHost(host: string): string {
  return host.trim().replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
}

/** Chiave `host:porta` (IPv6 tra parentesi quadre) usata da `appInternalHosts`. */
function hostKey(host: string, port: number): string {
  const h = normalizeHost(host);
  return `${isIP(h) === 6 ? `[${h}]` : h}:${port}`;
}

function validPort(raw: string): number | null {
  if (!/^\d{1,5}$/.test(raw)) return null;
  const n = Number(raw);
  return n >= 1 && n <= 65535 ? n : null;
}

/** Legge `APP_INTERNAL_HOSTS`: voci ammesse normalizzate `host:porta` e voci scartate perché malformate. */
function parseInternalHosts(): { hosts: Set<string>; discarded: string[] } {
  const raw = process.env["APP_INTERNAL_HOSTS"] ?? DEFAULT_INTERNAL_HOSTS;
  const hosts = new Set<string>();
  const discarded: string[] = [];
  for (const entry of raw.split(",")) {
    const e = entry.trim();
    if (!e) continue;
    const m = /^(\[[^\]]+\]|[^:[\]]+):(\d+)$/.exec(e);
    const port = m ? validPort(m[2]!) : null;
    const host = m ? normalizeHost(m[1]!) : "";
    if (port === null || !host) discarded.push(e);
    else hosts.add(hostKey(host, port));
  }
  return { hosts, discarded };
}

/**
 * Host interni ammessi, come voci normalizzate `host:porta`. `APP_INTERNAL_HOSTS` è un elenco `host:porta` separato da
 * virgole, letto a ogni chiamata: non impostata = `localhost:3000`, stringa vuota = nessuno. Le voci senza una porta
 * valida si scartano (la porta effettiva dell'indirizzo, 80/443 se assente, va confrontata esattamente).
 */
export function appInternalHosts(): Set<string> {
  return parseInternalHosts().hosts;
}

/** Voci di `APP_INTERNAL_HOSTS` scartate perché malformate: si segnalano nel log all'avvio. */
export function discardedInternalHosts(): string[] {
  return parseInternalHosts().discarded;
}

function isInternalHost(host: string, port: number): boolean {
  return appInternalHosts().has(hostKey(host, port));
}

/** IP ammesso a connessione: pubblico, oppure loopback con la deroga dei test. */
function ipAllowed(ip: string): boolean {
  return isPublicIp(ip) || (testLoopbackAllowed() && isLoopback(ip));
}

/**
 * Controllo dell'indirizzo di un'App al salvataggio: null se ammesso, altrimenti il messaggio fisso. Rifiuta gli IP
 * letterali non pubblici e i nomi interni (`localhost`, `*.localhost`, etichetta singola, `.local`, `.internal`,
 * `metadata.google.internal`), salvo `host:porta` in `APP_INTERNAL_HOSTS` o il loopback con la deroga dei test.
 * Nessuna risoluzione DNS: un nome pubblico che risolve verso la rete privata lo ferma `appFetch` alla connessione.
 * Un indirizzo non valido restituisce il messaggio di `parseAppBaseUrl`.
 */
export function checkAppAddress(raw: string): string | null {
  const parsed = parseAppBaseUrl(raw);
  if (!parsed.ok) return parsed.error;
  const url = parsed.url;
  // Il parser WHATWG normalizza già gli IPv4 (2130706433, 0x7f000001 → 127.0.0.1) e mette gli IPv6 tra []
  const host = normalizeHost(url.hostname);
  if (!host) return APP_NETWORK_MESSAGES.notAllowed;
  const port = url.port ? Number(url.port) : url.protocol === "https:" ? 443 : 80;
  if (isInternalHost(host, port)) return null;
  if (testLoopbackAllowed() && isLoopback(host)) return null;
  if (isIP(host)) return isPublicIp(host) ? null : APP_NETWORK_MESSAGES.notAllowed;
  if (isInternalHostname(host) || host === "metadata.google.internal") return APP_NETWORK_MESSAGES.notAllowed;
  return null;
}

/**
 * Filtro di rete per l'indirizzo dell'OpenAPI, che può avere una query (il formato lo controlla chi salva): si guarda
 * solo l'origine. Null se ammesso o se l'indirizzo non si legge come http/https.
 */
export function checkAppOpenapiAddress(raw: string): string | null {
  let origin: string;
  try {
    const url = new URL(raw.trim());
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    origin = url.origin;
  } catch {
    return null;
  }
  return checkAppAddress(origin);
}

type Resolver = (host: string, opts: dns.LookupAllOptions) => Promise<dns.LookupAddress[]>;
type LookupCallback = (err: Error | null, address?: string | dns.LookupAddress[], family?: number) => void;

/** Opzioni del lookup con la porta della richiesta, che Node non passa: la aggiunge il connettore di `appFetch`. */
export type AppLookupOptions = dns.LookupOptions & { port?: number };

/**
 * Funzione `lookup` per il socket, come `guardedLookup` ma con la porta della richiesta (`options.port`): con
 * `host:porta` in `APP_INTERNAL_HOSTS` ammette qualunque indirizzo; altrimenti TUTTI gli indirizzi risolti devono essere
 * pubblici (o loopback con la deroga dei test). Il socket riceve proprio gli indirizzi verificati (niente seconda
 * risoluzione: nessun DNS rebinding). Un rifiuto è un `AppNetworkError`.
 */
export function appLookup(resolve: Resolver = (h, o) => dns.promises.lookup(h, o)) {
  return (host: string, options: AppLookupOptions, cb: LookupCallback): void => {
    const internal = options?.port !== undefined && isInternalHost(host, options.port);
    resolve(host, { all: true, family: options?.family, hints: options?.hints }).then(
      (addrs) => {
        if (addrs.length === 0) {
          cb(new AppNetworkError(normalizeHost(host), "no_address"));
          return;
        }
        if (!internal && !addrs.every((a) => ipAllowed(a.address))) {
          cb(new AppNetworkError(normalizeHost(host), "resolved_not_allowed"));
          return;
        }
        if (options?.all) cb(null, addrs);
        else cb(null, addrs[0]!.address, addrs[0]!.family);
      },
      (err: unknown) => cb(err instanceof Error ? err : new Error("risoluzione del nome non riuscita")),
    );
  };
}

/**
 * Connettore di undici: gli IP letterali non passano dal lookup, quindi si controllano qui; per i nomi il lookup
 * riceve la porta effettiva della richiesta.
 */
function appConnector(): buildConnector.connector {
  const lookup = appLookup();
  const connectors = new Map<number, buildConnector.connector>();
  const connectorFor = (port: number): buildConnector.connector => {
    let c = connectors.get(port);
    if (!c) {
      c = buildConnector({
        lookup: (host: string, options: dns.LookupOptions, cb: LookupCallback) => lookup(host, { ...options, port }, cb),
      } as buildConnector.BuildOptions);
      connectors.set(port, c);
    }
    return c;
  };
  return (options, callback) => {
    const port = options.port ? Number(options.port) : options.protocol === "https:" ? 443 : 80;
    const host = normalizeHost(options.hostname);
    if (isIP(host) && !isInternalHost(host, port) && !ipAllowed(host)) {
      callback(new AppNetworkError(host, "ip_not_allowed"), null);
      return;
    }
    return connectorFor(port)(options, callback);
  };
}

const appAgent = new Agent({ connect: appConnector() });

/**
 * Errore dovuto alla politica di rete, anche avvolto (undici lo mette nella `cause` di un TypeError «fetch failed»,
 * l'SDK MCP può avvolgerlo a sua volta). Null se l'errore è di altro tipo.
 */
export function appNetworkCause(err: unknown): AppNetworkError | null {
  let cur: unknown = err;
  for (let i = 0; i < 8 && cur instanceof Error; i++) {
    if (cur instanceof AppNetworkError) return cur;
    cur = (cur as Error & { cause?: unknown }).cause;
  }
  return null;
}

/**
 * `fetch` per le chiamate alle App: come quello globale (i chiamanti scelgono redirect, timeout e corpo), ma ogni
 * connessione passa dalla politica di rete. Un indirizzo non ammesso rifiuta con `AppNetworkError`.
 */
export const appFetch: typeof fetch = async (input, init) => {
  try {
    const res = await undiciFetch(
      input as Parameters<typeof undiciFetch>[0],
      { ...(init as Parameters<typeof undiciFetch>[1]), dispatcher: appAgent },
    );
    return res as unknown as Response;
  } catch (err) {
    throw appNetworkCause(err) ?? err;
  }
};

/** Log di un rifiuto della politica di rete: solo id dell'App (se noto), host e motivo. */
export function logAppNetworkBlock(err: AppNetworkError, appId?: number | null): void {
  logger.warn(
    { ...(appId != null ? { appId } : {}), host: err.host, reason: err.reason },
    "Chiamata a un'App bloccata dal filtro di rete",
  );
}
