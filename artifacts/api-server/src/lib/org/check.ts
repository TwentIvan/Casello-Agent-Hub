import { eq } from "drizzle-orm";
import { db, usersTable } from "@workspace/db";
import { can } from "./permissions";
import { ORG_MESSAGES } from "./messages";
import { loadOrgObject, type LoadedOrgObject, type OrgObjectType } from "./load";
import type { OrgAction, OrgActor } from "./types";

// Controllo di un oggetto singolo per un attore, senza richiesta HTTP né lib/auth (che legge la configurazione all'import):
// lo usano `requireOrgObject` delle route e gli strumenti del centralino e di Alfred.

/** Messaggio fisso del 403 per un oggetto visibile su cui l'azione non è permessa. Mai nomi di altre organizzazioni. */
export async function forbiddenMessage(actor: OrgActor, object: LoadedOrgObject, action: OrgAction): Promise<string> {
  switch (object.type) {
    case "app":
    case "agent":
    case "tool":
    case "skill":
    case "team_template":
      if (action === "edit_secrets") return ORG_MESSAGES.secretsConsoleOnly;
      if (action === "edit") return ORG_MESSAGES.catalogAdminOnly;
      return ORG_MESSAGES.forbidden;
    case "trigger":
      return action === "edit_secrets" ? ORG_MESSAGES.secretsSessionOnly : ORG_MESSAGES.forbidden;
    case "team": {
      // Chi la guida: chi l'ha creata per una bozza, altrimenti chi l'ha attivata (o chi l'ha creata se chiusa senza attivarla)
      const guide = object.status === "draft" ? object.createdBy : (object.activatedBy ?? (object.status === "closed" ? object.createdBy : null));
      if (guide === null || guide === actor.userId) return ORG_MESSAGES.forbidden;
      if (action !== "edit" && action !== "guide") return ORG_MESSAGES.forbidden;
      // Chi la guida è della stessa organizzazione (la squadra è visibile all'attore)
      const [u] = await db.select({ name: usersTable.name, email: usersTable.email }).from(usersTable).where(eq(usersTable.id, guide));
      return u ? ORG_MESSAGES.teamGuide(u.name?.trim() || u.email) : ORG_MESSAGES.forbidden;
    }
    case "pending_action":
      return action === "decide" ? ORG_MESSAGES.decideOwnOnly : ORG_MESSAGES.forbidden;
    case "organization":
      return action === "manage_members" ? ORG_MESSAGES.membersAdminOnly : ORG_MESSAGES.forbidden;
    case "run":
    case "bug_report":
    case "character_conversation":
      return ORG_MESSAGES.forbidden;
  }
}

/**
 * id dal percorso: intero positivo. Per le skill una stringa è sempre il codice (le route sono /skills/:code e un codice
 * può essere fatto di sole cifre: leggerlo come id controllerebbe un'altra skill); un numero resta l'id. Altro → null (404).
 */
function parseId(type: OrgObjectType, id: number | string): number | string | null {
  if (typeof id === "number") return id;
  if (type === "skill") return id.length > 0 ? id : null;
  return /^\d{1,10}$/.test(id) ? Number(id) : null;
}

export type OrgObjectCheck =
  | { ok: true; object: LoadedOrgObject }
  | { ok: false; status: 404 | 403; message: string };

/**
 * Come `requireOrgObject` senza una richiesta HTTP (strumenti del centralino, di Alfred e lavoro in background con l'attore
 * della riga): 404 per un oggetto inesistente, di un'altra organizzazione o non visibile, 403 col messaggio fisso.
 */
export async function checkOrgObject(actor: OrgActor, type: OrgObjectType, id: number | string, action: OrgAction): Promise<OrgObjectCheck> {
  const parsed = parseId(type, id);
  const object = parsed === null ? null : await loadOrgObject(type, parsed, actor.organizationId);
  const decision = object === null ? "hidden" : can(actor, action, object);
  if (decision === "hidden" || object === null) return { ok: false, status: 404, message: ORG_MESSAGES.notFound[type] };
  if (decision === "forbidden") return { ok: false, status: 403, message: await forbiddenMessage(actor, object, action) };
  return { ok: true, object };
}
