import { Router, type IRouter } from "express";
import healthRouter from "./health";
import embedRouter, { embedStatusRouter } from "./embed";
import embedBugsRouter from "./embed-bugs";
import appsRouter from "./apps";
import appToolsRouter from "./app-tools";
import appArchitectureRouter from "./app-architecture";
import appEvolutionRouter from "./evolution";
import appBootstrapsRouter from "./app-bootstraps";
import appBugsRouter from "./app-bugs";
import agentsRouter from "./agents";
import runsRouter from "./runs";
import { createLiveRouter } from "./live";
import dashboardRouter from "./dashboard";
import budgetRouter from "./budget";
import skillsRouter from "./skills";
import teamTemplatesRouter from "./team-templates";
import teamInstancesRouter from "./team-instances";
import githubRouter from "./github";
import { createAnalysesRouter } from "./analyses";
import { createPlanChatRouter } from "./plan-chat";
import { createTeamChatRouter } from "./team-chat";
import { createCharactersRouter } from "./characters";
import { createCharacterInstructionsRouter } from "./character-instructions";
import { createChatAttachmentsRouter } from "./chat-attachments";
import { createMemoriesRouter } from "./memories";
import { createPlanIssuesRouter } from "./plan-issues";
import { createAiRouter } from "./ai";
import { createCatalogRouter } from "./catalog";
import { createPendingActionsRouter } from "./pending-actions";
import { createApiTokensRouter } from "./api-tokens";
import { createAccountModelRouter } from "./account-model";
import { createAccountCharactersRouter } from "./account-characters";
import { createNodesRouter } from "./nodes";
import { createNodeRouter } from "./node";
import { createCollaudoRunnerRouter } from "./collaudo-runner";
import { createCollaudoSetupRouter, createReleaseTestsRouter } from "./release-tests";
import { createNodePairingAccountRouter, createNodePairingPublicRouter } from "./node-pairing";
import { createOAuthGrantsRouter } from "./oauth-grants";
import { createAlfredRouter } from "./alfred";
import { createTriggersRouter } from "./triggers";
import { createFleetRouter } from "./fleet";
import { requireNodeToken } from "../lib/nodes/auth";
import { authRouter, requireAuth } from "../lib/auth";
import { auditRoutes } from "../lib/audit/record";
import { createAuditEventsRouter } from "./audit-events";
import { createOrganizationsRouter } from "./organizations";
import { createPlatformRouter } from "./platform";
import { createCatalogProposalsRouter } from "./catalog-proposals";

import { createLeadChatRouter } from "./lead-chat";

const router: IRouter = Router();

// Pubbliche: healthcheck e login (/auth/me ha il suo requireAuth). Tutto il resto richiede una
// sessione o un token personale con l'ambito giusto (requireAuth).
router.use(healthRouter);
router.use(embedRouter);
router.use(embedBugsRouter);
router.use(authRouter());
// Protocollo dei nodi: solo token d'ambito `node` (requireNodeToken), mai sessione né token personali;
// va prima di requireAuth, che a sua volta rifiuta i token `node` su tutto il resto di /api.
router.use("/node", requireNodeToken, createNodeRouter());
// Configurazione del collaudo (Account): con il login, prima del runner che altrimenti risponderebbe 401 a ogni percorso sotto /collaudo.
router.use("/collaudo/setup", requireAuth, createCollaudoSetupRouter());
// Runner di collaudo: `claim` pubblica (codice monouso), il resto con il token `ctk_…`; prima di requireAuth.
router.use("/collaudo", createCollaudoRunnerRouter());
// Abbinamento dei nodi: `start` e `poll` sono pubbliche (il nodo non ha ancora un token), con limiti propri.
router.use(createNodePairingPublicRouter());
router.use(requireAuth);
// Registro delle azioni: un evento per ogni risposta 2xx delle route sensibili (lib/audit/actions.ts)
router.use(auditRoutes());
router.use(embedStatusRouter);
router.use(appsRouter);
router.use(appToolsRouter);
router.use(appArchitectureRouter);
router.use(appEvolutionRouter);
router.use(appBootstrapsRouter);
router.use(appBugsRouter);
router.use(agentsRouter);
router.use(runsRouter);
router.use(createLiveRouter());
router.use(dashboardRouter);
router.use(budgetRouter);
router.use(skillsRouter);
router.use(teamTemplatesRouter);
router.use(teamInstancesRouter);
router.use(githubRouter);
router.use(createAnalysesRouter());
router.use(createPlanChatRouter());
router.use(createTeamChatRouter());
router.use(createCharactersRouter());
router.use(createCharacterInstructionsRouter());
router.use(createChatAttachmentsRouter());
router.use(createLeadChatRouter());
router.use(createMemoriesRouter());
router.use(createPlanIssuesRouter());
router.use(createAiRouter());
router.use(createCatalogRouter());
router.use(createPendingActionsRouter());
router.use(createApiTokensRouter());
router.use(createAuditEventsRouter());
router.use(createAccountModelRouter());
router.use(createAccountCharactersRouter());
router.use(createNodesRouter());
router.use(createNodePairingAccountRouter());
router.use(createOAuthGrantsRouter());
router.use(createAlfredRouter());
router.use(createTriggersRouter());
router.use(createFleetRouter());
router.use(createReleaseTestsRouter());
router.use(createOrganizationsRouter());
router.use(createPlatformRouter());
router.use(createCatalogProposalsRouter());

export default router;
