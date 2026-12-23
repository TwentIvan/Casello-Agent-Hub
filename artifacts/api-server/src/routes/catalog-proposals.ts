import { Router, type IRouter } from "express";
import { ProposeCatalogChangeBody, ProposeCatalogChangeResponse } from "@workspace/api-zod";
import { proposeCatalogChange } from "../lib/org/catalog-proposals";
import { actorFor } from "../lib/org/scope";
import { parseRequest } from "../middlewares/error-handler";
import { catalogProposalRateLimit } from "../middlewares/rate-limit";

// «Proponi una modifica» (spec organizzazioni §6.2 e §6.5): un membro, o il token `agent` di Barbara, propone agli admin
// una scrittura su un catalogo. Nessun oggetto nel percorso: l'oggetto della proposta (nel percorso proposto) lo
// controlla `proposeCatalogChange` come farebbe la route.

export function createCatalogProposalsRouter(): IRouter {
  const router: IRouter = Router();

  // 10 proposte al minuto per utente: ognuna accoda una voce a ogni admin
  router.post("/catalog-proposals", catalogProposalRateLimit, async (req, res) => {
    const body = parseRequest(ProposeCatalogChangeBody, req.body);
    // Il token `agent` vale come un membro sui cataloghi, anche se l'utente è admin
    const actor = actorFor(req, "app", "edit");
    const agentToken = req.auth?.kind === "token" && req.auth.scopes.includes("agent");
    const out = await proposeCatalogChange(actor, { method: body.method, path: body.path, body: body.body, summary: body.summary }, { agentToken });
    if (!out.ok) {
      res.status(out.status).json({ error: out.message });
      return;
    }
    res.status(201).json(ProposeCatalogChangeResponse.parse({ proposalGroup: out.proposalGroup, numbers: out.numbers }));
  });

  return router;
}
