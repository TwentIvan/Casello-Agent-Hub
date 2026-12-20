import type { TeamReadiness, TeamReadinessRole } from "@workspace/api-client-react";

/**
 * La carta «Pronta a lavorare» compare solo se il server elenca almeno un ruolo: quelli sul Mac o con il codice (anche
 * pronti) e, degli altri, quelli con un problema di modello. Una squadra senza nulla da segnalare non la mostra.
 */
export function showReadiness(readiness: TeamReadiness | undefined): readiness is TeamReadiness {
  return readiness !== undefined && readiness.roles.length > 0;
}

/** LED di un ruolo: rosso con un errore, giallo con soli avvisi, verde senza problemi. */
export function roleLed(role: TeamReadinessRole): "ok" | "ask" | "ko" {
  if (role.problems.some((p) => p.level === "error")) return "ko";
  return role.problems.length > 0 ? "ask" : "ok";
}

/** Problemi che impediscono ai ruoli di lavorare (solo `error`), nell'ordine dei ruoli. */
export function blockingProblems(readiness: TeamReadiness): { roleName: string; message: string }[] {
  return readiness.roles.flatMap((role) =>
    role.problems.filter((p) => p.level === "error").map((p) => ({ roleName: role.roleName, message: p.message })),
  );
}

export function activateLabel(readiness: TeamReadiness | undefined): "Attiva" | "Attiva comunque" {
  return readiness && blockingProblems(readiness).length > 0 ? "Attiva comunque" : "Attiva";
}
