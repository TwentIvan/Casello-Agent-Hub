import { Router, type IRouter, type RequestHandler } from "express";
import {
  GetFleetResponse,
  PauseFleetBody,
  PauseFleetResponse,
  ResumeFleetResponse,
  UpdateFleetPolicyBody,
  UpdateFleetPolicyResponse,
} from "@workspace/api-zod";
import { currentUserId, orgActor, sessionOnly } from "../lib/auth";
import { ORG_MESSAGES } from "../lib/org/messages";
import { isPlatformAdmin } from "../lib/org/platform";
import { getFleet } from "../lib/fleet/service";
import {
  FLEET_MESSAGES,
  checkLimits,
  cleanPauseReason,
  pauseFleet,
  readFleetPolicy,
  resumeFleet,
  saveFleetLimits,
} from "../lib/fleet/policy";
import { scheduleRuns } from "../lib/run-queue";
import { parseRequest } from "../middlewares/error-handler";

// Flotta degli agenti (issue #117): vista con salute e attività (lettura con gli ambiti per metodo) e politica di
// coordinamento comune. Pausa, ripresa e limiti si cambiano solo con il login: valgono per tutte le run di tutti.
// Organizzazioni (spec organizzazioni §6.2): la vista conta ciò che l'attore vede; pausa e limiti restano globali di Botcave
// (fermano o limitano le run di tutte le organizzazioni) e li cambia solo l'amministratore della piattaforma, in sessione:
// l'admin di un'organizzazione non governa le altre.

const platformAdminOnly: RequestHandler = (req, res, next) => {
  isPlatformAdmin(currentUserId(req))
    .then((ok) => {
      if (!ok) {
        res.status(403).json({ error: ORG_MESSAGES.fleetAdminOnly });
        return;
      }
      next();
    })
    .catch(next);
};

export function createFleetRouter(): IRouter {
  const router: IRouter = Router();

  router.get("/fleet", async (req, res) => {
    const view = await getFleet(orgActor(req));
    res.json(GetFleetResponse.parse(view));
  });

  router.put("/fleet/policy", sessionOnly, platformAdminOnly, async (req, res) => {
    const body = parseRequest(UpdateFleetPolicyBody, req.body);
    const check = checkLimits(body.maxRunningRuns, body.maxRunningPerAgent);
    if (!check.ok) {
      res.status(400).json({ error: check.error });
      return;
    }
    await saveFleetLimits(currentUserId(req), body);
    // Limiti più larghi: le run in coda possono partire subito
    void scheduleRuns();
    res.json(UpdateFleetPolicyResponse.parse(await readFleetPolicy()));
  });

  router.post("/fleet/pause", sessionOnly, platformAdminOnly, async (req, res) => {
    const body = parseRequest(PauseFleetBody, req.body ?? {});
    const reason = cleanPauseReason(body.reason);
    if (!reason.ok) {
      res.status(400).json({ error: reason.error });
      return;
    }
    if (!(await pauseFleet(currentUserId(req), reason.value))) {
      res.status(409).json({ error: FLEET_MESSAGES.alreadyPaused });
      return;
    }
    res.json(PauseFleetResponse.parse(await readFleetPolicy()));
  });

  router.post("/fleet/resume", sessionOnly, platformAdminOnly, async (req, res) => {
    if (!(await resumeFleet(currentUserId(req)))) {
      res.status(409).json({ error: FLEET_MESSAGES.notPaused });
      return;
    }
    void scheduleRuns();
    res.json(ResumeFleetResponse.parse(await readFleetPolicy()));
  });

  return router;
}
