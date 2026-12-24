import { Router, type IRouter } from "express";
import { eq } from "drizzle-orm";
import { db, usersTable } from "@workspace/db";
import { GetBudgetResponse, UpdateBudgetBody, UpdateBudgetResponse } from "@workspace/api-zod";
import { currentUserId, orgActor, sessionOnly } from "../lib/auth";
import { budgetColumn, budgetSummary } from "../lib/budget";
import { parseRequest } from "../middlewares/error-handler";

const router: IRouter = Router();

// Riepilogo del mese per la console: avviso all'80% e finestra per annullare le run oltre il tetto
// Agenti e run dell'organizzazione della richiesta; la sessione della piattaforma (senza organizzazione) vede solo i tetti personali
const actorOf = (req: Parameters<typeof orgActor>[0]) => (req.auth?.kind === "platform" ? null : orgActor(req));

router.get("/budget", async (req, res) => {
  res.json(GetBudgetResponse.parse(await budgetSummary(currentUserId(req), new Date(), actorOf(req))));
});

// Tetto mensile dell'utente corrente (spesa sui propri account AI)
router.put("/budget", sessionOnly, async (req, res) => {
  const { monthlyBudgetUsd } = parseRequest(UpdateBudgetBody, req.body);
  const userId = currentUserId(req);
  await db.update(usersTable).set({ monthlyBudgetUsd: budgetColumn(monthlyBudgetUsd) }).where(eq(usersTable.id, userId));
  res.json(UpdateBudgetResponse.parse(await budgetSummary(userId, new Date(), actorOf(req))));
});

export default router;
