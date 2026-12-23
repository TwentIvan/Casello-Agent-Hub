import express, { Router, type IRouter, type Request, type RequestHandler, type Response } from "express";
import { orgScope } from "../lib/org/scope";
import { guarded as orgGuard } from "../lib/org/route-guards";
import { and, asc, desc, eq } from "drizzle-orm";
import {
  db,
  analysesTable,
  analysisItemsTable,
  analysisPhaseResultsTable,
  appsTable,
  type AnalysisItem,
  type App,
} from "@workspace/db";
import {
  ListAnalysesParams,
  ListAnalysesResponse,
  StartAnalysisParams,
  StartAnalysisBody,
  StartAnalysisResponse,
  StartZipAnalysisParams,
  StartZipAnalysisQueryParams,
  StartZipAnalysisResponse,
  GetAnalysisParams,
  GetAnalysisResponse,
  ExportAnalysisIssuesParams,
  ExportAnalysisIssuesQueryParams,
  ExportAnalysisIssuesResponse,
  UpdateAnalysisItemParams,
  UpdateAnalysisItemBody,
  UpdateAnalysisItemResponse,
  ReleaseAnalysisParams,
  ReleaseAnalysisResponse,
  CancelAnalysisParams,
  CancelAnalysisResponse,
} from "@workspace/api-zod";
import { currentUserId } from "../lib/auth";
import { ModelChoiceError, chooseCloudModel, type ModelChoice } from "../lib/ai/choice";
import { resolveAgentModel } from "../lib/ai/default-model";
import { userBudgetBlock } from "../lib/budget";
import { luciusBestPracticeDefault } from "../lib/characters/settings";
import { CHOOSE_MODEL } from "../lib/architect/run-analysis";
import { AnalysisBusyError, createAndStartAnalysis, insertLocalAnalysis } from "../lib/architect/start";
import { ApplyError, applyItem } from "../lib/architect/apply";
import { exportAll, exportChapter } from "../lib/architect/issues";
import { cancelLocalAnalysis, releaseLocalAnalysis } from "../lib/architect/local-executor";
import { ITEM_SCHEMAS, PHASES, reviewedToolPayload, type AnalysisChapter } from "../lib/architect/schemas";
import { SOURCE_LIMITS } from "../lib/architect/source-tree";
import { runRateLimit } from "../middlewares/rate-limit";
import { parseRequest } from "../middlewares/error-handler";
import { INSTALLATION_NOT_YOURS, REPO_NOT_VISIBLE, REPOS_NOT_VERIFIED, userRepoAccess } from "../lib/github/installations";
import { toPublicAnalysis, toPublicAnalysisDetail, toPublicItem } from "./serializers";

// Route dell'architetto: avvio delle analisi (sorgenti dell'app o zip caricato, oppure in coda per
// un agente locale), dettaglio, rilascio e annullamento delle analisi locali, revisione degli
// elementi della proposta ed esportazione delle issue.

/**
 * Lettura dell'archivio zip come Buffer, solo in memoria. Si monta soltanto sulla route dello zip:
 * oltre `limitBytes` il parser lancia `entity.too.large` e l'error handler risponde 413.
 */
export function zipUpload(limitBytes: number = SOURCE_LIMITS.maxZipBytes): RequestHandler {
  return express.raw({ type: ["application/zip", "application/octet-stream"], limit: limitBytes });
}

/** Capitoli nell'ordine delle fasi che li producono (catalogo, agenti, completamento, evoluzione). */
const PHASE_CHAPTERS: Record<(typeof PHASES)[number], AnalysisChapter[]> = {
  map: [],
  capabilities: [],
  catalog: ["tool", "endpoint"],
  agents: ["agent", "skill"],
  completion: ["completion"],
  evolution: ["evolution"],
};
const CHAPTER_ORDER: AnalysisChapter[] = PHASES.flatMap((phase) => PHASE_CHAPTERS[phase]);

/** Solo questi capitoli si possono rimandare: gli altri si approvano o si scartano. */
const POSTPONABLE = new Set<AnalysisChapter>(["endpoint", "completion", "evolution"]);

/**
 * Modello dell'analisi cloud: `aiModelId` obbligatorio (modello di un account cloud dell'utente che
 * avvia: Claude Code (nodo) non esegue le analisi). Lancia ModelChoiceError con il messaggio per il 400.
 */
async function analysisModel(aiModelId: number | undefined, userId: number): Promise<ModelChoice> {
  if (aiModelId === undefined) throw new ModelChoiceError(CHOOSE_MODEL);
  return chooseCloudModel(aiModelId, userId);
}

