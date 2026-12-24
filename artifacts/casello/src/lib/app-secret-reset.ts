// Avviso prima di salvare un'App (spec organizzazioni §6.4): se cambia l'origine di un indirizzo o l'header di servizio
// senza un segreto nuovo, il server cancella il segreto di servizio salvato; se cambia il repository senza un token nuovo,
// cancella il token GitHub manuale. Stesse regole di `serviceSecretResetNeeded` e `sourceTokenResetNeeded` in
// `artifacts/api-server/src/routes/apps.ts`.

export interface SecretResetForm {
  baseUrl?: string | null;
  internalBaseUrl?: string | null;
  mcpUrl?: string | null;
  serviceAuth?: { header: string; scheme?: string | null } | null;
  /** Segreto digitato nel modulo (vuoto = nessuno) */
  serviceSecret?: string;
  sourceRepo?: string | null;
  /** Token digitato nel modulo (vuoto = nessuno) */
  sourceToken?: string;
}

export interface SecretResetApp {
  baseUrl: string;
  internalBaseUrl?: string | null;
  mcpUrl?: string | null;
  serviceAuth?: { header: string; scheme?: string | null } | null;
  serviceSecretSet: boolean;
  sourceRepo?: string | null;
  sourceTokenSet: boolean;
}

export type SecretResetWarning = "service" | "source" | "both";

export const SECRET_RESET_MESSAGES = {
  service: "Il segreto di servizio verrà cancellato: inseriscilo di nuovo nel campo qui sotto",
  source: "Il token di GitHub verrà cancellato: inseriscilo di nuovo nel campo qui sotto",
  /** Con l'installazione il campo del token non c'è: il token manuale salvato si perde cambiando repository */
  sourceInstallation: "Il token di GitHub manuale salvato verrà cancellato: il repository è cambiato",
} as const;

/** Origine (schema, host minuscolo, porta effettiva) o null se vuoto; un indirizzo non leggibile vale come sé stesso. */
function origin(value: string | null | undefined): string | null {
  const v = value?.trim();
  if (!v) return null;
  try {
    return new URL(v).origin.toLowerCase();
  } catch {
    return v;
  }
}

export function sameOrigin(a: string | null | undefined, b: string | null | undefined): boolean {
  return origin(a) === origin(b);
}

function serviceReset(form: SecretResetForm, app: SecretResetApp): boolean {
  if (!app.serviceSecretSet || form.serviceSecret?.trim()) return false;
  const addresses = ["baseUrl", "internalBaseUrl", "mcpUrl"] as const;
  if (addresses.some((k) => form[k] !== undefined && !sameOrigin(form[k], app[k]))) return true;
  if (form.serviceAuth !== undefined) {
    const next = form.serviceAuth?.header.trim().toLowerCase() ?? null;
    const saved = app.serviceAuth?.header.toLowerCase() ?? null;
    if (next !== saved) return true;
  }
  return false;
}

function sourceReset(form: SecretResetForm, app: SecretResetApp): boolean {
  if (!app.sourceTokenSet || form.sourceRepo === undefined || form.sourceToken?.trim()) return false;
  return (form.sourceRepo?.trim() || null) !== (app.sourceRepo ?? null);
}

/** Quale avviso mostrare sotto i campi (null = nessuno: niente da cancellare o nulla di cambiato). */
export function secretResetWarning(form: SecretResetForm, app: SecretResetApp): SecretResetWarning | null {
  const service = serviceReset(form, app);
  const source = sourceReset(form, app);
  if (service && source) return "both";
  if (service) return "service";
  if (source) return "source";
  return null;
}
