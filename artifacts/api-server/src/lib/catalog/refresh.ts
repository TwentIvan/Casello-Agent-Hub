import { and, asc, desc, eq, isNotNull, lt, notInArray, sql } from "drizzle-orm";
import {
  db,
  aiAccountsTable,
  aiModelsTable,
  catalogRunsTable,
  modelOffersTable,
  modelsTable,
  providersTable,
  type CatalogRun,
} from "@workspace/db";
import { logger } from "../logger";
import { isUniqueViolation } from "../pg-errors";
import { enrichFromCatalog, verifyAccount, type Tx } from "../ai/accounts";
import { fetchLiteLlmSource, fetchOpenRouterSource, SourceError, type SourceEntry, type SourceName } from "./sources";
import { keepFailedOfferFields, mergeUniversal, type DiscoveredProvider, type ModelRecord, type OfferRecord } from "./merge";
import { ensureProviderRegistry } from "./provider-registry";
import { PROVIDER_REGISTRY } from "./provider-registry-data";
import { summarizeOffers, type OfferSummary } from "./summary";
import { priceLossAnomaly, sourceAnomaly } from "./source-health";
import { findDeprecatingAgents } from "./agent-deprecations";

// Aggiornamento del catalogo: scarica le fonti, aggiorna `models`, `model_offers` e i provider scoperti,
// riverifica gli account degli utenti, arricchisce i loro modelli e registra il riepilogo in `catalog_runs`.
// Una fonte non raggiungibile o con dati anomali (`source-health.ts`) vale come caduta: i suoi dati restano quelli di prima.
// Una sola esecuzione alla volta (indice unico parziale sulla riga `running`). Errori sempre a testo fisso:
// mai chiavi, URL o messaggi grezzi di fonti e provider.

const KEEP_RUNS = 20;
const CHUNK = 500;
const UNEXPECTED_ERROR = "aggiornamento non riuscito";
const INTERRUPTED_ERROR = "interrotto dal riavvio";
const STALE_ERROR = "interrotto: non concluso entro 30 minuti";
/** Oltre questo tempo un'esecuzione `running` è appesa (processo caduto, container sostituito da un deploy). */
export const STALE_RUN_MS = 30 * 60 * 1000;

export class CatalogBusyError extends Error {
  constructor() {
    super("aggiornamento già in corso");
    this.name = "CatalogBusyError";
  }
}

