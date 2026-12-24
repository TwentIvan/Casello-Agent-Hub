import { and, eq, inArray, isNotNull, lte, or } from "drizzle-orm";
import { db, aiAccountsTable, aiModelsTable, modelOffersTable } from "@workspace/db";
import { listModelUses, type ModelUse, type ModelUseKind } from "../ai/model-usage";
import { DEPRECATION_WARNING_DAYS, candidatesOf, pickReplacement, type ModelReplacement } from "./agent-deprecations";

// Modelli in dismissione in tutte le sedi che li usano (agenti, ruoli delle squadre e dei modelli di squadra,
// impostazioni dell'utente, ciclo di evoluzione, ripiego degli account nodo): stessa regola e stesso sostituto degli
// agenti (`agent-deprecations.ts`). Solo letture, nessuna chiamata a modelli.

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Sedi con regole proprie sul modello, dove il sostituto «più economico con strumenti» sarebbe sbagliato: la voce di
 * Alfred vuole un modello Gemini Live, la ricerca di Lucius un modello Gemini. Lì si avvisa senza proporre.
 */
const NO_REPLACEMENT: ReadonlySet<ModelUseKind> = new Set(["alfred_voice", "lucius_search"]);

export interface ModelUseDeprecation extends ModelUse {
  modelName: string;
  /** Proprietario dell'account del modello. */
  ownerUserId: number;
  /** Giorno della dismissione (AAAA-MM-GG); null per un modello ritirato senza data. */
  deprecationDate: string | null;
  retired: boolean;
  replacement: ModelReplacement | null;
}

/**
 * Usi (tutte le sedi) il cui modello è ritirato o ha la dismissione entro `DEPRECATION_WARNING_DAYS` giorni, ordinati
 * per dismissione (i ritirati senza data per primi) e poi per testo. Il sostituto si cerca tra i modelli di
 * `candidatesFor` (es. l'utente della richiesta) o, senza, tra quelli del proprietario del modello. Con `organizationId` gli
 * oggetti condivisi solo di quell'organizzazione (le route: mai nomi di oggetti di un'altra).
 */
export async function findDeprecatingUses(opts: { now?: Date; candidatesFor?: number; organizationId?: number } = {}): Promise<ModelUseDeprecation[]> {
  const now = opts.now ?? new Date();
  const limit = new Date(now.getTime() + DEPRECATION_WARNING_DAYS * DAY_MS);
  const models = await db
    .select({
      id: aiModelsTable.id,
      modelName: aiModelsTable.displayName,
      ownerUserId: aiAccountsTable.userId,
      offerStatus: modelOffersTable.status,
      deprecationDate: modelOffersTable.deprecationDate,
    })
    .from(aiModelsTable)
    .innerJoin(aiAccountsTable, eq(aiModelsTable.accountId, aiAccountsTable.id))
    .innerJoin(modelOffersTable, eq(aiModelsTable.offerId, modelOffersTable.id))
    .where(
      and(
        isNotNull(aiAccountsTable.userId),
        or(eq(modelOffersTable.status, "retired"), lte(modelOffersTable.deprecationDate, limit)),
      ),
    );
  if (!models.length) return [];
  const byId = new Map(models.map((m) => [m.id, m]));
  const uses = await listModelUses({ aiModelIds: [...byId.keys()], ...(opts.organizationId !== undefined ? { organizationId: opts.organizationId } : {}) });
  if (!uses.length) return [];

  const users = [...new Set(opts.candidatesFor !== undefined ? [opts.candidatesFor] : uses.map((u) => byId.get(u.aiModelId)!.ownerUserId!))];
  const candidates = await candidatesOf(users, now);
  const out: ModelUseDeprecation[] = uses.map((u) => {
    const m = byId.get(u.aiModelId)!;
    return {
      ...u,
      modelName: m.modelName,
      ownerUserId: m.ownerUserId!,
      deprecationDate: m.deprecationDate ? m.deprecationDate.toISOString().slice(0, 10) : null,
      retired: m.offerStatus === "retired" || (m.deprecationDate !== null && m.deprecationDate.getTime() <= now.getTime()),
      replacement: NO_REPLACEMENT.has(u.kind) ? null : pickReplacement(candidates.get(opts.candidatesFor ?? m.ownerUserId!) ?? [], u.aiModelId, now),
    };
  });
  // `listModelUses` dà già l'ordine stabile (tipo, testo, id): a parità di dismissione e testo resta quello
  return out.sort((a, b) => (a.deprecationDate ?? "").localeCompare(b.deprecationDate ?? "") || a.label.localeCompare(b.label, "it"));
}
