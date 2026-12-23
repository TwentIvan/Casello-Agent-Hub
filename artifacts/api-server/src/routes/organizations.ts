import { Router, type IRouter, type Request, type Response } from "express";
import {
  ActivateAccountOrganizationParams,
  ActivateAccountOrganizationResponse,
  AddOrganizationMemberBody,
  AddOrganizationMemberResponse,
  CreateOrganizationInviteBody,
  CreateOrganizationInviteResponse,
  ListAccountOrganizationsResponse,
  ListOrganizationInvitesResponse,
  ListOrganizationMembersResponse,
  RemoveOrganizationMemberParams,
  RevokeOrganizationInviteParams,
  UpdateOrganizationMemberBody,
  UpdateOrganizationMemberParams,
  UpdateOrganizationMemberResponse,
} from "@workspace/api-zod";
import type { OrganizationInvite } from "@workspace/db";
import { currentUserId, sessionOnly } from "../lib/auth";
import { recordAudit } from "../lib/audit/record";
import { can } from "../lib/org/permissions";
import { ORG_MESSAGES } from "../lib/org/messages";
import type { OrgAction, OrgActor } from "../lib/org/types";
import {
  chooseCurrentOrganization,
  listMembers,
  listMemberships,
  membership,
  rememberOrganization,
  removeMember,
  updateMemberRole,
  userEmails,
} from "../lib/org/membership";
import { InvalidEmailError, acceptPendingInvites, createInvite, listOpenInvites, normalizeInviteEmail, revokeInvite } from "../lib/org/invites";
import { parseRequest } from "../middlewares/error-handler";

// Organizzazioni dell'account, membri e inviti dell'organizzazione attiva (spec organizzazioni §5). Solo con il login:
// l'organizzazione attiva sta nella sessione (`currentOrganizationId`), i permessi passano da `can()`.

/**
 * Attore dell'organizzazione attiva: quella della sessione se l'utente ne è ancora membro, altrimenti l'ultima usata o la
 * prima delle sue (e la sessione si aggiorna); null se non è membro di nessuna.
 */
async function currentActor(req: Request): Promise<OrgActor | null> {
  const userId = currentUserId(req);
  let organizationId = req.session.currentOrganizationId;
  let role = organizationId !== undefined ? await membership(userId, organizationId) : null;
  if (role === null) {
    const chosen = await chooseCurrentOrganization(userId);
    role = chosen !== null ? await membership(userId, chosen) : null;
    organizationId = chosen ?? undefined;
    if (chosen === null || role === null) delete req.session.currentOrganizationId;
    else {
      req.session.currentOrganizationId = chosen;
      // Diventa anche l'ultima usata: un invito accettato dopo non cambia da solo l'organizzazione su cui si lavora
      await rememberOrganization(userId, chosen);
    }
  }
  if (role === null || organizationId === undefined) return null;
  return { userId, organizationId, role, channel: "session" };
}

/** Attore con il permesso `action` sull'organizzazione attiva, oppure risponde 404 (non membro) o 403 e restituisce null. */
async function actorFor(req: Request, res: Response, action: OrgAction): Promise<OrgActor | null> {
  const actor = await currentActor(req);
  if (actor === null) {
    res.status(404).json({ error: ORG_MESSAGES.notMember });
    return null;
  }
  const decision = can(actor, action, { type: "organization", organizationId: actor.organizationId });
  if (decision === "allow") return actor;
  if (decision === "hidden") res.status(404).json({ error: ORG_MESSAGES.notMember });
  else res.status(403).json({ error: ORG_MESSAGES.membersAdminOnly });
  return null;
}

function inviteView(inv: OrganizationInvite) {
  return {
    id: inv.id,
    email: inv.email,
    role: inv.role,
    expiresAt: inv.expiresAt,
    expired: inv.expiresAt.getTime() <= Date.now(),
    createdAt: inv.createdAt,
  };
}

function badEmail(res: Response): void {
  res.status(400).json({ error: ORG_MESSAGES.invalidEmail });
}

