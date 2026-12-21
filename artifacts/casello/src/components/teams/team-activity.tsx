import { useCallback, useEffect, useMemo, useState } from "react";
import { Bot, ListChecks, Search } from "lucide-react";
import {
  type TeamInstance,
  type TeamInstanceStatus,
  type TeamTask,
  type TeamTurn,
  getGetTeamTaskQueryKey,
  getListTeamTasksQueryKey,
  getListTeamTurnsQueryKey,
  useGetTeamTask,
  useListTeamTasks,
  useListTeamRoleMessages,
  getListTeamRoleMessagesQueryKey,
  type TeamRoleMessage,
  useListTeamTurns,
} from "@workspace/api-client-react";
import { EmptyState } from "@/components/empty-state";
import { StepList } from "@/components/runs/run-steps";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Led } from "@/components/brand/led";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { apiErrorMessage } from "@/lib/api-errors";
import { formatDuration, formatRelative } from "@/lib/format";
import { formatExecutionCost, PARTIAL_COST_TITLE } from "@/lib/partial-cost";
import { ACTIVITY_KIND_LABELS, type ActivityKind, activityLimitNotice, filterActivity } from "@/lib/team-activity";
import { TEAM_POLL_MS, isTaskLive, isTurnLive, teamPollInterval } from "@/lib/team-poll";
import { reasonText } from "@/lib/turn-reasons";
import { TaskStatusBadge, TurnStatusBadge } from "./team-work-status";

export { TEAM_POLL_MS };

/** Dopo l'ultimo turno o compito attivo si continua a interrogare per due giri: il turno del capo che segue un compito
 * finito (o una decisione, un messaggio, l'attivazione) viene accodato un attimo dopo. */
export const TEAM_GRACE_MS = 2 * TEAM_POLL_MS;

/**
 * Turni e compiti della squadra. `live` è vero finché un turno o un compito è in coda, in corso o in attesa del nodo;
 * `polling` anche per `TEAM_GRACE_MS` dopo la fine e dopo ogni `kick` (azioni dell'utente che accodano un turno): intanto
 * la pagina si aggiorna ogni 5 secondi. `pollMs` è l'intervallo da dare alle query della pagina: 5 s con `polling`,
 * altrimenti 20 s per una squadra attiva (CI, merge, collaudo e turni accodati dal server non sono lavoro «vivo»),
 * `false` per una squadra in bozza o chiusa.
 */
export function useTeamWork(teamId: number, status?: TeamInstanceStatus) {
  const [graceUntil, setGraceUntil] = useState(0);
  const [inGrace, setInGrace] = useState(false);
  // `live` del render precedente: dipende dai dati di queste stesse query
  const [wasLive, setWasLive] = useState(false);
  const poll = teamPollInterval(status, wasLive || inGrace);
  const turns = useListTeamTurns(teamId, { query: { queryKey: getListTeamTurnsQueryKey(teamId), refetchInterval: poll } });
  const tasks = useListTeamTasks(teamId, { query: { queryKey: getListTeamTasksQueryKey(teamId), refetchInterval: poll } });
  const roleMessages = useListTeamRoleMessages(teamId, { query: { queryKey: getListTeamRoleMessagesQueryKey(teamId), refetchInterval: poll } });
  const live = (turns.data ?? []).some(isTurnLive) || (tasks.data ?? []).some(isTaskLive);

  // Fine del lavoro: parte il periodo di grazia
  useEffect(() => {
    if (wasLive && !live) setGraceUntil(Date.now() + TEAM_GRACE_MS);
    setWasLive(live);
  }, [live, wasLive]);

  // Periodo di grazia attivo fino alla scadenza
  useEffect(() => {
    const left = graceUntil - Date.now();
    if (left <= 0) {
      setInGrace(false);
      return;
    }
    setInGrace(true);
    const timer = setTimeout(() => setInGrace(false), left);
    return () => clearTimeout(timer);
  }, [graceUntil]);

  const kick = useCallback(() => setGraceUntil(Date.now() + TEAM_GRACE_MS), []);
  const polling = live || inGrace;
  return { turns, tasks, roleMessages, live, polling, pollMs: teamPollInterval(status, polling), kick };
}

export type TeamWorkState = ReturnType<typeof useTeamWork>;

const formatTime = (value: string) => new Date(value).toLocaleTimeString("it-IT", { hour: "2-digit", minute: "2-digit" });

function tokens(x: { promptTokens: number | null; completionTokens: number | null }): number {
  return (x.promptTokens ?? 0) + (x.completionTokens ?? 0);
}

function elapsed(startedAt: string | null, finishedAt: string | null): string | null {
  if (!startedAt || !finishedAt) return null;
  return formatDuration(new Date(finishedAt).getTime() - new Date(startedAt).getTime());
}

