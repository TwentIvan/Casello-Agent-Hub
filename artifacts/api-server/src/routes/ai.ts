import { Router, type IRouter, type RequestHandler, type Response } from "express";
import { and, asc, count, eq, inArray, ne, sql } from "drizzle-orm";
import {
  db,
  agentsTable,
  aiAccountsTable,
  aiModelsTable,
  analysesTable,
  appsTable,
  evolutionCyclesTable,
  modelOffersTable,
  modelsTable,
  nodesTable,
  providersTable,
  usersTable,
  type AiAccount,
  type AiModel,
  type ModelOfferRow,
  type ProviderRow,
} from "@workspace/db";
import {
  AddAiAccountModelBody,
  AddAiAccountModelParams,
  AddAiAccountModelResponse,
  CreateAiAccountBody,
  CreateAiAccountResponse,
  DeleteAiAccountParams,
  EstimateAnalysisCostQueryParams,
  EstimateAnalysisCostResponse,
  ListAiAccountModelsParams,
  ListAiAccountModelsResponse,
  ListAiAccountsResponse,
  ListAiModelsResponse,
  ListAiProvidersResponse,
  ProbeAiModelParams,
  ProbeAiModelResponse,
  SetDefaultAiAccountParams,
  SetDefaultAiAccountResponse,
  UpdateAiAccountBody,
  UpdateAiAccountParams,
  UpdateAiAccountResponse,
  UpdateAiModelBody,
  UpdateAiModelParams,
  UpdateAiModelResponse,
  VerifyAiAccountParams,
  VerifyAiAccountResponse,
} from "@workspace/api-zod";
import { currentUserId, orgActor, sessionOnly } from "../lib/auth";
import { ORG_MESSAGES } from "../lib/org/messages";
import { estimateAnalysisCost } from "../lib/ai/estimate";
import { discoverModels, ProviderError, type DiscoveredModel } from "../lib/ai/discovery";
import { upsertDiscovered, verifyAccount, type Tx } from "../lib/ai/accounts";
import { ModelAccessError } from "../lib/ai/executor";
import { HttpError, NODE_PROVIDER, nodeTurnReady, validateFallback } from "../lib/ai/node-account";
import { effectiveStatus, isSelectable, pickRecommended } from "../lib/ai/model-status";
import { listModelUses } from "../lib/ai/model-usage";
import { ProbeUnsupportedError, probeModel } from "../lib/ai/probe";
import {
  LEGACY_GATEWAY_PROVIDER,
  normalizeBaseUrl,
  privateNetworkAllowed,
  validateBaseUrl,
  type AiProvider,
} from "../lib/ai/providers";
import { isUniqueViolation } from "../lib/pg-errors";
import { budgetColumn } from "../lib/budget";
import { decryptSecret, encryptSecret } from "../lib/secrets";
import { rateLimit } from "../middlewares/rate-limit";
import { parseRequest } from "../middlewares/error-handler";

// Account AI dell'utente (provider, chiave cifrata, modelli e prezzi) e stima dei costi.
// Ogni route vede solo gli account dell'utente corrente. La chiave non esce mai: solo `keySet`.

const ACCOUNT_NOT_FOUND = "account non trovato";
const MODEL_NOT_FOUND = "modello non trovato";
const PRIVATE_ONLY_CUSTOM = "rete privata consentita solo per gli account personalizzati o di provider non gestiti";
const BASE_URL_ONLY_CUSTOM = "base URL modificabile solo per gli account personalizzati (custom)";
const BASE_URL_REQUIRED = "indirizzo obbligatorio per questo provider";
const KEY_REQUIRED = "chiave obbligatoria per questo provider";
const PROVIDER_UNKNOWN = "provider sconosciuto";
const PROVIDER_COMING = "esecutore non ancora disponibile per questo provider";
const UNMANAGED_BASE_URL_REQUIRED = "provider non gestito: inserisci l'indirizzo compatibile OpenAI";
const NAME_REQUIRED = "nome obbligatorio, senza caratteri di controllo";
const BAD_MODEL_ID = "id del modello non valido";
const MODEL_EXISTS = "modello già presente nell'account";
const NODE_UNAVAILABLE = "nodo non disponibile";
const NODE_HAS_ACCOUNT = "il nodo ha già un account Claude Code";
const NODE_NO_CONNECTION = "l'account Claude Code non ha chiave né indirizzo";
const NODE_ONLY_NODE_PROVIDER = "il nodo vale solo per gli account Claude Code";
const FALLBACK_ONLY_NODE_PROVIDER = "il modello di ripiego vale solo per gli account Claude Code";
const USED_BY_MAX_NAMES = 10;

// Caratteri di controllo C0, DEL e C1
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;

