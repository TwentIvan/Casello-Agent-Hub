/**
 * Codice di abbinamento di un Mac. Botcave Nodo apre ancora `/nodes/pair?code=…`, ma la pagina NON usa quel codice: un
 * estraneo potrebbe mandarne uno suo con un link e farselo approvare. L'utente scrive a mano il codice che vede sul Mac
 * (notifica di Botcave Nodo). Il parametro si toglie dall'indirizzo e non passa dal redirect del login (finirebbe nei log).
 */
export const PAIR_PATH = "/nodes/pair";

/** Alfabeto del codice, lo stesso del server: senza caratteri ambigui (0/O, 1/I/L, U). */
export const PAIR_CODE_ALPHABET = "ABCDEFGHJKMNPQRSTVWXYZ23456789";
export const PAIR_CODE_LENGTH = 8;

/** Percorso (con query) da usare come returnTo del login; per la pagina di abbinamento senza query (niente codice). */
export function returnToPath(url: URL): string {
  if (url.pathname === PAIR_PATH) return PAIR_PATH;
  return `${url.pathname}${url.search}`;
}

/** Codice scritto dall'utente, ripulito e nella forma `XXXX-XXXX` mentre lo si scrive (al più 8 caratteri dell'alfabeto). */
export function formatPairCodeInput(raw: string): string {
  const chars = [...raw.toUpperCase()].filter((c) => PAIR_CODE_ALPHABET.includes(c)).slice(0, PAIR_CODE_LENGTH);
  const clean = chars.join("");
  return clean.length > 4 ? `${clean.slice(0, 4)}-${clean.slice(4)}` : clean;
}

/** Il codice ha tutti gli 8 caratteri. */
export function isCompletePairCode(code: string): boolean {
  return formatPairCodeInput(code).replace("-", "").length === PAIR_CODE_LENGTH;
}
