import { and, asc, eq, gte, inArray, isNotNull, isNull, or, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import {
  db,
  agentsTable,
  aiAccountsTable,
  aiModelsTable,
  alfredSessionsTable,
  appArchitectureRunsTable,
  analysesTable,
  bestPracticeSearchesTable,
  characterConversationsTable,
  characterHistoryTable,
  planConversationsTable,
  teamChatConversationsTable,
  releaseTestsTable,
  runsTable,
  teamTasksTable,
  teamTurnsTable,
  teamRoleMessagesTable,
  usersTable,
} from "@workspace/db";
import type { Character } from "./memory/types";
import { scopeFor } from "./org/scope-for";
import type { OrgActor } from "./org/types";

// Tetti di spesa mensili (USD). Chi configura paga: la spesa di un utente è quella fatta sui suoi account AI
// (run, analisi cloud, chat del piano, sessioni di Alfred, chat di squadra di Lucius, riassunti delle memorie, compiti, turni e collaudi delle squadre con un suo modello); quella di un agente è la somma delle sue run, con
// qualsiasi modello; quella di un modello o di un account AI è la stessa somma ristretta a quel modello o ai
// modelli dell'account (il credito si carica per chiave). Il mese è quello di calendario, ora italiana. Un costo null (prezzo mancante) non si
// può sommare: si conta a parte tra le esecuzioni senza prezzo, e la spesa reale è più alta di quella mostrata.

const TIME_ZONE = "Europe/Rome";

const ACTIVE_RUN_STATUSES = ["pending", "running", "awaiting_client"] as const;

export interface Spend {
  spentUsd: number;
  /** Esecuzioni con token consumati ma costo null (prezzo del modello mancante). */
  unpricedCount: number;
}

/** Anno e mese (1-12) di un istante nel fuso di Roma. */
function romeYearMonth(at: Date): { year: number; month: number } {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: TIME_ZONE, year: "numeric", month: "numeric" }).formatToParts(at);
  const get = (type: string) => Number(parts.find((p) => p.type === type)!.value);
  return { year: get("year"), month: get("month") };
}

/**
 * Inizio del mese corrente a Roma, come istante. La mezzanotte del primo del mese non cade mai in un cambio
 * d'ora (che avviene l'ultima domenica di marzo e di ottobre alle 2-3), quindi basta provare +1 e +2.
 */
export function monthStart(now: Date = new Date()): Date {
  const { year, month } = romeYearMonth(now);
  for (const offsetHours of [1, 2]) {
    const candidate = new Date(Date.UTC(year, month - 1, 1, -offsetHours));
    const hour = new Intl.DateTimeFormat("en-US", { timeZone: TIME_ZONE, hour: "numeric", hourCycle: "h23" }).format(candidate);
    if (Number(hour) === 0) return candidate;
  }
  throw new Error("Inizio del mese non calcolabile");
}

/**
 * Mezzanotte di Roma del giorno di `now`, come istante. Un giorno italiano dura 23, 24 o 25 ore: si prova
 * +0, +1 e +2 ore di scarto dalla mezzanotte UTC (a Roma è UTC+1 o UTC+2) finché l'ora locale è 0.
 */
export function dayStart(now: Date = new Date()): Date {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: TIME_ZONE, year: "numeric", month: "numeric", day: "numeric" }).formatToParts(now);
  const get = (type: string) => Number(parts.find((p) => p.type === type)!.value);
  for (const offsetHours of [1, 2]) {
    const candidate = new Date(Date.UTC(get("year"), get("month") - 1, get("day"), -offsetHours));
    const hour = new Intl.DateTimeFormat("en-US", { timeZone: TIME_ZONE, hour: "numeric", hourCycle: "h23" }).format(candidate);
    if (Number(hour) === 0) return candidate;
  }
  throw new Error("Inizio del giorno non calcolabile");
}

/** Mese corrente come "AAAA-MM" (ora italiana). */
export function monthLabel(now: Date = new Date()): string {
  const { year, month } = romeYearMonth(now);
  return `${year}-${String(month).padStart(2, "0")}`;
}

function sumOf(cost: SQLWrapper) {
  return sql<string>`coalesce(sum(${cost}), 0)`;
}

function toSpend(rows: { spent: string; unpriced: number }[]): Spend {
  return rows.reduce<Spend>(
    (acc, r) => ({ spentUsd: acc.spentUsd + Number(r.spent), unpricedCount: acc.unpricedCount + r.unpriced }),
    { spentUsd: 0, unpricedCount: 0 },
  );
}