function toNumber(v: string | null): number | null {
  if (v === null) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function toPrice(v: number | null): string | null {
  return v === null ? null : String(v);
}

/** Offerte del DB nella forma della fusione, per l'aggiornamento parziale e il riepilogo. */
async function loadOffers(): Promise<OfferRecord[]> {
  const rows = await db
    .select({ offer: modelOffersTable, canonicalKey: modelsTable.canonicalKey })
    .from(modelOffersTable)
    .innerJoin(modelsTable, eq(modelOffersTable.modelId, modelsTable.id));
  return rows.map(({ offer: r, canonicalKey }) => ({
    provider: r.provider,
    providerModelId: r.providerModelId,
    canonicalKey,
    priceInput: toNumber(r.priceInputPerMtok),
    priceOutput: toNumber(r.priceOutputPerMtok),
    priceCachedInput: toNumber(r.priceCachedInputPerMtok),
    contextTokens: r.contextTokens,
    supportsTools: r.supportsTools,
    supportsVision: r.supportsVision,
    supportsPdf: r.supportsPdf,
    status: r.status,
    deprecationDate: r.deprecationDate,
    sources: r.sources as OfferRecord["sources"],
  }));
}

/** Crea i provider scoperti che mancano; quelli esistenti (del registro o già scoperti) non si toccano. */
async function insertDiscovered(tx: Tx, discovered: DiscoveredProvider[], now: Date): Promise<DiscoveredProvider[]> {
  if (!discovered.length) return [];
  const created = await tx
    .insert(providersTable)
    .values(
      discovered.map((d) => ({
        slug: d.slug,
        name: d.name || d.slug,
        protocol: "unknown" as const,
        defaultBaseUrl: null,
        sourceKeys: { litellm: d.name ? [d.name] : [], openrouterAuthor: null },
        status: "unmanaged" as const,
        origin: "discovered" as const,
        firstSeenAt: now,
        updatedAt: now,
      })),
    )
    .onConflictDoNothing({ target: providersTable.slug })
    .returning({ slug: providersTable.slug });
  const slugs = new Set(created.map((c) => c.slug));
  return discovered.filter((d) => slugs.has(d.slug));
}

/**
 * Inserisce o aggiorna i modelli. In un aggiornamento parziale i modelli già presenti non cambiano: i loro
 * campi (tipo, capacità, versione, rilascio) dipendono anche dalla fonte caduta.
 */
async function upsertModels(tx: Tx, models: ModelRecord[], partial: boolean, now: Date): Promise<void> {
  for (let i = 0; i < models.length; i += CHUNK) {
    const insert = tx.insert(modelsTable).values(
      models.slice(i, i + CHUNK).map((m) => ({
        canonicalKey: m.canonicalKey,
        author: m.author,
        family: m.family,
        version: m.version,
        mode: m.mode,
        supportsTools: m.supportsTools,
        supportsVision: m.supportsVision,
        supportsReasoning: m.supportsReasoning,
        releasedAt: m.releasedAt,
        updatedAt: now,
      })),
    );
    if (partial) {
      await insert.onConflictDoNothing({ target: modelsTable.canonicalKey });
      continue;
    }
    await insert.onConflictDoUpdate({
      target: modelsTable.canonicalKey,
      set: {
        author: sql`excluded.author`,
        family: sql`excluded.family`,
        version: sql`excluded.version`,
        mode: sql`excluded.mode`,
        supportsTools: sql`excluded.supports_tools`,
        supportsVision: sql`excluded.supports_vision`,
        supportsReasoning: sql`excluded.supports_reasoning`,
        releasedAt: sql`excluded.released_at`,
        updatedAt: now,
      },
    });
  }
}

/** Inserisce o aggiorna le offerte delle fonti; quelle assenti dalle fonti restano come sono. */
async function upsertOffers(tx: Tx, offers: OfferRecord[], modelIds: Map<string, number>, now: Date): Promise<void> {
  for (let i = 0; i < offers.length; i += CHUNK) {
    await tx
      .insert(modelOffersTable)
      .values(
        offers.slice(i, i + CHUNK).map((o) => ({
          modelId: modelIds.get(o.canonicalKey)!,
          provider: o.provider,
          providerModelId: o.providerModelId,
          priceInputPerMtok: toPrice(o.priceInput),
          priceOutputPerMtok: toPrice(o.priceOutput),
          priceCachedInputPerMtok: toPrice(o.priceCachedInput),
          contextTokens: o.contextTokens,
          supportsTools: o.supportsTools,
          supportsVision: o.supportsVision ?? null,
          supportsPdf: o.supportsPdf ?? null,
          status: o.status,
          deprecationDate: o.deprecationDate,
          sources: o.sources,
          lastSeenAt: now,
          updatedAt: now,
        })),
      )
      .onConflictDoUpdate({
        target: [modelOffersTable.provider, modelOffersTable.providerModelId],
        set: {
          modelId: sql`excluded.model_id`,
          priceInputPerMtok: sql`excluded.price_input_per_mtok`,
          priceOutputPerMtok: sql`excluded.price_output_per_mtok`,
          priceCachedInputPerMtok: sql`excluded.price_cached_input_per_mtok`,
          contextTokens: sql`excluded.context_tokens`,
          supportsTools: sql`excluded.supports_tools`,
          supportsVision: sql`excluded.supports_vision`,
          supportsPdf: sql`excluded.supports_pdf`,
          status: sql`excluded.status`,
          deprecationDate: sql`excluded.deprecation_date`,
          sources: sql`excluded.sources`,
          lastSeenAt: now,
          updatedAt: now,
        },
      });
  }
}

/**
 * Scrive in una transazione provider scoperti, modelli e offerte. Restituisce i provider creati e la versione
 * leggibile di ogni modello (per chiave canonica), per il riepilogo.
 */
async function writeCatalog(
  merged: { models: ModelRecord[]; offers: OfferRecord[]; discovered: DiscoveredProvider[] },
  partial: boolean,
  now: Date,
): Promise<{ newProviders: DiscoveredProvider[]; versions: Map<string, string> }> {
  // I provider del registro servono alla chiave esterna delle offerte (di solito già allineati all'avvio)
  await ensureProviderRegistry(PROVIDER_REGISTRY);
  return db.transaction(async (tx) => {
    const newProviders = await insertDiscovered(tx, merged.discovered, now);
    await upsertModels(tx, merged.models, partial, now);
    const rows = await tx.select({ id: modelsTable.id, canonicalKey: modelsTable.canonicalKey, version: modelsTable.version }).from(modelsTable);
    await upsertOffers(tx, merged.offers, new Map(rows.map((r) => [r.canonicalKey, r.id])), now);
    return { newProviders, versions: new Map(rows.map((r) => [r.canonicalKey, r.version])) };
  });
}

/**
 * Rilegge `/models` di ogni account degli utenti (non il vecchio account del gateway, senza utente), uno alla volta: un errore non
 * ferma gli altri. Riporta i modelli scoperti prima e non più elencati, solo per le verifiche riuscite
 * con un elenco non vuoto.
 */
async function reverifyAccounts(): Promise<OfferSummary["accounts"]> {
  const accounts = await db.select().from(aiAccountsTable).where(isNotNull(aiAccountsTable.userId)).orderBy(asc(aiAccountsTable.id));
  const out: OfferSummary["accounts"] = [];
  for (const account of accounts) {
    try {
      const before = await db
        .select({ modelId: aiModelsTable.modelId })
        .from(aiModelsTable)
        .where(and(eq(aiModelsTable.accountId, account.id), eq(aiModelsTable.discovered, true)))
        .orderBy(asc(aiModelsTable.modelId));
      const models = await verifyAccount(account);
      // Errore o elenco vuoto (provider senza `/models`): l'elenco è ignoto, non "tutto sparito"
      if (models === null || models.length === 0) continue;
      const listed = new Set(models.map((m) => m.modelId));
      const missing = before.map((m) => m.modelId).filter((id) => !listed.has(id));
      if (missing.length) out.push({ accountId: account.id, userId: account.userId!, accountName: account.name, missing });
    } catch (err) {
      logger.warn(
        { accountId: account.id, errName: err instanceof Error ? err.name : "unknown" },
        "Verifica di un account durante l'aggiornamento del catalogo non riuscita",
      );
    }
  }
  return out;
}

/** Chiude l'esecuzione solo se è ancora `running`: una già chiusa da altri (riavvio, appesa) resta com'è. */
async function finishRun(id: number, set: Pick<CatalogRun, "status" | "error"> & { summary?: OfferSummary }): Promise<void> {
  await db
    .update(catalogRunsTable)
    .set({ ...set, finishedAt: new Date() })
    .where(and(eq(catalogRunsTable.id, id), eq(catalogRunsTable.status, "running")));
}

/** Tiene solo le ultime 20 esecuzioni. */
async function pruneRuns(): Promise<void> {
  const keep = db
    .select({ id: catalogRunsTable.id })
    .from(catalogRunsTable)
    .orderBy(desc(catalogRunsTable.startedAt), desc(catalogRunsTable.id))
    .limit(KEEP_RUNS);
  await db.delete(catalogRunsTable).where(notInArray(catalogRunsTable.id, keep));
}

type SourceReport = NonNullable<OfferSummary["sources"]>;

/** Un elenco più corto si accetta come nuovo livello dopo questo tempo e questo numero di aggiornamenti di fila. */
const SHRUNK_ACCEPT_MS = 3 * 24 * 60 * 60 * 1000;
const SHRUNK_ACCEPT_RUNS = 3;

interface SourceBaseline {
  /** Voci dell'ultimo aggiornamento in cui la fonte era sana: riferimento del controllo «elenco molto più corto». */
  count: number | null;
  /** Aggiornamenti più recenti, di fila, in cui la fonte è stata scartata perché più corta, e inizio del primo. */
  shrunkRuns: number;
  shrunkSince: Date | null;
}

/** Riferimenti per fonte, dai riepiloghi delle ultime esecuzioni (le esecuzioni senza riepilogo non contano). */
async function sourceBaselines(): Promise<Record<SourceName, SourceBaseline>> {
  const out: Record<SourceName, SourceBaseline> = {
    openrouter: { count: null, shrunkRuns: 0, shrunkSince: null },
    litellm: { count: null, shrunkRuns: 0, shrunkSince: null },
  };
  const streakOpen: Record<SourceName, boolean> = { openrouter: true, litellm: true };
  const runs = await db
    .select({ summary: catalogRunsTable.summary, startedAt: catalogRunsTable.startedAt })
    .from(catalogRunsTable)
    .where(isNotNull(catalogRunsTable.summary))
    .orderBy(desc(catalogRunsTable.startedAt), desc(catalogRunsTable.id))
    .limit(KEEP_RUNS);
  for (const { summary, startedAt } of runs) {
    const sources = (summary as Partial<OfferSummary> | null)?.sources;
    if (!sources || typeof sources !== "object") continue;
    for (const name of SOURCE_NAMES) {
      const s = sources[name];
      if (!s) continue;
      if (streakOpen[name] && s.status === "anomalous" && s.anomaly === "shrunk") {
        out[name].shrunkRuns++;
        out[name].shrunkSince = startedAt;
      } else streakOpen[name] = false;
      if (out[name].count === null && s.status === "ok" && typeof s.entries === "number") out[name].count = s.entries;
    }
  }
  return out;
}

const SOURCE_NAMES: SourceName[] = ["openrouter", "litellm"];

async function executeRefresh(runId: number, fetchImpl: typeof fetch): Promise<void> {
  const settled = await Promise.allSettled([fetchOpenRouterSource(fetchImpl), fetchLiteLlmSource(fetchImpl)]);
  const previous = await sourceBaselines();
  const bySource = new Map<SourceName, SourceEntry[]>();
  const report: SourceReport = {};
  const failures: string[] = [];
  const fail = (name: SourceName, err: SourceError, entries: number | null, anomaly?: string) => {
    bySource.delete(name);
    report[name] = { status: err.failure === "anomalous" ? "anomalous" : "unreachable", entries, ...(anomaly ? { anomaly } : {}) };
    failures.push(err.message);
  };
  const startedAt = Date.now();
  settled.forEach((res, i) => {
    const name = SOURCE_NAMES[i]!;
    if (res.status === "rejected") {
      // Un errore diverso da SourceError diventa comunque il messaggio fisso della fonte
      fail(name, res.reason instanceof SourceError ? res.reason : new SourceError(name), null);
      return;
    }
    const base = previous[name];
    let anomaly = sourceAnomaly(name, res.value, base.count);
    // Un elenco più corto che resta tale per giorni non è un guasto passeggero: è il nuovo livello della fonte. Senza
    // questa uscita la fonte resterebbe scartata per sempre (il riferimento non scenderebbe mai)
    if (
      anomaly === "shrunk" &&
      base.shrunkRuns >= SHRUNK_ACCEPT_RUNS &&
      base.shrunkSince !== null &&
      startedAt - base.shrunkSince.getTime() >= SHRUNK_ACCEPT_MS &&
      sourceAnomaly(name, res.value, null) === null
    ) {
      logger.warn({ catalogRunId: runId, source: name, entries: res.value.length, previous: base.count }, "Fonte del catalogo più corta da giorni: accettata come nuovo livello");
      anomaly = null;
    }
    if (anomaly) {
      logger.warn({ catalogRunId: runId, source: name, anomaly, entries: res.value.length, previous: base.count }, "Fonte del catalogo con dati anomali: trattata come caduta");
      fail(name, new SourceError(name, "anomalous"), res.value.length, anomaly);
      return;
    }
    bySource.set(name, res.value);
    report[name] = { status: "ok", entries: res.value.length };
  });

  const now = new Date();
  const before = await loadOffers();
  // Fusione con le sole fonti sane; una fonte che farebbe perdere il prezzo a troppe offerte si scarta e si rifonde
  let merged = mergeUniversal([], PROVIDER_REGISTRY, now);
  let offers: OfferRecord[] = [];
  for (;;) {
    if (bySource.size === 0) {
      await finishRun(runId, { status: "failed", error: failures.join("; ") });
      return;
    }
    const failed = SOURCE_NAMES.filter((n) => !bySource.has(n));
    merged = mergeUniversal([...bySource.values()].flat(), PROVIDER_REGISTRY, now);
    // Aggiornamento parziale: i dati della fonte caduta restano quelli precedenti
    offers = keepFailedOfferFields(merged.offers, before, failed, now);
    const losing = [...bySource.keys()].find((name) => priceLossAnomaly(before, offers, name));
    if (!losing) break;
    logger.warn({ catalogRunId: runId, source: losing, anomaly: "price_loss" }, "Fonte del catalogo con dati anomali: trattata come caduta");
    fail(losing, new SourceError(losing, "anomalous"), bySource.get(losing)!.length, "price_loss");
  }

  const { newProviders, versions } = await writeCatalog({ ...merged, offers }, failures.length > 0, now);
  const accounts = await reverifyAccounts();
  await enrichFromCatalog(db, {});
  // Un errore qui non fa perdere il resto del riepilogo. Trasversale alle organizzazioni (giro del catalogo): `GET
  // /catalog/status` mostra a ognuno solo le voci con il modello di un suo account
  const agents = await findDeprecatingAgents({ now }).catch((err: unknown) => {
    logger.warn({ catalogRunId: runId, errName: err instanceof Error ? err.name : "unknown" }, "Agenti con il modello in dismissione non letti");
    return [];
  });
  const summary: OfferSummary = {
    ...summarizeOffers(before, offers, (o) => versions.get(o.canonicalKey) ?? ""),
    newProviders,
    accounts,
    agents,
    sources: report,
  };
  await finishRun(runId, {
    status: failures.length ? "partial" : "completed",
    error: failures.length ? `aggiornamento parziale: ${failures[0]}` : null,
    summary,
  });
}

/**
 * Avvia un aggiornamento: inserisce la riga `running` (se ce n'è già una → `CatalogBusyError`) e
 * prosegue in background. `done` si risolve a esecuzione chiusa e non rigetta mai.
 */
export async function startCatalogRefresh(opts: {
  trigger: "scheduled" | "manual";
  userId: number | null;
  fetchImpl?: typeof fetch;
}): Promise<{ run: CatalogRun; done: Promise<void> }> {
  // Un'esecuzione appesa non deve bloccare per sempre le successive (indice unico sulla riga `running`)
  await failStaleCatalogRuns();
  let run: CatalogRun;
  try {
    const [inserted] = await db
      .insert(catalogRunsTable)
      .values({ trigger: opts.trigger, userId: opts.userId, status: "running" })
      .returning();
    run = inserted!;
  } catch (err) {
    if (isUniqueViolation(err, "catalog_runs_one_running")) throw new CatalogBusyError();
    throw err;
  }

  const done = executeRefresh(run.id, opts.fetchImpl ?? fetch)
    .catch(async (err: unknown) => {
      logger.error({ catalogRunId: run.id, errName: err instanceof Error ? err.name : "unknown" }, "Aggiornamento del catalogo non riuscito");
      await finishRun(run.id, { status: "failed", error: UNEXPECTED_ERROR });
    })
    .then(pruneRuns)
    .catch((err: unknown) => {
      logger.error({ catalogRunId: run.id, errName: err instanceof Error ? err.name : "unknown" }, "Chiusura dell'aggiornamento del catalogo non riuscita");
    });
  return { run, done };
}

/** All'avvio: le esecuzioni rimaste `running` sono state interrotte dal riavvio. */
export async function failInterruptedCatalogRuns(): Promise<number> {
  const rows = await db
    .update(catalogRunsTable)
    .set({ status: "failed", error: INTERRUPTED_ERROR, finishedAt: new Date() })
    .where(eq(catalogRunsTable.status, "running"))
    .returning({ id: catalogRunsTable.id });
  return rows.length;
}

/** Chiude le esecuzioni `running` partite da oltre `STALE_RUN_MS`: a ogni controllo dello scheduler e prima di ogni avvio. */
export async function failStaleCatalogRuns(now: Date = new Date()): Promise<number> {
  const rows = await db
    .update(catalogRunsTable)
    .set({ status: "failed", error: STALE_ERROR, finishedAt: now })
    .where(and(eq(catalogRunsTable.status, "running"), lt(catalogRunsTable.startedAt, new Date(now.getTime() - STALE_RUN_MS))))
    .returning({ id: catalogRunsTable.id });
  return rows.length;
}
