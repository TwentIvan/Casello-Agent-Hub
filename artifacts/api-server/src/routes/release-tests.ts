import { Router, type IRouter, type Request } from "express";
import { and, asc, desc, eq, inArray } from "drizzle-orm";
import {
  GetAppTestRecipeParams,
  GetAppTestRecipeResponse,
  GetCollaudoSetupResponse,
  GetReleaseTestFileParams,
  GetReleaseTestParams,
  GetReleaseTestResponse,
  ListReleaseTestsQueryParams,
  ListReleaseTestsResponse,
  ListReleaseTestsResponseItem,
  RelightReleaseTestParams,
  SendBackReleaseTestParams,
  UpdateAppTestRecipeBody,
  UpdateAppTestRecipeParams,
  VerifyCollaudoSetupResponse,
} from "@workspace/api-zod";
import {
  teamInstancesTable,
  db,
  pendingActionsTable,
  releaseTestFilesTable,
  releaseTestStepsTable,
  releaseTestsTable,
  teamWorksTable,
  type ReleaseTestRow,
} from "@workspace/db";
import { currentUserId, sessionOnly } from "../lib/auth";
import { COLLAUDO_MESSAGES, RELEASE_TEST_ROUTE_MESSAGES as MSG } from "../lib/collaudo/messages";
import { validateRecipe } from "../lib/collaudo/recipe";
import { readTestRecipe, saveTestRecipe } from "../lib/collaudo/recipe-store";
import { requestReleaseTest } from "../lib/collaudo/service";
import { collaudoSetup } from "../lib/collaudo/setup";
import { rejectReleaseForTest } from "../lib/teams/release";
import { parseRequest } from "../middlewares/error-handler";
import { consumeTestRelight } from "../middlewares/rate-limit";
import { toNumberOrNull } from "./serializers";
import { orgScope } from "../lib/org/scope";
import { guarded as orgGuard } from "../lib/org/route-guards";
import { done, failed, serve, type CatalogCtx, type CatalogResult } from "../lib/org/catalog-service";

// Collaudo dei lavori prima di «Porta in produzione»: esiti, file, «Riaccendi», «Rimanda alla squadra», ricetta di avvio e
// configurazione. Letture con gli ambiti per metodo; le decisioni e la ricetta non sono dell'agente (AGENT_DENIED_ROUTES).
// Le App sono condivise tra gli utenti ammessi: i collaudi si leggono tutti, la voce «Porta in produzione» è di chi la riceve.

const MAX_LIST = 20;

/** Collaudo senza i segreti (hash di codice e token): il link dal vivo solo finché è valido. */
function publicTest(row: ReleaseTestRow, autoRejects: number, now: Date = new Date()) {
  const live = row.tunnelUrl !== null && row.tunnelUntil !== null && row.tunnelUntil.getTime() > now.getTime();
  return {
    id: row.id,
    appId: row.appId,
    workId: row.workId,
    instanceId: row.instanceId,
    sha: row.sha,
    mode: row.mode,
    status: row.status,
    outcome: row.outcome,
    report: row.report,
    problems: Array.isArray(row.problems) ? row.problems : null,
    notTestable: Array.isArray(row.notTestable) ? row.notTestable : null,
    error: row.error,
    tunnelUrl: live ? row.tunnelUrl : null,
    tunnelUntil: live ? row.tunnelUntil : null,
    costUsd: toNumberOrNull(row.costUsd),
    autoRejects,
    createdAt: row.createdAt,
    startedAt: row.startedAt,
    finishedAt: row.finishedAt,
  };
}

/** Correzioni automatiche usate dai lavori dei collaudi, con una sola query. */
async function autoRejectsByWork(rows: ReleaseTestRow[]): Promise<Map<number, number>> {
  const ids = [...new Set(rows.map((r) => r.workId))];
  if (ids.length === 0) return new Map();
  const works = await db
    .select({ id: teamWorksTable.id, rejects: teamWorksTable.testAutoRejects })
    .from(teamWorksTable)
    .where(inArray(teamWorksTable.id, ids));
  return new Map(works.map((w) => [w.id, w.rejects]));
}

async function loadTest(id: number): Promise<ReleaseTestRow | null> {
  const [row] = await db.select().from(releaseTestsTable).where(eq(releaseTestsTable.id, id)).limit(1);
  return row ?? null;
}

