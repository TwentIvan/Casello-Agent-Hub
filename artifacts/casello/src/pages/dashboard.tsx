import { useMemo, useState, type ReactNode } from "react";
import { Link } from "wouter";
import type { LucideIcon } from "lucide-react";
import { AlertCircle, Bot, Boxes, Clock, PlayCircle } from "lucide-react";
import { useQueryClient } from "@tanstack/react-query";
import {
  type DashboardStats,
  type QueuedAction,
  type TeamInstance,
  getGetCurrentUserQueryKey,
  getGetDashboardStatsQueryKey,
  getListAgentActivityQueryKey,
  getListAgentsQueryKey,
  getListAiAccountsQueryKey,
  getListPendingActionsQueryKey,
  getListRunsQueryKey,
  getListTeamInstancesQueryKey,
  getListTeamTemplatesQueryKey,
  getListUnreadTeamEventsQueryKey,
  useGetCurrentUser,
  useGetDashboardStats,
  useListAgentActivity,
  useListAgents,
  useListAiAccounts,
  useListPendingActions,
  useListRuns,
  useListTeamInstances,
  useListTeamTemplates,
  useListUnreadTeamEvents,
} from "@workspace/api-client-react";
import { ActionDialog } from "@/components/actions/action-dialog";
import { PendingActionItem } from "@/components/actions/pending-action-item";
import { LedDot, type LedState } from "@/components/brand/led";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { RunStatusBadge } from "@/components/run-status-badge";
import { BudgetAlerts } from "@/components/budget/budget";
import { CLAUDE_WARNING_TEXT } from "@/components/account/node-status-list";
import { formatDuration, formatRelative } from "@/lib/format";
import {
  TODAY_LIMITS,
  agentWorkText,
  askingEvents,
  firstSteps,
  nextStep,
  stoppedCounters,
  stoppedEvents,
  workingAgents,
} from "@/lib/today";
import { useLivePollInterval } from "@/components/live/live-updates";

// Le run durano da secondi a decine di secondi: aggiornamento periodico leggero.
const REFRESH_MS = 15_000;
const RECENT_RUNS = 5;

interface StatCardProps {
  label: string;
  value: string | number | undefined;
  hint?: string;
  icon: LucideIcon;
  loading: boolean;
}

function StatCard({ label, value, hint, icon: Icon, loading }: StatCardProps) {
  return (
    <Card>
      <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
        <CardTitle className="text-sm font-medium text-muted-foreground">{label}</CardTitle>
        <Icon className="size-4 text-muted-foreground" />
      </CardHeader>
      <CardContent>
        {loading ? <Skeleton className="h-8 w-16" /> : <div className="font-mono text-2xl font-medium tabular-nums">{value}</div>}
        {hint && !loading && <p className="mt-1 text-xs text-muted-foreground">{hint}</p>}
      </CardContent>
    </Card>
  );
}