/** Costo, durata e momento di un turno o di un compito. */
function Meta({ item }: { item: TeamTurn | TeamTask }) {
  const cost = formatExecutionCost(item.costUsd, tokens(item), item.costPartial);
  const duration = elapsed(item.startedAt, item.finishedAt);
  return (
    <span className="ml-auto flex flex-wrap items-center gap-x-2 text-xs font-mono tabular-nums text-muted-foreground">
      {cost && <span title={cost.partial ? PARTIAL_COST_TITLE : undefined}>{cost.text}</span>}
      {duration && <span>{duration}</span>}
      <span>{formatRelative(item.createdAt)}</span>
    </span>
  );
}

function TurnEntry({ turn }: { turn: TeamTurn }) {
  return (
    <li className="space-y-1.5 py-3">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <Bot className="size-4 text-muted-foreground" />
        <span className="font-medium">Turno del capo</span>
        <TurnStatusBadge status={turn.status} />
        <Meta item={turn} />
      </div>
      {turn.reasons.length > 0 && (
        <ul className="space-y-0.5 pl-6 text-xs text-muted-foreground">
          {turn.reasons.map((r, i) => (
            <li key={i} className="whitespace-pre-wrap break-words">
              {reasonText(r)}
            </li>
          ))}
        </ul>
      )}
      {turn.error && <p className="pl-6 text-xs text-danger break-words">{turn.error}</p>}
      {turn.steps.length > 0 && (
        <details className="pl-6 text-sm">
          <summary className="cursor-pointer text-xs text-muted-foreground">Passi ({turn.steps.length})</summary>
          <StepList steps={turn.steps} />
        </details>
      )}
    </li>
  );
}

/** Passi di un'esecuzione: caricati solo quando si apre il dettaglio. */
function TaskSteps({ teamId, task }: { teamId: number; task: TeamTask }) {
  const detail = useGetTeamTask(teamId, task.id, {
    query: { queryKey: getGetTeamTaskQueryKey(teamId, task.id), refetchInterval: isTaskLive(task) ? TEAM_POLL_MS : false },
  });
  if (detail.isError && !detail.data) {
    return <p className="text-xs text-danger">Impossibile caricare i passi: {apiErrorMessage(detail.error)}</p>;
  }
  if (!detail.data) return <Skeleton className="h-10 w-full" />;
  const steps = detail.data.steps ?? [];
  if (steps.length === 0) return <p className="text-xs text-muted-foreground">Nessun passo.</p>;
  return <StepList steps={steps} />;
}

function TaskEntry({ team, task, title }: { team: TeamInstance; task: TeamTask; title: string | null }) {
  const [open, setOpen] = useState(false);
  const role = team.roles.find((r) => r.key === task.roleKey)?.name ?? task.roleKey;
  return (
    <li className="space-y-1.5 py-3">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <ListChecks className="size-4 text-muted-foreground" />
        <span className="font-mono text-xs text-muted-foreground">{task.planTaskId}</span>
        <span className="min-w-0 break-words font-medium">{title ?? "Compito"}</span>
        <span className="text-muted-foreground">· {role}</span>
        <TaskStatusBadge status={task.status} />
        <Meta item={task} />
      </div>
      {(task.nodeName || task.sessionId || task.leaseExpiresAt) && (
        <p className="pl-6 text-xs text-muted-foreground break-words">
          Nodo: <span className="font-medium text-foreground">{task.nodeName ?? "non più registrato"}</span>
          {task.leaseExpiresAt && task.status === "running" && ` · lease fino alle ${formatTime(task.leaseExpiresAt)}`}
          {task.sessionId && (
            <>
              {" "}
              · sessione <span className="font-mono">{task.sessionId}</span>
            </>
          )}
        </p>
      )}
      {task.outcome && <p className="pl-6 text-sm break-words">{task.outcome}</p>}
      {task.error && <p className="pl-6 text-xs text-danger break-words">{task.error}</p>}
      {task.detail && (
        <details className="pl-6 text-xs">
          <summary className="cursor-pointer text-muted-foreground">Resoconto</summary>
          <p className="mt-1 whitespace-pre-wrap break-words">{task.detail}</p>
        </details>
      )}
      <details className="pl-6 text-sm" onToggle={(e) => setOpen(e.currentTarget.open)}>
        <summary className="cursor-pointer text-xs text-muted-foreground">Passi</summary>
        {open && <TaskSteps teamId={team.id} task={task} />}
      </details>
    </li>
  );
}

/** «Attività»: turni del capo e compiti dei ruoli, dal più recente, con ricerca, filtro per tipo e passi espandibili. */
const MESSAGE_STATUS: Record<TeamRoleMessage["status"], { led: "idle" | "work" | "ok" | "ko"; label: string }> = {
  pending: { led: "work", label: "in attesa del prossimo compito" },
  answered: { led: "ok", label: "risposta data" },
  delivered: { led: "ok", label: "consegnato" },
  failed: { led: "ko", label: "non riuscita" },
};

