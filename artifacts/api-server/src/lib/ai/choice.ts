import { ProviderError } from "./discovery";
import { ModelAccessError, resolveModel } from "./executor";

/**
 * Scelta del modello da parte di un utente (agenti, analisi). Regola "chi configura paga": si può
 * scegliere solo un modello dei propri account; chi esegue (run, analisi)
 * usa poi il modello salvato, chiunque la avvii.
 */

export interface ModelChoice {
  aiModelId: number | null;
  /** Id del modello come testo, salvato nella colonna `model` per compatibilità. */
  model: string;
}

/** Nessun modello: il testo storico `agents.model` (NOT NULL) resta vuoto. */
export const NO_MODEL: ModelChoice = { aiModelId: null, model: "" };

/** Scelta non ammessa: il messaggio è già in italiano e sicuro da restituire (400). */
export class ModelChoiceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ModelChoiceError";
  }
}

export const MODEL_UNAVAILABLE = "modello non disponibile";

/**
 * Modello scelto dall'utente: deve essere di un suo account. La chiave
 * eventualmente decifrata da `resolveModel` resta in questa funzione e non viene restituita.
 */
export async function chooseOwnModel(aiModelId: number, userId: number): Promise<ModelChoice> {
  return choose(aiModelId, userId, "any");
}

/** Consumatori senza esecutore sul nodo (ruoli `cloud` delle squadre, analisi cloud, centralino). */
export const NODE_MODEL_NOT_ALLOWED = "Claude Code (nodo) non è disponibile qui: scegli un modello cloud";

/**
 * Come `chooseOwnModel`, per i consumatori che girano solo nel cloud: un modello di un account Claude Code (nodo)
 * → `ModelChoiceError` con NODE_MODEL_NOT_ALLOWED.
 */
export async function chooseCloudModel(aiModelId: number, userId: number): Promise<ModelChoice> {
  return choose(aiModelId, userId, "cloud");
}

/** Ruoli `node` delle squadre: il modello, facoltativo, è quello che Claude Code usa sul Mac. */
export const NODE_MODEL_REQUIRED = "un ruolo sul Mac usa un modello Claude Code (nodo): scegline uno del gruppo Claude Code";

/** Come `chooseOwnModel`, solo modelli di un account Claude Code (nodo), altrimenti NODE_MODEL_REQUIRED. */
export async function chooseNodeModel(aiModelId: number, userId: number): Promise<ModelChoice> {
  return choose(aiModelId, userId, "node");
}

/**
 * Modello già salvato nello stesso ruolo della stessa squadra (vedi `validateRoles`, `keepSavedModels`): deve ancora esistere ed
 * essere usabile e del tipo giusto, ma non per forza di uno degli account di chi salva (dopo una cessione è della guida precedente).
 */
export async function checkKeptModel(aiModelId: number, kind: "any" | "cloud" | "node"): Promise<ModelChoice> {
  return choose(aiModelId, null, kind);
}

async function choose(aiModelId: number, userId: number | null, kind: "any" | "cloud" | "node"): Promise<ModelChoice> {
  if (!Number.isSafeInteger(aiModelId) || aiModelId <= 0) throw new ModelChoiceError(MODEL_UNAVAILABLE);
  let resolved;
  try {
    resolved = await resolveModel(aiModelId, { userId, mustOwn: userId !== null });
  } catch (err) {
    if (err instanceof ModelAccessError || err instanceof ProviderError) throw new ModelChoiceError(err.message);
    throw err;
  }
  if (kind === "cloud" && resolved.kind === "node") throw new ModelChoiceError(NODE_MODEL_NOT_ALLOWED);
  if (kind === "node" && resolved.kind !== "node") throw new ModelChoiceError(NODE_MODEL_REQUIRED);
  return { aiModelId: resolved.aiModelId, model: resolved.modelId };
}
