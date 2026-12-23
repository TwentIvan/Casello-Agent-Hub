// Esiti in memoria per le richieste autenticate (revisione I2): `canEnter` per utente (token dei nodi) e ruolo dell'utente
// in un'organizzazione, chiave (utente, organizzazione), per sessioni, token personali e collegamenti OAuth. Modulo a parte
// perché lo svuotano anche inviti e piattaforma, che `membership.ts` importa.

import type { OrgRole } from "./types";

/** Per quanto si tiene in memoria un esito (`canEnter` o il ruolo in un'organizzazione). */
export const CAN_ENTER_CACHE_MS = 60_000;
const CACHE_MAX = 1_000;
const cache = new Map<number, { allowed: boolean; checkedAt: number }>();
const roles = new Map<string, { role: OrgRole | null; checkedAt: number }>();

const roleKey = (userId: number, organizationId: number) => `${userId}:${organizationId}`;

export function cachedCanEnter(userId: number, now: number): boolean | undefined {
  const hit = cache.get(userId);
  return hit && now - hit.checkedAt < CAN_ENTER_CACHE_MS ? hit.allowed : undefined;
}

export function storeCanEnter(userId: number, allowed: boolean, now: number): void {
  if (cache.size >= CACHE_MAX) cache.clear();
  cache.set(userId, { allowed, checkedAt: now });
}

/** Ruolo in cache (null = non membro), `undefined` se manca o è scaduto. */
export function cachedMembership(userId: number, organizationId: number, now: number): OrgRole | null | undefined {
  const hit = roles.get(roleKey(userId, organizationId));
  return hit && now - hit.checkedAt < CAN_ENTER_CACHE_MS ? hit.role : undefined;
}

export function storeMembership(userId: number, organizationId: number, role: OrgRole | null, now: number): void {
  if (roles.size >= CACHE_MAX) roles.clear();
  roles.set(roleKey(userId, organizationId), { role, checkedAt: now });
}

/** Toglie il ruolo in cache di un utente in un'organizzazione, o in tutte senza `organizationId`. */
export function forgetMembership(userId: number, organizationId?: number): void {
  if (organizationId !== undefined) {
    roles.delete(roleKey(userId, organizationId));
    return;
  }
  const prefix = `${userId}:`;
  for (const key of roles.keys()) if (key.startsWith(prefix)) roles.delete(key);
}

/**
 * Toglie gli esiti di un utente (dopo un cambio di appartenenza o di amministratore della piattaforma in questo processo):
 * `canEnter` e i ruoli in tutte le organizzazioni.
 */
export function forgetCanEnter(userId: number): void {
  cache.delete(userId);
  forgetMembership(userId);
}

/** Solo per i test: svuota la cache. */
export function resetCanEnterCache(): void {
  cache.clear();
  roles.clear();
}
