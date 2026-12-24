import { Router, type IRouter } from "express";
import {
  ListSkillsQueryParams,
  ListSkillsResponse,
  CreateSkillBody,
  GetSkillParams,
  GetSkillResponse,
  UpdateSkillParams,
  UpdateSkillBody,
  UpdateSkillResponse,
  DeprecateSkillParams,
  DeprecateSkillResponse,
  ListSkillVersionsParams,
  ListSkillVersionsResponse,
  GetSkillVersionParams,
  GetSkillVersionResponse,
} from "@workspace/api-zod";
import {
  SkillError,
  createSkill,
  deprecateSkill,
  getSkill,
  getSkillVersion,
  listSkillVersions,
  listSkills,
  updateSkill,
} from "../lib/teams/skills";
import { parseRequest } from "../middlewares/error-handler";
import { orgActor } from "../lib/auth";
import { guarded as orgGuard, guardedOrg } from "../lib/org/route-guards";
import { done, failed, serve, type CatalogCtx, type CatalogResult } from "../lib/org/catalog-service";

// Catalogo delle skill codificate e versionate, per organizzazione (il codice è unico nell'organizzazione). Con un token
// personale valgono gli ambiti per metodo. Le scritture sono dell'admin (i membri propongono: lib/org/catalog-proposals.ts).

/** Esegue la richiesta e traduce gli errori del catalogo nel loro stato HTTP. */
async function catchSkillError(run: () => Promise<CatalogResult>): Promise<CatalogResult> {
  try {
    return await run();
  } catch (err) {
    if (!(err instanceof SkillError)) throw err;
    return failed(err.status, err.message);
  }
}

const router: IRouter = Router();

router.get("/skills", async (req, res) => {
  const { kind, q, deprecated } = parseRequest(ListSkillsQueryParams, req.query);
  const filter = { kind, q, deprecated: deprecated === undefined ? undefined : deprecated === "true", organizationId: orgActor(req).organizationId };
  res.json(ListSkillsResponse.parse(await listSkills(filter)));
});

/** POST /skills: skill nuova nell'organizzazione dell'attore. */
export async function createSkillService(ctx: CatalogCtx): Promise<CatalogResult> {
  const body = parseRequest(CreateSkillBody, ctx.body);
  return catchSkillError(async () => done(GetSkillResponse.parse(await createSkill(body, ctx.actor.organizationId)), 201));
}

router.post("/skills", guardedOrg("skill", "edit"), serve(createSkillService));

router.get("/skills/:code", orgGuard("skill", "view", { param: "code" }), serve(async (ctx) => {
  const { code } = parseRequest(GetSkillParams, ctx.params);
  return catchSkillError(async () => done(GetSkillResponse.parse(await getSkill(code, ctx.actor.organizationId))));
}));

/** PATCH /skills/:code: nome e descrizione, o una versione nuova del contenuto. */
export async function updateSkillService(ctx: CatalogCtx): Promise<CatalogResult> {
  const { code } = parseRequest(UpdateSkillParams, ctx.params);
  const body = parseRequest(UpdateSkillBody, ctx.body);
  return catchSkillError(async () => done(UpdateSkillResponse.parse(await updateSkill(code, body, ctx.actor.organizationId))));
}

router.patch("/skills/:code", orgGuard("skill", "edit", { param: "code" }), serve(updateSkillService));

/** POST /skills/:code/deprecate. */
export async function deprecateSkillService(ctx: CatalogCtx): Promise<CatalogResult> {
  const { code } = parseRequest(DeprecateSkillParams, ctx.params);
  return catchSkillError(async () => done(DeprecateSkillResponse.parse(await deprecateSkill(code, ctx.actor.organizationId))));
}

router.post("/skills/:code/deprecate", orgGuard("skill", "edit", { param: "code" }), serve(deprecateSkillService));

router.get("/skills/:code/versions", orgGuard("skill", "view", { param: "code" }), serve(async (ctx) => {
  const { code } = parseRequest(ListSkillVersionsParams, ctx.params);
  return catchSkillError(async () => done(ListSkillVersionsResponse.parse(await listSkillVersions(code, ctx.actor.organizationId))));
}));

router.get("/skills/:code/versions/:version", orgGuard("skill", "view", { param: "code" }), serve(async (ctx) => {
  const { code, version } = parseRequest(GetSkillVersionParams, ctx.params);
  return catchSkillError(async () => done(GetSkillVersionResponse.parse(await getSkillVersion(code, version, ctx.actor.organizationId))));
}));

export default router;
