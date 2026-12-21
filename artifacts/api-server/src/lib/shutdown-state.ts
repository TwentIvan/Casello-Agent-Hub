// Stato «in spegnimento» del processo (revisione B1, punto 2). Lo accende il gestore di SIGTERM e SIGINT (`lib/shutdown.ts`);
// lo leggono i punti che prendono lavoro da eseguire qui (turni del capo, compiti cloud, messaggi in coda delle chat): in
// spegnimento il lavoro resta in coda nel DB e lo prende il container nuovo. Modulo senza dipendenze, così lo importano tutti
// senza cicli. Solo in memoria.

let shuttingDown = false;

/** Vero dopo SIGTERM o SIGINT: questo processo non prende più lavoro nuovo. */
export function isShuttingDown(): boolean {
  return shuttingDown;
}

/** Accende lo stato (una volta sola: non si spegne più). */
export function markShuttingDown(): void {
  shuttingDown = true;
}

/** Solo per i test: rimette il processo in servizio. */
export function resetShuttingDownForTests(): void {
  shuttingDown = false;
}