function toNumber(v: string | null): number | null {
  if (v === null) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function toPrice(v: number | null | undefined): string | null {
  return v === null || v === undefined ? null : String(v);
}

/**
 * Forma pubblica di un account: mai `apiKeyEnc` né `userId`. `allowPrivateNetwork` è il consenso effettivo:
 * quello salvato, solo se lo stato attuale del provider (`providerStatus`) ammette ancora la rete privata.
 */
type NodeInfo = { name: string; status: string; lastTurnPollAt: Date | null };

function toPublicAccount(a: AiAccount, modelCount: number, providerStatus: string | undefined, node: NodeInfo | undefined) {
  return {
    id: a.id,
    name: a.name,
    provider: a.provider,
    baseUrl: a.baseUrl,
    allowPrivateNetwork: a.allowPrivateNetwork && privateNetworkAllowed({ slug: a.provider, status: providerStatus ?? "" }),
    isDefault: a.isDefault,
    status: a.status,
    lastError: a.lastError,
    lastCheckedAt: a.lastCheckedAt,
    keySet: a.apiKeyEnc !== null,
    modelCount,
    monthlyBudgetUsd: toNumber(a.monthlyBudgetUsd),
    nodeId: a.nodeId,
    nodeName: node?.name ?? null,
    nodeTurnReady: node !== undefined && nodeTurnReady(node),
    fallbackAiModelId: a.fallbackAiModelId,
  };
}

/** Offerta del catalogo collegata a un modello di un account, con il rilascio del suo modello. */
type LinkedOffer = Pick<ModelOfferRow, "status" | "deprecationDate" | "supportsTools"> & { releasedAt: Date | null };

/**
 * Forma pubblica di un modello, con lo stato effettivo calcolato dall'offerta del catalogo collegata (null se
 * non c'è): stato, dismissione e strumenti dall'offerta, rilascio dal suo modello. `recommended` lo imposta
 * solo GET /ai/models.
 */
function toPublicModel(m: AiModel, offer: LinkedOffer | null, now: Date) {
  const deprecationDate = offer?.deprecationDate ?? null;
  const status = effectiveStatus(
    { availability: m.availability, catalogStatus: offer?.status ?? null, deprecationDate },
    now,
  );
  const supportsTools = offer ? offer.supportsTools : m.supportsTools;
  return {
    id: m.id,
    accountId: m.accountId,
    modelId: m.modelId,
    displayName: m.displayName,
    contextTokens: m.contextTokens,
    priceInput: toNumber(m.priceInputPerMtok),
    priceOutput: toNumber(m.priceOutputPerMtok),
    priceSource: m.priceSource as "provider" | "manual" | "seed" | "catalog" | null,
    hidden: m.hidden,
    availability: m.availability,
    supportsTools,
    status,
    deprecationDate,
    releasedAt: offer?.releasedAt ?? null,
    selectable: isSelectable(status, supportsTools, m.modelId),
    recommended: false,
    lastProbeAt: m.lastProbeAt,
    lastProbeOk: m.lastProbeOk,
    monthlyBudgetUsd: toNumber(m.monthlyBudgetUsd),
  };
}

/** Modelli con l'offerta collegata e il suo modello (left join). */
function selectModelsWithCatalog() {
  return db
    .select({ model: aiModelsTable, offer: modelOffersTable, releasedAt: modelsTable.releasedAt })
    .from(aiModelsTable)
    .leftJoin(modelOffersTable, eq(aiModelsTable.offerId, modelOffersTable.id))
    .leftJoin(modelsTable, eq(modelOffersTable.modelId, modelsTable.id));
}

/** Offerta collegata di una riga di `selectModelsWithCatalog`. */
function linkedOffer(row: { offer: ModelOfferRow | null; releasedAt: Date | null }): LinkedOffer | null {
  return row.offer ? { ...row.offer, releasedAt: row.releasedAt } : null;
}

/** Forma pubblica di un modello riletto dal DB; undefined se è sparito. */
async function publicModel(id: number) {
  const [row] = await selectModelsWithCatalog().where(eq(aiModelsTable.id, id)).limit(1);
  return row ? toPublicModel(row.model, linkedOffer(row), new Date()) : undefined;
}

/**
 * Condizione "visibile all'utente": solo i suoi account. Il vecchio account del gateway (senza proprietario,
 * finché la migrazione `-post` non lo elimina) non lo vede nessuno.
 */
function visibleTo(userId: number) {
  return eq(aiAccountsTable.userId, userId);
}

async function findVisibleAccount(id: number, userId: number): Promise<AiAccount | undefined> {
  const [row] = await db
    .select()
    .from(aiAccountsTable)
    .where(and(eq(aiAccountsTable.id, id), visibleTo(userId)))
    .limit(1);
  return row;
}

/** Account modificabile dall'utente: altrui o inesistente → 404 (risposta già inviata, restituisce undefined). */
async function findWritableAccount(id: number, userId: number, res: Response): Promise<AiAccount | undefined> {
  const account = await findVisibleAccount(id, userId);
  if (!account) {
    res.status(404).json({ error: ACCOUNT_NOT_FOUND });
    return undefined;
  }
  return account;
}

async function modelCounts(accountIds: number[]): Promise<Map<number, number>> {
  if (!accountIds.length) return new Map();
  const rows = await db
    .select({ accountId: aiModelsTable.accountId, n: count() })
    .from(aiModelsTable)
    .where(inArray(aiModelsTable.accountId, accountIds))
    .groupBy(aiModelsTable.accountId);
  return new Map(rows.map((r) => [r.accountId, Number(r.n)]));
}

/** Stato attuale dei provider degli account, per slug. */
async function providerStatuses(accounts: AiAccount[]): Promise<Map<string, string>> {
  const slugs = [...new Set(accounts.map((a) => a.provider))];
  if (!slugs.length) return new Map();
  const rows = await db
    .select({ slug: providersTable.slug, status: providersTable.status })
    .from(providersTable)
    .where(inArray(providersTable.slug, slugs));
  return new Map(rows.map((r) => [r.slug, r.status]));
}

/** Nodi degli account (per id), per nome e prontezza. */
async function nodesOf(accounts: AiAccount[]): Promise<Map<number, NodeInfo>> {
  const ids = [...new Set(accounts.map((a) => a.nodeId).filter((n): n is number => n !== null))];
  if (!ids.length) return new Map();
  const rows = await db
    .select({ id: nodesTable.id, name: nodesTable.name, status: nodesTable.status, lastTurnPollAt: nodesTable.lastTurnPollAt })
    .from(nodesTable)
    .where(inArray(nodesTable.id, ids));
  return new Map(rows.map((r) => [r.id, r]));
}

/** Forma pubblica riletta dal DB; undefined se l'account è sparito nel frattempo. */
async function publicAccount(id: number) {
  const [account] = await db.select().from(aiAccountsTable).where(eq(aiAccountsTable.id, id));
  if (!account) return undefined;
  const [counts, statuses, nodes] = await Promise.all([modelCounts([id]), providerStatuses([account]), nodesOf([account])]);
  return toPublicAccount(account, counts.get(id) ?? 0, statuses.get(account.provider), account.nodeId === null ? undefined : nodes.get(account.nodeId));
}

/** Risponde con l'account riletto, o 404 se è stato eliminato durante la richiesta. */
async function sendAccount(res: Response, id: number, schema: { parse(v: unknown): unknown }, status = 200) {
  const account = await publicAccount(id);
  if (!account) {
    res.status(404).json({ error: ACCOUNT_NOT_FOUND });
    return;
  }
  res.status(status).json(schema.parse(account));
}

/**
 * Provider della tabella `providers` (registro o scoperto); undefined se lo slug non esiste o è quello del
 * vecchio gateway.
 */
async function findProvider(slug: string): Promise<ProviderRow | undefined> {
  if (slug === LEGACY_GATEWAY_PROVIDER) return undefined;
  const [row] = await db.select().from(providersTable).where(eq(providersTable.slug, slug)).limit(1);
  return row;
}

/**
 * Regole sull'indirizzo di un account secondo il provider: lo inserisce l'utente per custom, per i provider
 * non gestiti (compatibili OpenAI all'indirizzo dell'utente) e per i gestiti senza indirizzo predefinito;
 * la rete privata è ammessa solo per custom e i non gestiti.
 */
function providerRules(p: ProviderRow): { editableBaseUrl: boolean; privateNetwork: boolean } {
  const isCustom = p.slug === "custom";
  const unmanaged = p.status === "unmanaged";
  const managedNoDefault = p.status === "managed" && p.defaultBaseUrl === null;
  // L'account nodo non ha indirizzo: si sceglie il nodo
  if (p.slug === NODE_PROVIDER) return { editableBaseUrl: false, privateNetwork: false };
  return { editableBaseUrl: isCustom || unmanaged || managedNoDefault, privateNetwork: privateNetworkAllowed(p) };
}

const STATUS_ORDER: Record<ProviderRow["status"], number> = { managed: 0, coming: 1, unmanaged: 2 };

/** Nome dell'account ripulito; null se vuoto o con caratteri di controllo. */
function cleanName(raw: string): string | null {
  const name = raw.trim();
  return name && !CONTROL_RE.test(name) ? name : null;
}

/**
 * Account visibili all'utente, nell'ordine della console: il predefinito, poi per nome, quelli in
 * errore in fondo.
 */
async function visibleAccountsSorted(userId: number): Promise<AiAccount[]> {
  const rows = await db.select().from(aiAccountsTable).where(visibleTo(userId));
  const rank = (a: AiAccount) => (a.isDefault ? 0 : a.status === "error" ? 2 : 1);
  return rows.sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name, "it") || a.id - b.id);
}