const unpricedArch = sql<number>`(count(*) filter (where ${appArchitectureRunsTable.costUsd} is null and coalesce(${appArchitectureRunsTable.promptTokens}, 0) + coalesce(${appArchitectureRunsTable.completionTokens}, 0) > 0))::int`;
const unpricedBp = sql<number>`(count(*) filter (where ${bestPracticeSearchesTable.costUsd} is null and coalesce(${bestPracticeSearchesTable.promptTokens}, 0) + coalesce(${bestPracticeSearchesTable.completionTokens}, 0) > 0))::int`;
const runUnpriced = sql<number>`(count(*) filter (where ${runsTable.costUsd} is null and coalesce(${runsTable.promptTokens}, 0) + coalesce(${runsTable.completionTokens}, 0) > 0))::int`;

/** Esecuzioni con token consumati ma costo null (stessa regola delle run), per compiti, turni delle squadre e sessioni di Alfred. */
export function unpricedOf(
  table: typeof teamTasksTable | typeof teamTurnsTable | typeof alfredSessionsTable | typeof releaseTestsTable | typeof teamRoleMessagesTable,
) {
  return sql<number>`(count(*) filter (where ${table.costUsd} is null and coalesce(${table.promptTokens}, 0) + coalesce(${table.completionTokens}, 0) > 0))::int`;
}

/** Chiave per cui raggruppare la spesa sui modelli degli account: utente proprietario, account o modello. */
type SpendKey = typeof aiAccountsTable.userId | typeof aiModelsTable.accountId | typeof aiModelsTable.id;

/**
 * Spesa del mese sui modelli degli account AI, raggruppata per `key` e limitata a `ids`: run, analisi cloud,
 * conversazioni del piano, sessioni di Alfred, compiti e turni delle squadre fatti con quei modelli. Ogni id richiesto compare nel risultato (spesa 0 se non ce n'è).
 */
