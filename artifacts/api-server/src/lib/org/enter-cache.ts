// Esito di `canEnter` in memoria per utente (sessioni e token, revisione I2): modulo a parte perché lo svuotano anche
// inviti e piattaforma, che `membership.ts` importa.

/** Per quanto si tiene in memoria l'esito di `canEnter`. */
export const CAN_ENTER_CACHE_MS = 60_000;
const CAN_ENTER_CACHE_MAX = 1_000;
const cache = new Map<number, { allowed: boolean; checkedAt: number }>();

export function cachedCanEnter(userId: number, now: number): boolean | undefined {
  const hit = cache.get(userId);
  return hit && now - hit.checkedAt < CAN_ENTER_CACHE_MS ? hit.allowed : undefined;
}

export function storeCanEnter(userId: number, allowed: boolean, now: number): void {
  if (cache.size >= CAN_ENTER_CACHE_MAX) cache.clear();
  cache.set(userId, { allowed, checkedAt: now });
}

/** Toglie l'esito di un utente (dopo un cambio di appartenenza o di amministratore della piattaforma in questo processo). */
export function forgetCanEnter(userId: number): void {
  cache.delete(userId);
}

/** Solo per i test: svuota la cache. */
export function resetCanEnterCache(): void {
  cache.clear();
}