/** Blocca la riga dell'utente: serializza le operazioni sul predefinito (indice unico parziale). */
async function lockUser(tx: Tx, userId: number): Promise<void> {
  await tx.select({ id: usersTable.id }).from(usersTable).where(eq(usersTable.id, userId)).for("update");
}

/**
 * "account usato da: <agenti>, squadra <nome>, evoluzione di <app>, analisi #<id>": al massimo 10 nomi, poi "…";
 * null se libero. Bloccano l'eliminazione gli agenti, i ruoli delle squadre attive (una voce per squadra), i cicli
 * di evoluzione attivi e le analisi in coda o in corso; le analisi concluse (completate, fallite, interrotte)
 * perdono solo il collegamento (ON DELETE SET NULL) e tengono `model` e `cost_usd`. Non bloccano, perché degradano
 * da sole: le impostazioni dell'utente, le squadre in bozza, i modelli di squadra e i ripieghi degli account nodo.
 *
 * Il blocco è trasversale alle organizzazioni: l'account è personale e un suo modello può servire a oggetti di
 * qualunque organizzazione dell'utente. Nel messaggio però si nominano solo gli oggetti dell'organizzazione attiva
 * (`organizationId`; null = nessuna): quelli delle altre, o senza organizzazione, si contano in una riga fissa
 * (`ORG_MESSAGES.usesElsewhere`), mai per nome.
 */