export function createOrganizationsRouter(): IRouter {
  const router: IRouter = Router();

  router.get("/account/organizations", sessionOnly, async (req, res) => {
    const userId = currentUserId(req);
    // L'organizzazione attiva si fissa PRIMA di accettare gli inviti: uno accettato ora diventa attivo solo se l'utente
    // non ne aveva nessuna
    let actor = await currentActor(req);
    // Gli inviti arrivati dopo il login (l'utente ha già un account) si accettano qui, per le sue email verificate
    const emails = await userEmails(userId);
    const accepted = emails ? await acceptPendingInvites(userId, emails, req.ip ?? null) : 0;
    if (actor === null && accepted > 0) actor = await currentActor(req);
    const list = await listMemberships(userId);
    res.json(
      ListAccountOrganizationsResponse.parse(
        list.map((m) => ({ id: m.organizationId, name: m.name, slug: m.slug, role: m.role, current: m.organizationId === actor?.organizationId })),
      ),
    );
  });

  router.post("/account/organizations/:id/activate", sessionOnly, async (req, res) => {
    const { id } = parseRequest(ActivateAccountOrganizationParams, req.params);
    const userId = currentUserId(req);
    const found = (await listMemberships(userId)).find((m) => m.organizationId === id);
    if (!found) {
      res.status(404).json({ error: ORG_MESSAGES.notMember });
      return;
    }
    req.session.currentOrganizationId = id;
    await rememberOrganization(userId, id);
    await recordAudit({ userId, action: "org.activate", objectType: "organization", objectId: id, via: "session", ip: req.ip ?? null, organizationId: id });
    res.json(ActivateAccountOrganizationResponse.parse({ id, name: found.name, slug: found.slug, role: found.role, current: true }));
  });

  router.get("/organizations/current/members", sessionOnly, async (req, res) => {
    const actor = await actorFor(req, res, "view");
    if (!actor) return;
    res.json(ListOrganizationMembersResponse.parse(await listMembers(actor.organizationId)));
  });

  router.post("/organizations/current/members", sessionOnly, async (req, res) => {
    const body = parseRequest(AddOrganizationMemberBody, req.body);
    const actor = await actorFor(req, res, "manage_members");
    if (!actor) return;
    const email = normalizeInviteEmail(body.email);
    if (email === null) return badEmail(res);
    // Sempre un invito, anche per un'email con un account: la risposta non dice se l'account esiste e non porta dati dell'utente
    const invite = await createInvite({ organizationId: actor.organizationId, email, role: body.role, invitedBy: actor.userId });
    await recordAudit({
      userId: actor.userId,
      action: "org.invite.create",
      objectType: "organization_invite",
      objectId: invite.id,
      detail: { role: body.role },
      via: "session",
      ip: req.ip ?? null,
      organizationId: actor.organizationId,
    });
    res.status(201).json(AddOrganizationMemberResponse.parse({ member: null, invite: inviteView(invite) }));
  });

  router.patch("/organizations/current/members/:userId", sessionOnly, async (req, res) => {
    const { userId } = parseRequest(UpdateOrganizationMemberParams, req.params);
    const body = parseRequest(UpdateOrganizationMemberBody, req.body);
    const actor = await actorFor(req, res, "manage_members");
    if (!actor) return;
    const out = await updateMemberRole(actor.organizationId, userId, body.role);
    if (out.status === "not_found") {
      res.status(404).json({ error: ORG_MESSAGES.memberNotFound });
      return;
    }
    if (out.status === "last_admin") {
      res.status(409).json({ error: ORG_MESSAGES.lastAdmin });
      return;
    }
    await recordAudit({
      userId: actor.userId,
      action: "org.member.update",
      objectType: "user",
      objectId: userId,
      detail: { role: body.role },
      via: "session",
      ip: req.ip ?? null,
      organizationId: actor.organizationId,
    });
    res.json(UpdateOrganizationMemberResponse.parse(out.member));
  });

  router.delete("/organizations/current/members/:userId", sessionOnly, async (req, res) => {
    const { userId } = parseRequest(RemoveOrganizationMemberParams, req.params);
    const actor = await actorFor(req, res, "manage_members");
    if (!actor) return;
    const out = await removeMember(actor.organizationId, userId);
    if (out === "not_found") {
      res.status(404).json({ error: ORG_MESSAGES.memberNotFound });
      return;
    }
    if (out === "last_admin") {
      res.status(409).json({ error: ORG_MESSAGES.lastAdmin });
      return;
    }
    await recordAudit({
      userId: actor.userId,
      action: "org.member.remove",
      objectType: "user",
      objectId: userId,
      via: "session",
      ip: req.ip ?? null,
      organizationId: actor.organizationId,
    });
    res.status(204).end();
  });

  router.get("/organizations/current/invites", sessionOnly, async (req, res) => {
    const actor = await actorFor(req, res, "manage_members");
    if (!actor) return;
    res.json(ListOrganizationInvitesResponse.parse((await listOpenInvites(actor.organizationId)).map(inviteView)));
  });

  router.post("/organizations/current/invites", sessionOnly, async (req, res) => {
    const body = parseRequest(CreateOrganizationInviteBody, req.body);
    const actor = await actorFor(req, res, "manage_members");
    if (!actor) return;
    let invite: OrganizationInvite;
    try {
      invite = await createInvite({ organizationId: actor.organizationId, email: body.email, role: body.role, invitedBy: actor.userId });
    } catch (err) {
      if (err instanceof InvalidEmailError) return badEmail(res);
      throw err;
    }
    await recordAudit({
      userId: actor.userId,
      action: "org.invite.create",
      objectType: "organization_invite",
      objectId: invite.id,
      detail: { role: body.role },
      via: "session",
      ip: req.ip ?? null,
      organizationId: actor.organizationId,
    });
    res.status(201).json(CreateOrganizationInviteResponse.parse(inviteView(invite)));
  });

  router.delete("/organizations/current/invites/:id", sessionOnly, async (req, res) => {
    const { id } = parseRequest(RevokeOrganizationInviteParams, req.params);
    const actor = await actorFor(req, res, "manage_members");
    if (!actor) return;
    if (!(await revokeInvite(actor.organizationId, id))) {
      res.status(404).json({ error: ORG_MESSAGES.inviteNotFound });
      return;
    }
    await recordAudit({
      userId: actor.userId,
      action: "org.invite.revoke",
      objectType: "organization_invite",
      objectId: id,
      via: "session",
      ip: req.ip ?? null,
      organizationId: actor.organizationId,
    });
    res.status(204).end();
  });

  return router;
}

export default createOrganizationsRouter;
