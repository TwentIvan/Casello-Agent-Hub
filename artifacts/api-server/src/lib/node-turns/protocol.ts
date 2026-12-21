// Protocollo del nodo per i turni delegati (spec §3): presa con attesa lunga, rinnovo della lease e report. Il nodo è
// quello del token d'ambito `node`; un turno va solo al nodo a cui è destinato. Presa con FOR UPDATE SKIP LOCKED e
// UPDATE condizionato; ping e report condizionati alla lease e a `running`: un turno si chiude una volta sola.
//
// Due processi dell'API accesi insieme (deploy: nginx manda le richieste a entrambi). Il token in chiaro del turno e il
// registro degli strumenti vivono solo nella memoria del processo che lo ha accodato, quindi la presa consegna solo i
// turni di questo processo: quelli dell'altro restano `queued` (mai chiusi qui) e, se ce ne sono, la presa risponde
// vuota dopo un breve ricontrollo, così il nodo ripete subito la richiesta e prima o poi arriva al processo giusto.
// Ping e report toccano solo il DB e valgono su entrambi.

import { randomBytes } from "node:crypto";
import { and, asc, eq, gt, inArray, notInArray } from "drizzle-orm";
import { db, nodesTable, nodeTurnsTable, type NodeTurn } from "@workspace/db";
import { isBelowMinVersion, loadNodeManifest } from "../nodes/manifest";
import { NODE_PROTOCOL_MESSAGES, NodeError } from "../nodes/protocol";
import { oauthBase } from "../oauth/config";
import { normalizeErrorCode } from "./messages";
import { forgetPendingToken, localPendingHashes, notifyTurnsClosed, pendingToken, subscribeNodeSignal, type TurnPackageBody } from "./queue";

/** Attesa massima della presa senza turni in coda. */
export const TURN_POLL_WAIT_MS = 25_000;
/** Durata della lease di un turno preso, rinnovata da ogni ping. */
export const TURN_LEASE_MS = 2 * 60_000;
/** Lunghezza massima della risposta riferita (oltre si tronca). */
export const MAX_TURN_CONTENT = 20_000;

/**
 * Durante l'attesa, ogni quanto la presa guarda nel DB se il nodo ha turni in coda accodati da un altro processo (che
 * non può consegnare): se sì risponde vuota e il nodo ripete subito la presa. È anche il tempo minimo di una presa che
 * trova solo turni dell'altro processo: al più 30 prese al minuto per processo, sotto il limite di 40 per nodo.
 */
export const FOREIGN_RECHECK_MS = 2_000;

/**
 * Attesa della presa usata dalla route (i test la accorciano). `afterFirstAttempt`, solo per i test, gira tra la prima
 * ricerca andata a vuoto e l'attesa; `foreignRecheckMs`, solo per i test, sostituisce FOREIGN_RECHECK_MS.
 */
export const turnPollSettings: { waitMs: number; afterFirstAttempt?: () => Promise<void>; foreignRecheckMs?: number } = {
  waitMs: TURN_POLL_WAIT_MS,
};

export interface TurnPackage extends TurnPackageBody {
  id: number;
  leaseToken: string;
  mcpUrl: string;
  turnToken: string;
}

export interface NodeTurnReport {
  leaseToken: string;
  status: "done" | "failed";
  content?: string;
  errorCode?: string;
  promptTokens?: number;
  completionTokens?: number;
  cachedTokens?: number;
  costUsd?: number;
  sessionId?: string;
}

type ClaimAttempt = { kind: "claimed"; turn: NodeTurn; turnToken: string } | { kind: "none" };

/**
 * Prende il turno `queued` più vecchio del nodo tra quelli accodati da questo processo (SKIP LOCKED: due prese insieme
 * non prendono lo stesso turno). I turni dell'altro processo non si leggono né si bloccano: un lock qui farebbe saltare
 * il turno alla presa del processo giusto.
 */