async function spendsBy(key: SpendKey, ids: number[], since: Date): Promise<Map<number, Spend>> {
  const result = new Map<number, Spend>(ids.map((id) => [id, { spentUsd: 0, unpricedCount: 0 }]));
  if (ids.length === 0) return result;
  const scope = inArray(key, ids);
  const [runs, analyses, chats, tasks, turns, consults, alfred, teamChats, summaries, characterChats, architecture, bestPractice, releaseTests] = await Promise.all([
    db
      .select({ key, spent: sumOf(runsTable.costUsd), unpriced: runUnpriced })
      .from(runsTable)
      .innerJoin(aiModelsTable, eq(runsTable.aiModelId, aiModelsTable.id))
      .innerJoin(aiAccountsTable, eq(aiModelsTable.accountId, aiAccountsTable.id))
      .where(and(scope, gte(runsTable.createdAt, since)))
      .groupBy(key),
    db
      .select({
        key,
        spent: sumOf(analysesTable.costUsd),
        unpriced: sql<number>`(count(*) filter (where ${analysesTable.costUsd} is null and ${analysesTable.tokensUsed} > 0))::int`,
      })
      .from(analysesTable)
      .innerJoin(aiModelsTable, eq(analysesTable.aiModelId, aiModelsTable.id))
      .innerJoin(aiAccountsTable, eq(aiModelsTable.accountId, aiAccountsTable.id))
      .where(and(scope, gte(analysesTable.createdAt, since)))
      .groupBy(key),
    // Il costo di una conversazione è cumulativo: conta nel mese dell'ultimo turno (per eccesso, così riprendere
    // una conversazione vecchia non aggira il tetto)
    db
      .select({
        key,
        spent: sumOf(planConversationsTable.costUsd),
        unpriced: sql<number>`(count(*) filter (where ${planConversationsTable.costUsd} is null and ${planConversationsTable.tokensUsed} > 0))::int`,
      })
      .from(planConversationsTable)
      .innerJoin(aiModelsTable, eq(planConversationsTable.aiModelId, aiModelsTable.id))
      .innerJoin(aiAccountsTable, eq(aiModelsTable.accountId, aiAccountsTable.id))
      .where(and(scope, gte(planConversationsTable.updatedAt, since)))
      .groupBy(key),
    // Compiti e turni delle squadre: chi configura il modello del ruolo paga
    db
      .select({ key, spent: sumOf(teamTasksTable.costUsd), unpriced: unpricedOf(teamTasksTable) })
      .from(teamTasksTable)
      .innerJoin(aiModelsTable, eq(teamTasksTable.aiModelId, aiModelsTable.id))
      .innerJoin(aiAccountsTable, eq(aiModelsTable.accountId, aiAccountsTable.id))
      .where(and(scope, gte(teamTasksTable.createdAt, since)))
      .groupBy(key),
    db
      .select({ key, spent: sumOf(teamTurnsTable.costUsd), unpriced: unpricedOf(teamTurnsTable) })
      .from(teamTurnsTable)
      .innerJoin(aiModelsTable, eq(teamTurnsTable.aiModelId, aiModelsTable.id))
      .innerJoin(aiAccountsTable, eq(aiModelsTable.accountId, aiAccountsTable.id))
      .where(and(scope, gte(teamTurnsTable.createdAt, since)))
      .groupBy(key),
    // Consultazioni tra ruoli delle squadre: il modello del ruolo consultato
    db
      .select({ key, spent: sumOf(teamRoleMessagesTable.costUsd), unpriced: unpricedOf(teamRoleMessagesTable) })
      .from(teamRoleMessagesTable)
      .innerJoin(aiModelsTable, eq(teamRoleMessagesTable.aiModelId, aiModelsTable.id))
      .innerJoin(aiAccountsTable, eq(aiModelsTable.accountId, aiAccountsTable.id))
      .where(and(scope, gte(teamRoleMessagesTable.createdAt, since)))
      .groupBy(key),
    // Sessioni di Alfred: costo cumulativo come le conversazioni del piano, contano nel mese dell'ultima attività
    db
      .select({ key, spent: sumOf(alfredSessionsTable.costUsd), unpriced: unpricedOf(alfredSessionsTable) })
      .from(alfredSessionsTable)
      .innerJoin(aiModelsTable, eq(alfredSessionsTable.aiModelId, aiModelsTable.id))
      .innerJoin(aiAccountsTable, eq(aiModelsTable.accountId, aiAccountsTable.id))
      .where(and(scope, gte(alfredSessionsTable.lastActivityAt, since)))
      .groupBy(key),
    // Chat di Lucius sulla squadra: come le conversazioni del piano (costo cumulativo, mese dell'ultimo turno)
    db
      .select({
        key,
        spent: sumOf(teamChatConversationsTable.costUsd),
        unpriced: sql<number>`(count(*) filter (where ${teamChatConversationsTable.costUsd} is null and ${teamChatConversationsTable.tokensUsed} > 0))::int`,
      })
      .from(teamChatConversationsTable)
      .innerJoin(aiModelsTable, eq(teamChatConversationsTable.aiModelId, aiModelsTable.id))
      .innerJoin(aiAccountsTable, eq(aiModelsTable.accountId, aiAccountsTable.id))
      .where(and(scope, gte(teamChatConversationsTable.updatedAt, since)))
      .groupBy(key),
    // Riassunti delle memorie di Alfred e Lucius: contano nel mese della creazione
    db
      .select({
        key,
        spent: sumOf(characterHistoryTable.costUsd),
        unpriced: sql<number>`(count(*) filter (where ${characterHistoryTable.costUsd} is null and ${characterHistoryTable.tokensUsed} > 0))::int`,
      })
      .from(characterHistoryTable)
      .innerJoin(aiModelsTable, eq(characterHistoryTable.aiModelId, aiModelsTable.id))
      .innerJoin(aiAccountsTable, eq(aiModelsTable.accountId, aiAccountsTable.id))
      .where(and(scope, gte(characterHistoryTable.createdAt, since)))
      .groupBy(key),
    // Conversazioni di Alfred e Lucius nelle aree: costo cumulativo, mese dell'ultimo aggiornamento
    db
      .select({
        key,
        spent: sumOf(characterConversationsTable.costUsd),
        unpriced: sql<number>`(count(*) filter (where ${characterConversationsTable.costUsd} is null and ${characterConversationsTable.tokensUsed} > 0))::int`,
      })
      .from(characterConversationsTable)
      .innerJoin(aiModelsTable, eq(characterConversationsTable.aiModelId, aiModelsTable.id))
      .innerJoin(aiAccountsTable, eq(aiModelsTable.accountId, aiAccountsTable.id))
      .where(and(scope, gte(characterConversationsTable.updatedAt, since)))
      .groupBy(key),
    // Generazioni della sintesi dell'architettura delle App
    db
      .select({ key, spent: sumOf(appArchitectureRunsTable.costUsd), unpriced: unpricedArch })
      .from(appArchitectureRunsTable)
      .innerJoin(aiModelsTable, eq(appArchitectureRunsTable.aiModelId, aiModelsTable.id))
      .innerJoin(aiAccountsTable, eq(aiModelsTable.accountId, aiAccountsTable.id))
      .where(and(scope, gte(appArchitectureRunsTable.createdAt, since)))
      .groupBy(key),
    // Ricerche di best practice di Lucius (quelle dell'analisi contano tramite l'analisi)
    db
      .select({ key, spent: sumOf(bestPracticeSearchesTable.costUsd), unpriced: unpricedBp })
      .from(bestPracticeSearchesTable)
      .innerJoin(aiModelsTable, eq(bestPracticeSearchesTable.aiModelId, aiModelsTable.id))
      .innerJoin(aiAccountsTable, eq(aiModelsTable.accountId, aiAccountsTable.id))
      .where(and(scope, isNull(bestPracticeSearchesTable.analysisId), gte(bestPracticeSearchesTable.createdAt, since)))
      .groupBy(key),
    // Collaudi dei lavori: il modello del capo (o il suo ripiego cloud) paga
    db
      .select({ key, spent: sumOf(releaseTestsTable.costUsd), unpriced: unpricedOf(releaseTestsTable) })
      .from(releaseTestsTable)
      .innerJoin(aiModelsTable, eq(releaseTestsTable.aiModelId, aiModelsTable.id))
      .innerJoin(aiAccountsTable, eq(aiModelsTable.accountId, aiAccountsTable.id))
      .where(and(scope, gte(releaseTestsTable.createdAt, since)))
      .groupBy(key),
  ]);
  for (const r of [...runs, ...analyses, ...chats, ...tasks, ...turns, ...consults, ...alfred, ...teamChats, ...summaries, ...characterChats, ...architecture, ...bestPractice, ...releaseTests]) {
    if (r.key === null) continue;
    const acc = result.get(r.key)!;
    result.set(r.key, { spentUsd: acc.spentUsd + Number(r.spent), unpricedCount: acc.unpricedCount + r.unpriced });
  }
  return result;
}

