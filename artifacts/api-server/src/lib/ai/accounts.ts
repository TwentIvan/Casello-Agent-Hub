import { eq, sql } from "drizzle-orm";
import { db, aiAccountsTable, aiModelsTable, nodesTable, providersTable, type AiAccount } from "@workspace/db";
import { decryptSecret } from "../secrets";
import { discoverModels, ProviderError, type DiscoveredModel } from "./discovery";
import { LEGACY_GATEWAY_PROVIDER, privateNetworkAllowed } from "./providers";
import { NODE_PROVIDER, nodeAccountModels } from "./node-account";

// Modelli degli account AI: salvataggio dei modelli scoperti, verifica di un account e arricchimento
// dal catalogo. Usati dalle route degli account e dall'aggiornamento del catalogo.

export type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

function toPrice(v: number | null | undefined): string | null {
  return v === null || v === undefined ? null : String(v);
}

/**
 * Collega i modelli degli account alle offerte del catalogo per (provider dell'account, id normalizzato come
 * `normalizeModelId`, cioè come `provider_model_id`): `offer_id` (null senza abbinamento), `supports_tools` e,
 * se il prezzo non è manuale e l'offerta li ha entrambi, i prezzi (anche quello dei token in cache, null se
 * l'offerta non lo ha) con `price_source = 'catalog'`. Esclusi gli
 * account `custom` e quelli del vecchio gateway; quelli di un provider non gestito si abbinano alle offerte di quel provider.
 * L'id del modello non cambia mai (i provider possono distinguere le maiuscole).
 *
 * Riserva: un modello senza offerta diretta (il listino non lo conosce ancora) prende prezzi e strumenti dall'offerta
 * di OpenRouter `<autore del provider>/<id>`, se il provider ha un autore OpenRouter (`source_keys.openrouterAuthor`).
 * `offer_id` resta null: capacità e dismissione di un altro provider non si collegano al modello.
 */
export async function enrichFromCatalog(executor: Tx | typeof db, opts: { accountId?: number }): Promise<void> {
  const onlyAccount = opts.accountId === undefined ? sql.empty() : sql`AND a.id = ${opts.accountId}`;
  await executor.execute(sql`
    WITH matched AS (
      SELECT m.id AS model_row_id,
             o.id AS offer_id,
             CASE WHEN o.id IS NOT NULL THEN o.supports_tools ELSE COALESCE(r.supports_tools, m.supports_tools) END AS supports_tools,
             COALESCE(o.price_input_per_mtok, r.price_input_per_mtok) AS price_input_per_mtok,
             COALESCE(o.price_output_per_mtok, r.price_output_per_mtok) AS price_output_per_mtok,
             CASE WHEN o.price_input_per_mtok IS NOT NULL AND o.price_output_per_mtok IS NOT NULL
                  THEN o.price_cached_input_per_mtok ELSE r.price_cached_input_per_mtok END AS price_cached_input_per_mtok,
             (m.price_source IS DISTINCT FROM 'manual'
               AND ((o.price_input_per_mtok IS NOT NULL AND o.price_output_per_mtok IS NOT NULL)
                 OR (r.price_input_per_mtok IS NOT NULL AND r.price_output_per_mtok IS NOT NULL))) AS take_price
      FROM ai_models m
      JOIN ai_accounts a ON a.id = m.account_id
      LEFT JOIN providers p ON p.slug = a.provider
      LEFT JOIN model_offers o
        ON o.provider = a.provider
       AND o.provider_model_id = lower(regexp_replace(m.model_id, '^models/', '', 'i'))
      LEFT JOIN model_offers r
        ON o.id IS NULL
       AND r.provider = 'openrouter'
       AND a.provider <> 'openrouter'
       AND p.source_keys->>'openrouterAuthor' IS NOT NULL
       AND r.provider_model_id = (p.source_keys->>'openrouterAuthor') || '/' || lower(regexp_replace(m.model_id, '^models/', '', 'i'))
      WHERE a.provider NOT IN ('custom', ${LEGACY_GATEWAY_PROVIDER}) ${onlyAccount}
    )
    UPDATE ai_models AS m SET
      offer_id = x.offer_id,
      supports_tools = x.supports_tools,
      price_input_per_mtok = CASE WHEN x.take_price THEN x.price_input_per_mtok ELSE m.price_input_per_mtok END,
      price_output_per_mtok = CASE WHEN x.take_price THEN x.price_output_per_mtok ELSE m.price_output_per_mtok END,
      price_cached_input_per_mtok = CASE WHEN x.take_price THEN x.price_cached_input_per_mtok ELSE m.price_cached_input_per_mtok END,
      price_source = CASE WHEN x.take_price THEN 'catalog' ELSE m.price_source END,
      updated_at = now()
    FROM matched x
    WHERE m.id = x.model_row_id
  `);
}