async function tryClaim(nodeId: number): Promise<ClaimAttempt> {
  const hashes = localPendingHashes();
  if (hashes.length === 0) return { kind: "none" };
  return db.transaction(async (tx): Promise<ClaimAttempt> => {
    const [free] = await tx
      .select({ id: nodeTurnsTable.id, turnTokenHash: nodeTurnsTable.turnTokenHash })
      .from(nodeTurnsTable)
      .where(and(eq(nodeTurnsTable.nodeId, nodeId), eq(nodeTurnsTable.status, "queued"), inArray(nodeTurnsTable.turnTokenHash, hashes)))
      .orderBy(asc(nodeTurnsTable.createdAt), asc(nodeTurnsTable.id))
      .for("update", { skipLocked: true })
      .limit(1);
    if (!free) return { kind: "none" };
    // Token dimenticato tra la lettura degli hash e il lock (turno chiuso nel frattempo): il turno non è più da consegnare
    const turnToken = pendingToken(free.turnTokenHash);
    if (!turnToken) return { kind: "none" };
    const now = new Date();
    const [turn] = await tx
      .update(nodeTurnsTable)
      .set({
        status: "running",
        claimedAt: now,
        leaseToken: randomBytes(32).toString("base64url"),
        leaseExpiresAt: new Date(now.getTime() + TURN_LEASE_MS),
      })
      .where(and(eq(nodeTurnsTable.id, free.id), eq(nodeTurnsTable.status, "queued")))
      .returning();
    return turn ? { kind: "claimed", turn, turnToken } : { kind: "none" };
  });
}

/**
 * Vero se il nodo ha turni in coda che questo processo non ha accodato (quindi non può consegnare): durante un deploy
 * sono dell'altro processo; dopo un arresto improvviso sono rimasti senza nessuno e li chiude la scadenza della presa.
 * Lettura semplice, senza lock.
 */
async function hasForeignQueuedTurn(nodeId: number): Promise<boolean> {
  const [row] = await db
    .select({ id: nodeTurnsTable.id })
    .from(nodeTurnsTable)
    .where(and(eq(nodeTurnsTable.nodeId, nodeId), eq(nodeTurnsTable.status, "queued"), notInArray(nodeTurnsTable.turnTokenHash, localPendingHashes())))
    .limit(1);
  return row !== undefined;
}

function toPackage(turn: NodeTurn, turnToken: string): TurnPackage {
  const body = turn.package as unknown as TurnPackageBody;
  return {
    id: turn.id,
    leaseToken: turn.leaseToken!,
    model: body.model,
    systemPrompt: body.systemPrompt,
    prompt: body.prompt,
    mcpUrl: `${oauthBase().issuer}/mcp/turn`,
    turnToken,
    maxTurns: body.maxTurns,
    timeoutMs: body.timeoutMs,
  };
}

async function claimOnce(nodeId: number): Promise<TurnPackage | null> {
  const attempt = await tryClaim(nodeId);
  if (attempt.kind === "none") return null;
  // Dopo il commit: il token è nel pacchetto consegnato, il processo non lo tiene più
  forgetPendingToken(attempt.turn.id, attempt.turn.turnTokenHash);
  return toPackage(attempt.turn, attempt.turnToken);
}

/**
 * Presa di un turno: registra la presenza del nodo (`last_turn_poll_at`), prende il turno più vecchio di questo
 * processo; se non c'è attende fino a `waitMs` un avviso (turno accodato qui) e ritenta. Ogni FOREIGN_RECHECK_MS senza
 * avvisi guarda se il nodo ha turni in coda di un altro processo: se sì risponde null subito (204), così il nodo ripete
 * la presa e può arrivare al processo che li ha accodati. Null se non c'è nulla o se `signal` è annullato (client
 * disconnesso). Nodo non attivo → 403.
 */
