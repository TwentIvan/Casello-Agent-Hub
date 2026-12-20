import type { Request } from "express";

/**
 * Il Responsabile di Botcave (token d'ambito `agent`) non concede il merge: un ruolo che prima non aveva `code: merge`
 * non lo riceve con quel token (un merge su `main` è un deploy in produzione). Lo concede solo l'utente. Vale per ogni
 * strada che scrive i ruoli: creazione e salvataggio di squadre e modelli di squadra, aggiornamenti dal modello.
 */
export const AGENT_MERGE_DENIED = "il token non ha l'ambito per questa operazione: solo l'utente concede il merge a un ruolo";

type RoleCodes = readonly { key: string; code?: string | null }[];

/** La richiesta arriva con un token d'ambito `agent`. */
export function isAgentRequest(req: Request): boolean {
  return req.auth?.kind === "token" && req.auth.scopes.includes("agent");
}

/** Vero se `roles` dà `code: merge` a un ruolo (per chiave) che in `previous` non l'aveva. */
export function grantsMerge(roles: RoleCodes, previous: RoleCodes): boolean {
  const had = new Set(previous.filter((r) => r.code === "merge").map((r) => r.key));
  return roles.some((r) => r.code === "merge" && !had.has(r.key));
}

export function mergeGrantAllowed(req: Request, roles: RoleCodes | undefined, previous: RoleCodes): boolean {
  if (!isAgentRequest(req) || !roles) return true;
  return !grantsMerge(roles, previous);
}