const noSpend = (): Spend => ({ spentUsd: 0, unpricedCount: 0 });

/**
 * Spesa del mese di un personaggio, per utente (non per proprietario del modello). Alfred: sessioni vocali,
 * conversazioni e riassunti. Lucius: chat del piano e di squadra, conversazioni, riassunti e ricerche di best practice. Le analisi non contano.
 */
export async function characterSpend(userId: number, character: Character, since: Date = monthStart()): Promise<Spend> {
  const conv = characterConversationsTable;
  const hist = characterHistoryTable;
  const rowsOf = (table: typeof conv | typeof hist | typeof planConversationsTable | typeof teamChatConversationsTable, when: SQLWrapper, who: SQLWrapper, extra?: SQL) =>
    db
      .select({
        spent: sumOf(table.costUsd),
        unpriced: sql<number>`(count(*) filter (where ${table.costUsd} is null and ${table.tokensUsed} > 0))::int`,
      })
      .from(table)
      .where(and(who, gte(when as never, since), extra));
  const queries = [
    rowsOf(conv, conv.updatedAt, eq(conv.userId, userId), eq(conv.character, character)),
    rowsOf(hist, hist.createdAt, eq(hist.userId, userId), eq(hist.character, character)),
  ];
  const parts: Spend[] = [];
  for (const rows of await Promise.all(queries)) parts.push(toSpend(rows));
  if (character === "alfred") {
    const rows = await db
      .select({ spent: sumOf(alfredSessionsTable.costUsd), unpriced: unpricedOf(alfredSessionsTable) })
      .from(alfredSessionsTable)
      .where(and(eq(alfredSessionsTable.userId, userId), gte(alfredSessionsTable.lastActivityAt, since)));
    parts.push(toSpend(rows));
  } else {
    parts.push(
      toSpend(await rowsOf(planConversationsTable, planConversationsTable.updatedAt, eq(planConversationsTable.userId, userId))),
      toSpend(await rowsOf(teamChatConversationsTable, teamChatConversationsTable.updatedAt, eq(teamChatConversationsTable.userId, userId))),
      toSpend(
        await db
          .select({ spent: sumOf(bestPracticeSearchesTable.costUsd), unpriced: unpricedBp })
          .from(bestPracticeSearchesTable)
          .where(
            and(
              eq(bestPracticeSearchesTable.userId, userId),
              isNull(bestPracticeSearchesTable.analysisId),
              gte(bestPracticeSearchesTable.createdAt, since),
            ),
          ),
      ),
    );
  }
  return parts.reduce((a, b) => ({ spentUsd: a.spentUsd + b.spentUsd, unpricedCount: a.unpricedCount + b.unpricedCount }), noSpend());
}

