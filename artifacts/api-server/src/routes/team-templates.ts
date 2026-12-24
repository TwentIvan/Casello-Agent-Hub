import { Router, type IRouter } from "express";
import {
  ListTeamTemplatesQueryParams,
  ListTeamTemplatesResponse,
  CreateTeamTemplateBody,
  CreateTeamTemplateResponse,
  GetTeamTemplateParams,
  GetTeamTemplateResponse,
  SaveTeamTemplateParams,
  SaveTeamTemplateBody,
  SaveTeamTemplateResponse,
  GetTeamTemplateVersionParams,
  GetTeamTemplateVersionResponse,
  DeleteTeamTemplateParams,
  DeleteTeamTemplateResponse,
} from "@workspace/api-zod";
import { orgActor } from "../lib/auth";
import { guarded as orgGuard, guardedOrg } from "../lib/org/route-guards";
import { ctxOf, done, failed, sendResult, serve, type CatalogCtx, type CatalogResult } from "../lib/org/catalog-service";
import { TeamRuleError } from "../lib/teams/rules";
import { AGENT_MERGE_DENIED, isAgentRequest, mergeGrantAllowed } from "../lib/teams/merge-guard";
import {
  TemplateError,
  createTemplate,
  deleteTemplate,
  describeRoles,
  getTemplate,
  getTemplateVersion,
  listTemplates,
  saveTemplate,
} from "../lib/teams/templates";
import { parseRequest } from "../middlewares/error-handler";

// Modelli di squadra, per organizzazione (nome unico tra i non archiviati dell'organizzazione). Con un token personale
// valgono gli ambiti per metodo (GET → api:read, il resto api:write). Le scritture sono dell'admin (i membri propongono).

/** Esegue la richiesta e traduce le violazioni delle regole e gli errori del modello nel loro stato HTTP. */
async function catchTemplateError(run: () => Promise<CatalogResult>): Promise<CatalogResult> {
  try {
    return await run();
  } catch (err) {
    if (!(err instanceof TeamRuleError) && !(err instanceof TemplateError)) throw err;
    return failed(err.status, err.message);
  }
}

const router: IRouter = Router();

router.get("/team-templates", async (req, res) => {
  const { archived } = parseRequest(ListTeamTemplatesQueryParams, req.query);
  res.json(ListTeamTemplatesResponse.parse(await listTemplates({ archived: archived === "true", organizationId: orgActor(req).organizationId })));
});

/** POST /team-templates: modello nuovo nell'organizzazione dell'attore. */
export async function createTeamTemplateService(ctx: CatalogCtx): Promise<CatalogResult> {
  const body = parseRequest(CreateTeamTemplateBody, ctx.body);
  return catchTemplateError(async () =>
    done(CreateTeamTemplateResponse.parse(await createTemplate(ctx.actor.userId, body, ctx.actor.organizationId)), 201),
  );
}

router.post("/team-templates", guardedOrg("team_template", "edit"), async (req, res) => {
  const body = parseRequest(CreateTeamTemplateBody, req.body);
  if (!mergeGrantAllowed(req, body.roles, [])) {
    res.status(403).json({ error: AGENT_MERGE_DENIED });
    return;
  }
  sendResult(res, await createTeamTemplateService(ctxOf(req)));
});

router.get("/team-templates/:id", orgGuard("team_template", "view"), serve(async (ctx) => {
  const { id } = parseRequest(GetTeamTemplateParams, ctx.params);
  return catchTemplateError(async () => done(GetTeamTemplateResponse.parse(await getTemplate(id))));
}));

/** PUT /team-templates/:id: versione nuova del modello. */
export async function saveTeamTemplateService(ctx: CatalogCtx): Promise<CatalogResult> {
  const { id } = parseRequest(SaveTeamTemplateParams, ctx.params);
  const body = parseRequest(SaveTeamTemplateBody, ctx.body);
  return catchTemplateError(async () => done(SaveTeamTemplateResponse.parse(await saveTemplate(ctx.actor.userId, id, body))));
}

router.put("/team-templates/:id", orgGuard("team_template", "edit"), async (req, res) => {
  const { id } = parseRequest(SaveTeamTemplateParams, req.params);
  const body = parseRequest(SaveTeamTemplateBody, req.body);
  try {
    if (isAgentRequest(req) && !mergeGrantAllowed(req, body.roles, (await getTemplate(id)).roles)) {
      res.status(403).json({ error: AGENT_MERGE_DENIED });
      return;
    }
  } catch (err) {
    if (!(err instanceof TemplateError)) throw err;
    res.status(err.status).json({ error: err.message });
    return;
  }
  sendResult(res, await saveTeamTemplateService(ctxOf(req)));
});

/** DELETE /team-templates/:id: senza squadre si cancella, altrimenti si archivia. */
export async function deleteTeamTemplateService(ctx: CatalogCtx): Promise<CatalogResult> {
  const { id } = parseRequest(DeleteTeamTemplateParams, ctx.params);
  return catchTemplateError(async () => done(DeleteTeamTemplateResponse.parse(await deleteTemplate(id))));
}

router.delete("/team-templates/:id", orgGuard("team_template", "edit"), serve(deleteTeamTemplateService));

router.get("/team-templates/:id/versions/:version", orgGuard("team_template", "view"), serve(async (ctx) => {
  const { id, version } = parseRequest(GetTeamTemplateVersionParams, ctx.params);
  return catchTemplateError(async () =>
    done(GetTeamTemplateVersionResponse.parse(await describeRoles(await getTemplateVersion(id, version), new Map(), ctx.actor.organizationId))),
  );
}));

export default router;
