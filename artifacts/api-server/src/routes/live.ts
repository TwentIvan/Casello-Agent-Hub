// Aggiornamenti in tempo reale delle run (issue #108): flusso Server-Sent Events `GET /api/live` e stato per agente
// `GET /api/agent-activity`. Il flusso dice solo QUALE run è cambiata (id della run e dell'agente): la console
// ricarica con le route di sempre, così permessi e forma dei dati restano quelli delle GET.
import { Router, type IRouter, type Request, type Response } from "express";
import { and, inArray } from "drizzle-orm";
import { db, runsTable } from "@workspace/db";
import { ListAgentActivityResponse } from "@workspace/api-zod";
import { currentUserId, orgActor, sessionOnly } from "../lib/auth";
import { listAgentActivity } from "../lib/live/activity";
import { createRunChangeBatcher, subscribeRunChanges, type RunChange } from "../lib/live/events";
import { logger } from "../lib/logger";
import { scopeFor } from "../lib/org/scope";
import type { OrgActor } from "../lib/org/types";

/** Avvisi raccolti in un solo messaggio per finestra. */
export const LIVE_BATCH_MS = 300;
/** Commento periodico: tiene aperta la connessione oltre i timeout dei proxy (nginx 60 s). */
export const LIVE_HEARTBEAT_MS = 25_000;
/** Flussi aperti al più per utente (schede della console): oltre → 429. */
export const LIVE_MAX_STREAMS_PER_USER = 6;
/** Attesa suggerita al browser prima di riconnettersi. */
const RETRY_MS = 5_000;

export const LIVE_MESSAGES = {
  tooManyStreams: "troppi aggiornamenti in tempo reale aperti: chiudi qualche scheda",
} as const;

const openStreams = new Map<number, number>();

/** Flussi aperti di un utente (per i test). */
export function liveStreamCount(userId: number): number {
  return openStreams.get(userId) ?? 0;
}

/**
 * Avvisi delle sole run che l'attore vede (spec organizzazioni §6.2: un membro le sue e quelle dei suoi inneschi, l'admin
 * quelle della sua organizzazione): una lettura per gruppo di avvisi. Un errore del DB non manda nulla (la console ha il
 * polling di riserva).
 */
async function visibleChanges(actor: OrgActor, changes: RunChange[]): Promise<RunChange[]> {
  if (changes.length === 0) return [];
  try {
    const rows = await db
      .select({ id: runsTable.id })
      .from(runsTable)
      .where(and(inArray(runsTable.id, changes.map((c) => c.runId)), scopeFor(actor, "run")));
    const visible = new Set(rows.map((r) => r.id));
    return changes.filter((c) => visible.has(c.runId));
  } catch (err) {
    logger.error({ errName: err instanceof Error ? err.name : typeof err }, "Filtro degli avvisi in tempo reale non riuscito");
    return [];
  }
}

function handleLive(req: Request, res: Response): void {
  const userId = currentUserId(req);
  const actor = orgActor(req);
  const open = openStreams.get(userId) ?? 0;
  if (open >= LIVE_MAX_STREAMS_PER_USER) {
    res.status(429).json({ error: LIVE_MESSAGES.tooManyStreams });
    return;
  }
  openStreams.set(userId, open + 1);

  res.status(200);
  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  // nginx non deve trattenere il flusso nel suo buffer
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders();
  res.write(`retry: ${RETRY_MS}\n`);
  res.write(`event: ready\ndata: {}\n\n`);

  let closed = false;
  const batcher = createRunChangeBatcher((changes) => {
    void visibleChanges(actor, changes).then((visible) => {
      if (closed || visible.length === 0) return;
      res.write(`event: runs\ndata: ${JSON.stringify({ runs: visible })}\n\n`);
    });
  }, LIVE_BATCH_MS);
  const unsubscribe = subscribeRunChanges((change) => batcher.push(change));
  const heartbeat = setInterval(() => res.write(`: ping\n\n`), LIVE_HEARTBEAT_MS);

  const close = () => {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    unsubscribe();
    batcher.stop();
    const left = (openStreams.get(userId) ?? 1) - 1;
    if (left > 0) openStreams.set(userId, left);
    else openStreams.delete(userId);
  };
  req.on("close", close);
  res.on("close", close);
  res.on("error", close);
}

export function createLiveRouter(): IRouter {
  const router: IRouter = Router();

  // Solo con il login: EventSource non manda l'header Authorization, e il pannello incorporato resta sul polling.
  router.get("/live", sessionOnly, handleLive);

  router.get("/agent-activity", async (req, res) => {
    const activity = await listAgentActivity(orgActor(req));
    res.json(ListAgentActivityResponse.parse(activity));
  });

  return router;
}