/**
 * Salva i modelli scoperti: inserisce i nuovi; sugli esistenti aggiorna il contesto e i prezzi (solo
 * se non sono stati inseriti a mano), mai il nome (le rinomine dell'utente restano); un modello `unavailable` di nuovo
 * elencato torna `unknown`. I modelli non più elencati restano (agenti e analisi
 * possono usarli) e il flag `discovered` degli esistenti non cambia. Alla fine riapplica il catalogo,
 * così i prezzi del catalogo non si perdono.
 */
export async function upsertDiscovered(tx: Tx, accountId: number, models: DiscoveredModel[]): Promise<void> {
  const manual = sql`${aiModelsTable.priceSource} = 'manual'`;
  for (let i = 0; i < models.length; i += 500) {
    const chunk = models.slice(i, i + 500);
    await tx
      .insert(aiModelsTable)
      .values(
        chunk.map((m) => ({
          accountId,
          modelId: m.modelId,
          displayName: m.displayName,
          contextTokens: m.contextTokens,
          priceInputPerMtok: toPrice(m.priceInput),
          priceOutputPerMtok: toPrice(m.priceOutput),
          priceCachedInputPerMtok: toPrice(m.priceCachedInput),
          priceSource: m.priceSource,
          discovered: true,
        })),
      )
      .onConflictDoUpdate({
        target: [aiModelsTable.accountId, aiModelsTable.modelId],
        set: {
          contextTokens: sql`excluded.context_tokens`,
          priceInputPerMtok: sql`CASE WHEN ${manual} THEN ${aiModelsTable.priceInputPerMtok} ELSE excluded.price_input_per_mtok END`,
          priceOutputPerMtok: sql`CASE WHEN ${manual} THEN ${aiModelsTable.priceOutputPerMtok} ELSE excluded.price_output_per_mtok END`,
          priceCachedInputPerMtok: sql`CASE WHEN ${manual} THEN ${aiModelsTable.priceCachedInputPerMtok} ELSE excluded.price_cached_input_per_mtok END`,
          priceSource: sql`CASE WHEN ${manual} THEN ${aiModelsTable.priceSource} ELSE excluded.price_source END`,
          // Di nuovo elencato dal provider: un `unavailable` (magari da 404 passeggeri) torna a «non noto», quindi selezionabile
          availability: sql`CASE WHEN ${aiModelsTable.availability} = 'unavailable' THEN 'unknown'::ai_model_availability ELSE ${aiModelsTable.availability} END`,
          updatedAt: new Date(),
        },
      });
  }
  await recognizeCustomProvider(tx, accountId);
  await enrichFromCatalog(tx, { accountId });
}

/**
 * Un account `custom` che punta esattamente all'indirizzo predefinito di un provider gestito (es. Gemini)
 * diventa quel provider: le chiamate non cambiano (stesso indirizzo) e i modelli si abbinano al catalogo.
 * Solo con una chiave e senza rete privata, che i provider gestiti non ammettono.
 */
async function recognizeCustomProvider(tx: Tx, accountId: number): Promise<void> {
  await tx.execute(sql`
    UPDATE ai_accounts AS a SET provider = p.slug, updated_at = now()
    FROM providers p
    WHERE a.id = ${accountId}
      AND a.provider = 'custom'
      AND a.api_key_enc IS NOT NULL
      AND NOT a.allow_private_network
      AND p.status = 'managed'
      AND p.slug NOT IN ('custom', ${LEGACY_GATEWAY_PROVIDER})
      AND p.default_base_url IS NOT NULL
      AND lower(rtrim(a.base_url, '/')) = lower(rtrim(p.default_base_url, '/'))
  `);
}