/** Spesa del mese sugli account AI dell'utente: run, analisi, conversazioni del piano, sessioni di Alfred e squadre con un suo modello. */
export async function userSpend(userId: number, since: Date = monthStart()): Promise<Spend> {
  return (await spendsBy(aiAccountsTable.userId, [userId], since)).get(userId)!;
}

/**
 * Esecuzioni del mese con costo parziale (`cost_partial`: l'importo salvato è un minimo, una chiamata senza prezzo o
 * interrotta in volo) sugli account AI dell'utente: run, compiti e turni del capo delle squadre. La spesa reale è più alta.
 */
export async function userPartialCount(userId: number, since: Date = monthStart()): Promise<number> {
  const count = sql<number>`count(*)::int`;
  const [runs, tasks, turns] = await Promise.all([
    db
      .select({ n: count })
      .from(runsTable)
      .innerJoin(aiModelsTable, eq(runsTable.aiModelId, aiModelsTable.id))
      .innerJoin(aiAccountsTable, eq(aiModelsTable.accountId, aiAccountsTable.id))
      .where(and(eq(aiAccountsTable.userId, userId), eq(runsTable.costPartial, true), gte(runsTable.createdAt, since))),
    db
      .select({ n: count })
      .from(teamTasksTable)
      .innerJoin(aiModelsTable, eq(teamTasksTable.aiModelId, aiModelsTable.id))
      .innerJoin(aiAccountsTable, eq(aiModelsTable.accountId, aiAccountsTable.id))
      .where(and(eq(aiAccountsTable.userId, userId), eq(teamTasksTable.costPartial, true), gte(teamTasksTable.createdAt, since))),
    db
      .select({ n: count })
      .from(teamTurnsTable)
      .innerJoin(aiModelsTable, eq(teamTurnsTable.aiModelId, aiModelsTable.id))
      .innerJoin(aiAccountsTable, eq(aiModelsTable.accountId, aiAccountsTable.id))
      .where(and(eq(aiAccountsTable.userId, userId), eq(teamTurnsTable.costPartial, true), gte(teamTurnsTable.createdAt, since))),
  ]);
  return (runs[0]?.n ?? 0) + (tasks[0]?.n ?? 0) + (turns[0]?.n ?? 0);
}

/** Spesa del mese su ciascun account AI (tutti i suoi modelli). */
export function accountSpends(accountIds: number[], since: Date = monthStart()): Promise<Map<number, Spend>> {
  return spendsBy(aiModelsTable.accountId, accountIds, since);
}

/** Spesa del mese su ciascun modello AI. */
export function modelSpends(aiModelIds: number[], since: Date = monthStart()): Promise<Map<number, Spend>> {
  return spendsBy(aiModelsTable.id, aiModelIds, since);
}

/** Spesa del mese delle run di ciascun agente (tutti i modelli). */
export async function agentSpends(agentIds: number[], since: Date = monthStart()): Promise<Map<number, Spend>> {
  const result = new Map<number, Spend>(agentIds.map((id) => [id, { spentUsd: 0, unpricedCount: 0 }]));
  if (agentIds.length === 0) return result;
  const rows = await db
    .select({ agentId: runsTable.agentId, spent: sumOf(runsTable.costUsd), unpriced: runUnpriced })
    .from(runsTable)
    .where(and(inArray(runsTable.agentId, agentIds), gte(runsTable.createdAt, since)))
    .groupBy(runsTable.agentId);
  for (const r of rows) result.set(r.agentId, toSpend([r]));
  const gens = await db
    .select({ agentId: appArchitectureRunsTable.agentId, spent: sumOf(appArchitectureRunsTable.costUsd), unpriced: unpricedArch })
    .from(appArchitectureRunsTable)
    .where(and(inArray(appArchitectureRunsTable.agentId, agentIds), gte(appArchitectureRunsTable.createdAt, since)))
    .groupBy(appArchitectureRunsTable.agentId);
  for (const g of gens) {
    if (g.agentId === null) continue;
    const acc = result.get(g.agentId)!;
    result.set(g.agentId, { spentUsd: acc.spentUsd + Number(g.spent), unpricedCount: acc.unpricedCount + g.unpriced });
  }
  return result;
}

