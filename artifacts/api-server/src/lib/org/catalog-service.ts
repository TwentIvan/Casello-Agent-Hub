import type { Request, Response } from "express";
import { orgActor } from "../auth";
import type { OrgActor } from "./types";

// Forma comune delle scritture sui cataloghi (spec organizzazioni §6.2): ogni route di catalogo con azione `edit` chiama
// una funzione di servizio `(ctx) → CatalogResult` che la stessa route e l'esecuzione delle proposte dei membri
// (lib/org/catalog-proposals.ts) condividono. Nessuna richiesta HTTP interna: la proposta approvata rifà la stessa
// chiamata con l'admin come attore.

export interface CatalogCtx {
  /** Chi esegue: l'utente della richiesta, oppure l'admin che approva la proposta. */
  actor: OrgActor;
  /** Parametri del percorso, come stringhe (si validano nel servizio). */
  params: Record<string, string>;
  /** Corpo della richiesta (si valida nel servizio). */
  body: unknown;
}

/** Esito di una scrittura: stato HTTP e corpo (assente = risposta vuota, es. 204). */
export interface CatalogResult {
  status: number;
  body?: unknown;
  /**
   * Fatti per il registro delle azioni (solo booleani scelti dal servizio, mai valori), es. un segreto cancellato: la
   * route li lascia in `res.locals.auditFacts` e `extract` di `lib/audit/actions.ts` li legge.
   */
  audit?: Record<string, boolean>;
}

export type CatalogService = (ctx: CatalogCtx) => Promise<CatalogResult>;

export const done = (body: unknown, status = 200): CatalogResult => ({ status, body });
export const failed = (status: number, error: string): CatalogResult => ({ status, body: { error } });

/** Contesto di una richiesta Express: attore da `req.auth`, parametri e corpo così come sono arrivati. */
export function ctxOf(req: Request): CatalogCtx {
  const params: Record<string, string> = {};
  for (const [k, v] of Object.entries(req.params ?? {})) params[k] = Array.isArray(v) ? String(v[0]) : String(v);
  return { actor: orgActor(req), params, body: req.body };
}

export function sendResult(res: Response, result: CatalogResult): void {
  res.status(result.status);
  if (result.audit) res.locals["auditFacts"] = result.audit;
  if (result.body === undefined) res.end();
  else res.json(result.body);
}

/** Handler Express che esegue un servizio di catalogo con il contesto della richiesta. */
export function serve(service: CatalogService) {
  return async (req: Request, res: Response): Promise<void> => {
    sendResult(res, await service(ctxOf(req)));
  };
}

/** Messaggio d'errore di un esito non riuscito (per le voci delle proposte), o null. */
export function resultError(result: CatalogResult): string | null {
  const body = result.body as { error?: unknown } | undefined;
  return typeof body?.error === "string" ? body.error : null;
}
