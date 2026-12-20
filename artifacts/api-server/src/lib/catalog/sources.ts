import { z } from "zod";
import { readBytesLimited } from "../http-read";
import { cleanId, cleanName, contextTokens, perMillion } from "../ai/sanitize";

/**
 * Fonti pubbliche del catalogo dei modelli: l'elenco di OpenRouter e il listino di LiteLLM.
 * Gli indirizzi sono fissi nel codice (mai forniti dagli utenti); nessun redirect seguito, risposta
 * limitata a 20 MB. Gli errori hanno testi fissi: mai URL o corpo della risposta nei messaggi. Una risposta leggibile
 * ma senza voci, o con troppe voci fuori dalla forma minima, è un errore `anomalous` (vedi anche `source-health.ts`).
 */

export const OPENROUTER_MODELS_URL = "https://openrouter.ai/api/v1/models";
export const LITELLM_PRICES_URL =
  "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json";

const TIMEOUT_MS = 30_000;
const MAX_BYTES = 20_971_520;

export type SourceName = "openrouter" | "litellm";

export const MODEL_MODES = [
  "chat", "embedding", "image_generation", "image_edit", "audio_transcription", "audio_speech", "video_generation",
  "rerank", "moderation", "ocr", "search", "realtime", "responses", "completion", "other",
] as const;
export type ModelMode = (typeof MODEL_MODES)[number];

function modeFrom(v: unknown): ModelMode {
  return typeof v === "string" && (MODEL_MODES as readonly string[]).includes(v) ? (v as ModelMode) : "other";
}

export interface SourceEntry {
  source: SourceName;
  /** Id OpenRouter o chiave LiteLLM così come arrivano, già ripuliti. */
  key: string;
  litellmProvider: string | null;
  name: string | null;
  releasedAt: Date | null;
  /** USD per milione di token. */
  priceInput: number | null;
  priceOutput: number | null;
  /** Prezzo dei token di prompt letti dalla cache. */
  priceCachedInput: number | null;
  contextTokens: number | null;
  supportsTools: boolean | null;
  deprecationDate: Date | null;
  /** Tipo di modello; i valori fuori elenco di LiteLLM diventano `other`, OpenRouter è sempre `chat`. */
  mode: ModelMode;
  supportsVision: boolean | null;
  supportsReasoning: boolean | null;
  /** Accetta PDF in ingresso (OpenRouter: modalità `file`; LiteLLM: `supports_pdf_input`); assente o null = non noto. */
  supportsPdf?: boolean | null;
}

const SOURCE_LABELS: Record<SourceName, string> = { openrouter: "OpenRouter", litellm: "LiteLLM" };

/** `unreachable`: rete, stato HTTP, JSON o forma della radice; `anomalous`: risposta leggibile ma con dati non credibili. */
export type SourceFailure = "unreachable" | "anomalous";

export class SourceError extends Error {
  readonly source: SourceName;
  readonly failure: SourceFailure;
  constructor(source: SourceName, failure: SourceFailure = "unreachable") {
    super(
      failure === "anomalous"
        ? `fonte ${SOURCE_LABELS[source]} con dati anomali: dati non aggiornati`
        : `fonte ${SOURCE_LABELS[source]} non raggiungibile: dati non aggiornati`,
    );
    this.name = "SourceError";
    this.source = source;
    this.failure = failure;
  }
}

// Forma minima di una voce: se una fonte rinomina un campo, le voci restano leggibili ma senza prezzi o provider, e
// l'aggiornamento li cancellerebbe dal catalogo con esito «completato». Le voci fuori forma si leggono come prima
// (campi mancanti = null); se sono troppe la fonte intera vale come caduta.
const priceValue = z.union([z.string(), z.number()]);
const OpenRouterItemShape = z.object({ id: z.string().min(1), pricing: z.object({ prompt: priceValue, completion: priceValue }) });
const LiteLlmItemShape = z.object({ litellm_provider: z.string().min(1) });

/** Sotto questa quota di voci con la forma attesa la fonte è anomala; con meno di `MIN_ITEMS_FOR_SHARE` voci non si giudica. */
const VALID_SHARE_MIN = 0.7;
export const MIN_ITEMS_FOR_SHARE = 20;