/** Modello con il suo account e i rispettivi tetti; undefined se il modello non esiste. */
async function modelWithAccount(aiModelId: number) {
  const [row] = await db
    .select({
      modelName: aiModelsTable.displayName,
      modelCap: aiModelsTable.monthlyBudgetUsd,
      accountId: aiAccountsTable.id,
      accountName: aiAccountsTable.name,
      accountCap: aiAccountsTable.monthlyBudgetUsd,
      userId: aiAccountsTable.userId,
      provider: aiAccountsTable.provider,
      priceInput: aiModelsTable.priceInputPerMtok,
      priceOutput: aiModelsTable.priceOutputPerMtok,
    })
    .from(aiModelsTable)
    .innerJoin(aiAccountsTable, eq(aiModelsTable.accountId, aiAccountsTable.id))
    .where(eq(aiModelsTable.id, aiModelId))
    .limit(1);
  return row;
}

async function userCap(userId: number): Promise<number | null> {
  const [row] = await db
    .select({ cap: usersTable.monthlyBudgetUsd })
    .from(usersTable)
    .where(eq(usersTable.id, userId))
    .limit(1);
  return row?.cap == null ? null : Number(row.cap);
}

/** Tetto in USD → colonna numeric, arrotondato al centesimo; null = nessun limite. */
export function budgetColumn(value: number | null): string | null {
  return value === null ? null : value.toFixed(2);
}

// Importi nei messaggi: due decimali con la virgola (5,20)
const usd = (n: number) => n.toFixed(2).replace(".", ",");

/** Il tetto è raggiunto quando la spesa nota lo eguaglia o lo supera (un tetto 0 blocca tutto). */
export function isExhausted(spentUsd: number, capUsd: number | null): boolean {
  return capUsd !== null && spentUsd >= capUsd;
}

const RAISE_IN_ACCOUNT = "Alzalo nella pagina Account o attendi il mese prossimo.";

/**
 * Provider che riferiscono il costo di ogni chiamata (OpenRouter in `usage.cost`, Claude Code sul nodo nel report del
 * turno): i loro modelli si contano nei tetti anche senza un prezzo nel catalogo.
 */
const COST_REPORTING_PROVIDERS: ReadonlySet<string> = new Set(["openrouter", "claude_code_node"]);

/** Messaggio fisso del blocco di un modello senza prezzo quando c'è un tetto attivo. */
export function unpricedModelMessage(modelName: string): string {
  return `Il modello "${modelName}" non ha un prezzo e c'è un tetto di spesa attivo: la sua spesa non si potrebbe contare. Inserisci il prezzo in Account → Modelli o scegli un altro modello.`;
}

/**
 * Motivo del blocco di un nuovo avvio che spende sul modello indicato, o null se si può partire. Controlla, in
 * ordine, il tetto del modello, quello del suo account AI e quello dell'utente che possiede l'account (chi paga).
 * Un account senza proprietario (il vecchio account del gateway, non più utilizzabile) non ha tetti.
 *
 * Poi il prezzo: con un tetto attivo (uno dei tre, o un tetto esterno che chi chiama dichiara con `capActive`:
 * agente, personaggio, squadra, ciclo) un modello senza prezzo di input o di output non si usa, perché le sue
 * chiamate avrebbero costo null e uscirebbero da tutti i tetti. Fanno eccezione i provider che riferiscono il costo.
 */
export async function userBudgetBlock(aiModelId: number | null, opts: { capActive?: boolean } = {}): Promise<string | null> {
  if (aiModelId === null) return null;
  const row = await modelWithAccount(aiModelId);
  if (!row || row.userId === null) return null;
  if (row.modelCap !== null) {
    const cap = Number(row.modelCap);
    const { spentUsd } = (await modelSpends([aiModelId])).get(aiModelId)!;
    if (isExhausted(spentUsd, cap)) {
      return `Tetto di spesa mensile del modello "${row.modelName}" raggiunto: spesi ${usd(spentUsd)} su ${usd(cap)} USD. ${RAISE_IN_ACCOUNT}`;
    }
  }
  if (row.accountCap !== null) {
    const cap = Number(row.accountCap);
    const { spentUsd } = (await accountSpends([row.accountId])).get(row.accountId)!;
    if (isExhausted(spentUsd, cap)) {
      return `Tetto di spesa mensile dell'account AI "${row.accountName}" raggiunto: spesi ${usd(spentUsd)} su ${usd(cap)} USD. ${RAISE_IN_ACCOUNT}`;
    }
  }
  const cap = await userCap(row.userId);
  if (cap !== null) {
    const { spentUsd } = await userSpend(row.userId);
    if (isExhausted(spentUsd, cap)) {
      return `Tetto di spesa mensile raggiunto: spesi ${usd(spentUsd)} su ${usd(cap)} USD. ${RAISE_IN_ACCOUNT}`;
    }
  }
  const anyCap = opts.capActive === true || row.modelCap !== null || row.accountCap !== null || cap !== null;
  const unpriced = row.priceInput === null || row.priceOutput === null;
  if (anyCap && unpriced && !COST_REPORTING_PROVIDERS.has(row.provider)) return unpricedModelMessage(row.modelName);
  return null;
}

