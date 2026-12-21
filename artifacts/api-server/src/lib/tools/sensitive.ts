import type { CatalogTool } from "./types";

// Oscuramento degli argomenti sensibili (schemi con `"x-sensitive": true` nello schema dei parametri). Modulo puro: niente
// DB, usabile dal ciclo dell'agente e dall'orchestratore.
//
// Regole (I7):
// - `properties`: ogni proprietà con il suo schema, a ogni profondità;
// - `items` (un solo schema): ogni elemento dell'array con quello schema; `items` come lista (tupla, draft 7) o `prefixItems`
//   (2020-12): l'elemento i con lo schema i, gli elementi oltre la tupla con `items` (2020-12) o così come sono;
// - parole chiave che non dicono con certezza quale parte del valore è sensibile (`oneOf`, `anyOf`, `allOf`, `not`, `if`/`then`/
//   `else`, `additionalProperties`, `patternProperties`, `additionalItems`, `unevaluated*`, `contains`, `propertyNames`,
//   `dependentSchemas`, `$defs`/`definitions` e `$ref`): se contengono qualcosa di sensibile si oscura tutto il valore (prudenza);
// - un valore di tipo diverso da quello che lo schema descrive, con parti sensibili nello schema, si oscura per intero.
// Alla radice gli argomenti restano un oggetto: oscurati per intero diventano `{chiave: "***"}` per ogni chiave.

const MASK = "***";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSensitive(schema: unknown): boolean {
  return isPlainObject(schema) && schema["x-sensitive"] === true;
}

/** Mappe nome → schema. */
const SCHEMA_MAPS = ["properties", "patternProperties", "$defs", "definitions", "dependentSchemas"] as const;
/** Liste di schemi (anche `items` in forma di tupla). */
const SCHEMA_LISTS = ["oneOf", "anyOf", "allOf", "prefixItems", "items"] as const;
/** Schemi singoli. */
const SCHEMA_SINGLES = [
  "items",
  "additionalProperties",
  "additionalItems",
  "unevaluatedProperties",
  "unevaluatedItems",
  "contains",
  "propertyNames",
  "not",
  "if",
  "then",
  "else",
] as const;

/** Parole chiave che, con qualcosa di sensibile dentro, oscurano tutto il valore. */
const OPAQUE_MAPS = ["patternProperties", "$defs", "definitions", "dependentSchemas"] as const;
const OPAQUE_LISTS = ["oneOf", "anyOf", "allOf"] as const;
const OPAQUE_SINGLES = [
  "additionalProperties",
  "additionalItems",
  "unevaluatedProperties",
  "unevaluatedItems",
  "contains",
  "propertyNames",
  "not",
  "if",
  "then",
  "else",
] as const;

/** Vero se lo schema, o uno qualunque dei suoi sotto-schemi, è marcato `x-sensitive`. */
export function schemaHasSensitive(schema: unknown, depth = 0): boolean {
  if (isSensitive(schema)) return true;
  // Schemi patologicamente profondi: per prudenza si considerano sensibili
  if (depth > 64) return true;
  if (!isPlainObject(schema)) return false;
  for (const key of SCHEMA_MAPS) {
    const v = schema[key];
    if (isPlainObject(v) && Object.values(v).some((s) => schemaHasSensitive(s, depth + 1))) return true;
  }
  for (const key of SCHEMA_LISTS) {
    const v = schema[key];
    if (Array.isArray(v) && v.some((s) => schemaHasSensitive(s, depth + 1))) return true;
  }
  for (const key of SCHEMA_SINGLES) {
    const v = schema[key];
    if (isPlainObject(v) && schemaHasSensitive(v, depth + 1)) return true;
  }
  return false;
}

/** Vero se una parola chiave «opaca» dello schema contiene qualcosa di sensibile (o c'è un `$ref` che non si segue). */
function opaqueSensitive(schema: Record<string, unknown>): boolean {
  if (typeof schema["$ref"] === "string") return true;
  for (const key of OPAQUE_MAPS) {
    const v = schema[key];
    if (isPlainObject(v) && Object.values(v).some((s) => schemaHasSensitive(s))) return true;
  }
  for (const key of OPAQUE_LISTS) {
    const v = schema[key];
    if (Array.isArray(v) && v.some((s) => schemaHasSensitive(s))) return true;
  }
  for (const key of OPAQUE_SINGLES) {
    const v = schema[key];
    if (isPlainObject(v) && schemaHasSensitive(v)) return true;
  }
  return false;
}