async function usedByMessage(accountId: number, organizationId: number | null, executor: Tx | typeof db = db): Promise<string | null> {
  const modelIds = executor
    .select({ id: aiModelsTable.id })
    .from(aiModelsTable)
    .where(eq(aiModelsTable.accountId, accountId));
  const here = (org: number | null): boolean => organizationId !== null && org === organizationId;
  const agents = await executor
    .select({ name: agentsTable.name, organizationId: appsTable.organizationId })
    .from(agentsTable)
    .innerJoin(appsTable, eq(appsTable.id, agentsTable.appId))
    .where(inArray(agentsTable.aiModelId, modelIds))
    .orderBy(asc(agentsTable.name), asc(agentsTable.id));
  const analyses = await executor
    .select({ id: analysesTable.id, organizationId: analysesTable.organizationId })
    .from(analysesTable)
    .where(and(inArray(analysesTable.aiModelId, modelIds), inArray(analysesTable.status, ["queued", "running"])))
    .orderBy(asc(analysesTable.id));
  // Squadre attive con un ruolo su un modello dell'account: tutte (per il blocco) e quelle dell'organizzazione attiva (per i nomi)
  const activeTeams = async (org?: number) => {
    const out = new Map<number, string>();
    for (const use of await listModelUses({ accountId, ...(org !== undefined ? { organizationId: org } : {}) }, executor)) {
      if (use.kind === "team_role" && use.teamStatus === "active") out.set(use.refId, use.refName);
    }
    return out;
  };
  const allTeams = await activeTeams();
  const teamsHere = organizationId === null ? new Map<number, string>() : await activeTeams(organizationId);
  const cycles = await executor
    .select({ appName: appsTable.name, organizationId: appsTable.organizationId })
    .from(evolutionCyclesTable)
    .innerJoin(appsTable, eq(evolutionCyclesTable.appId, appsTable.id))
    .where(and(inArray(evolutionCyclesTable.analysisAiModelId, modelIds), eq(evolutionCyclesTable.status, "active")))
    .orderBy(asc(appsTable.name), asc(evolutionCyclesTable.id));
  const names = [
    ...agents.filter((a) => here(a.organizationId)).map((a) => a.name),
    ...[...teamsHere.values()].map((name) => `squadra ${name}`),
    ...cycles.filter((c) => here(c.organizationId)).map((c) => `evoluzione di ${c.appName}`),
    ...analyses.filter((a) => here(a.organizationId)).map((a) => `analisi #${a.id}`),
  ];
  const elsewhere =
    agents.filter((a) => !here(a.organizationId)).length +
    (allTeams.size - teamsHere.size) +
    cycles.filter((c) => !here(c.organizationId)).length +
    analyses.filter((a) => !here(a.organizationId)).length;
  if (!names.length && elsewhere === 0) return null;
  const shown = names.slice(0, USED_BY_MAX_NAMES);
  const list = shown.length ? `${shown.join(", ")}${names.length > USED_BY_MAX_NAMES ? ", …" : ""}` : "";
  const others = elsewhere > 0 ? ORG_MESSAGES.usesElsewhere(elsewhere) : "";
  return `account usato da: ${list && others ? `${list} e ${others}` : list || others}`;
}

/** Violazione di chiave esterna (23503): un riferimento arrivato tra il controllo e l'eliminazione. */
function isForeignKeyViolation(err: unknown): boolean {
  let current: unknown = err;
  for (let i = 0; i < 4 && current; i++) {
    const e = current as { code?: unknown; cause?: unknown };
    if (e.code === "23503") return true;
    current = e.cause;
  }
  return false;
}

type CreateBody = ReturnType<typeof CreateAiAccountBody.parse>;
type UpdateBody = ReturnType<typeof UpdateAiAccountBody.parse>;

/**
 * Creazione di un account nodo: nessuna chiave né indirizzo, nessuna chiamata di rete. Il nodo dev'essere un
 * nodo attivo dell'utente e senza altro account; i modelli li scrive il ramo nodo della verifica.
 */
async function createNodeAccount(userId: number, body: CreateBody, res: Response): Promise<void> {
  const name = cleanName(body.name);
  if (!name) {
    res.status(400).json({ error: NAME_REQUIRED });
    return;
  }
  if (body.apiKey != null || body.baseUrl != null || body.allowPrivateNetwork === true) {
    res.status(400).json({ error: NODE_NO_CONNECTION });
    return;
  }
  const [node] =
    body.nodeId === undefined
      ? []
      : await db
          .select({ id: nodesTable.id })
          .from(nodesTable)
          .where(and(eq(nodesTable.id, body.nodeId), eq(nodesTable.userId, userId), eq(nodesTable.status, "active")))
          .limit(1);
  if (!node) {
    res.status(400).json({ error: NODE_UNAVAILABLE });
    return;
  }
  const fallback = body.fallbackAiModelId ?? null;
  try {
    await validateFallback(userId, fallback);
  } catch (err) {
    if (!(err instanceof HttpError)) throw err;
    res.status(err.status).json({ error: err.message });
    return;
  }
  let created: AiAccount;
  try {
    created = await db.transaction(async (tx) => {
      await lockUser(tx, userId);
      const [current] = await tx
        .select({ id: aiAccountsTable.id })
        .from(aiAccountsTable)
        .where(and(eq(aiAccountsTable.userId, userId), eq(aiAccountsTable.isDefault, true)))
        .limit(1);
      const [row] = await tx
        .insert(aiAccountsTable)
        .values({
          userId,
          name,
          provider: NODE_PROVIDER,
          baseUrl: "",
          apiKeyEnc: null,
          allowPrivateNetwork: false,
          isDefault: !current,
          status: "unverified",
          nodeId: node.id,
          fallbackAiModelId: fallback,
        })
        .returning();
      return row!;
    });
  } catch (err) {
    // Indice unico: un solo account per nodo (anche per due richieste insieme)
    if (!isUniqueViolation(err)) throw err;
    res.status(409).json({ error: NODE_HAS_ACCOUNT });
    return;
  }
  // Ramo nodo della verifica: scrive modelli e stato senza rete
  await verifyAccount(created);
  await sendAccount(res, created.id, CreateAiAccountResponse, 201);
}

/** Modifica di un account nodo: nome, tetto e ripiego; chiave, indirizzo e rete privata non esistono. */
async function updateNodeAccount(account: AiAccount, body: UpdateBody, res: Response): Promise<void> {
  if (body.apiKey !== undefined || body.baseUrl !== undefined || body.allowPrivateNetwork !== undefined) {
    res.status(400).json({ error: NODE_NO_CONNECTION });
    return;
  }
  const set: Partial<typeof aiAccountsTable.$inferInsert> = {};
  if (body.name !== undefined) {
    const name = cleanName(body.name);
    if (!name) {
      res.status(400).json({ error: NAME_REQUIRED });
      return;
    }
    set.name = name;
  }
  if (body.monthlyBudgetUsd !== undefined) set.monthlyBudgetUsd = budgetColumn(body.monthlyBudgetUsd);
  if (body.fallbackAiModelId !== undefined) {
    try {
      await validateFallback(account.userId!, body.fallbackAiModelId);
    } catch (err) {
      if (!(err instanceof HttpError)) throw err;
      res.status(err.status).json({ error: err.message });
      return;
    }
    set.fallbackAiModelId = body.fallbackAiModelId;
  }
  if (Object.keys(set).length) {
    await db.update(aiAccountsTable).set({ ...set, updatedAt: new Date() }).where(eq(aiAccountsTable.id, account.id));
  }
  await sendAccount(res, account.id, UpdateAiAccountResponse);
}