/**
 * Rilegge i modelli di un account già salvato e ne registra lo stato. Un errore del provider non
 * lancia: l'account passa a `error` con il messaggio fisso e il risultato è null. "Nessun elenco dei
 * modelli" non è un errore (i modelli si aggiungono a mano): risultato `[]`.
 */
export async function verifyAccount(account: AiAccount): Promise<DiscoveredModel[] | null> {
  const now = new Date();
  if (account.provider === NODE_PROVIDER) return verifyNodeAccount(account, now);
  let models: DiscoveredModel[];
  try {
    let apiKey: string | null = null;
    if (account.apiKeyEnc !== null) {
      try {
        apiKey = decryptSecret(account.apiKeyEnc);
      } catch {
        // Chiave non decifrabile (es. CASELLO_SECRET_KEY cambiata): va reinserita
        throw new ProviderError("auth");
      }
    }
    // Il consenso salvato vale solo finché il provider è custom o non gestito (come nell'esecutore)
    const [provider] = await db
      .select({ slug: providersTable.slug, status: providersTable.status })
      .from(providersTable)
      .where(eq(providersTable.slug, account.provider))
      .limit(1);
    models = await discoverModels({
      provider: account.provider,
      baseUrl: account.baseUrl,
      apiKey,
      allowPrivateNetwork: account.allowPrivateNetwork && provider !== undefined && privateNetworkAllowed(provider),
    });
  } catch (err) {
    if (!(err instanceof ProviderError)) throw err;
    if (err.kind === "no_models") {
      models = [];
    } else {
      await db
        .update(aiAccountsTable)
        .set({ status: "error", lastError: err.message, lastCheckedAt: now, updatedAt: now })
        .where(eq(aiAccountsTable.id, account.id));
      return null;
    }
  }
  await db.transaction(async (tx) => {
    const updated = await tx
      .update(aiAccountsTable)
      .set({ status: "ok", lastError: null, lastCheckedAt: now, updatedAt: now })
      .where(eq(aiAccountsTable.id, account.id))
      .returning({ id: aiAccountsTable.id });
    // Account eliminato durante la verifica: niente modelli orfani (la route risponde 404)
    if (updated.length) await upsertDiscovered(tx, account.id, models);
  });
  return models;
}

/**
 * Account nodo: nessuna chiamata di rete. I modelli sono gli alias di Claude Code più le offerte `anthropic`
 * del catalogo; lo stato è `ok` se il nodo esiste ed è attivo, altrimenti `error` con testo fisso.
 */
async function verifyNodeAccount(account: AiAccount, now: Date): Promise<DiscoveredModel[] | null> {
  const [node] =
    account.nodeId === null
      ? []
      : await db.select({ status: nodesTable.status }).from(nodesTable).where(eq(nodesTable.id, account.nodeId)).limit(1);
  // Stato dell'account: solo nodo eliminato o disattivato. Un Mac in stop durante l'aggiornamento settimanale del
  // catalogo non mette l'account in errore: la prontezza ai turni si mostra a parte (`nodeTurnReady`)
  const lastError = node === undefined ? "nodo eliminato" : node.status !== "active" ? "nodo disattivato" : null;
  const models = await nodeAccountModels();
  await db.transaction(async (tx) => {
    const updated = await tx
      .update(aiAccountsTable)
      .set({ status: lastError === null ? "ok" : "error", lastError, lastCheckedAt: now, updatedAt: now })
      .where(eq(aiAccountsTable.id, account.id))
      .returning({ id: aiAccountsTable.id });
    if (!updated.length) return;
    await upsertDiscovered(tx, account.id, models);
    // I turni del nodo usano gli strumenti del centralino: tutti i modelli dell'account li supportano
    await tx.update(aiModelsTable).set({ supportsTools: true }).where(eq(aiModelsTable.accountId, account.id));
  });
  return models;
}
