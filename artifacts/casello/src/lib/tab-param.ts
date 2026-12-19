// La scheda aperta di una pagina sta nell'indirizzo (`?scheda=codice`): si può linkare, e il ritorno indietro la ritrova.

export const TAB_PARAM = "scheda";

/** La scheda chiesta dall'indirizzo, se è tra quelle della pagina; altrimenti la prima. */
export function readTab<T extends string>(search: string, tabs: readonly T[]): T {
  const value = new URLSearchParams(search).get(TAB_PARAM);
  return tabs.find((tab) => tab === value) ?? tabs[0];
}

/** L'indirizzo della pagina con quella scheda: la prima non ha parametro. Gli altri parametri restano. */
export function tabHref<T extends string>(path: string, search: string, tab: T, tabs: readonly T[]): string {
  const params = new URLSearchParams(search);
  if (tab === tabs[0]) params.delete(TAB_PARAM);
  else params.set(TAB_PARAM, tab);
  const query = params.toString();
  return query ? `${path}?${query}` : path;
}
