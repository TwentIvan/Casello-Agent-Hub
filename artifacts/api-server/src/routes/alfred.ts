import { Router, type IRouter } from "express";
import {
  CloseAlfredSessionBody,
  CloseAlfredSessionParams,
  GetAlfredNotificationsParams,
  GetAlfredNotificationsQueryParams,
  GetAlfredNotificationsResponse,
  GetAlfredSettingsResponse,
  RecordAlfredUsageBody,
  RecordAlfredUsageParams,
  RenewAlfredSessionBody,
  RenewAlfredSessionParams,
  RunAlfredToolBody,
  RunAlfredToolParams,
  RunAlfredToolResponse,
  RenewAlfredSessionResponse,
  SetAlfredSettingsBody,
  SetAlfredSettingsResponse,
  StartAlfredSessionResponse,
} from "@workspace/api-zod";
import { currentUserId, orgActor, sessionOnly, sessionOrEmbed } from "../lib/auth";
import { ModelChoiceError } from "../lib/ai/choice";
import { AlfredError } from "../lib/alfred/gemini";
import { getAlfredSettings, setAlfredSettings } from "../lib/alfred/settings";
import { runAlfredTool } from "../lib/alfred/tools";
import { closeSession, recordUsage, renewSession, requireActiveSession, startSession } from "../lib/alfred/sessions";
import { NOTIFICATION_MESSAGES, alfredNotifications } from "../lib/alfred/notifications";
import { parseRequest } from "../middlewares/error-handler";
import { consumeAlfredNotifications, consumeAlfredSession, consumeAlfredTool } from "../middlewares/rate-limit";

/** Errori di Alfred con messaggio fisso e stato; gli altri passano al gestore generale. */
function replyAlfredError(res: import("express").Response, err: unknown): boolean {
  if (!(err instanceof AlfredError)) return false;
  res.status(err.status).json({ error: err.message });
  return true;
}

// Alfred, maggiordomo vocale: solo con il login (un token personale non vale).

export function createAlfredRouter(): IRouter {
  const router: IRouter = Router();

  router.get("/account/alfred", sessionOnly, async (req, res) => {
    res.json(GetAlfredSettingsResponse.parse(await getAlfredSettings(currentUserId(req))));
  });

  router.put("/account/alfred", sessionOnly, async (req, res) => {
    const body = parseRequest(SetAlfredSettingsBody, req.body);
    const userId = currentUserId(req);
    try {
      await setAlfredSettings(userId, body);
    } catch (err) {
      if (err instanceof AlfredError || err instanceof ModelChoiceError) {
        res.status(err instanceof AlfredError ? err.status : 400).json({ error: err.message });
        return;
      }
      throw err;
    }
    res.json(SetAlfredSettingsResponse.parse(await getAlfredSettings(userId)));
  });

  router.post("/alfred/sessions", sessionOrEmbed, async (req, res) => {
    const userId = currentUserId(req);
    if (!consumeAlfredSession(userId)) {
      res.status(429).json({ error: "Troppe richieste: riprova tra poco" });
      return;
    }
    try {
      res.status(201).json(StartAlfredSessionResponse.parse(await startSession(userId)));
    } catch (err) {
      if (!replyAlfredError(res, err)) throw err;
    }
  });

  router.post("/alfred/sessions/:id/renew", sessionOrEmbed, async (req, res) => {
    const { id } = parseRequest(RenewAlfredSessionParams, req.params);
    // Corpo facoltativo; l'handle di ripresa non si registra mai nei log
    const { resumptionHandle } = parseRequest(RenewAlfredSessionBody, req.body ?? {});
    // Anche il rinnovo crea un token di Gemini: stesso limite dell'avvio
    if (!consumeAlfredSession(currentUserId(req))) {
      res.status(429).json({ error: "Troppe richieste: riprova tra poco" });
      return;
    }
    try {
      res.json(RenewAlfredSessionResponse.parse(await renewSession(currentUserId(req), id, resumptionHandle)));
    } catch (err) {
      if (!replyAlfredError(res, err)) throw err;
    }
  });

  router.post("/alfred/sessions/:id/usage", sessionOrEmbed, async (req, res) => {
    const { id } = parseRequest(RecordAlfredUsageParams, req.params);
    const body = parseRequest(RecordAlfredUsageBody, req.body);
    try {
      await recordUsage(currentUserId(req), id, body);
      res.status(204).end();
    } catch (err) {
      if (!replyAlfredError(res, err)) throw err;
    }
  });

  router.post("/alfred/sessions/:id/tools/:name", sessionOrEmbed, async (req, res) => {
    const { id, name } = parseRequest(RunAlfredToolParams, req.params);
    const { args } = parseRequest(RunAlfredToolBody, req.body);
    if (!consumeAlfredTool(currentUserId(req))) {
      res.status(429).json({ error: "Troppe richieste: riprova tra poco" });
      return;
    }
    try {
      res.json(RunAlfredToolResponse.parse(await runAlfredTool(orgActor(req), id, name, args)));
    } catch (err) {
      if (!replyAlfredError(res, err)) throw err;
    }
  });

  // Novità per la voce: sola lettura, non conta come attività della sessione
  router.get("/alfred/sessions/:id/notifications", sessionOrEmbed, async (req, res) => {
    const { id } = parseRequest(GetAlfredNotificationsParams, req.params);
    const { after } = parseRequest(GetAlfredNotificationsQueryParams, req.query);
    const userId = currentUserId(req);
    if (!consumeAlfredNotifications(userId)) {
      res.status(429).json({ error: "Troppe richieste: riprova tra poco" });
      return;
    }
    try {
      await requireActiveSession(userId, id, { touch: false });
      let cursor: Date | null = null;
      if (after !== undefined) {
        // Solo date ISO come quelle restituite dal server
        const parsed = new Date(after);
        if (Number.isNaN(parsed.getTime()) || parsed.toISOString() !== after) throw new AlfredError(NOTIFICATION_MESSAGES.badCursor, 400);
        cursor = parsed;
      }
      res.json(GetAlfredNotificationsResponse.parse(await alfredNotifications(userId, orgActor(req).organizationId, cursor, new Date())));
    } catch (err) {
      if (!replyAlfredError(res, err)) throw err;
    }
  });

  router.post("/alfred/sessions/:id/close", sessionOrEmbed, async (req, res) => {
    const { id } = parseRequest(CloseAlfredSessionParams, req.params);
    // Corpo facoltativo; la trascrizione non si registra mai nei log
    const { transcript } = parseRequest(CloseAlfredSessionBody, req.body ?? {});
    try {
      await closeSession(currentUserId(req), id, transcript);
      res.status(204).end();
    } catch (err) {
      if (!replyAlfredError(res, err)) throw err;
    }
  });

  return router;
}
