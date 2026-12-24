// Conversazioni dei personaggi: creazione su un argomento verificato e lettura con il controllo del proprietario.

import { and, eq } from "drizzle-orm";
import { db, characterConversationsTable, type CharacterConversation } from "@workspace/db";
import { getSubject } from "./registry";
import { memberContext, noOrgContext, type OrgContext } from "../org/context";
import { characterModelFor, luciusBestPracticeDefault } from "./settings";
import { CHARACTER_MESSAGES, CharacterError, type Character, type SubjectType } from "./types";

/**
 * Contesto d'organizzazione di una conversazione: la sua organizzazione con il ruolo dell'utente lì. Senza organizzazione,
 * o se l'utente non ne è più membro, un contesto che non vede nulla (spec organizzazioni §4.2: una conversazione su un
 * oggetto dell'organizzazione si apre solo finché l'utente vede quell'oggetto).
 */
export async function conversationOrg(conv: Pick<CharacterConversation, "userId" | "organizationId">): Promise<OrgContext> {
  return (await memberContext(conv.userId, conv.organizationId)) ?? noOrgContext(conv.userId);
}

/**
 * Crea una conversazione di `character` sull'argomento, nell'organizzazione della richiesta (`org`). Argomento sconosciuto,
 * di un altro personaggio o non risolvibile nell'organizzazione → `CharacterError` 404 «argomento non trovato». Modello
 * iniziale: `characterModelFor`.
 */
export async function createConversation(
  org: OrgContext,
  character: Character,
  subjectType: SubjectType,
  subjectId: string | null,
  bestPractice?: boolean,
): Promise<CharacterConversation> {
  const userId = org.userId;
  const handler = getSubject(subjectType);
  if (handler.character !== character) throw new CharacterError(404, CHARACTER_MESSAGES.subjectNotFound);
  const resolved = await handler.resolve(org, subjectId);
  if (!resolved) throw new CharacterError(404, CHARACTER_MESSAGES.subjectNotFound);
  const aiModelId = await characterModelFor(userId, character);
  // Solo Lucius cerca le best practice: Alfred resta sempre false
  const bp = character === "lucius" ? (bestPractice ?? (await luciusBestPracticeDefault(userId))) : false;
  const [conv] = await db
    .insert(characterConversationsTable)
    .values({ userId, character, subjectType, subjectId, subjectTitle: resolved.title, aiModelId, title: "", bestPractice: bp, organizationId: org.organizationId })
    .returning();
  return conv!;
}

/** Conversazione dell'utente; altrui o inesistente → `CharacterError` 404 «conversazione non trovata». */
export async function getConversation(userId: number, conversationId: number): Promise<CharacterConversation> {
  const [conv] = await db
    .select()
    .from(characterConversationsTable)
    .where(and(eq(characterConversationsTable.id, conversationId), eq(characterConversationsTable.userId, userId)));
  if (!conv) throw new CharacterError(404, CHARACTER_MESSAGES.notFound);
  return conv;
}
