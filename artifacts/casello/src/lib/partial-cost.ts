import { formatCost } from "./format";

// Costo parziale di run, compiti e turni del capo (`costPartial`): l'importo salvato è un minimo, perché una chiamata
// non aveva prezzo o è stata interrotta in volo. Diverso dal costo null («senza prezzo»), che non ha un importo.

/** Testo del tooltip accanto a un costo che è un minimo. */
export const PARTIAL_COST_TITLE = "Costo parziale: una chiamata non aveva prezzo o è stata interrotta";

export interface ExecutionCost {
  /** Testo da mostrare: l'importo, l'importo con «(minimo)», o «senza prezzo» senza importo. */
  text: string;
  /** Vero se l'importo è un minimo: va mostrato con il tooltip `PARTIAL_COST_TITLE`. */
  partial: boolean;
}

/**
 * Costo di una run, di un compito o di un turno: come `formatCost`, ma un importo con `costPartial` diventa
 * «0,0123 $ (minimo)». Null se non c'è nulla da mostrare (nessun importo né token).
 */
export function formatExecutionCost(costUsd: number | null | undefined, tokens: number, costPartial: boolean): ExecutionCost | null {
  const text = formatCost(costUsd, tokens);
  if (text === null) return null;
  const partial = costPartial && costUsd != null;
  return { text: partial ? `${text} (minimo)` : text, partial };
}

/** Frase per il riepilogo della spesa: quante esecuzioni del mese hanno un costo parziale (vuota se nessuna). */
export function partialCostNote(count: number): string {
  if (count <= 0) return "";
  return count === 1
    ? " Un'esecuzione ha un costo parziale: conta solo il minimo noto."
    : ` ${count} esecuzioni hanno un costo parziale: contano solo il minimo noto.`;
}
