/**
 * Violazione di un vincolo di unicità di Postgres (codice 23505), eventualmente di un vincolo
 * preciso. drizzle avvolge l'errore del driver in `cause`: si risale la catena.
 */
/** `constraint` può essere un nome o un elenco di nomi (indice vecchio e nuovo durante una migrazione a due tempi). */
export function isUniqueViolation(err: unknown, constraint?: string | string[]): boolean {
  let current: unknown = err;
  for (let i = 0; i < 4 && current; i++) {
    const e = current as { code?: unknown; constraint?: unknown; cause?: unknown };
    if (e.code === "23505") {
      if (constraint === undefined) return true;
      return (Array.isArray(constraint) ? constraint : [constraint]).includes(e.constraint as string);
    }
    current = e.cause;
  }
  return false;
}

/** Violazione di una chiave esterna (23503), eventualmente di un vincolo preciso, anche dentro `cause`. */
export function isForeignKeyViolation(err: unknown, constraint?: string): boolean {
  let current: unknown = err;
  for (let i = 0; i < 4 && current; i++) {
    const e = current as { code?: unknown; constraint?: unknown; cause?: unknown };
    if (e.code === "23503") return constraint === undefined || e.constraint === constraint;
    current = e.cause;
  }
  return false;
}