export async function claimTurn(nodeId: number, waitMs: number = TURN_POLL_WAIT_MS, signal?: AbortSignal): Promise<TurnPackage | null> {
  const [node] = await db
    .update(nodesTable)
    .set({ lastTurnPollAt: new Date() })
    .where(and(eq(nodesTable.id, nodeId), eq(nodesTable.status, "active")))
    .returning({ id: nodesTable.id, version: nodesTable.version });
  if (!node) throw new NodeError(403, NODE_PROTOCOL_MESSAGES.disabled);
  if (signal?.aborted) return null;
  // Versione sotto la minima del protocollo: nessun turno (l'attesa resta, il nodo non ripete la richiesta in un ciclo stretto)
  const blocked = isBelowMinVersion(node.version, loadNodeManifest());
  // Iscrizione prima della ricerca: un turno accodato tra la ricerca e l'attesa sveglia subito la presa
  const subscription = subscribeNodeSignal(nodeId);
  const deadline = Date.now() + waitMs;
  const recheckMs = turnPollSettings.foreignRecheckMs ?? FOREIGN_RECHECK_MS;
  try {
    const first = blocked ? null : await claimOnce(nodeId);
    if (first || waitMs <= 0) return first;
    await turnPollSettings.afterFirstAttempt?.();
    for (;;) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      const woken = await subscription.wait(Math.min(remaining, recheckMs), signal);
      if (signal?.aborted) return null;
      if (blocked) continue;
      if (woken) {
        // Un turno accodato qui: si prende (se un'altra presa lo ha già preso, si torna ad attendere)
        const pkg = await claimOnce(nodeId);
        if (pkg) return pkg;
        continue;
      }
      if (await hasForeignQueuedTurn(nodeId)) return null;
    }
    // Ultimo tentativo alla scadenza: copre un avviso perso
    return blocked ? null : await claimOnce(nodeId);
  } finally {
    subscription.close();
  }
}

/**
 * Rinnova di TURN_LEASE_MS la lease del turno e registra la presenza del nodo (`last_turn_poll_at`, come la presa);
 * turno chiuso, annullato, lease diversa o scaduta → 409.
 */
export async function pingTurn(nodeId: number, turnId: number, leaseToken: string): Promise<{ leaseExpiresAt: Date }> {
  const now = new Date();
  const [row] = await db
    .update(nodeTurnsTable)
    .set({ leaseExpiresAt: new Date(now.getTime() + TURN_LEASE_MS) })
    .where(
      and(
        eq(nodeTurnsTable.id, turnId),
        eq(nodeTurnsTable.nodeId, nodeId),
        eq(nodeTurnsTable.status, "running"),
        eq(nodeTurnsTable.leaseToken, leaseToken),
        gt(nodeTurnsTable.leaseExpiresAt, now),
      ),
    )
    .returning({ leaseExpiresAt: nodeTurnsTable.leaseExpiresAt });
  if (!row?.leaseExpiresAt) throw new NodeError(409, NODE_PROTOCOL_MESSAGES.lease);
  // Un nodo occupato non fa la presa (tutti i posti pieni) ma rinnova la lease: è vivo e resta pronto per i turni
  await db.update(nodesTable).set({ lastTurnPollAt: now }).where(and(eq(nodesTable.id, nodeId), eq(nodesTable.status, "active")));
  return { leaseExpiresAt: row.leaseExpiresAt };
}

/**
 * Chiude il turno con l'esito del nodo, una volta sola (condizionato a `running`, al nodo e alla lease). Contenuto
 * troncato a MAX_TURN_CONTENT, codice d'errore fuori elenco → `claude_failed` (solo per `failed`), pacchetto svuotato.
 * Altrimenti 409 e nulla salvato.
 */
export async function reportTurn(nodeId: number, turnId: number, body: NodeTurnReport): Promise<void> {
  const [row] = await db
    .update(nodeTurnsTable)
    .set({
      status: body.status,
      content: body.content === undefined ? null : body.content.slice(0, MAX_TURN_CONTENT),
      errorCode: body.status === "failed" ? normalizeErrorCode(body.errorCode) : null,
      promptTokens: body.promptTokens ?? null,
      completionTokens: body.completionTokens ?? null,
      cachedTokens: body.cachedTokens ?? null,
      costUsd: body.costUsd === undefined ? null : body.costUsd.toFixed(6),
      sessionId: body.sessionId ?? null,
      package: null,
      finishedAt: new Date(),
    })
    .where(
      and(
        eq(nodeTurnsTable.id, turnId),
        eq(nodeTurnsTable.nodeId, nodeId),
        eq(nodeTurnsTable.status, "running"),
        eq(nodeTurnsTable.leaseToken, body.leaseToken),
      ),
    )
    .returning({ id: nodeTurnsTable.id });
  if (!row) throw new NodeError(409, NODE_PROTOCOL_MESSAGES.lease);
  notifyTurnsClosed([row.id]);
}