/**
 * Visita il valore con lo schema: `onSensitive` riceve ogni parte da oscurare e ne restituisce il sostituto. Restituisce una
 * copia (il valore ricevuto non cambia); le parti senza nulla di sensibile restano le stesse.
 */
function walk(schema: unknown, value: unknown, onSensitive: (value: unknown) => unknown): unknown {
  if (isSensitive(schema)) return onSensitive(value);
  if (!isPlainObject(schema) || !schemaHasSensitive(schema)) return value;
  if (opaqueSensitive(schema)) return onSensitive(value);

  const props = isPlainObject(schema["properties"]) ? schema["properties"] : null;
  const tuple = Array.isArray(schema["prefixItems"]) ? schema["prefixItems"] : Array.isArray(schema["items"]) ? schema["items"] : null;
  const items = isPlainObject(schema["items"]) ? schema["items"] : null;

  if (isPlainObject(value) && props) {
    const out: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(value)) out[key] = Object.hasOwn(props, key) ? walk(props[key], v, onSensitive) : v;
    return out;
  }
  if (Array.isArray(value) && (tuple || items)) {
    return value.map((v, i) => {
      if (tuple && i < tuple.length) return walk(tuple[i], v, onSensitive);
      return items ? walk(items, v, onSensitive) : v;
    });
  }
  // Valore che non ha la forma descritta dallo schema (es. stringa al posto di un oggetto): per intero
  if (value === null || value === undefined) return value;
  return onSensitive(value);
}

function maskWith(schema: unknown, value: unknown): unknown {
  const masked = walk(schema, value, () => MASK);
  // Alla radice gli argomenti restano un oggetto (args_public, passi della timeline): ogni chiave oscurata
  if (isPlainObject(value) && !isPlainObject(masked)) return Object.fromEntries(Object.keys(value).map((k) => [k, MASK]));
  return masked;
}

/** Tutti i valori scalari contenuti in `value`, come testo. */
function collectScalars(value: unknown, out: string[]): void {
  if (Array.isArray(value)) for (const v of value) collectScalars(v, out);
  else if (isPlainObject(value)) for (const v of Object.values(value)) collectScalars(v, out);
  else if (value !== null && value !== undefined) out.push(String(value));
}

/**
 * Valori degli argomenti nelle parti sensibili (stesse regole dell'oscuramento: array, tuple, composti), come testo: servono a
 * togliere dal risultato di un'azione i segreti che il servizio potrebbe rimandare indietro.
 */
export function sensitiveArgValues(schema: unknown, args: unknown, out: string[] = []): string[] {
  walk(schema, args, (v) => {
    collectScalars(v, out);
    return MASK;
  });
  return out;
}

/**
 * Argomenti pronti per `run_steps`: le parti sensibili diventano "***" (anche annidate, dentro array e schemi composti, vedi
 * le regole in cima). Argomenti che non sono un oggetto (es. JSON non valido) vengono oscurati per intero se lo schema ha
 * parti sensibili. Non modifica il valore ricevuto.
 */
export function maskSensitiveArgs(tool: CatalogTool, args: unknown): unknown {
  return maskWith(tool.paramsSchema, args);
}

/** Come maskSensitiveArgs, a partire dal solo schema dei parametri (es. riga di un tool non più attivo). */
export function maskArgsWithSchema(paramsSchema: unknown, args: unknown): unknown {
  return maskWith(paramsSchema, args);
}

const RAW_ARGS_CHARS = 500;

/**
 * Argomenti pronti per `run_steps.args`, sempre un oggetto (il contratto vuole object|null):
 * un oggetto viene oscurato come in maskSensitiveArgs; qualunque altro valore (JSON non valido,
 * array, stringa…) diventa `{ "_raw": "<testo troncato a 500 caratteri>" }`, oppure
 * `{ "_raw": "***" }` se lo schema ha parti sensibili.
 */
export function stepArgsWithSchema(paramsSchema: unknown, args: unknown): Record<string, unknown> {
  if (isPlainObject(args)) return maskWith(paramsSchema, args) as Record<string, unknown>;
  if (schemaHasSensitive(paramsSchema)) return { _raw: MASK };
  const text = typeof args === "string" ? args : (JSON.stringify(args) ?? String(args));
  return { _raw: text.slice(0, RAW_ARGS_CHARS) };
}
