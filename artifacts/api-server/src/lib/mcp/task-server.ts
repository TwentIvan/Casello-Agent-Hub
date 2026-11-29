// Server MCP dei compiti sul Mac su /mcp/task: Claude Code, in un compito di un ruolo `node` con relazioni, lo usa per
// `consulta_ruolo` e `scrivi_a_ruolo` (spec relazioni tra i ruoli). Streamable HTTP stateless come /mcp/turn, autenticato
// solo con il token `ctt_…` del compito (vedi `lib/teams/node-task-tools.ts`); gli strumenti si calcolano a ogni richiesta
// dalle relazioni della squadra, quindi niente registro in memoria e niente perdita al riavvio. Log: id del compito,
// strumento ed esito; mai argomenti né token.

import type { IncomingMessage } from "node:http";
import express, { type ErrorRequestHandler, type RequestHandler, type Router } from "express";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { bearerToken } from "../api-tokens";
import { logger } from "../logger";
import { rateLimit } from "../../middlewares/rate-limit";
import { runSessionTool, sessionTools, taskByToolsToken, TASK_TOKEN_PREFIX, type TaskToolsSession } from "../teams/node-task-tools";
import { MCP_UNAUTHORIZED } from "./auth";

/** Chiamate al minuto per compito. */
export const TASK_MCP_RATE_LIMIT = { limit: 30, windowMs: 60_000 } as const;
const SERVER_INFO = { name: "botcave-compito", version: "1.0.0" } as const;

function textResult(text: string, isError = false): CallToolResult {
  return { content: [{ type: "text", text }], ...(isError ? { isError: true } : {}) };
}

function createTaskServer(session: TaskToolsSession): Server {
  const server = new Server(SERVER_INFO, { capabilities: { tools: {} } });
  const tools = sessionTools(session);

  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: tools.map((t) => ({
      name: t.name,
      description: t.description ?? "",
      inputSchema: { type: "object" as const, ...((t.paramsSchema ?? {}) as Record<string, unknown>) },
    })),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (req): Promise<CallToolResult> => {
    const name = req.params.name;
    if (!tools.some((t) => t.name === name)) return textResult(`strumento sconosciuto: ${name}`, true);
    const args = (req.params.arguments ?? {}) as Record<string, unknown>;
    const result = await runSessionTool(session, name, args);
    logger.info({ teamTaskId: session.task.id, tool: name, ok: result.ok }, "Strumento del compito sul nodo chiamato");
    return textResult(result.content, !result.ok);
  });

  return server;
}

const bodyErrorHandler: ErrorRequestHandler = (err: { status?: number }, _req, res, _next) => {
  const status = err.status === 413 ? 413 : 400;
  res.status(status).json({
    jsonrpc: "2.0",
    error: { code: -32700, message: status === 413 ? "richiesta troppo grande" : "JSON non valido" },
    id: null,
  });
};

export function mcpTaskRouter(opts: { rateLimit?: { limit: number; windowMs: number } } = {}): Router {
  const router = express.Router();
  const limiter = rateLimit({ ...(opts.rateLimit ?? TASK_MCP_RATE_LIMIT), key: (req) => `node-task:${String(req.res?.locals["teamTaskId"])}` });

  const auth: RequestHandler = (req, res, next) => {
    const token = bearerToken(req);
    if (!token || !token.startsWith(TASK_TOKEN_PREFIX)) {
      res.status(401).json({ error: MCP_UNAUTHORIZED });
      return;
    }
    taskByToolsToken(token)
      .then((session) => {
        if (!session) {
          res.status(401).json({ error: MCP_UNAUTHORIZED });
          return;
        }
        res.locals["teamTaskId"] = session.task.id;
        res.locals["taskSession"] = session;
        next();
      })
      .catch((err: unknown) => {
        logger.error({ errName: err instanceof Error ? err.name : "unknown" }, "Verifica del token del compito non riuscita");
        res.status(500).json({ error: "errore interno" });
      });
  };

  const handle: RequestHandler = async (req, res) => {
    const server = createTaskServer(res.locals["taskSession"] as TaskToolsSession);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req as IncomingMessage, res, req.body);
    } catch (err) {
      logger.error({ errName: err instanceof Error ? err.name : "unknown" }, "Richiesta MCP del compito non riuscita");
      if (!res.headersSent) res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "errore interno" }, id: null });
    }
  };

  router.post("/", auth, limiter, express.json({ limit: "256kb" }), handle, bodyErrorHandler);
  router.all("/", (_req, res) => {
    res.setHeader("Allow", "POST");
    res.status(405).json({ jsonrpc: "2.0", error: { code: -32000, message: "metodo non ammesso: usa POST" }, id: null });
  });
  return router;
}
