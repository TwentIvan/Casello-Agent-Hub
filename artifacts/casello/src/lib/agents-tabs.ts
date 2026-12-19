// Schede della pagina «Agenti» («Elenco» e «Salute»): la scheda aperta sta nell'indirizzo. Funzioni pure.

export type AgentsTab = "list" | "health";

/** Parametro della query che dice la scheda aperta; senza, vale «Elenco». */
export const AGENTS_TAB_PARAM = "scheda";
const HEALTH_VALUE = "salute";

/** Indirizzo della scheda «Salute»: ci arrivano i link e i segnalibri della vecchia pagina «Flotta». */
export const AGENTS_HEALTH_HREF = `/agents?${AGENTS_TAB_PARAM}=${HEALTH_VALUE}`;

/** Scheda aperta dalla query string (con o senza «?»): `scheda=salute` = Salute, ogni altro valore = Elenco. */
export function agentsTabFromSearch(search: string): AgentsTab {
  return new URLSearchParams(search).get(AGENTS_TAB_PARAM) === HEALTH_VALUE ? "health" : "list";
}

/** Indirizzo della pagina con la scheda indicata; gli altri parametri della query restano. «Elenco» non scrive il parametro. */
export function agentsTabHref(tab: AgentsTab, search = ""): string {
  const params = new URLSearchParams(search);
  params.delete(AGENTS_TAB_PARAM);
  if (tab === "health") params.set(AGENTS_TAB_PARAM, HEALTH_VALUE);
  const query = params.toString();
  return query ? `/agents?${query}` : "/agents";
}

/**
 * Motivo del LED sulla linguetta «Salute», o null se non va mostrato. `failing` è il numero di agenti che falliscono
 * quando è noto (scheda «Salute» aperta), altrimenti null o undefined: non si chiede al server solo per il LED.
 */
export function healthTabAlert(input: { fleetPaused: boolean | undefined; failing: number | null | undefined }): string | null {
  const parts: string[] = [];
  if (input.fleetPaused) parts.push("flotta in pausa");
  const failing = input.failing ?? 0;
  if (failing > 0) parts.push(failing === 1 ? "1 agente fallisce" : `${failing} agenti falliscono`);
  return parts.length === 0 ? null : parts.join(" · ");
}
