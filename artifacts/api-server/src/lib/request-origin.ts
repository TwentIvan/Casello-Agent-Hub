// Origine delle richieste del browser: quali origini possono chiamare /api (CORS) e la difesa CSRF delle scritture
// autenticate con il cookie di sessione.

import type { Request } from "express";

const LOCALHOST_ORIGIN = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;
const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

export const FOREIGN_ORIGIN_MESSAGE = "richiesta da un'origine non ammessa";

/** Origine pubblica della console (PUBLIC_APP_URL), letta a ogni chiamata; undefined se manca o non è un URL. */
export function publicAppOrigin(): string | undefined {
  const raw = process.env["PUBLIC_APP_URL"];
  if (!raw) return undefined;
  try {
    return new URL(raw).origin;
  } catch {
    return undefined;
  }
}

/** In produzione solo l'origine pubblica della console; in sviluppo anche qualsiasi localhost (Vite). */
export function isAllowedOrigin(origin: string): boolean {
  if (origin === publicAppOrigin()) return true;
  return process.env["NODE_ENV"] !== "production" && LOCALHOST_ORIGIN.test(origin);
}

/**
 * Scrittura partita da una pagina che non è la console. Il cookie `SameSite=Lax` ferma gli altri siti, non le altre
 * origini dello stesso sito (le app ospiti sui sottodomini fratelli), e CORS non ferma le richieste senza preflight
 * (form, POST senza corpo): toglie solo gli header della risposta. Decide `Origin` quando c'è; senza, `Sec-Fetch-Site`
 * (che il browser imposta da sé e uno script non può falsificare). Un client non browser non manda nessuno dei due e passa.
 */
export function isForeignWrite(req: Request): boolean {
  if (READ_METHODS.has(req.method)) return false;
  const origin = req.headers.origin;
  if (typeof origin === "string") return !isAllowedOrigin(origin);
  const site = req.headers["sec-fetch-site"];
  return typeof site === "string" && site !== "same-origin" && site !== "none";
}
