import { Router, type IRouter, type RequestHandler } from "express";
import {
  AddPlatformAdminBody,
  AddPlatformAdminResponse,
  CreatePlatformOrganizationBody,
  CreatePlatformOrganizationResponse,
  ListPlatformAdminsResponse,
  ListPlatformOrganizationsResponse,
  RemovePlatformAdminParams,
  RevokePlatformAdminInviteParams,
} from "@workspace/api-zod";
import { currentUserId, sessionOnly } from "../lib/auth";
import { recordAudit } from "../lib/audit/record";
import { ORG_MESSAGES } from "../lib/org/messages";
import { normalizeInviteEmail, revokePlatformInvite } from "../lib/org/invites";
import {
  SlugTakenError,
  addPlatformAdmin,
  createOrganization,
  isPlatformAdmin,
  listOrganizations,
  listPlatformAdmins,
  removePlatformAdmin,
} from "../lib/org/platform";
import { parseRequest } from "../middlewares/error-handler";

// Piattaforma (spec organizzazioni §3 e §5): organizzazioni e amministratori della piattaforma. Per chi non è amministratore
// della piattaforma queste route non esistono: la richiesta esce dal router e riceve il 404 di qualunque percorso sconosciuto.
// Solo con il login.

/** Chi non è amministratore della piattaforma esce dal router (404 come una route inesistente), prima di ogni altro controllo. */
const platformAdminOnly: RequestHandler = async (req, _res, next) => {
  if (!(await isPlatformAdmin(currentUserId(req)))) {
    next("router");
    return;
  }
  next();
};

export function createPlatformRouter(): IRouter {
  const router: IRouter = Router();
  router.use("/platform", platformAdminOnly, sessionOnly);

  router.get("/platform/organizations", async (_req, res) => {
    res.json(ListPlatformOrganizationsResponse.parse(await listOrganizations()));
  });

  router.post("/platform/organizations", async (req, res) => {
    const body = parseRequest(CreatePlatformOrganizationBody, req.body);
    const name = body.name.trim();
    if (name.length < 1 || name.length > 80) {
      res.status(400).json({ error: ORG_MESSAGES.invalidName });
      return;
    }
    const adminEmail = normalizeInviteEmail(body.adminEmail);
    if (adminEmail === null) {
      res.status(400).json({ error: ORG_MESSAGES.invalidEmail });
      return;
    }
    const userId = currentUserId(req);
    let created: Awaited<ReturnType<typeof createOrganization>>;
    try {
      created = await createOrganization({ name, slug: body.slug, adminEmail, createdBy: userId });
    } catch (err) {
      if (err instanceof SlugTakenError) {
        res.status(409).json({ error: ORG_MESSAGES.slugTaken });
        return;
      }
      throw err;
    }
    const organizationId = created.organization.id;
    const ip = req.ip ?? null;
    await recordAudit({ userId, action: "platform.org.create", objectType: "organization", objectId: organizationId, via: "session", ip, organizationId });
    await recordAudit({
      userId,
      action: "org.invite.create",
      objectType: "organization_invite",
      objectId: created.inviteId,
      detail: { role: "admin" },
      via: "session",
      ip,
      organizationId,
    });
    res.status(201).json(CreatePlatformOrganizationResponse.parse(created));
  });

  router.get("/platform/admins", async (_req, res) => {
    res.json(ListPlatformAdminsResponse.parse(await listPlatformAdmins()));
  });

  router.post("/platform/admins", async (req, res) => {
    const body = parseRequest(AddPlatformAdminBody, req.body);
    const email = normalizeInviteEmail(body.email);
    if (email === null) {
      res.status(400).json({ error: ORG_MESSAGES.invalidEmail });
      return;
    }
    const userId = currentUserId(req);
    const out = await addPlatformAdmin(email, userId);
    if (out.changed) {
      await recordAudit({
        userId,
        action: "platform.admin.add",
        objectType: out.userId !== null ? "user" : "organization_invite",
        objectId: out.userId,
        detail: { invited: out.userId === null },
        via: "session",
        ip: req.ip ?? null,
      });
    }
    res.status(201).json(AddPlatformAdminResponse.parse(await listPlatformAdmins()));
  });

  router.delete("/platform/admins/invites/:id", async (req, res) => {
    const { id } = parseRequest(RevokePlatformAdminInviteParams, req.params);
    if (!(await revokePlatformInvite(id))) {
      res.status(404).json({ error: ORG_MESSAGES.inviteNotFound });
      return;
    }
    await recordAudit({
      userId: currentUserId(req),
      action: "platform.invite.revoke",
      objectType: "organization_invite",
      objectId: id,
      via: "session",
      ip: req.ip ?? null,
    });
    res.status(204).end();
  });

  router.delete("/platform/admins/:userId", async (req, res) => {
    const { userId: target } = parseRequest(RemovePlatformAdminParams, req.params);
    const out = await removePlatformAdmin(target);
    if (out === "not_found") {
      res.status(404).json({ error: ORG_MESSAGES.platformAdminNotFound });
      return;
    }
    if (out === "last") {
      res.status(409).json({ error: ORG_MESSAGES.lastPlatformAdmin });
      return;
    }
    await recordAudit({ userId: currentUserId(req), action: "platform.admin.remove", objectType: "user", objectId: target, via: "session", ip: req.ip ?? null });
    res.status(204).end();
  });

  return router;
}

export default createPlatformRouter;
