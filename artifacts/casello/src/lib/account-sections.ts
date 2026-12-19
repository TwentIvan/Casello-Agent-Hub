// Le sottopagine di Account: ognuna ha il suo indirizzo (`/account/mac`), così le altre pagine ci arrivano dritte.

export const ACCOUNT_SECTIONS = [
  { slug: "accessi", label: "Accessi e GitHub", description: "Come entri in Botcave e quali repository può leggere." },
  { slug: "modelli", label: "Modelli e tetti", description: "Gli account AI con le loro chiavi, i modelli predefiniti e i tetti di spesa." },
  { slug: "personaggi", label: "Personaggi e memorie", description: "Alfred, Lucius e Barbara: modelli, voce, istruzioni e ciò che ricordano." },
  { slug: "mac", label: "Mac e collaudo", description: "I Mac che eseguono Claude Code per te e il collaudo dei lavori." },
  { slug: "token", label: "Token e app collegate", description: "Gli accessi dati a script, agenti e app esterne." },
  { slug: "registro", label: "Registro", description: "Chi ha fatto cosa e quando sulle operazioni sensibili." },
] as const;

export type AccountSection = (typeof ACCOUNT_SECTIONS)[number];
export type AccountSectionSlug = AccountSection["slug"];

/** La sottopagina chiesta dall'indirizzo; `null` se non esiste. Senza nome vale la prima. */
export function accountSection(slug: string | undefined): AccountSection | null {
  if (slug === undefined || slug === "") return ACCOUNT_SECTIONS[0];
  return ACCOUNT_SECTIONS.find((section) => section.slug === slug) ?? null;
}

/** L'indirizzo di una sottopagina: la prima è `/account`. */
export function accountHref(slug: AccountSectionSlug): string {
  return slug === ACCOUNT_SECTIONS[0].slug ? "/account" : `/account/${slug}`;
}