/** Voce «Porta in produzione» del lavoro del collaudo, se è dell'utente e ancora in attesa. */
async function pendingReleaseItem(test: ReleaseTestRow, userId: number): Promise<{ ok: true; actionId: number } | { ok: false; why: "no_item" | "gone" }> {
  const [work] = await db
    .select({ status: teamWorksTable.status, actionId: teamWorksTable.pendingActionId })
    .from(teamWorksTable)
    .where(eq(teamWorksTable.id, test.workId))
    .limit(1);
  if (!work || work.actionId === null) return { ok: false, why: "gone" };
  const [item] = await db
    .select({ userId: pendingActionsTable.userId, status: pendingActionsTable.status, kind: pendingActionsTable.kind })
    .from(pendingActionsTable)
    .where(eq(pendingActionsTable.id, work.actionId))
    .limit(1);
  // La voce di un altro utente non si vede
  if (!item || item.kind !== "release" || item.userId !== userId) return { ok: false, why: "no_item" };
  if (item.status !== "pending" || work.status !== "awaiting_release") return { ok: false, why: "gone" };
  return { ok: true, actionId: work.actionId };
}

/**
 * Squadra del lavoro del collaudo del percorso, null se il collaudo non c'è: un collaudo (resoconto, passi, video, link dal vivo)
 * lo vede chi vede la squadra (chi la guida e l'admin dell'organizzazione, spec organizzazioni §6.2).
 */
async function testTeamId(req: Request): Promise<number | null> {
  const id = Number(req.params["id"]);
  if (!Number.isSafeInteger(id) || id < 1 || id > 2_147_483_647) return null;
  const [row] = await db.select({ instanceId: releaseTestsTable.instanceId }).from(releaseTestsTable).where(eq(releaseTestsTable.id, id)).limit(1);
  return row?.instanceId ?? null;
}

/** PUT /apps/:id/test-recipe: ricetta di avvio del collaudo scritta dall'utente (versione nuova). */
export async function updateTestRecipeService(ctx: CatalogCtx): Promise<CatalogResult> {
  const { id } = parseRequest(UpdateAppTestRecipeParams, ctx.params);
  const body = parseRequest(UpdateAppTestRecipeBody, ctx.body);
  const checked = validateRecipe(body.recipe);
  if (!checked.ok) return failed(400, checked.error);
  if ((await saveTestRecipe(id, checked.recipe, "user")) === null) return failed(404, MSG.appNotFound);
  return done(GetAppTestRecipeResponse.parse(await readTestRecipe(id)));
}

/** Il collaudo è l'ultimo collaudo completo (`full`) del suo lavoro. */
async function isLatestFull(test: ReleaseTestRow): Promise<boolean> {
  if (test.mode !== "full") return false;
  const [latest] = await db
    .select({ id: releaseTestsTable.id })
    .from(releaseTestsTable)
    .where(and(eq(releaseTestsTable.workId, test.workId), eq(releaseTestsTable.mode, "full")))
    .orderBy(desc(releaseTestsTable.id))
    .limit(1);
  return latest?.id === test.id;
}