/** 409 se chi paga il modello scelto ha raggiunto il tetto di spesa mensile; true se la risposta è partita. */
async function rejectOverBudget(res: Response, choice: ModelChoice): Promise<boolean> {
  const blocked = await userBudgetBlock(choice.aiModelId);
  if (blocked) res.status(409).json({ error: blocked });
  return blocked !== null;
}

/**
 * Analisi `queued` per un agente locale: nessun modello di Casello (`ai_model_id` nullo, nessun costo)
 * e niente `startAnalysis`, la prende l'agente via MCP.
 */
function createLocal(app: App, maxTokens: number | undefined, bestPractice: boolean) {
  return insertLocalAnalysis(app, { maxTokens, bestPractice });
}

const LOCAL_NO_MODEL = "con l'agente locale non si sceglie il modello: togli aiModelId";
const LOCAL_NO_ZIP = "con l'agente locale lo zip non serve";
const NOT_OPEN_LOCAL = "Solo un'analisi locale in coda o in corso si può rilasciare o annullare";

/** Verifica delle best practice: il valore della richiesta, altrimenti il default di Lucius dell'utente. */
async function bestPracticeFor(requested: boolean | undefined, userId: number): Promise<boolean> {
  return requested ?? (await luciusBestPracticeDefault(userId));
}

const BUSY_MESSAGE = "C'è già un'analisi in corso per questa app: attendi che finisca";

async function findApp(id: number): Promise<App | undefined> {
  const [app] = await db.select().from(appsTable).where(eq(appsTable.id, id)).limit(1);
  return app;
}

/** Elemento con l'app della sua analisi: l'app non arriva mai dal client. */
async function findItem(id: number): Promise<{ item: AnalysisItem; appId: number } | undefined> {
  const [row] = await db
    .select({ item: analysisItemsTable, appId: analysesTable.appId })
    .from(analysisItemsTable)
    .innerJoin(analysesTable, eq(analysesTable.id, analysisItemsTable.analysisId))
    .where(eq(analysisItemsTable.id, id))
    .limit(1);
  return row;
}

/** Rilascio o annullamento non riusciti: 404 se l'analisi non esiste, 409 se non è locale e aperta. */
async function respondNotOpenLocal(id: number, res: Response): Promise<void> {
  const [row] = await db.select({ id: analysesTable.id }).from(analysesTable).where(eq(analysesTable.id, id)).limit(1);
  if (!row) res.status(404).json({ error: "Analisi non trovata" });
  else res.status(409).json({ error: NOT_OPEN_LOCAL });
}

/** id del percorso come intero valido per una colonna integer, altrimenti null (404). */
function pathId(req: Request): number | null {
  const id = Number(req.params["id"]);
  return Number.isSafeInteger(id) && id >= 1 && id <= 2_147_483_647 ? id : null;
}

/** App dell'analisi del percorso (per il controllo dell'organizzazione), null se l'analisi non c'è. */
async function analysisAppId(req: Request): Promise<number | null> {
  const id = pathId(req);
  if (id === null) return null;
  const [row] = await db.select({ appId: analysesTable.appId }).from(analysesTable).where(eq(analysesTable.id, id)).limit(1);
  return row?.appId ?? null;
}

/** App della voce dell'analisi del percorso, null se la voce non c'è. */
async function itemAppId(req: Request): Promise<number | null> {
  const id = pathId(req);
  if (id === null) return null;
  const [row] = await db
    .select({ appId: analysesTable.appId })
    .from(analysisItemsTable)
    .innerJoin(analysesTable, eq(analysesTable.id, analysisItemsTable.analysisId))
    .where(eq(analysisItemsTable.id, id))
    .limit(1);
  return row?.appId ?? null;
}

/** Conflitto con lo stato corrente dell'elemento (già approvato, non più in attesa…): 409. */
class ItemConflictError extends Error {}

