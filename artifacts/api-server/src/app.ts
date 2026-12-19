import express, { type Express } from "express";
import cors, { type CorsOptions } from "cors";
import pinoHttp from "pino-http";
import router from "./routes";
import "./lib/characters/subjects";
import { ATTACHMENT_UPLOAD_PATH } from "./lib/teams/attachments";
import { logger } from "./lib/logger";
import { sessionMiddleware } from "./lib/auth";
import { oauthErrorHandler, oauthRouter } from "./routes/oauth";
import { mcpRouter } from "./lib/mcp/server";
import { mcpTurnRouter } from "./lib/mcp/turn-server";
import { mcpTaskRouter } from "./lib/mcp/task-server";
import { hooksRouter } from "./routes/hooks";
import { redactHookPath } from "./lib/triggers/secrets";
import { redactPairingPath } from "./lib/nodes/pairing";
import { errorHandler } from "./middlewares/error-handler";
import { isAllowedOrigin, publicAppOrigin } from "./lib/request-origin";

const app: Express = express();

const isProduction = process.env.NODE_ENV === "production";

// In produzione davanti all'API ci sono due proxy (Traefik di Coolify, poi nginx di casello-web):
// req.ip deve essere il client reale, non nginx, per il rate limit delle run, e X-Forwarded-Proto
// dice se la richiesta originale era HTTPS, necessario per il cookie di sessione "secure".
// Un numero di hop e non `true`: con `true` l'IP arriverebbe da X-Forwarded-For, falsificabile.
if (isProduction) app.set("trust proxy", 2);

// CORS: in produzione solo l'origine pubblica della UI (PUBLIC_APP_URL), in dev qualsiasi localhost (`isAllowedOrigin`).
// La UI chiama /api sullo stesso dominio, quindi CORS serve solo a non far leggere le risposte ad altri siti: non ferma
// le richieste senza preflight, che per le scritture con il cookie rifiuta `requireAuth` (`isForeignWrite`).
if (isProduction && !publicAppOrigin()) {
  logger.warn("PUBLIC_APP_URL non impostata: CORS rifiuta ogni origine esterna");
}

const corsOptions: CorsOptions = {
  origin: (origin, callback) => {
    callback(null, !origin || isAllowedOrigin(origin));
  },
};

app.use(
  pinoHttp({
    logger,
    serializers: {
      req(req) {
        return {
          id: req.id,
          method: req.method,
          // Il percorso di un webhook contiene il segreto (`/api/hooks/<id>/***`), quello dell'abbinamento il codice (`…/node-pairings/***`).
          url: req.url === undefined ? undefined : redactPairingPath(redactHookPath(req.url.split("?")[0]!)),
        };
      },
      res(res) {
        return {
          statusCode: res.statusCode,
        };
      },
    },
  }),
);
// Server MCP per gli agenti locali: fuori da /api, prima di CORS, del parser JSON globale (ha il
// suo, fino a 2 MB per gli esiti di fase) e della sessione. Autenticazione solo con il token
// personale (Bearer), niente cookie; nessuna origine CORS ammessa: non è chiamato dai browser.
// /mcp/turn (token del turno `cat_…`) va prima di /mcp, che altrimenti lo catturerebbe
app.use("/mcp/turn", mcpTurnRouter());
// /mcp/task (token del compito sul nodo `ctt_…`): strumenti delle relazioni tra i ruoli per Claude Code sul Mac
app.use("/mcp/task", mcpTaskRouter());
app.use("/mcp", mcpRouter());
// Webhook in entrata degli inneschi: pubblici (il segreto è nel percorso), prima di CORS, dei parser globali e
// della sessione; parser grezzo proprio da 256 KB. Non sono chiamati dai browser.
app.use("/api/hooks", hooksRouter());
app.use(cors(corsOptions));
// Il caricamento di un allegato ha il suo parser grezzo (10 MB) sulla route: i parser globali lo saltano.
// Il protocollo dei nodi ha un parser JSON da 256 KB al posto di quello globale (100 KB): un report con `detail` di
// 20 000 caratteri tutti da escapare supera i 100 KB e verrebbe perso.
const jsonParser = express.json();
const nodeJsonParser = express.json({ limit: "256kb" });
// Segnalazioni dei bug dal plugin (pubbliche): corpo al più 32 KB, oltre 413.
const bugJsonParser = express.json({ limit: "32kb" });
const EMBED_BUGS_PATH = /^\/api\/embed\/bugs(?:\/|$)/i;
const NODE_PROTOCOL_PATH = /^\/api\/(?:node|collaudo)(?:\/|$)/i;
const formParser = express.urlencoded({ extended: true });
const isAttachmentUpload = (req: express.Request): boolean => req.method === "POST" && ATTACHMENT_UPLOAD_PATH.test(req.originalUrl.split("?")[0]!);
// I webhook hanno il loro parser: il corpo non passa mai dai parser globali, nemmeno su un percorso non gestito.
const HOOKS_PATH = /^\/api\/hooks(?:\/|$)/i;
const skipGlobalParsers = (req: express.Request): boolean => isAttachmentUpload(req) || HOOKS_PATH.test(req.originalUrl.split("?")[0]!);
app.use((req, res, next) => {
  if (skipGlobalParsers(req)) return next();
  const path = req.originalUrl.split("?")[0]!;
  const parser = NODE_PROTOCOL_PATH.test(path) ? nodeJsonParser : EMBED_BUGS_PATH.test(path) ? bugJsonParser : jsonParser;
  return parser(req, res, next);
});
// I corpi form servono solo al connettore OAuth (consenso e token endpoint). Su /api non si leggono: un form è una
// richiesta senza preflight che un'altra pagina può far partire dal browser dell'utente.
const OAUTH_PATH = /^\/oauth(?:\/|$)/i;
app.use((req, res, next) => (OAUTH_PATH.test(req.originalUrl.split("?")[0]!) ? formParser(req, res, next) : next()));
app.use(sessionMiddleware());
// Connettore OAuth (well-known e /oauth/*), alla radice: fuori da /api.
app.use(oauthRouter());
app.use("/oauth", oauthErrorHandler);

app.use("/api", router);
// Dopo il router: errori di validazione → 400, il resto → 500, sempre in JSON
app.use("/api", errorHandler);

export default app;