export function createAiRouter(opts: { providerRateLimit?: RequestHandler; probeRateLimit?: RequestHandler } = {}): IRouter {
  const router: IRouter = Router();
  // Le route che chiamano un provider esterno (creazione, verifica, modifica) hanno un limite per IP,
  // separato da quello delle run: 20 al minuto.
  const providerLimit = opts.providerRateLimit ?? rateLimit({ limit: 20, windowMs: 60_000 });
  // La prova di un modello costa (poco) all'account: 5 al minuto per IP, contatore a parte
  const probeLimit = opts.probeRateLimit ?? rateLimit({ limit: 5, windowMs: 60_000 });

  router.get("/ai/accounts", async (req, res) => {
    const accounts = await visibleAccountsSorted(currentUserId(req));
    const [counts, statuses, nodes] = await Promise.all([modelCounts(accounts.map((a) => a.id)), providerStatuses(accounts), nodesOf(accounts)]);
    res.json(
      ListAiAccountsResponse.parse(
        accounts.map((a) => toPublicAccount(a, counts.get(a.id) ?? 0, statuses.get(a.provider), a.nodeId === null ? undefined : nodes.get(a.nodeId))),
      ),
    );
  });

  // Registro per la creazione degli account: gestiti per nome, poi in arrivo, poi non gestiti
  router.get("/ai/providers", async (_req, res) => {
    const rows = await db.select().from(providersTable).where(ne(providersTable.slug, LEGACY_GATEWAY_PROVIDER));
    rows.sort((a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status] || a.name.localeCompare(b.name, "it"));
    res.json(
      ListAiProvidersResponse.parse(
        rows.map((p) => ({
          slug: p.slug,
          name: p.name,
          protocol: p.protocol,
          status: p.status,
          defaultBaseUrl: p.defaultBaseUrl,
          editableBaseUrl: providerRules(p).editableBaseUrl,
          requiresNode: p.protocol === "claude_code_node",
        })),
      ),
    );
  });

  router.post("/ai/accounts", sessionOnly, providerLimit, async (req, res) => {
    const userId = currentUserId(req);
    const body = parseRequest(CreateAiAccountBody, req.body);
    const provider: AiProvider = body.provider;
    // Dalla tabella: i provider scoperti dall'aggiornamento del catalogo esistono solo lì
    const info = await findProvider(provider);
    if (!info) {
      res.status(400).json({ error: PROVIDER_UNKNOWN });
      return;
    }
    if (info.status === "coming") {
      res.status(400).json({ error: PROVIDER_COMING });
      return;
    }
    const isNode = provider === NODE_PROVIDER;
    if (!isNode && body.nodeId !== undefined) {
      res.status(400).json({ error: NODE_ONLY_NODE_PROVIDER });
      return;
    }
    if (!isNode && body.fallbackAiModelId !== undefined) {
      res.status(400).json({ error: FALLBACK_ONLY_NODE_PROVIDER });
      return;
    }
    if (isNode) {
      await createNodeAccount(userId, body, res);
      return;
    }
    const isCustom = provider === "custom";
    const rules = providerRules(info);
    const allowPrivateNetwork = body.allowPrivateNetwork === true;
    if (allowPrivateNetwork && !rules.privateNetwork) {
      res.status(400).json({ error: PRIVATE_ONLY_CUSTOM });
      return;
    }
    const name = cleanName(body.name);
    if (!name) {
      res.status(400).json({ error: NAME_REQUIRED });
      return;
    }

    let baseUrl: string;
    const requested = body.baseUrl == null ? "" : normalizeBaseUrl(body.baseUrl);
    if (rules.editableBaseUrl) {
      if (!requested) {
        res.status(400).json({ error: info.status === "unmanaged" ? UNMANAGED_BASE_URL_REQUIRED : BASE_URL_REQUIRED });
        return;
      }
      baseUrl = requested;
    } else if (info.defaultBaseUrl !== null) {
      baseUrl = info.defaultBaseUrl;
      // La console può rimandare il base URL precompilato: ammesso solo se coincide
      if (requested && requested !== baseUrl) {
        res.status(400).json({ error: BASE_URL_ONLY_CUSTOM });
        return;
      }
    } else {
      // Gestito senza indirizzo e non modificabile: non accade con gli stati di oggi
      res.status(400).json({ error: PROVIDER_COMING });
      return;
    }
    const urlError = validateBaseUrl(baseUrl, allowPrivateNetwork);
    if (urlError) {
      res.status(400).json({ error: urlError });
      return;
    }

    const apiKey = body.apiKey?.trim() || null;
    if (apiKey === null && !isCustom) {
      res.status(400).json({ error: KEY_REQUIRED });
      return;
    }

    // Chiave in chiaro solo in memoria, per la scoperta dei modelli
    let models: DiscoveredModel[];
    try {
      models = await discoverModels({ provider, baseUrl, apiKey, allowPrivateNetwork });
    } catch (err) {
      if (!(err instanceof ProviderError)) throw err;
      if (err.kind !== "no_models") {
        res.status(400).json({ error: err.message });
        return;
      }
      models = [];
    }

    const apiKeyEnc = apiKey === null ? null : encryptSecret(apiKey);
    const now = new Date();
    const id = await db.transaction(async (tx) => {
      await lockUser(tx, userId);
      const [current] = await tx
        .select({ id: aiAccountsTable.id })
        .from(aiAccountsTable)
        .where(and(eq(aiAccountsTable.userId, userId), eq(aiAccountsTable.isDefault, true)))
        .limit(1);
      const [created] = await tx
        .insert(aiAccountsTable)
        .values({
          userId,
          name,
          provider,
          baseUrl,
          apiKeyEnc,
          allowPrivateNetwork,
          isDefault: !current,
          status: "ok",
          lastError: null,
          lastCheckedAt: now,
        })
        .returning({ id: aiAccountsTable.id });
      await upsertDiscovered(tx, created!.id, models);
      return created!.id;
    });
    await sendAccount(res, id, CreateAiAccountResponse, 201);
  });

  router.patch("/ai/accounts/:id", sessionOnly, providerLimit, async (req, res) => {
    const userId = currentUserId(req);
    const { id } = parseRequest(UpdateAiAccountParams, req.params);
    const body = parseRequest(UpdateAiAccountBody, req.body);
    const account = await findWritableAccount(id, userId, res);
    if (!account) return;
    if (account.provider === NODE_PROVIDER) {
      await updateNodeAccount(account, body, res);
      return;
    }
    if (body.fallbackAiModelId !== undefined) {
      res.status(400).json({ error: FALLBACK_ONLY_NODE_PROVIDER });
      return;
    }
    const isCustom = account.provider === "custom";
    const info = await findProvider(account.provider);
    const rules = info ? providerRules(info) : { editableBaseUrl: false, privateNetwork: false };

    const set: Partial<typeof aiAccountsTable.$inferInsert> = {};
    if (body.name !== undefined) {
      const name = cleanName(body.name);
      if (!name) {
        res.status(400).json({ error: NAME_REQUIRED });
        return;
      }
      set.name = name;
    }
    if (body.monthlyBudgetUsd !== undefined) set.monthlyBudgetUsd = budgetColumn(body.monthlyBudgetUsd);

    // Il consenso salvato non vale più se il provider è diventato gestito: si usa quello effettivo
    const storedPrivate = account.allowPrivateNetwork && rules.privateNetwork;
    let allowPrivateNetwork = storedPrivate;
    if (body.allowPrivateNetwork !== undefined) {
      if (body.allowPrivateNetwork && !rules.privateNetwork) {
        res.status(400).json({ error: PRIVATE_ONLY_CUSTOM });
        return;
      }
      allowPrivateNetwork = body.allowPrivateNetwork;
    }
    let baseUrl = account.baseUrl;
    if (body.baseUrl !== undefined) {
      const requested = normalizeBaseUrl(body.baseUrl);
      if (!rules.editableBaseUrl && requested !== account.baseUrl) {
        res.status(400).json({ error: BASE_URL_ONLY_CUSTOM });
        return;
      }
      if (!requested) {
        res.status(400).json({ error: info?.status === "unmanaged" ? UNMANAGED_BASE_URL_REQUIRED : BASE_URL_REQUIRED });
        return;
      }
      baseUrl = requested;
    }
    const connectionChanged = baseUrl !== account.baseUrl || allowPrivateNetwork !== storedPrivate;
    if (connectionChanged) {
      const urlError = validateBaseUrl(baseUrl, allowPrivateNetwork);
      if (urlError) {
        res.status(400).json({ error: urlError });
        return;
      }
    }

    // Chiave: assente o "" = invariata; null = rimossa (solo custom); un valore la sostituisce
    let newKey: { plain: string | null } | null = null;
    if (body.apiKey === null) {
      if (!isCustom) {
        res.status(400).json({ error: KEY_REQUIRED });
        return;
      }
      if (account.apiKeyEnc !== null) newKey = { plain: null };
    } else if (body.apiKey !== undefined && body.apiKey.trim() !== "") {
      newKey = { plain: body.apiKey.trim() };
    }

    const now = new Date();
    if (newKey === null && !connectionChanged) {
      // Solo nome e tetto: nessuna chiamata al provider
      if (Object.keys(set).length) {
        await db.update(aiAccountsTable).set({ ...set, updatedAt: now }).where(eq(aiAccountsTable.id, account.id));
      }
      await sendAccount(res, account.id, UpdateAiAccountResponse);
      return;
    }

    // Chiave, indirizzo o consenso nuovi: si verificano in memoria con i valori candidati PRIMA di
    // salvarli. Se il provider li rifiuta → 400 e l'account resta com'era (chiave, URL, stato, modelli).
    let models: DiscoveredModel[];
    try {
      let apiKey: string | null;
      if (newKey !== null) {
        apiKey = newKey.plain;
      } else if (account.apiKeyEnc === null) {
        apiKey = null;
      } else {
        try {
          apiKey = decryptSecret(account.apiKeyEnc);
        } catch {
          throw new ProviderError("auth");
        }
      }
      models = await discoverModels({ provider: account.provider, baseUrl, apiKey, allowPrivateNetwork });
    } catch (err) {
      if (!(err instanceof ProviderError)) throw err;
      if (err.kind !== "no_models") {
        res.status(400).json({ error: err.message });
        return;
      }
      models = [];
    }

    if (connectionChanged) {
      set.baseUrl = baseUrl;
      set.allowPrivateNetwork = allowPrivateNetwork;
    }
    if (newKey !== null) set.apiKeyEnc = newKey.plain === null ? null : encryptSecret(newKey.plain);
    await db.transaction(async (tx) => {
      const updated = await tx
        .update(aiAccountsTable)
        .set({ ...set, status: "ok", lastError: null, lastCheckedAt: now, updatedAt: now })
        .where(eq(aiAccountsTable.id, account.id))
        .returning({ id: aiAccountsTable.id });
      // Account eliminato nel frattempo: sendAccount risponde 404
      if (updated.length) await upsertDiscovered(tx, account.id, models);
    });
    await sendAccount(res, account.id, UpdateAiAccountResponse);
  });

  router.delete("/ai/accounts/:id", sessionOnly, async (req, res) => {
    const userId = currentUserId(req);
    const { id } = parseRequest(DeleteAiAccountParams, req.params);
    const account = await findWritableAccount(id, userId, res);
    if (!account) return;
    // Nel messaggio si nominano solo gli oggetti dell'organizzazione attiva (sessione della piattaforma: nessuna)
    const organizationId = req.auth?.kind === "platform" ? null : orgActor(req).organizationId;
    let usedBy: string | null;
    try {
      usedBy = await db.transaction(async (tx): Promise<string | null> => {
        await lockUser(tx, userId);
        // FOR UPDATE sui modelli: chi li sta collegando (agente, nuova analisi) aspetta questa transazione,
        // quindi il controllo qui sotto vede tutti i riferimenti che contano
        await tx.select({ id: aiModelsTable.id }).from(aiModelsTable).where(eq(aiModelsTable.accountId, account.id)).for("update");
        const inUse = await usedByMessage(account.id, organizationId, tx);
        if (inUse) return inUse;
        const [deleted] = await tx.delete(aiAccountsTable).where(eq(aiAccountsTable.id, account.id)).returning();
        if (!deleted?.isDefault) return null;
        // Era il predefinito: lo diventa l'account più vecchio rimasto
        const [oldest] = await tx
          .select({ id: aiAccountsTable.id })
          .from(aiAccountsTable)
          .where(eq(aiAccountsTable.userId, userId))
          .orderBy(asc(aiAccountsTable.createdAt), asc(aiAccountsTable.id))
          .limit(1);
        if (oldest) await tx.update(aiAccountsTable).set({ isDefault: true }).where(eq(aiAccountsTable.id, oldest.id));
        return null;
      });
    } catch (err) {
      if (!isForeignKeyViolation(err)) throw err;
      // Un agente l'ha scelto nel frattempo (rete di sicurezza: il FOR UPDATE lo rende improbabile)
      res.status(409).json({ error: (await usedByMessage(account.id, organizationId)) ?? "account in uso" });
      return;
    }
    if (usedBy) {
      res.status(409).json({ error: usedBy });
      return;
    }
    res.status(204).end();
  });

  router.post("/ai/accounts/:id/verify", sessionOnly, providerLimit, async (req, res) => {
    const { id } = parseRequest(VerifyAiAccountParams, req.params);
    const account = await findWritableAccount(id, currentUserId(req), res);
    if (!account) return;
    await verifyAccount(account);
    await sendAccount(res, account.id, VerifyAiAccountResponse);
  });

  router.post("/ai/accounts/:id/default", sessionOnly, async (req, res) => {
    const userId = currentUserId(req);
    const { id } = parseRequest(SetDefaultAiAccountParams, req.params);
    const account = await findWritableAccount(id, userId, res);
    if (!account) return;
    await db.transaction(async (tx) => {
      await lockUser(tx, userId);
      await tx
        .update(aiAccountsTable)
        .set({ isDefault: false })
        .where(and(eq(aiAccountsTable.userId, userId), eq(aiAccountsTable.isDefault, true), ne(aiAccountsTable.id, account.id)));
      await tx.update(aiAccountsTable).set({ isDefault: true }).where(eq(aiAccountsTable.id, account.id));
    });
    await sendAccount(res, account.id, SetDefaultAiAccountResponse);
  });

  router.get("/ai/accounts/:id/models", async (req, res) => {
    const { id } = parseRequest(ListAiAccountModelsParams, req.params);
    const account = await findVisibleAccount(id, currentUserId(req));
    if (!account) {
      res.status(404).json({ error: ACCOUNT_NOT_FOUND });
      return;
    }
    const rows = await selectModelsWithCatalog()
      .where(eq(aiModelsTable.accountId, account.id))
      .orderBy(sql`lower(${aiModelsTable.displayName})`, asc(aiModelsTable.id));
    const now = new Date();
    res.json(ListAiAccountModelsResponse.parse(rows.map((r) => toPublicModel(r.model, linkedOffer(r), now))));
  });

  router.post("/ai/accounts/:id/models", sessionOnly, async (req, res) => {
    const { id } = parseRequest(AddAiAccountModelParams, req.params);
    const body = parseRequest(AddAiAccountModelBody, req.body);
    const account = await findWritableAccount(id, currentUserId(req), res);
    if (!account) return;
    const modelId = body.modelId.trim();
    const displayName = body.displayName?.trim() || modelId;
    if (!modelId || CONTROL_RE.test(modelId) || CONTROL_RE.test(displayName)) {
      res.status(400).json({ error: BAD_MODEL_ID });
      return;
    }
    const hasPrice = body.priceInput != null || body.priceOutput != null;
    let created: AiModel | undefined;
    try {
      [created] = await db
        .insert(aiModelsTable)
        .values({
          accountId: account.id,
          modelId,
          displayName,
          contextTokens: body.contextTokens ?? null,
          priceInputPerMtok: toPrice(body.priceInput),
          priceOutputPerMtok: toPrice(body.priceOutput),
          priceSource: hasPrice ? "manual" : null,
          discovered: false,
        })
        .returning();
    } catch (err) {
      if (!isUniqueViolation(err, "ai_models_account_model_unique")) throw err;
      res.status(409).json({ error: MODEL_EXISTS });
      return;
    }
    // Un modello aggiunto a mano non ha ancora un'offerta collegata
    res.status(201).json(AddAiAccountModelResponse.parse(toPublicModel(created!, null, new Date())));
  });

  router.patch("/ai/models/:id", sessionOnly, async (req, res) => {
    const userId = currentUserId(req);
    const { id } = parseRequest(UpdateAiModelParams, req.params);
    const body = parseRequest(UpdateAiModelBody, req.body);
    const [row] = await db
      .select({ model: aiModelsTable, account: aiAccountsTable })
      .from(aiModelsTable)
      .innerJoin(aiAccountsTable, eq(aiModelsTable.accountId, aiAccountsTable.id))
      .where(and(eq(aiModelsTable.id, id), visibleTo(userId)))
      .limit(1);
    if (!row) {
      res.status(404).json({ error: MODEL_NOT_FOUND });
      return;
    }
    const set: Partial<typeof aiModelsTable.$inferInsert> = {};
    if (body.displayName !== undefined) {
      const displayName = body.displayName.trim();
      if (!displayName || CONTROL_RE.test(displayName)) {
        res.status(400).json({ error: "nome del modello non valido" });
        return;
      }
      set.displayName = displayName;
    }
    if (body.hidden !== undefined) set.hidden = body.hidden;
    if (body.monthlyBudgetUsd !== undefined) set.monthlyBudgetUsd = budgetColumn(body.monthlyBudgetUsd);
    // Un prezzo indicato (anche null) è una scelta dell'utente: la verifica non lo sovrascrive più
    if (body.priceInput !== undefined) set.priceInputPerMtok = toPrice(body.priceInput);
    if (body.priceOutput !== undefined) set.priceOutputPerMtok = toPrice(body.priceOutput);
    if (body.priceInput !== undefined || body.priceOutput !== undefined) set.priceSource = "manual";

    if (Object.keys(set).length) {
      await db.update(aiModelsTable).set({ ...set, updatedAt: new Date() }).where(eq(aiModelsTable.id, id));
    }
    const model = await publicModel(id);
    if (!model) {
      res.status(404).json({ error: MODEL_NOT_FOUND });
      return;
    }
    res.json(UpdateAiModelResponse.parse(model));
  });

  router.post("/ai/models/:id/probe", probeLimit, async (req, res) => {
    const userId = currentUserId(req);
    const { id } = parseRequest(ProbeAiModelParams, req.params);
    // Solo i modelli dei propri account: altrui o inesistente → 404
    const [owned] = await db
      .select({ id: aiModelsTable.id })
      .from(aiModelsTable)
      .innerJoin(aiAccountsTable, eq(aiModelsTable.accountId, aiAccountsTable.id))
      .where(and(eq(aiModelsTable.id, id), eq(aiAccountsTable.userId, userId)))
      .limit(1);
    if (!owned) {
      res.status(404).json({ error: MODEL_NOT_FOUND });
      return;
    }
    let result: Awaited<ReturnType<typeof probeModel>>;
    try {
      result = await probeModel(id, userId);
    } catch (err) {
      if (err instanceof ProbeUnsupportedError) {
        res.status(400).json({ error: err.message });
        return;
      }
      if (!(err instanceof ModelAccessError)) throw err;
      res.status(404).json({ error: MODEL_NOT_FOUND });
      return;
    }
    const model = await publicModel(id);
    if (!model) {
      res.status(404).json({ error: MODEL_NOT_FOUND });
      return;
    }
    res.json(ProbeAiModelResponse.parse({ ...result, model }));
  });

  router.get("/ai/models", async (req, res) => {
    const accounts = await visibleAccountsSorted(currentUserId(req));
    const ids = accounts.map((a) => a.id);
    const rows = ids.length
      ? await selectModelsWithCatalog()
          .where(and(inArray(aiModelsTable.accountId, ids), eq(aiModelsTable.hidden, false)))
          .orderBy(sql`lower(${aiModelsTable.displayName})`, asc(aiModelsTable.id))
      : [];
    const [counts, statuses, nodes] = await Promise.all([modelCounts(ids), providerStatuses(accounts), nodesOf(accounts)]);
    const now = new Date();
    const models = rows.map((r) => toPublicModel(r.model, linkedOffer(r), now));
    // I non selezionabili restano (con selectable: false): li filtra la console. Un consigliato per gruppo
    const groups = accounts.map((a) => {
      const own = models.filter((m) => m.accountId === a.id);
      const recommended = pickRecommended(own);
      return {
        account: toPublicAccount(a, counts.get(a.id) ?? 0, statuses.get(a.provider), a.nodeId === null ? undefined : nodes.get(a.nodeId)),
        models: own.map((m) => ({ ...m, recommended: m.id === recommended })),
      };
    });
    res.json(ListAiModelsResponse.parse(groups));
  });

  router.get("/ai/estimate", async (req, res) => {
    const { aiModelId, maxTokens } = parseRequest(EstimateAnalysisCostQueryParams, req.query);
    const [row] = await db
      .select({ model: aiModelsTable })
      .from(aiModelsTable)
      .innerJoin(aiAccountsTable, eq(aiModelsTable.accountId, aiAccountsTable.id))
      .where(and(eq(aiModelsTable.id, aiModelId), visibleTo(currentUserId(req))))
      .limit(1);
    if (!row) {
      res.status(404).json({ error: MODEL_NOT_FOUND });
      return;
    }
    const estimate = estimateAnalysisCost(row.model, maxTokens);
    res.json(EstimateAnalysisCostResponse.parse(estimate));
  });

  return router;
}
