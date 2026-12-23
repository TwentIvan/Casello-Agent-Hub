import { Router, type IRouter, type Request, type Response } from "express";
import {
  AddAppBugMessageBody,
  AddAppBugMessageParams,
  AddAppBugMessageResponse,
  CloseAppBugBody,
  CloseAppBugParams,
  CloseAppBugResponse,
  CreateIdentitySecretParams,
  CreateIdentitySecretResponse,
  DeleteIdentitySecretParams,
  GetAppBugParams,
  GetAppBugResponse,
  GetBugSettingsParams,
  GetBugSettingsResponse,
  ListAppBugsParams,
  ListAppBugsQueryParams,
  ListAppBugsResponse,
  TestIdentityBody,
  TestIdentityParams,
  TestIdentityResponse,
  UpdateBugSettingsBody,
  UpdateBugSettingsParams,
  UpdateBugSettingsResponse,
} from "@workspace/api-zod";
import { currentUserId, sessionOnly } from "../lib/auth";
import {
  addOwnerMessage,
  bugSettings,
  clearIdentitySecret,
  closeAppBug,
  getAppBug,
  listAppBugs,
  setIdentitySecret,
  testIdentity,
  updateBugSettings,
} from "../lib/bugs/admin";
import { BugError } from "../lib/bugs/messages";
import { logger } from "../lib/logger";
import { parseRequest } from "../middlewares/error-handler";
import { and, eq } from "drizzle-orm";
import { bugReportsTable, db } from "@workspace/db";
import { orgScope } from "../lib/org/scope";
import { guarded as orgGuard } from "../lib/org/route-guards";
import { done, failed, serve, type CatalogCtx, type CatalogResult } from "../lib/org/catalog-service";

const router: IRouter = Router();

/**
 * id della segnalazione dal numero (progressivo per App) e dall'App del percorso: la segnalazione deve essere di
 * quell'App; null (404) altrimenti. L'organizzazione la controlla poi `guarded`.
 */
async function bugIdOf(req: Request): Promise<number | null> {
  const appId = Number(req.params["id"]);
  const number = Number(req.params["number"]);
  if (!Number.isSafeInteger(appId) || !Number.isSafeInteger(number) || appId < 1 || number < 1 || appId > 2_147_483_647 || number > 2_147_483_647) return null;
  const [row] = await db
    .select({ id: bugReportsTable.id })
    .from(bugReportsTable)
    .where(and(eq(bugReportsTable.appId, appId), eq(bugReportsTable.number, number)))
    .limit(1);
  return row?.id ?? null;
}

/** Esegue un gestore e traduce `BugError` in risposta JSON; altro errore → gestore finale. */
const catchBugError =
  (fn: (req: Request, res: Response) => Promise<void>) =>
  async (req: Request, res: Response, next: (err?: unknown) => void): Promise<void> => {
    try {
      await fn(req, res);
    } catch (err) {
      if (err instanceof BugError) {
        res.status(err.status).json({ error: err.message });
        return;
      }
      next(err);
    }
  };

router.get(
  "/apps/:id/bug-settings",
  orgGuard("app", "view"),
  catchBugError(async (req, res) => {
    const { id } = parseRequest(GetBugSettingsParams, req.params);
    res.json(GetBugSettingsResponse.parse(await bugSettings(id)));
  }),
);

/** PATCH /apps/:id/bug-settings: interruttore e limite giornaliero delle segnalazioni. */
export async function updateBugSettingsService(ctx: CatalogCtx): Promise<CatalogResult> {
  const { id } = parseRequest(UpdateBugSettingsParams, ctx.params);
  const body = parseRequest(UpdateBugSettingsBody, ctx.body);
  try {
    return done(UpdateBugSettingsResponse.parse(await updateBugSettings(id, body)));
  } catch (err) {
    if (!(err instanceof BugError)) throw err;
    return failed(err.status, err.message);
  }
}

router.patch("/apps/:id/bug-settings", orgGuard("app", "edit"), serve(updateBugSettingsService));

// Il segreto esce una sola volta e mai nei log; cambiarlo vuole il login
router.post(
  "/apps/:id/identity-secret",
  sessionOnly,
  orgGuard("app", "edit_secrets"),
  catchBugError(async (req, res) => {
    const { id } = parseRequest(CreateIdentitySecretParams, req.params);
    const secret = await setIdentitySecret(id);
    logger.info({ appId: id }, "Segreto d'identità generato");
    res.status(201).set("Cache-Control", "no-store").json(CreateIdentitySecretResponse.parse({ secret }));
  }),
);

router.delete(
  "/apps/:id/identity-secret",
  sessionOnly,
  orgGuard("app", "edit_secrets"),
  catchBugError(async (req, res) => {
    const { id } = parseRequest(DeleteIdentitySecretParams, req.params);
    await clearIdentitySecret(id);
    logger.info({ appId: id }, "Segreto d'identità tolto");
    res.status(204).end();
  }),
);

router.post(
  "/apps/:id/identity-test",
  // Prova del segreto d'identità: strumento dell'admin che configura l'App
  orgGuard("app", "edit"),
  catchBugError(async (req, res) => {
    const { id } = parseRequest(TestIdentityParams, req.params);
    const { token } = parseRequest(TestIdentityBody, req.body);
    res.json(TestIdentityResponse.parse(await testIdentity(id, token)));
  }),
);

router.get(
  "/apps/:id/bugs",
  orgGuard("app", "view"),
  catchBugError(async (req, res) => {
    const { id } = parseRequest(ListAppBugsParams, req.params);
    const { status } = parseRequest(ListAppBugsQueryParams, req.query);
    // Un membro vede le segnalazioni solo se guida la squadra designata per i bug dell'App (spec §6.2), come can()
    const visible = await db.select({ id: bugReportsTable.id }).from(bugReportsTable).where(and(eq(bugReportsTable.appId, id), orgScope(req, "bug_report")));
    const ids = new Set(visible.map((r) => r.id));
    res.json(ListAppBugsResponse.parse((await listAppBugs(id, status)).filter((b) => ids.has(b.id))));
  }),
);

router.get(
  "/apps/:id/bugs/:number",
  orgGuard("bug_report", "view", { resolve: bugIdOf }),
  catchBugError(async (req, res) => {
    const { id, number } = parseRequest(GetAppBugParams, req.params);
    res.json(GetAppBugResponse.parse(await getAppBug(id, number)));
  }),
);

router.post(
  "/apps/:id/bugs/:number/messages",
  orgGuard("bug_report", "edit", { resolve: bugIdOf }),
  catchBugError(async (req, res) => {
    const { id, number } = parseRequest(AddAppBugMessageParams, req.params);
    const { content } = parseRequest(AddAppBugMessageBody, req.body);
    res.status(201).json(AddAppBugMessageResponse.parse(await addOwnerMessage(id, number, content)));
  }),
);

router.post(
  "/apps/:id/bugs/:number/close",
  orgGuard("bug_report", "close", { resolve: bugIdOf }),
  catchBugError(async (req, res) => {
    const { id, number } = parseRequest(CloseAppBugParams, req.params);
    const { status, message } = parseRequest(CloseAppBugBody, req.body);
    const detail = await closeAppBug(id, number, status, message, currentUserId(req));
    logger.info({ appId: id, number, status: detail.status }, "Segnalazione chiusa dall'amministratore");
    res.json(CloseAppBugResponse.parse(detail));
  }),
);

export default router;