function RecentRuns() {
  const params = { limit: RECENT_RUNS };
  const refresh = useLivePollInterval(REFRESH_MS);
  const runs = useListRuns(params, {
    query: { queryKey: getListRunsQueryKey(params), refetchInterval: refresh },
  });
  const agents = useListAgents(undefined, { query: { queryKey: getListAgentsQueryKey() } });

  const agentNames = useMemo(
    () => new Map((agents.data ?? []).map((agent) => [agent.id, agent.name])),
    [agents.data],
  );
  // L'API restituisce già le più recenti per prime.
  const recent = runs.data ?? [];

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Ultime run</CardTitle>
      </CardHeader>
      <CardContent>
        {runs.isError ? (
          <p className="text-sm text-danger">Impossibile caricare le run.</p>
        ) : runs.isLoading ? (
          <div className="space-y-2">
            {Array.from({ length: 3 }, (_, i) => (
              <Skeleton key={i} className="h-9 w-full" />
            ))}
          </div>
        ) : recent.length === 0 ? (
          <p className="py-6 text-center text-sm text-muted-foreground">
            Nessuna run ancora. Le esecuzioni degli agenti compariranno qui.
          </p>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Agente</TableHead>
                <TableHead>Stato</TableHead>
                <TableHead className="hidden md:table-cell">Input</TableHead>
                <TableHead className="text-right">Durata</TableHead>
                <TableHead className="hidden text-right sm:table-cell">Avviata</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {recent.map((run) => (
                <TableRow key={run.id} className="relative">
                  <TableCell className="font-medium">
                    {/* Il link copre tutta la riga (after:inset-0) */}
                    <Link href={`/runs/${run.id}`} className="after:absolute after:inset-0 hover:underline">
                      {agentNames.get(run.agentId) ?? `Agente #${run.agentId}`}
                    </Link>
                  </TableCell>
                  <TableCell>
                    <RunStatusBadge status={run.status} />
                  </TableCell>
                  <TableCell className="hidden max-w-xs truncate text-muted-foreground md:table-cell">
                    {run.input || "—"}
                  </TableCell>
                  <TableCell className="whitespace-nowrap text-right font-mono tabular-nums">
                    {formatDuration(run.durationMs)}
                  </TableCell>
                  <TableCell className="hidden whitespace-nowrap text-right text-muted-foreground sm:table-cell">
                    {formatRelative(run.createdAt)}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </CardContent>
    </Card>
  );
}

const UNREAD = { unread: true } as const;
const PENDING = { status: "pending" } as const;
const ACTIVE_TEAMS = { status: "active" } as const;

/** Un blocco della pagina: titolo, conteggio e, in alto a destra, dove andare per vedere tutto. */
function Block({
  title,
  count,
  link,
  className,
  children,
}: {
  title: string;
  count?: number;
  link?: { href: string; label: string };
  className?: string;
  children: ReactNode;
}) {
  return (
    <Card className={className}>
      <CardHeader className="flex flex-row items-baseline justify-between gap-3 space-y-0 pb-3">
        <CardTitle className="text-base">
          {title}
          {count !== undefined && count > 0 && <span className="ml-2 font-mono text-sm text-ink-muted tabular-nums">{count}</span>}
        </CardTitle>
        {link && (
          <Link href={link.href} className="shrink-0 text-sm text-accent-text hover:underline">
            {link.label}
          </Link>
        )}
      </CardHeader>
      <CardContent className="space-y-3">{children}</CardContent>
    </Card>
  );
}

/** Riga di un blocco: LED, testo, dettaglio sotto e a destra dove andare. */
function Row({
  led,
  text,
  detail,
  href,
  action,
}: {
  led: LedState;
  text: ReactNode;
  detail?: ReactNode;
  href: string;
  action: string;
}) {
  return (
    <div className="flex items-start gap-3">
      <LedDot state={led} className="mt-1.5" />
      <div className="min-w-0 flex-1">
        <p className="break-words text-sm">{text}</p>
        {detail && <p className="break-words text-xs text-muted-foreground">{detail}</p>}
      </div>
      <Link href={href} className="shrink-0 text-sm text-accent-text hover:underline">
        {action}
      </Link>
    </div>
  );
}

function Empty({ children }: { children: ReactNode }) {
  return <p className="py-2 text-sm text-muted-foreground">{children}</p>;
}

/** I primi passi verso la prima squadra al lavoro: compaiono finché ne manca uno. */
function FirstSteps({ stats }: { stats: DashboardStats }) {
  const me = useGetCurrentUser({ query: { queryKey: getGetCurrentUserQueryKey() } });
  const accounts = useListAiAccounts({ query: { queryKey: getListAiAccountsQueryKey() } });
  const templates = useListTeamTemplates(undefined, { query: { queryKey: getListTeamTemplatesQueryKey() } });
  const teams = useListTeamInstances(undefined, { query: { queryKey: getListTeamInstancesQueryKey() } });
  // Finché una lettura manca non si sa cosa è fatto: meglio niente che una lista sbagliata
  if (!me.data || !accounts.data || !templates.data || !teams.data) return null;

  const steps = firstSteps({
    aiAccounts: accounts.data.length,
    githubLinked: me.data.githubEnabled ? me.data.identities.some((i) => i.provider === "github") : null,
    apps: stats.totalApps,
    activeAgents: stats.activeAgents,
    templates: templates.data.length,
    teams: teams.data.length,
  });
  const next = nextStep(steps);
  if (!next) return null;
  const done = steps.filter((s) => s.done).length;

  return (
    <Card>
      <CardHeader className="pb-3">
        <CardTitle className="text-base">
          Primi passi
          <span className="ml-2 font-mono text-sm text-ink-muted tabular-nums">
            {done} di {steps.length}
          </span>
        </CardTitle>
      </CardHeader>
      <CardContent>
        <ol className="space-y-2">
          {steps.map((step) => (
            <li key={step.key} className="flex items-start gap-3">
              <LedDot state={step.done ? "ok" : step === next ? "ask" : "idle"} className="mt-1.5" />
              <div className="min-w-0 flex-1">
                <p className={step.done ? "text-sm text-muted-foreground" : "text-sm"}>{step.label}</p>
                {step === next && <p className="text-xs text-muted-foreground">{step.hint}</p>}
              </div>
              {step === next && (
                <Button asChild size="sm" className="shrink-0">
                  <Link href={step.href}>{step.action}</Link>
                </Button>
              )}
            </li>
          ))}
        </ol>
      </CardContent>
    </Card>
  );
}

/** Aspetta te: le prime voci da confermare (si decidono qui), le richieste delle squadre, gli accessi a Claude. */
function WaitingBlock({ stats, teamNames }: { stats: DashboardStats | undefined; teamNames: Map<number, string> }) {
  const queryClient = useQueryClient();
  const refresh = useLivePollInterval(REFRESH_MS);
  const [selected, setSelected] = useState<number | null>(null);
  const list = useListPendingActions(PENDING, {
    query: { queryKey: getListPendingActionsQueryKey(PENDING), refetchInterval: refresh },
  });
  const events = useListUnreadTeamEvents(UNREAD, {
    query: { queryKey: getListUnreadTeamEventsQueryKey(UNREAD), refetchInterval: 30_000 },
  });
  // Stesso ordine della pagina «Da confermare»: per numero, quello che Alfred legge a voce
  const actions = [...(list.data?.actions ?? [])].sort((a, b) => a.number - b.number);
  const shown = actions.slice(0, TODAY_LIMITS.actions);
  const asking = askingEvents(events.data ?? []).slice(0, TODAY_LIMITS.events);
  const warnings = stats?.nodeClaudeWarnings ?? [];
  const selectedAction: QueuedAction | null = actions.find((a) => a.number === selected) ?? null;
  const reload = () => void queryClient.invalidateQueries({ queryKey: getListPendingActionsQueryKey() });
  const nothing = !list.isLoading && !list.isError && actions.length === 0 && asking.length === 0 && warnings.length === 0;

  return (
    <Block
      title="Aspetta te"
      count={actions.length + asking.length + warnings.length}
      link={actions.length > 0 ? { href: "/pending-actions", label: actions.length > shown.length ? `Vedi tutte le ${actions.length}` : "Apri Da confermare" } : undefined}
    >
      {list.isError && <p className="text-sm text-danger">Impossibile caricare le voci da confermare.</p>}
      {list.isLoading && <Skeleton className="h-20 w-full" />}
      {shown.map((a) => (
        <PendingActionItem key={a.number} action={a} onOpenDetails={() => setSelected(a.number)} onDecided={reload} />
      ))}
      {asking.map((e) => (
        <Row
          key={e.id}
          led="ask"
          text={e.bulletin}
          detail={`${teamNames.get(e.instanceId) ?? `Squadra #${e.instanceId}`} · ${formatRelative(e.createdAt)}`}
          href={`/teams/${e.instanceId}`}
          action="Apri la squadra"
        />
      ))}
      {warnings.map((w) => (
        <Row
          key={`claude-${w.nodeId}-${w.reason}`}
          led="ko"
          text={`${w.nodeName}: ${CLAUDE_WARNING_TEXT[w.reason]}`}
          href="/account/mac"
          action="Apri i Mac"
        />
      ))}
      {nothing && <Empty>Niente aspetta una tua decisione.</Empty>}
      <ActionDialog
        key={selected ?? "none"}
        action={selectedAction}
        onOpenChange={(open) => !open && setSelected(null)}
        onDecided={reload}
      />
    </Block>
  );
}

/** Sta lavorando: le squadre attive e gli agenti con run in corso o in coda. */
function WorkingBlock({ teams, loading }: { teams: TeamInstance[]; loading: boolean }) {
  const activity = useListAgentActivity({ query: { queryKey: getListAgentActivityQueryKey(), refetchInterval: 30_000 } });
  const agents = useListAgents(undefined, { query: { queryKey: getListAgentsQueryKey() } });
  const agentNames = useMemo(() => new Map((agents.data ?? []).map((a) => [a.id, a.name])), [agents.data]);
  const working = workingAgents(activity.data ?? []);
  const shownTeams = teams.slice(0, TODAY_LIMITS.teams);
  const shownAgents = working.slice(0, TODAY_LIMITS.agents);

  return (
    <Block
      title="Sta lavorando"
      count={teams.length + working.length}
      link={teams.length > shownTeams.length ? { href: "/teams", label: `Vedi tutte le ${teams.length} squadre` } : undefined}
    >
      {loading && <Skeleton className="h-12 w-full" />}
      {shownTeams.map((t) => (
        <Row
          key={`team-${t.id}`}
          led="ok"
          text={t.name}
          detail={`${t.ref.title} · ${t.lastTurnAt ? `ultimo turno del capo ${formatRelative(t.lastTurnAt)}` : "nessun turno ancora"}`}
          href={`/teams/${t.id}`}
          action="Apri"
        />
      ))}
      {shownAgents.map((a) => (
        <Row
          key={`agent-${a.agentId}`}
          led="work"
          text={agentNames.get(a.agentId) ?? `Agente #${a.agentId}`}
          detail={agentWorkText(a)}
          href={`/agents/${a.agentId}`}
          action="Apri"
        />
      ))}
      {working.length > shownAgents.length && (
        <p className="text-xs text-muted-foreground">
          E altri {working.length - shownAgents.length} agenti al lavoro: li trovi nella scheda{" "}
          <Link href="/agents?scheda=salute" className="underline">
            salute degli agenti
          </Link>
          .
        </p>
      )}
      {!loading && teams.length === 0 && working.length === 0 && <Empty>Nessuna squadra attiva e nessuna run in corso.</Empty>}
    </Block>
  );
}

/** Si è fermato, e perché: i fermi che altrimenti si scoprono solo aprendo la pagina giusta. */
function StoppedBlock({ stats, teamNames }: { stats: DashboardStats | undefined; teamNames: Map<number, string> }) {
  const events = useListUnreadTeamEvents(UNREAD, {
    query: { queryKey: getListUnreadTeamEventsQueryKey(UNREAD), refetchInterval: 30_000 },
  });
  const stopped = stoppedEvents(events.data ?? []);
  const shown = stopped.slice(0, TODAY_LIMITS.events);
  const counters = stats ? stoppedCounters(stats) : [];

  return (
    <Block title="Si è fermato, e perché" count={stopped.length + counters.length}>
      {counters.map((c) => (
        <Row key={c.key} led={c.led} text={c.text} href={c.href} action={c.action} />
      ))}
      {shown.map((e) => (
        <Row
          key={e.id}
          led="ko"
          text={e.bulletin}
          detail={`${teamNames.get(e.instanceId) ?? `Squadra #${e.instanceId}`} · ${formatRelative(e.createdAt)}`}
          href={`/teams/${e.instanceId}`}
          action="Apri la squadra"
        />
      ))}
      {stopped.length > shown.length && (
        <p className="text-xs text-muted-foreground">E altri {stopped.length - shown.length} fermi non letti nel bollettino delle squadre.</p>
      )}
      {stopped.length === 0 && counters.length === 0 && <Empty>Niente di fermo.</Empty>}
    </Block>
  );
}

export default function Dashboard() {
  const stats = useGetDashboardStats({
    query: { queryKey: getGetDashboardStatsQueryKey(), refetchInterval: REFRESH_MS },
  });
  const s = stats.data;
  const loading = stats.isLoading;
  const inProgress = s ? s.totalRuns - s.successfulRuns - s.failedRuns - s.cancelledRuns : undefined;
  const teams = useListTeamInstances(ACTIVE_TEAMS, {
    query: { queryKey: getListTeamInstancesQueryKey(ACTIVE_TEAMS), refetchInterval: 30_000 },
  });
  const activeTeams = teams.data ?? [];
  // I nomi per gli eventi del bollettino: riguardano le squadre attive
  const teamNames = useMemo(() => new Map((teams.data ?? []).map((t) => [t.id, t.name])), [teams.data]);

  return (
    <div className="mx-auto max-w-screen-2xl space-y-6">
      <div>
        <h2 className="text-h2">Oggi</h2>
        <p className="text-sm text-muted-foreground">Cosa aspetta una tua decisione, cosa sta lavorando e cosa si è fermato.</p>
      </div>

      <BudgetAlerts />

      {s?.recentlyPairedNodes.map((node) => (
        <Alert key={`paired-${node.id}`}>
          <AlertTitle>Nuovo Mac collegato: {node.name}</AlertTitle>
          <AlertDescription>
            <Link href="/account/mac" className="underline">
              Apri i Mac in Account
            </Link>
          </AlertDescription>
        </Alert>
      ))}

      {stats.isError && (
        <Alert variant="destructive">
          <AlertCircle className="size-4" />
          <AlertTitle>Statistiche non disponibili</AlertTitle>
          <AlertDescription>Non è stato possibile contattare l'API. Riprova tra poco.</AlertDescription>
        </Alert>
      )}

      {s && <FirstSteps stats={s} />}

      <WaitingBlock stats={s} teamNames={teamNames} />

      <div className="grid gap-6 lg:grid-cols-2">
        <WorkingBlock teams={activeTeams} loading={teams.isLoading} />
        <StoppedBlock stats={s} teamNames={teamNames} />
      </div>

      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        <StatCard
          label="App"
          value={s?.totalApps}
          hint={s ? `${s.totalAgents} agenti, ${s.activeAgents} attivi` : undefined}
          icon={Boxes}
          loading={loading}
        />
        <StatCard
          label="Run"
          value={s?.totalRuns}
          hint={s ? `${s.successfulRuns} riuscite, ${s.failedRuns} fallite` : undefined}
          icon={PlayCircle}
          loading={loading}
        />
        <StatCard label="In attesa o in corso" value={inProgress} icon={Bot} loading={loading} />
        <StatCard label="Durata media run" value={formatDuration(s?.avgDurationMs)} icon={Clock} loading={loading} />
      </div>

      <RecentRuns />
    </div>
  );
}
