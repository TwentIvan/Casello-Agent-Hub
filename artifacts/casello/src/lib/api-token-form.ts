// Logica pura del dialogo «Nuovo token» (Account → Token personali): ambiti scelti e corpo della richiesta.
// Un token con l'ambito runs va legato a un'App dell'organizzazione attiva: senza App il server risponde 400.

import type { ApiTokenCreate, ApiTokenScope } from "@workspace/api-client-react";

export const TOKEN_MAX_DAYS = 90;
export const TOKEN_MAX_NAME = 100;
export const TOKEN_SCOPE_ORDER: ApiTokenScope[] = ["mcp", "api:read", "api:write", "runs", "agent"];

export interface TokenScopeChoice {
  mcp: boolean;
  read: boolean;
  write: boolean;
  runs: boolean;
  agent: boolean;
}

/** Ambiti scelti, nell'ordine fisso: la scrittura comprende la lettura, l'ambito agent è esclusivo. */
export function tokenScopes(choice: TokenScopeChoice): ApiTokenScope[] {
  return TOKEN_SCOPE_ORDER.filter((scope) => {
    if (choice.agent) return scope === "agent";
    if (scope === "agent") return false;
    if (scope === "mcp") return choice.mcp;
    if (scope === "api:read") return choice.read || choice.write;
    if (scope === "api:write") return choice.write;
    return choice.runs;
  });
}

/**
 * Corpo di `POST /api/account/tokens`, oppure null se il modulo non è completo: nome 1..100 caratteri, giorni interi 1..90,
 * almeno un ambito e, con l'ambito runs, l'App scelta (id come testo della tendina, "" = nessuna). Senza runs l'App non va
 * mai nel corpo (il server la rifiuterebbe).
 */
export function tokenCreateBody(input: { name: string; days: number; scopes: ApiTokenScope[]; appId: string }): ApiTokenCreate | null {
  const name = input.name.trim();
  if (name.length === 0 || name.length > TOKEN_MAX_NAME) return null;
  if (!Number.isInteger(input.days) || input.days < 1 || input.days > TOKEN_MAX_DAYS) return null;
  if (input.scopes.length === 0) return null;
  const body: ApiTokenCreate = { name, expiresInDays: input.days, scopes: input.scopes };
  if (!input.scopes.includes("runs")) return body;
  const appId = Number(input.appId);
  if (input.appId === "" || !Number.isInteger(appId) || appId <= 0) return null;
  return { ...body, appId };
}
