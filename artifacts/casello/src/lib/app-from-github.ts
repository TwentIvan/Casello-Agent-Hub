// Nuova app da un repository GitHub (onboarding guidato, issue #111): valori proposti dal repository scelto.
import type { App, GithubRepo } from "@workspace/api-client-react";
import { DEFAULT_BASE_DOMAIN } from "./app-bootstrap";

/** Chiave stabile di un repository nell'elenco: lo stesso nome può comparire in più installazioni. */
export function repoKey(repo: Pick<GithubRepo, "installationId" | "fullName">): string {
  return `${repo.installationId}:${repo.fullName}`;
}

/** Nome proposto dal repository: `TwentIvan/the-hub-up` → «The Hub Up». */
export function appNameFromRepo(fullName: string): string {
  const repo = fullName.split("/").pop() ?? "";
  return repo
    .split(/[-_.\s]+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");
}

/** Slug che il server darà all'app (stessa regola di `slugBase` in `api-server/src/lib/slug.ts`; se è già preso aggiunge `-<id>`). */
export function slugPreview(name: string): string {
  const slug = name
    .replace(/[^a-zA-Z0-9]+/g, "-")
    .toLowerCase()
    .replace(/^-+|-+$/g, "");
  return slug || "app";
}

/** Base URL proposta: `https://<slug>.<dominio di base>`, da correggere se l'app sta altrove. */
export function suggestedBaseUrl(name: string, baseDomain: string = DEFAULT_BASE_DOMAIN): string {
  return `https://${slugPreview(name)}.${baseDomain}`;
}

/** Repository non ancora collegati a un'App (confronto senza distinguere le maiuscole), in ordine di nome. */
export function unregisteredRepos(repos: GithubRepo[], apps: Pick<App, "sourceRepo">[]): GithubRepo[] {
  const taken = new Set(apps.map((a) => a.sourceRepo?.toLowerCase()).filter((r): r is string => !!r));
  return repos
    .filter((r) => !taken.has(r.fullName.toLowerCase()))
    .sort((a, b) => a.fullName.localeCompare(b.fullName));
}

/**
 * Perché l'elenco dei repository da collegare è vuoto. I casi chiedono azioni diverse: collegare GitHub, installare
 * l'App GitHub, dare all'installazione i repository, oppure nulla (sono già tutti App).
 */
export type NoRepoReason =
  | "loading"
  | "github_disabled"
  | "github_not_linked"
  | "repos_error"
  | "no_installation"
  | "no_visible_repos"
  | "all_registered";

export interface NoRepoInput {
  /** Utente corrente: `undefined` finché non è letto. */
  user: { githubEnabled: boolean; githubLinked: boolean } | undefined;
  /** Numero di installazioni dell'App GitHub dell'utente: `undefined` se non (ancora) note. */
  installations: number | undefined;
  /** Vero se la lettura delle installazioni è finita (anche in errore). */
  installationsSettled: boolean;
  /** Repository visibili all'utente (tutti, anche già collegati): `undefined` se non (ancora) letti. */
  repos: number | undefined;
  reposError: boolean;
  /** Vero se l'elenco delle App è letto (o la lettura è fallita). */
  appsSettled: boolean;
}

/** Motivo dello stato vuoto del modulo «Da GitHub»; da chiamare solo quando non c'è nessun repository da proporre. */
export function noRepoReason(input: NoRepoInput): NoRepoReason {
  if (!input.user) return "loading";
  if (!input.user.githubEnabled) return "github_disabled";
  if (!input.user.githubLinked) return "github_not_linked";
  const reposSettled = input.repos !== undefined || input.reposError;
  if (!reposSettled || !input.installationsSettled || !input.appsSettled) return "loading";
  // Senza installazioni l'elenco dei repository è vuoto per forza: conta questo, non l'eventuale errore dei repository
  if (input.installations === 0) return "no_installation";
  if (input.reposError) return "repos_error";
  // Installazione senza repository, o con l'accesso ai repository non ancora verificato (si ricollega GitHub)
  if (input.repos === 0) return "no_visible_repos";
  return "all_registered";
}

/** Testo dello stato vuoto (per `repos_error` si mostra invece il messaggio dell'API). */
export const NO_REPO_TEXT: Record<Exclude<NoRepoReason, "repos_error">, string> = {
  loading: "Leggo i repository dell'App GitHub…",
  github_disabled: "GitHub non è configurato su questo Botcave: registra l'app con «A mano».",
  github_not_linked: "Il tuo account non è collegato a GitHub: collegalo, poi installa l'App GitHub di Botcave sui repository da usare.",
  no_installation:
    "L'App GitHub di Botcave non è installata su nessun tuo account né organizzazione: installala e scegli i repository da rendere disponibili.",
  no_visible_repos:
    "L'App GitHub è installata ma nessun repository risulta accessibile: aggiungi i repository all'installazione su GitHub, poi ricollega GitHub per aggiornare l'accesso.",
  all_registered: "Nessun repository da collegare: quelli raggiungibili dall'App GitHub sono già tutti App di Botcave.",
};