function ColleagueEntry({ message, roleNames }: { message: TeamRoleMessage; roleNames: ReadonlyMap<string, string> }) {
  const status = MESSAGE_STATUS[message.status];
  const from = roleNames.get(message.fromRole) ?? message.fromRole;
  const to = roleNames.get(message.toRole) ?? message.toRole;
  return (
    <li className="space-y-1 py-3">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <Led state={status.led} label={status.label} />
        <span className="font-medium">{message.kind === "consult" ? "Consultazione" : "Messaggio"}</span>
        <span className="min-w-0 break-words">
          {from} → {to}
        </span>
        <span className="text-xs text-muted-foreground">
          {formatTime(message.createdAt)} · {status.label}
          {message.costUsd !== null && ` · ${message.costUsd.toFixed(4)} USD`}
        </span>
      </div>
      <p className="whitespace-pre-wrap break-words text-sm">{message.text}</p>
      {message.answer && (
        <p className="whitespace-pre-wrap break-words border-l-2 border-border pl-3 text-sm text-muted-foreground">{message.answer}</p>
      )}
      {message.error && <p className="text-sm text-danger">{message.error}</p>}
    </li>
  );
}

export function TeamActivity({
  team,
  work,
  taskTitles,
}: {
  team: TeamInstance;
  work: TeamWorkState;
  /** Titoli dei compiti del PLAN per id. */
  taskTitles: ReadonlyMap<string, string>;
}) {
  const { turns, tasks, roleMessages } = work;
  const [query, setQuery] = useState("");
  const [kind, setKind] = useState<ActivityKind>("all");
  const roleNames = useMemo(() => new Map(team.roles.map((r) => [r.key, r.name])), [team.roles]);
  const entries = useMemo(
    () => filterActivity(turns.data ?? [], tasks.data ?? [], { kind, query, taskTitles, roleNames }, roleMessages.data ?? []),
    [turns.data, tasks.data, roleMessages.data, kind, query, taskTitles, roleNames],
  );
  const total = (turns.data?.length ?? 0) + (tasks.data?.length ?? 0) + (roleMessages.data?.length ?? 0);
  const filtered = kind !== "all" || query.trim() !== "";
  const limitNotice = activityLimitNotice(turns.data?.length ?? 0, tasks.data?.length ?? 0);
  const error = turns.error ?? tasks.error;
  const loading = !turns.data || !tasks.data;

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Attività</CardTitle>
        <CardDescription>
          Turni del capo, compiti dei ruoli e scambi tra colleghi, dal più recente.
          {work.polling && " Aggiornamento automatico in corso."}
        </CardDescription>
      </CardHeader>
      <CardContent>
        {error && loading ? (
          <p className="text-sm text-danger">Impossibile caricare l'attività: {apiErrorMessage(error)}</p>
        ) : loading ? (
          <Skeleton className="h-16 w-full" />
        ) : total === 0 ? (
          <EmptyState bare>
            {team.status === "draft" ? "Nessuna attività: la squadra non è ancora attiva." : "Nessuna attività per ora."}
          </EmptyState>
        ) : (
          <div className="space-y-3">
            <div className="flex flex-wrap items-center gap-2">
              <div className="relative min-w-0 flex-1 basis-56">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
                <Input
                  type="search"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="Cerca per testo, titolo, ruolo o esito"
                  aria-label="Cerca nell'attività"
                  className="pl-8"
                />
              </div>
              <Select value={kind} onValueChange={(v) => setKind(v as ActivityKind)}>
                <SelectTrigger className="w-48" aria-label="Tipo di voce">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {(Object.keys(ACTIVITY_KIND_LABELS) as ActivityKind[]).map((k) => (
                    <SelectItem key={k} value={k}>
                      {ACTIVITY_KIND_LABELS[k]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            {filtered && (
              <p className="text-xs font-mono tabular-nums text-muted-foreground">
                {entries.length} voci su {total}
              </p>
            )}
            {limitNotice && <p className="text-xs text-muted-foreground">{limitNotice}</p>}
            {entries.length === 0 ? (
              <p className="text-sm text-muted-foreground">Nessuna voce corrisponde alla ricerca.</p>
            ) : (
              <ol className="divide-y">
                {entries.map((e) =>
                  e.kind === "turn" ? (
                    <TurnEntry key={`turn-${e.turn.id}`} turn={e.turn} />
                  ) : e.kind === "colleague" ? (
                    <ColleagueEntry key={`colleague-${e.message.id}`} message={e.message} roleNames={roleNames} />
                  ) : (
                    <TaskEntry key={`task-${e.task.id}`} team={team} task={e.task} title={taskTitles.get(e.task.planTaskId) ?? null} />
                  ),
                )}
              </ol>
            )}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
