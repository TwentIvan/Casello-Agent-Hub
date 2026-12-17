import type { CiSnapshot, RepoRef } from "./github-git";
import { checkRunAnnotations, failedJobLogTail, failedJobSteps } from "./github-git";
import { failedChecks } from "./ci-state";

/**
 * CI fallita per la rete o il runner, prima dei test: si può rilanciare senza toccare il codice. Nel dubbio la risposta è no
 * (la CI resta rossa e la corregge la squadra).
 */

/** Passi di preparazione: installazione dei pacchetti, checkout, strumenti. Un test che cade per la rete non vi rientra. */
const SETUP_STEP_RE =
  /^(?:set up job|initialize containers)$|\b(?:npm|pnpm|yarn|bun) (?:ci|install|i|add)\b|\bpip3? install\b|\bplaywright install\b|\bapt(?:-get)? (?:install|update)\b|\b(?:actions\/)?(?:checkout|cache)(?:@|$)|\bsetup-[a-z]+(?:@|$)|\binstall(?:a|azione)?\b.*\b(?:dependencies|dipendenze|packages|pacchetti)\b/i;

const NETWORK_RE =
  /\b(?:EIDLETIMEOUT|ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|ERR_SOCKET_TIMEOUT|ERR_PNPM_META_FETCH_FAIL)\b|socket hang up|network (?:timeout|is unreachable)|idle timeout reached|temporary failure in name resolution|could not resolve host|connection (?:timed out|reset by peer)|\b50[234] (?:bad gateway|service unavailable|gateway time-?out)/i;

const RUNNER_LOST_RE = /runner has received a shutdown signal|lost communication with the server|runner .* did not connect|job was not acquired by runner/i;

export const isSetupStep = (name: string) => SETUP_STEP_RE.test(name);
export const isNetworkFailure = (log: string) => NETWORK_RE.test(log);
export const isRunnerLost = (text: string) => RUNNER_LOST_RE.test(text);

const MAX_CHECKS = 5;

/** Esecuzioni da rilanciare, oppure null se anche un solo fallimento non è di rete o del runner. Può lanciare errori di GitHub. */
export async function retryableRuns(r: RepoRef, s: CiSnapshot): Promise<number[] | null> {
  if (s.statuses.some((x) => x.state === "failure" || x.state === "error")) return null;
  const failed = failedChecks(s);
  if (failed.length === 0 || failed.length > MAX_CHECKS) return null;
  const runs = new Set<number>();
  for (const c of failed) {
    // Annullata o in attesa di approvazione: l'ha deciso una persona
    if (c.conclusion !== "failure" || c.jobId === null || c.runId === null) return null;
    const notes = await checkRunAnnotations(r, c.id, 20);
    if (!notes.some((a) => isRunnerLost(a.message))) {
      const steps = await failedJobSteps(r, c.jobId);
      if (steps.length === 0 || !steps.every(isSetupStep)) return null;
      if (!isNetworkFailure(await failedJobLogTail(r, c.jobId))) return null;
    }
    runs.add(c.runId);
  }
  return [...runs];
}