export function createAnalysesRouter(opts: { zipLimitBytes?: number } = {}): IRouter {
  const router: IRouter = Router();

  router.get("/apps/:id/analyses", orgGuard("app", "view"), async (req, res) => {
    const { id } = parseRequest(ListAnalysesParams, req.params);
    const rows = await db
      .select()
      .from(analysesTable)
      .where(and(eq(analysesTable.appId, id), orgScope(req, "analysis")))
      .orderBy(desc(analysesTable.createdAt), desc(analysesTable.id));
    res.json(ListAnalysesResponse.parse(rows.map(toPublicAnalysis)));
  });

  // Avvio con le sorgenti configurate sull'app (GitHub, OpenAPI, descrizione funzionale)
  // Avviare un'analisi è uso dell'App: le proposte dell'architetto si applicano solo con l'approvazione dell'admin
  router.post("/apps/:id/analyses", orgGuard("app", "use"), runRateLimit, async (req, res) => {
    const { id } = parseRequest(StartAnalysisParams, req.params);
    const { aiModelId, maxTokens, executor = "cloud", bestPractice } = parseRequest(StartAnalysisBody, req.body);
    const app = await findApp(id);
    if (!app) {
      res.status(404).json({ error: "App non trovata" });
      return;
    }
    if (executor === "local") {
      // Il codice lo legge l'agente sul proprio clone: nessun controllo sulle sorgenti né sul modello
      if (aiModelId !== undefined) {
        res.status(400).json({ error: LOCAL_NO_MODEL });
        return;
      }
      try {
        const analysis = await createLocal(app, maxTokens, await bestPracticeFor(bestPractice, currentUserId(req)));
        res.status(202).json(StartAnalysisResponse.parse(toPublicAnalysis(analysis)));
      } catch (err) {
        if (!(err instanceof AnalysisBusyError)) throw err;
        res.status(409).json({ error: BUSY_MESSAGE });
      }
      return;
    }
    let choice: ModelChoice;
    try {
      choice = await analysisModel(aiModelId, currentUserId(req));
    } catch (err) {
      if (!(err instanceof ModelChoiceError)) throw err;
      res.status(400).json({ error: err.message });
      return;
    }
    if (app.sourceType === "zip") {
      res.status(400).json({ error: "Il codice di questa app arriva da un archivio: usa il caricamento dello zip" });
      return;
    }
    if (app.sourceType === "github" && !app.sourceRepo) {
      res.status(400).json({ error: "Repo GitHub mancante: impostalo nelle sorgenti dell'app" });
      return;
    }
    if (app.sourceType === "github" && app.sourceInstallationId != null) {
      // Tramite l'App: niente token manuale, ma l'installazione deve essere di chi avvia e il repo
      // uno che vede davvero su GitHub
      const access = await userRepoAccess(currentUserId(req), app.sourceInstallationId, app.sourceRepo!);
      if (access !== "ok") {
        const error = access === "no_installation" ? INSTALLATION_NOT_YOURS : access === "not_verified" ? REPOS_NOT_VERIFIED : REPO_NOT_VISIBLE;
        res.status(403).json({ error });
        return;
      }
    } else if (app.sourceType === "github" && app.sourceTokenEnc == null) {
      res.status(400).json({ error: "token GitHub mancante: impostalo nelle sorgenti dell'app" });
      return;
    }
    if (await rejectOverBudget(res, choice)) return;
    try {
      const analysis = await createAndStartAnalysis(app, choice, maxTokens, await bestPracticeFor(bestPractice, currentUserId(req)));
      res.status(202).json(StartAnalysisResponse.parse(toPublicAnalysis(analysis)));
    } catch (err) {
      if (!(err instanceof AnalysisBusyError)) throw err;
      res.status(409).json({ error: BUSY_MESSAGE });
    }
  });

  // Avvio con il codice caricato come zip (corpo binario, solo in memoria)
  router.post(
    "/apps/:id/analyses/zip",
    orgGuard("app", "use"),
    runRateLimit,
    zipUpload(opts.zipLimitBytes),
    async (req, res) => {
      const { id } = parseRequest(StartZipAnalysisParams, req.params);
      const { aiModelId, maxTokens, executor, bestPractice } = parseRequest(StartZipAnalysisQueryParams, req.query);
      if (executor === "local") {
        res.status(400).json({ error: LOCAL_NO_ZIP });
        return;
      }
      const body: unknown = req.body;
      if (!Buffer.isBuffer(body) || body.length === 0) {
        res.status(400).json({ error: "Archivio zip mancante: invia il file come application/zip" });
        return;
      }
      const app = await findApp(id);
      if (!app) {
        res.status(404).json({ error: "App non trovata" });
        return;
      }
      let choice: ModelChoice;
      try {
        choice = await analysisModel(aiModelId, currentUserId(req));
      } catch (err) {
        if (!(err instanceof ModelChoiceError)) throw err;
        res.status(400).json({ error: err.message });
        return;
      }
      if (await rejectOverBudget(res, choice)) return;
      try {
        const zip = new Uint8Array(body.buffer, body.byteOffset, body.length);
        const requested = bestPractice === undefined ? undefined : bestPractice === "true";
        const analysis = await createAndStartAnalysis(app, choice, maxTokens, await bestPracticeFor(requested, currentUserId(req)), zip);
        res.status(202).json(StartZipAnalysisResponse.parse(toPublicAnalysis(analysis)));
      } catch (err) {
        if (!(err instanceof AnalysisBusyError)) throw err;
        res.status(409).json({ error: BUSY_MESSAGE });
      }
    },
  );

  router.get("/analyses/:id", orgGuard("app", "view", { resolve: analysisAppId }), async (req, res) => {
    const { id } = parseRequest(GetAnalysisParams, req.params);
    const [analysis] = await db.select().from(analysesTable).where(eq(analysesTable.id, id)).limit(1);
    if (!analysis) {
      res.status(404).json({ error: "Analisi non trovata" });
      return;
    }
    const items = await db
      .select()
      .from(analysisItemsTable)
      .where(eq(analysisItemsTable.analysisId, id))
      .orderBy(asc(analysisItemsTable.position), asc(analysisItemsTable.id));
    // Capitoli nell'ordine delle fasi; dentro il capitolo per posizione (ordinamento stabile)
    items.sort((a, b) => CHAPTER_ORDER.indexOf(a.chapter) - CHAPTER_ORDER.indexOf(b.chapter));
    // Fasi consegnate dall'agente locale, nell'ordine delle fasi (vuoto per le analisi cloud)
    const delivered = await db
      .select({ phase: analysisPhaseResultsTable.phase, submittedAt: analysisPhaseResultsTable.submittedAt })
      .from(analysisPhaseResultsTable)
      .where(eq(analysisPhaseResultsTable.analysisId, id));
    const phaseOrder = (p: string) => PHASES.indexOf(p as (typeof PHASES)[number]);
    delivered.sort((a, b) => phaseOrder(a.phase) - phaseOrder(b.phase));
    res.json(
      GetAnalysisResponse.parse({ ...toPublicAnalysisDetail(analysis), items: items.map(toPublicItem), deliveredPhases: delivered }),
    );
  });

  // Console: rilascio della lease di un'analisi locale (torna in coda) e annullamento
  router.post("/analyses/:id/release", orgGuard("app", "use", { resolve: analysisAppId }), async (req, res) => {
    const { id } = parseRequest(ReleaseAnalysisParams, req.params);
    const row = await releaseLocalAnalysis(id);
    if (!row) {
      await respondNotOpenLocal(id, res);
      return;
    }
    res.json(ReleaseAnalysisResponse.parse(toPublicAnalysis(row)));
  });

  router.post("/analyses/:id/cancel", orgGuard("app", "use", { resolve: analysisAppId }), async (req, res) => {
    const { id } = parseRequest(CancelAnalysisParams, req.params);
    const row = await cancelLocalAnalysis(id);
    if (!row) {
      await respondNotOpenLocal(id, res);
      return;
    }
    res.json(CancelAnalysisResponse.parse(toPublicAnalysis(row)));
  });

  router.get("/analyses/:id/issues", orgGuard("app", "view", { resolve: analysisAppId }), async (req, res) => {
    const { id } = parseRequest(ExportAnalysisIssuesParams, req.params);
    const { chapter, status = "approved" } = parseRequest(ExportAnalysisIssuesQueryParams, req.query);
    const [analysis] = await db
      .select({ id: analysesTable.id })
      .from(analysesTable)
      .where(eq(analysesTable.id, id))
      .limit(1);
    if (!analysis) {
      res.status(404).json({ error: "Analisi non trovata" });
      return;
    }
    const items = await db
      .select()
      .from(analysisItemsTable)
      .where(
        and(
          eq(analysisItemsTable.analysisId, id),
          ...(chapter ? [eq(analysisItemsTable.chapter, chapter)] : []),
          eq(analysisItemsTable.status, status),
        ),
      )
      .orderBy(asc(analysisItemsTable.position), asc(analysisItemsTable.id));
    res.json(
      ExportAnalysisIssuesResponse.parse(chapter ? exportChapter(items, chapter) : exportAll(items, CHAPTER_ORDER)),
    );
  });

  // Revisione di un elemento. Regole:
  // - un elemento `approved` è immutabile (409);
  // - il payload si modifica solo se `pending`, validato con lo schema del capitolo (400);
  // - `postponed` solo per endpoint/completion/evolution (400); tra pending, discarded e
  //   postponed ci si sposta liberamente;
  // - `approved` solo da `pending`: in un'unica transazione si marca l'elemento (UPDATE
  //   condizionato, che blocca la riga: una seconda approvazione concorrente trova 0 righe → 409)
  //   e si applica la proposta; un `ApplyError` annulla tutto (anche la modifica del payload) → 400.
  // Approvare una voce applica tool, agenti e skill al catalogo dell'App: solo l'admin
  router.patch("/analysis-items/:id", orgGuard("app", "edit", { resolve: itemAppId }), async (req, res) => {
    const { id } = parseRequest(UpdateAnalysisItemParams, req.params);
    const body = parseRequest(UpdateAnalysisItemBody, req.body);

    const found = await findItem(id);
    if (!found) {
      res.status(404).json({ error: "Elemento non trovato" });
      return;
    }
    const { item, appId } = found;
    if (item.status === "approved") {
      res.status(409).json({ error: "Elemento già approvato: non si può più modificare" });
      return;
    }
    if (body.status === "postponed" && !POSTPONABLE.has(item.chapter)) {
      res.status(400).json({
        error: "Si possono rimandare solo gli elementi dei capitoli endpoint, completion ed evolution",
      });
      return;
    }

    let payload: unknown;
    if (body.payload !== undefined) {
      if (item.status !== "pending") {
        res.status(409).json({ error: "Si può modificare solo un elemento in attesa" });
        return;
      }
      let edited: unknown = body.payload;
      if (item.chapter === "tool") {
        // Livello dichiarato dalla voce salvata, mai dal client; strumento MCP non sostituibile
        const reviewed = reviewedToolPayload(item.payload, body.payload);
        if (!reviewed.ok) {
          res.status(400).json({ error: reviewed.error });
          return;
        }
        edited = reviewed.payload;
      }
      const parsed = ITEM_SCHEMAS[item.chapter].safeParse(edited);
      if (!parsed.success) {
        const issue = parsed.error.issues[0]!;
        const path = ["payload", ...issue.path].join(".");
        res.status(400).json({ error: `${path}: ${issue.message}` });
        return;
      }
      payload = parsed.data;
    }

    const changes = {
      ...(payload !== undefined ? { payload } : {}),
      ...(body.reviewNote !== undefined ? { reviewNote: body.reviewNote } : {}),
    };

    // Approvando un agente: modello per l'agente se è nuovo (scelto, poi il predefinito dell'utente, poi
    // nessuno). Risolto prima della transazione; un agente esistente lo ignora e mantiene il suo.
    let newAgentModel: ModelChoice | undefined;
    if (body.status === "approved" && item.chapter === "agent") {
      try {
        newAgentModel = await resolveAgentModel(currentUserId(req), body.aiModelId);
      } catch (err) {
        if (!(err instanceof ModelChoiceError)) throw err;
        res.status(400).json({ error: err.message });
        return;
      }
    }

    let updated: AnalysisItem;
    try {
      if (body.status === "approved") {
        updated = await db.transaction(async (tx) => {
          const [row] = await tx
            .update(analysisItemsTable)
            .set({ ...changes, status: "approved", appliedAt: new Date() })
            .where(and(eq(analysisItemsTable.id, id), eq(analysisItemsTable.status, "pending")))
            .returning();
          if (!row) throw new ItemConflictError("Si può approvare solo un elemento in attesa");
          // Un errore qui (ApplyError o violazione di unicità che ha già interrotto la
          // transazione) esce dalla callback: rollback completo, l'elemento resta `pending`
          await applyItem(row, appId, tx, newAgentModel);
          return row;
        });
      } else {
        if (body.status === undefined && Object.keys(changes).length === 0) {
          res.json(UpdateAnalysisItemResponse.parse(toPublicItem(item)));
          return;
        }
        // Condizionato sullo stato letto: un'approvazione concorrente non viene sovrascritta
        const [row] = await db
          .update(analysisItemsTable)
          .set({ ...changes, ...(body.status !== undefined ? { status: body.status } : {}) })
          .where(and(eq(analysisItemsTable.id, id), eq(analysisItemsTable.status, item.status)))
          .returning();
        if (!row) throw new ItemConflictError("L'elemento è cambiato nel frattempo: ricarica la proposta");
        updated = row;
      }
    } catch (err) {
      if (err instanceof ApplyError) {
        res.status(400).json({ error: err.message });
        return;
      }
      if (err instanceof ItemConflictError) {
        if (!(await findItem(id))) {
          res.status(404).json({ error: "Elemento non trovato" });
          return;
        }
        res.status(409).json({ error: err.message });
        return;
      }
      throw err;
    }
    res.json(UpdateAnalysisItemResponse.parse(toPublicItem(updated)));
  });

  return router;
}
