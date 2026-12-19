import { accountSection } from "./account-sections";

/** Una tappa del percorso mostrato nella barra in alto: l'ultima è la pagina corrente e non ha indirizzo. */
export interface Crumb {
  label: string;
  href?: string;
}

/** Nomi delle sezioni: gli stessi del menu, così percorso, menu e titolo del browser dicono la stessa cosa. */
export const SECTION_LABELS = {
  home: "Oggi",
  pending: "Da confermare",
  teams: "Squadre",
  runs: "Run",
  apps: "App",
  agents: "Agenti",
  fleet: "Flotta",
  teamTemplates: "Modelli di squadra",
  skills: "Skill",
  models: "Catalogo modelli",
  account: "Account",
} as const;

const SECTIONS: Record<string, string> = {
  teams: SECTION_LABELS.teams,
  "pending-actions": SECTION_LABELS.pending,
  runs: SECTION_LABELS.runs,
  apps: SECTION_LABELS.apps,
  agents: SECTION_LABELS.agents,
  fleet: SECTION_LABELS.fleet,
  skills: SECTION_LABELS.skills,
  "team-templates": SECTION_LABELS.teamTemplates,
  models: SECTION_LABELS.models,
  account: SECTION_LABELS.account,
  alfred: "Alfred",
};

/** Nome provvisorio di una scheda, finché la pagina non dichiara quello vero (`usePageCrumbs`). */
const DETAIL_LABELS: Record<string, (id: string) => string> = {
  teams: (id) => `Squadra #${id}`,
  runs: (id) => `Run #${id}`,
  apps: (id) => `App #${id}`,
  agents: (id) => `Agente #${id}`,
  skills: (id) => id,
  "team-templates": (id) => (id === "new" ? "Nuovo modello" : `Modello #${id}`),
};

const NOT_FOUND: Crumb[] = [{ label: "Pagina non trovata" }];

/**
 * Percorso ricavato dal solo indirizzo: vale subito, prima che la pagina abbia letto i dati. Le schede lo sostituiscono
 * con i nomi veri (app, squadra, agente) appena li conoscono.
 */
export function crumbsFromPath(path: string): Crumb[] {
  const parts = path.split("?")[0].split("#")[0].split("/").filter(Boolean);
  if (parts.length === 0) return [{ label: SECTION_LABELS.home }];
  const [section, id, sub, subId] = parts;

  if (section === "analyses" && id && parts.length === 2) {
    return [{ label: SECTION_LABELS.apps, href: "/apps" }, { label: `Analisi #${id}` }];
  }
  if (section === "nodes" && id === "pair" && parts.length === 2) {
    return [{ label: SECTION_LABELS.account, href: "/account" }, { label: "Collega un Mac" }];
  }

  const sectionLabel = SECTIONS[section];
  if (!sectionLabel) return NOT_FOUND;
  if (parts.length === 1) return [{ label: sectionLabel }];

  if (section === "account") {
    // Le sottopagine di Account hanno un nome fisso, non un oggetto da leggere
    const page = parts.length === 2 ? accountSection(id) : null;
    return page ? [{ label: sectionLabel, href: "/account" }, { label: page.label }] : NOT_FOUND;
  }

  const detail = DETAIL_LABELS[section];
  if (!detail) return NOT_FOUND;
  const root: Crumb = { label: sectionLabel, href: `/${section}` };
  if (parts.length === 2) return [root, { label: detail(id) }];

  if (section === "apps") {
    const app: Crumb = { label: detail(id), href: `/apps/${id}` };
    if (sub === "plan" && parts.length === 3) return [root, app, { label: "Piano" }];
    if (sub === "bugs" && subId && parts.length === 4) return [root, app, { label: `Segnalazione #${subId}` }];
  }
  return NOT_FOUND;
}

/** Titolo della scheda del browser: la pagina corrente, poi il prodotto. La pagina iniziale è solo «Botcave». */
export function documentTitle(crumbs: Crumb[]): string {
  const last = crumbs.at(-1)?.label.trim();
  if (!last || (crumbs.length === 1 && last === SECTION_LABELS.home)) return "Botcave";
  return `${last} · Botcave`;
}

/** La tappa a cui torna il pulsante «indietro» della barra sugli schermi stretti: l'ultima con un indirizzo. */
export function parentCrumb(crumbs: Crumb[]): Crumb | null {
  for (let i = crumbs.length - 2; i >= 0; i--) {
    if (crumbs[i].href) return crumbs[i];
  }
  return null;
}