export function createReleaseTestsRouter(): IRouter {
  const router: IRouter = Router();

  router.get("/release-tests", async (req, res) => {
    const { workId, appId } = parseRequest(ListReleaseTestsQueryParams, req.query);
    if (workId === undefined && appId === undefined) {
      res.status(400).json({ error: MSG.needFilter });
      return;
    }
    const conditions = [
      ...(workId !== undefined ? [eq(releaseTestsTable.workId, workId)] : []),
      ...(appId !== undefined ? [eq(releaseTestsTable.appId, appId)] : []),
    ];
    // Solo i collaudi delle squadre che l'attore vede (chi le guida, l'admin dell'organizzazione): un lavoro o un'App di
    // un'altra organizzazione, o di una squadra di un collega, dà un elenco vuoto
    const visibleTeams = db.select({ id: teamInstancesTable.id }).from(teamInstancesTable).where(orgScope(req, "team"));
    const rows = await db.select().from(releaseTestsTable).where(and(...conditions, inArray(releaseTestsTable.instanceId, visibleTeams))).orderBy(desc(releaseTestsTable.id)).limit(MAX_LIST);
    const rejects = await autoRejectsByWork(rows);
    res.json(ListReleaseTestsResponse.parse(rows.map((r) => publicTest(r, rejects.get(r.workId) ?? 0))));
  });

  router.get("/release-tests/:id", orgGuard("team", "view", { resolve: testTeamId }), async (req, res) => {
    const { id } = parseRequest(GetReleaseTestParams, req.params);
    const row = await loadTest(id);
    if (!row) {
      res.status(404).json({ error: MSG.testNotFound });
      return;
    }
    const steps = await db.select().from(releaseTestStepsTable).where(eq(releaseTestStepsTable.testId, id)).orderBy(asc(releaseTestStepsTable.position));
    const files = await db
      .select({
        id: releaseTestFilesTable.id,
        kind: releaseTestFilesTable.kind,
        name: releaseTestFilesTable.name,
        contentType: releaseTestFilesTable.contentType,
        size: releaseTestFilesTable.size,
      })
      .from(releaseTestFilesTable)
      .where(eq(releaseTestFilesTable.testId, id))
      .orderBy(asc(releaseTestFilesTable.id));
    res.json(
      GetReleaseTestResponse.parse({
        ...publicTest(row, (await autoRejectsByWork([row])).get(row.workId) ?? 0),
        steps: steps.map(({ testId: _testId, ...step }) => step),
        files,
      }),
    );
  });

  router.get("/release-tests/:id/files/:fileId", orgGuard("team", "view", { resolve: testTeamId }), async (req, res) => {
    const { id, fileId } = parseRequest(GetReleaseTestFileParams, req.params);
    const [file] = await db
      .select()
      .from(releaseTestFilesTable)
      .where(and(eq(releaseTestFilesTable.id, fileId), eq(releaseTestFilesTable.testId, id)))
      .limit(1);
    if (!file) {
      res.status(404).json({ error: MSG.fileNotFound });
      return;
    }
    res.setHeader("Content-Type", file.contentType);
    // PNG e WebM (tipo letto dai primi byte al caricamento): si aprono nel browser, con nosniff
    res.setHeader("Content-Disposition", `inline; filename="${encodeURIComponent(file.name)}"`);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", "no-store");
    res.send(file.content);
  });

  router.post("/release-tests/:id/relight", orgGuard("team", "close", { resolve: testTeamId }), async (req, res) => {
    const { id } = parseRequest(RelightReleaseTestParams, req.params);
    const test = await loadTest(id);
    if (!test) {
      res.status(404).json({ error: MSG.testNotFound });
      return;
    }
    if (test.status !== "done") {
      res.status(409).json({ error: MSG.relightNotDone });
      return;
    }
    const item = await pendingReleaseItem(test, currentUserId(req));
    if (!item.ok && item.why === "no_item") {
      res.status(404).json({ error: MSG.itemNotFound });
      return;
    }
    if (!item.ok) {
      res.status(409).json({ error: MSG.itemNotPending });
      return;
    }
    // Solo l'ultimo collaudo completo del lavoro si riaccende: uno più vecchio è superato da un collaudo nuovo
    if (!(await isLatestFull(test))) {
      res.status(409).json({ error: MSG.relightNotLatest });
      return;
    }
    // Solo le richieste valide consumano il limite
    if (!consumeTestRelight(item.actionId)) {
      res.status(429).json({ error: MSG.relightLimit });
      return;
    }
    const newId = await requestReleaseTest(test.workId, "relight");
    const created = newId === null ? null : await loadTest(newId);
    if (!created) {
      res.status(409).json({ error: MSG.relightFailed });
      return;
    }
    res.status(202).json(ListReleaseTestsResponseItem.parse(publicTest(created, (await autoRejectsByWork([created])).get(created.workId) ?? 0)));
  });

  router.post("/release-tests/:id/send-back", sessionOnly, orgGuard("team", "close", { resolve: testTeamId }), async (req, res) => {
    const { id } = parseRequest(SendBackReleaseTestParams, req.params);
    const test = await loadTest(id);
    if (!test) {
      res.status(404).json({ error: MSG.testNotFound });
      return;
    }
    const item = await pendingReleaseItem(test, currentUserId(req));
    if (!item.ok && item.why === "no_item") {
      res.status(404).json({ error: MSG.itemNotFound });
      return;
    }
    if (!item.ok) {
      res.status(409).json({ error: MSG.sendBackGone });
      return;
    }
    // Il resoconto è quello dell'ultimo collaudo completo, concluso
    if (!(await isLatestFull(test))) {
      res.status(409).json({ error: MSG.sendBackNotLatest });
      return;
    }
    if (test.status !== "done" && test.status !== "failed") {
      res.status(409).json({ error: MSG.relightNotDone });
      return;
    }
    const note = test.report ?? test.error ?? COLLAUDO_MESSAGES.noReport;
    if (!(await rejectReleaseForTest(item.actionId, note, "user"))) {
      res.status(409).json({ error: MSG.sendBackGone });
      return;
    }
    res.status(204).end();
  });

  router.get("/apps/:id/test-recipe", orgGuard("app", "view"), async (req, res) => {
    const { id } = parseRequest(GetAppTestRecipeParams, req.params);
    const view = await readTestRecipe(id);
    if (!view) {
      res.status(404).json({ error: MSG.appNotFound });
      return;
    }
    res.json(GetAppTestRecipeResponse.parse(view));
  });

  router.put("/apps/:id/test-recipe", orgGuard("app", "edit"), serve(updateTestRecipeService));

  return router;
}

/** Configurazione del collaudo per Account: solo con il login (con un token personale 403). */
export function createCollaudoSetupRouter(): IRouter {
  const router: IRouter = Router();

  router.get("/", sessionOnly, async (_req, res) => {
    res.json(GetCollaudoSetupResponse.parse(await collaudoSetup()));
  });

  router.post("/verify", sessionOnly, async (_req, res) => {
    res.json(VerifyCollaudoSetupResponse.parse(await collaudoSetup()));
  });

  return router;
}
