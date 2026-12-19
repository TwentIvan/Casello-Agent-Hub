import type { QueuedAction } from "@workspace/api-client-react";

/** Esito di una voce dopo «Approva»: la richiesta riesce (200) anche quando l'esecuzione fallisce. */
export interface ApprovalOutcome {
  /** L'esecuzione è fallita: l'avviso va in tono d'errore. */
  failed: boolean;
  /** Testo da mostrare sotto il titolo: l'errore se è fallita, altrimenti il risultato. */
  description: string | undefined;
}

export function approvalOutcome(saved: Pick<QueuedAction, "status" | "result" | "errorMessage">): ApprovalOutcome {
  const failed = saved.status === "failed" || !!saved.errorMessage;
  const description = failed ? (saved.errorMessage ?? saved.result) : saved.result;
  return { failed, description: description ?? undefined };
}

/** Serve il token dell'utente per approvare e non è ancora stato scritto (gli spazi non contano). */
export function userTokenMissing(needsToken: boolean, userToken: string): boolean {
  return needsToken && userToken.trim() === "";
}