const CHARACTER_NAMES: Record<Character, string> = { alfred: "Alfred", lucius: "Lucius" };

/** Motivo del blocco di un messaggio a un personaggio: prima il suo tetto, poi quelli del modello, dell'account e dell'utente. */
export async function characterBudgetBlock(userId: number, character: Character, aiModelId: number | null): Promise<string | null> {
  const [row] = await db
    .select({ alfred: usersTable.alfredMonthlyBudgetUsd, lucius: usersTable.luciusMonthlyBudgetUsd })
    .from(usersTable)
    .where(eq(usersTable.id, userId))
    .limit(1);
  const raw = row?.[character];
  if (raw != null) {
    const cap = Number(raw);
    const { spentUsd } = await characterSpend(userId, character);
    if (isExhausted(spentUsd, cap)) {
      return `Tetto di spesa mensile di ${CHARACTER_NAMES[character]} raggiunto: spesi ${usd(spentUsd)} su ${usd(cap)} USD. ${RAISE_IN_ACCOUNT}`;
    }
  }
  return userBudgetBlock(aiModelId, { capActive: raw != null });
}

/** Motivo del blocco di una nuova run dell'agente: prima il tetto dell'agente, poi quello di chi paga il modello. */
export async function runBudgetBlock(agent: {
  id: number;
  aiModelId: number | null;
  monthlyBudgetUsd: string | null;
}): Promise<string | null> {
  if (agent.monthlyBudgetUsd !== null) {
    const cap = Number(agent.monthlyBudgetUsd);
    const { spentUsd } = (await agentSpends([agent.id])).get(agent.id)!;
    if (isExhausted(spentUsd, cap)) {
      return `Tetto di spesa mensile dell'agente raggiunto: spesi ${usd(spentUsd)} su ${usd(cap)} USD. Alzalo nella scheda dell'agente o attendi il mese prossimo.`;
    }
  }
  return userBudgetBlock(agent.aiModelId, { capActive: agent.monthlyBudgetUsd !== null });
}

export interface AgentBudget extends Spend {
  agentId: number;
  agentName: string;
  appId: number;
  capUsd: number;
}

export interface AccountBudget extends Spend {
  accountId: number;
  accountName: string;
  capUsd: number;
}

export interface ModelBudget extends Spend {
  aiModelId: number;
  modelName: string;
  accountId: number;
  accountName: string;
  capUsd: number;
}

export interface ActiveRun {
  id: number;
  agentId: number;
  agentName: string;
  status: (typeof ACTIVE_RUN_STATUSES)[number];
}

export interface BudgetSummary {
  month: string;
  /** `partialCount`: esecuzioni del mese con costo parziale (vedi `userPartialCount`). */
  user: Spend & { capUsd: number | null; partialCount: number };
  agents: AgentBudget[];
  /** Account AI dell'utente con un tetto. */
  accounts: AccountBudget[];
  /** Modelli degli account dell'utente con un tetto. */
  models: ModelBudget[];
  /** Run in corso o in attesa che spendono su un tetto già raggiunto (dell'utente, dell'agente, del modello o dell'account). */
  activeRuns: ActiveRun[];
}

/**
 * Riepilogo del mese per la console: tetto e spesa dell'utente, agenti, account e modelli con un tetto, run da
 * poter fermare. Agenti con un tetto e run da fermare solo dell'organizzazione dell'attore e, per le run, solo quelle
 * che vede (`scopeFor`); senza attore (sessione della piattaforma senza organizzazione) nessun agente né run. Account e
 * modelli sono personali e restano dell'utente.
 */