function assertSane(source: SourceName, total: number, valid: number): void {
  if (total === 0) throw new SourceError(source, "anomalous");
  if (total >= MIN_ITEMS_FOR_SHARE && valid / total < VALID_SHARE_MIN) throw new SourceError(source, "anomalous");
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Scarica e decodifica il JSON di una fonte; ogni problema diventa un `SourceError` a testo fisso. */
async function fetchJson(source: SourceName, url: string, fetchImpl: typeof fetch): Promise<unknown> {
  let res: Response;
  try {
    res = await fetchImpl(url, {
      method: "GET",
      headers: { accept: "application/json" },
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    // Rete o timeout: l'errore originale può contenere l'URL
    throw new SourceError(source);
  }
  if (!res.ok) {
    // Anche i redirect (3xx) non si seguono
    await res.body?.cancel().catch(() => {});
    throw new SourceError(source);
  }
  try {
    const bytes = await readBytesLimited(res, MAX_BYTES);
    return JSON.parse(new TextDecoder("utf-8").decode(bytes)) as unknown;
  } catch {
    // Corpo oltre il limite o JSON non valido
    throw new SourceError(source);
  }
}

export async function fetchOpenRouterSource(fetchImpl: typeof fetch = fetch): Promise<SourceEntry[]> {
  const json = await fetchJson("openrouter", OPENROUTER_MODELS_URL, fetchImpl);
  if (!isObj(json) || !Array.isArray(json["data"])) throw new SourceError("openrouter");
  const entries: SourceEntry[] = [];
  let valid = 0;
  for (const item of json["data"]) {
    if (OpenRouterItemShape.safeParse(item).success) valid++;
    if (!isObj(item)) continue;
    const key = cleanId(item["id"]);
    if (key === null) continue;
    const created = item["created"];
    const pricing = isObj(item["pricing"]) ? item["pricing"] : {};
    const params = item["supported_parameters"];
    const arch = isObj(item["architecture"]) ? item["architecture"] : {};
    const inputs = arch["input_modalities"];
    entries.push({
      source: "openrouter",
      key,
      litellmProvider: null,
      name: cleanName(item["name"]),
      releasedAt:
        typeof created === "number" && Number.isSafeInteger(created) && created > 0 ? dateFromSeconds(created) : null,
      priceInput: perMillion(pricing["prompt"]),
      priceOutput: perMillion(pricing["completion"]),
      priceCachedInput: perMillion(pricing["input_cache_read"]),
      contextTokens: contextTokens(item["context_length"]),
      supportsTools: Array.isArray(params) ? params.includes("tools") : null,
      // Giorno in cui OpenRouter smette di servire il modello
      deprecationDate: parseIsoDay(item["expiration_date"]),
      mode: "chat",
      supportsVision: Array.isArray(inputs) ? inputs.includes("image") : null,
      supportsReasoning: Array.isArray(params) ? params.includes("reasoning") : null,
      supportsPdf: Array.isArray(inputs) ? inputs.includes("file") : null,
    });
  }
  assertSane("openrouter", json["data"].length, valid);
  return entries;
}

function dateFromSeconds(seconds: number): Date | null {
  const d = new Date(seconds * 1000);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** `YYYY-MM-DD` valida → mezzanotte UTC; qualsiasi altra forma → null. */
function parseIsoDay(v: unknown): Date | null {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return null;
  const d = new Date(`${v}T00:00:00.000Z`);
  // Scarta date impossibili (es. 2026-02-31, che Date sposterebbe al mese dopo)
  return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(v) ? d : null;
}

export async function fetchLiteLlmSource(fetchImpl: typeof fetch = fetch): Promise<SourceEntry[]> {
  const json = await fetchJson("litellm", LITELLM_PRICES_URL, fetchImpl);
  if (!isObj(json)) throw new SourceError("litellm");
  const entries: SourceEntry[] = [];
  let total = 0;
  let valid = 0;
  for (const [rawKey, item] of Object.entries(json)) {
    if (rawKey === "sample_spec") continue;
    total++;
    if (LiteLlmItemShape.safeParse(item).success) valid++;
    if (!isObj(item)) continue;
    const key = cleanId(rawKey);
    if (key === null) continue;
    const supportsTools = item["supports_function_calling"];
    const vision = item["supports_vision"];
    const reasoning = item["supports_reasoning"];
    const pdf = item["supports_pdf_input"];
    entries.push({
      source: "litellm",
      key,
      litellmProvider: cleanName(item["litellm_provider"]),
      name: null,
      releasedAt: null,
      priceInput: perMillion(item["input_cost_per_token"]),
      priceOutput: perMillion(item["output_cost_per_token"]),
      priceCachedInput: perMillion(item["cache_read_input_token_cost"]),
      contextTokens: contextTokens(item["max_input_tokens"]),
      supportsTools: typeof supportsTools === "boolean" ? supportsTools : null,
      deprecationDate: parseIsoDay(item["deprecation_date"]),
      mode: modeFrom(item["mode"]),
      supportsVision: typeof vision === "boolean" ? vision : null,
      supportsReasoning: typeof reasoning === "boolean" ? reasoning : null,
      supportsPdf: typeof pdf === "boolean" ? pdf : null,
    });
  }
  assertSane("litellm", total, valid);
  return entries;
}
