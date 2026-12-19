import { type ReactNode, useMemo, useState } from "react";
import { Link } from "wouter";
import { type FleetAgent, getGetFleetQueryKey, useGetFleet } from "@workspace/api-client-react";
import { Led } from "@/components/brand/led";
import { AgentActivityLed } from "@/components/agents/agent-activity-led";
import { EmptyState } from "@/components/empty-state";
import { useAgentActivity, useLivePollInterval } from "@/components/live/live-updates";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { apiErrorMessage } from "@/lib/api-errors";
import { formatDuration, formatRelative, formatUsd } from "@/lib/format";
import {
  FLEET_FILTER_LABELS,
  FLEET_HEALTH_LABELS,
  FLEET_HEALTH_LED,
  type FleetFilter,
  filterFleet,
  finishedRunsText,
  fleetCostText,
  fleetIssuesText,
  formatSuccessRate,
} from "@/lib/fleet";
import { cn } from "@/lib/utils";
import { FleetPolicyCard } from "./fleet-policy-card";

const REFRESH_MS = 15_000;
const ALL_APPS = "all";

function Stat({ label, value, hint }: { label: string; value: string | number; hint?: string }) {
  return (
    <Card>
      <CardHeader className="pb-1">
        <CardTitle className="text-label text-muted-foreground">{label}</CardTitle>
      </CardHeader>
      <CardContent>
        <p className="font-mono text-2xl tabular-nums">{value}</p>
        {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
      </CardContent>
    </Card>
  );
}

/**
 * Salute di un agente: LED, problemi e ultimo errore. Nella tabella l'errore sta su una riga (intero nel tooltip), nelle
 * schede del telefono (`wrap`) va a capo.
 */
function FleetHealthInfo({ agent, wrap = false }: { agent: FleetAgent; wrap?: boolean }) {
  const issues = fleetIssuesText(agent.issues);
  return (
    <>
      <Led state={FLEET_HEALTH_LED[agent.health]} label={FLEET_HEALTH_LABELS[agent.health]} />
      {issues && <p className="text-xs text-muted-foreground">{issues}</p>}
      {agent.lastError && (
        <p
          className={cn("text-xs text-muted-foreground", wrap ? "break-words" : "truncate")}
          title={wrap ? undefined : agent.lastError}
        >
          Ultimo errore: {agent.lastError}
        </p>
      )}
    </>
  );
}

const lastRunText = (agent: FleetAgent) => (agent.lastRunAt ? formatRelative(agent.lastRunAt) : "mai");
const runsNowText = (agent: FleetAgent) => `${agent.runningRuns} · ${agent.pendingRuns}`;

/** Una voce della scheda del telefono: etichetta sopra, valore sotto. */
function Fact({ label, mono = false, children }: { label: string; mono?: boolean; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className={cn("break-words text-sm", mono && "font-mono tabular-nums")}>{children}</dd>
    </div>
  );
}

/**
 * Salute della flotta (issue #117): carta «Coordinamento» con pausa e limiti, riepilogo, filtri per salute e per App ed
 * elenco degli agenti (tabella da md in su, una scheda per agente sul telefono). È la scheda «Salute» della pagina Agenti:
 * il titolo lo mette la pagina.
 */
export function FleetView() {
  const interval = useLivePollInterval(REFRESH_MS);
  const fleet = useGetFleet({ query: { queryKey: getGetFleetQueryKey(), refetchInterval: interval } });
  const activity = useAgentActivity();
  const [filter, setFilter] = useState<FleetFilter>("all");
  const [appFilter, setAppFilter] = useState<string>(ALL_APPS);

  const data = fleet.data;
  const apps = useMemo(() => {
    const byId = new Map<number, string>();
    for (const a of data?.agents ?? []) byId.set(a.appId, a.appName);
    return [...byId.entries()].sort((a, b) => a[1].localeCompare(b[1], "it"));
  }, [data]);
  const visible = useMemo(
    () => filterFleet(data?.agents ?? [], filter, appFilter === ALL_APPS ? null : Number(appFilter)),
    [data, filter, appFilter],
  );
  const s = data?.summary;

  if (fleet.isError) {
    return <p className="text-sm text-danger">Impossibile caricare la salute degli agenti: {apiErrorMessage(fleet.error)}</p>;
  }
  if (!data || !s) {
    return (
      <div className="space-y-2">
        {Array.from({ length: 4 }, (_, i) => (
          <Skeleton key={i} className="h-12 w-full" />
        ))}
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <FleetPolicyCard policy={data.policy} />

      <div className="grid grid-cols-2 gap-4 lg:grid-cols-5">
        <Stat label="Agenti" value={s.agents} hint={`${s.working} in lavoro · ${s.waitingUser} aspettano te`} />
        <Stat label="Falliscono" value={s.failing} hint={`${s.degraded} rallentati`} />
        <Stat label="Sani" value={s.healthy} hint={`${s.off} spenti`} />
        <Stat label="Run in corso" value={s.runningRuns} hint={`${s.pendingRuns} in coda`} />
        <Stat
          label="Ultime 24 ore"
          value={`${s.succeeded24h + s.failed24h} run`}
          hint={`${s.failed24h} fallite · ${formatUsd(s.cost24hUsd)}`}
        />
      </div>

      <div className="flex flex-wrap gap-3">
        <Select value={filter} onValueChange={(v) => setFilter(v as FleetFilter)}>
          <SelectTrigger className="w-44" aria-label="Filtra per salute">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {Object.entries(FLEET_FILTER_LABELS).map(([value, label]) => (
              <SelectItem key={value} value={value}>
                {label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Select value={appFilter} onValueChange={setAppFilter}>
          <SelectTrigger className="w-48" aria-label="Filtra per app">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ALL_APPS}>Tutte le app</SelectItem>
            {apps.map(([id, name]) => (
              <SelectItem key={id} value={String(id)}>
                {name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      <Card>
        <CardContent className="p-0">
          {visible.length === 0 ? (
            <EmptyState bare>
              {data.agents.length === 0 ? "Nessun agente ancora." : "Nessun agente corrisponde ai filtri."}
            </EmptyState>
          ) : (
            <>
              {/* Telefono: una scheda per agente, con gli stessi dati della tabella */}
              <ul className="divide-y md:hidden">
                {visible.map((a) => (
                  <li key={a.agentId} className="relative space-y-3 p-4">
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        {/* Il link copre tutta la scheda (after:inset-0) */}
                        <Link href={`/agents/${a.agentId}`} className="break-words font-medium after:absolute after:inset-0 hover:underline">
                          {a.name}
                        </Link>
                        <p className="text-xs text-muted-foreground">{a.appName}</p>
                      </div>
                      <AgentActivityLed activity={activity.byAgent.get(a.agentId)} className="shrink-0" />
                    </div>
                    <div className="space-y-1">
                      <FleetHealthInfo agent={a} wrap />
                    </div>
                    <dl className="grid grid-cols-2 gap-x-4 gap-y-2">
                      <Fact label="In corso · in coda" mono>
                        {runsNowText(a)}
                      </Fact>
                      <Fact label="Successo" mono>
                        {formatSuccessRate(a.successRate)}
                      </Fact>
                      <Fact label="Ultime 24 ore">{finishedRunsText(a)}</Fact>
                      <Fact label="Durata media" mono>
                        {formatDuration(a.avgDurationMs)}
                      </Fact>
                      <Fact label="Costo 24 h" mono>
                        {fleetCostText(a)}
                      </Fact>
                      <Fact label="Ultima run">{lastRunText(a)}</Fact>
                    </dl>
                  </li>
                ))}
              </ul>

              <div className="hidden md:block">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead className="pl-4">Agente</TableHead>
                      <TableHead>Salute</TableHead>
                      <TableHead>Attività</TableHead>
                      <TableHead className="text-right">In corso · coda</TableHead>
                      <TableHead>Ultime 24 ore</TableHead>
                      <TableHead className="text-right">Successo</TableHead>
                      <TableHead className="hidden text-right lg:table-cell">Durata media</TableHead>
                      <TableHead className="hidden text-right lg:table-cell">Costo 24 h</TableHead>
                      <TableHead className="hidden pr-4 text-right xl:table-cell">Ultima run</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {visible.map((a) => (
                      <TableRow key={a.agentId} className="relative align-top">
                        <TableCell className="pl-4">
                          {/* Il link copre tutta la riga (after:inset-0) */}
                          <Link href={`/agents/${a.agentId}`} className="font-medium after:absolute after:inset-0 hover:underline">
                            {a.name}
                          </Link>
                          <p className="text-xs text-muted-foreground">{a.appName}</p>
                        </TableCell>
                        <TableCell className="max-w-xs">
                          <FleetHealthInfo agent={a} />
                        </TableCell>
                        <TableCell className="whitespace-nowrap">
                          <AgentActivityLed activity={activity.byAgent.get(a.agentId)} />
                        </TableCell>
                        <TableCell className="whitespace-nowrap text-right font-mono tabular-nums">{runsNowText(a)}</TableCell>
                        <TableCell className="whitespace-nowrap text-muted-foreground">{finishedRunsText(a)}</TableCell>
                        <TableCell className="whitespace-nowrap text-right font-mono tabular-nums">{formatSuccessRate(a.successRate)}</TableCell>
                        <TableCell className="hidden whitespace-nowrap text-right font-mono tabular-nums lg:table-cell">
                          {formatDuration(a.avgDurationMs)}
                        </TableCell>
                        <TableCell className="hidden whitespace-nowrap text-right font-mono tabular-nums lg:table-cell">
                          {fleetCostText(a)}
                        </TableCell>
                        <TableCell className="hidden whitespace-nowrap pr-4 text-right text-muted-foreground xl:table-cell">
                          {lastRunText(a)}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            </>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