export async function budgetSummary(userId: number, now: Date = new Date(), actor: OrgActor | null = null): Promise<BudgetSummary> {
  const since = monthStart(now);
  const owned = eq(aiAccountsTable.userId, userId);
  const [cap, spend, partialCount, capped, cappedAccounts, cappedModels] = await Promise.all([
    userCap(userId),
    userSpend(userId, since),
    userPartialCount(userId, since),
    actor === null
      ? Promise.resolve([] as { id: number; name: string; appId: number; cap: string | null }[])
      : db
          .select({ id: agentsTable.id, name: agentsTable.name, appId: agentsTable.appId, cap: agentsTable.monthlyBudgetUsd })
          .from(agentsTable)
          .where(and(isNotNull(agentsTable.monthlyBudgetUsd), scopeFor(actor, "agent")))
          .orderBy(asc(agentsTable.id)),
    db
      .select({ id: aiAccountsTable.id, name: aiAccountsTable.name, cap: aiAccountsTable.monthlyBudgetUsd })
      .from(aiAccountsTable)
      .where(and(owned, isNotNull(aiAccountsTable.monthlyBudgetUsd)))
      .orderBy(asc(aiAccountsTable.id)),
    db
      .select({
        id: aiModelsTable.id,
        name: aiModelsTable.displayName,
        accountId: aiAccountsTable.id,
        accountName: aiAccountsTable.name,
        cap: aiModelsTable.monthlyBudgetUsd,
      })
      .from(aiModelsTable)
      .innerJoin(aiAccountsTable, eq(aiModelsTable.accountId, aiAccountsTable.id))
      .where(and(owned, isNotNull(aiModelsTable.monthlyBudgetUsd)))
      .orderBy(asc(aiModelsTable.id)),
  ]);
  const [spends, accountSpent, modelSpent] = await Promise.all([
    agentSpends(
      capped.map((a) => a.id),
      since,
    ),
    accountSpends(
      cappedAccounts.map((a) => a.id),
      since,
    ),
    modelSpends(
      cappedModels.map((m) => m.id),
      since,
    ),
  ]);
  const agents: AgentBudget[] = capped.map((a) => ({
    agentId: a.id,
    agentName: a.name,
    appId: a.appId,
    capUsd: Number(a.cap),
    ...spends.get(a.id)!,
  }));

  const accounts: AccountBudget[] = cappedAccounts.map((a) => ({
    accountId: a.id,
    accountName: a.name,
    capUsd: Number(a.cap),
    ...accountSpent.get(a.id)!,
  }));
  const models: ModelBudget[] = cappedModels.map((m) => ({
    aiModelId: m.id,
    modelName: m.name,
    accountId: m.accountId,
    accountName: m.accountName,
    capUsd: Number(m.cap),
    ...modelSpent.get(m.id)!,
  }));

  const exhaustedAgentIds = agents.filter((a) => isExhausted(a.spentUsd, a.capUsd)).map((a) => a.agentId);
  const exhaustedAccountIds = accounts.filter((a) => isExhausted(a.spentUsd, a.capUsd)).map((a) => a.accountId);
  const exhaustedModelIds = models.filter((m) => isExhausted(m.spentUsd, m.capUsd)).map((m) => m.aiModelId);
  const userExhausted = isExhausted(spend.spentUsd, cap);
  const scopes: SQL[] = [];
  if (userExhausted) scopes.push(owned);
  if (exhaustedAgentIds.length) scopes.push(inArray(runsTable.agentId, exhaustedAgentIds));
  if (exhaustedAccountIds.length) scopes.push(inArray(aiAccountsTable.id, exhaustedAccountIds));
  if (exhaustedModelIds.length) scopes.push(inArray(runsTable.aiModelId, exhaustedModelIds));
  const activeRuns = scopes.length && actor !== null
    ? await db
        .select({ id: runsTable.id, agentId: runsTable.agentId, agentName: agentsTable.name, status: runsTable.status })
        .from(runsTable)
        .innerJoin(agentsTable, eq(runsTable.agentId, agentsTable.id))
        .leftJoin(aiModelsTable, eq(runsTable.aiModelId, aiModelsTable.id))
        .leftJoin(aiAccountsTable, eq(aiModelsTable.accountId, aiAccountsTable.id))
        .where(and(inArray(runsTable.status, [...ACTIVE_RUN_STATUSES]), or(...scopes), scopeFor(actor, "run")))
        .orderBy(asc(runsTable.id))
    : [];

  return {
    month: monthLabel(now),
    user: { capUsd: cap, ...spend, partialCount },
    agents,
    accounts,
    models,
    activeRuns: activeRuns as ActiveRun[],
  };
}
