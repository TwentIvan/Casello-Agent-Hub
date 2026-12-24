import { afterAll, beforeAll } from "vitest";

/**
 * I server di prova (finto provider, finte App, finti server MCP) ascoltano su 127.0.0.1, che il filtro di rete delle
 * App (`lib/tools/app-network.ts`) e `validateBaseUrl` dei provider rifiutano: i test che ci parlano attivano la deroga
 * `CASELLO_TEST_ALLOW_LOOPBACK` (ignorata con `NODE_ENV=production`). Restituisce la funzione che ripristina il valore
 * precedente.
 */
export function allowTestLoopback(): () => void {
  const previous = process.env["CASELLO_TEST_ALLOW_LOOPBACK"];
  process.env["CASELLO_TEST_ALLOW_LOOPBACK"] = "1";
  return () => {
    if (previous === undefined) delete process.env["CASELLO_TEST_ALLOW_LOOPBACK"];
    else process.env["CASELLO_TEST_ALLOW_LOOPBACK"] = previous;
  };
}

/** Deroga del loopback per tutto il file di test (o il `describe` in cui si chiama). */
export function useTestLoopback(): void {
  let restore: (() => void) | undefined;
  beforeAll(() => {
    restore = allowTestLoopback();
  });
  afterAll(() => {
    restore?.();
  });
}
