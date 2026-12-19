import { useMemo, useState } from "react";
import { Link, useLocation, useSearch } from "wouter";
import {
  type ListRunsParams,
  type Run,
  RunStatus,
  getListAgentsQueryKey,
  getListRunsQueryKey,
  useListAgents,
  useListRuns,
} from "@workspace/api-client-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { EmptyState } from "@/components/empty-state";
import { PageHeader } from "@/components/layout/page-header";
import { ListCard, ListCards } from "@/components/list-card";
import { RUN_STATUS_LABELS, RunStatusBadge } from "@/components/run-status-badge";
import { listRefetchInterval } from "@/components/runs/run-queries";
import { useLiveConnected } from "@/components/live/live-updates";
import { livePollInterval } from "@/lib/live-updates";
import { apiErrorMessage } from "@/lib/api-errors";
import { formatDuration, formatRelative } from "@/lib/format";
import { cn } from "@/lib/utils";

const ALL = "all";
const PAGE_SIZE = 50;

export default function RunsPage() {
  // I filtri stanno nell'URL (?agentId=&status=): la scheda agente linka qui già filtrata.
  const search = new URLSearchParams(useSearch());
  const [, navigate] = useLocation();
  const agentFilter = search.get("agentId") ?? ALL;
  const statusFilter = search.get("status") ?? ALL;

  const setFilter = (key: "agentId" | "status", value: string) => {
    const next = new URLSearchParams(search);
    if (value === ALL) next.delete(key);
    else next.set(key, value);
    const query = next.toString();
    navigate(query ? `/runs?${query}` : "/runs", { replace: true });
  };

  const hasFilters = agentFilter !== ALL || statusFilter !== ALL;

  // Paginazione a cursore: la pila contiene i `before` delle pagine già percorse (vuota = prima pagina).
  // Si azzera al cambio dei filtri.
  const filterKey = `${agentFilter}|${statusFilter}`;
  const [cursorState, setCursorState] = useState<{ filterKey: string; stack: number[] }>({ filterKey, stack: [] });
  const stack = cursorState.filterKey === filterKey ? cursorState.stack : [];
  const before = stack.length ? stack[stack.length - 1] : undefined;

  const params: ListRunsParams = {
    ...(agentFilter !== ALL ? { agentId: Number(agentFilter) } : {}),
    ...(statusFilter !== ALL ? { status: statusFilter as RunStatus } : {}),
    limit: PAGE_SIZE,
    ...(before !== undefined ? { before } : {}),
  };
  const live = useLiveConnected();
  const runs = useListRuns(params, {
    query: {
      queryKey: getListRunsQueryKey(params),
      // Aggiornamento automatico solo sulla prima pagina (con il flusso in tempo reale, polling lento).
      refetchInterval: (query) =>
        before === undefined ? livePollInterval(listRefetchInterval(query.state.data), live) : false,
    },
  });
  const lastId = runs.data?.length ? runs.data[runs.data.length - 1]!.id : undefined;
  const hasOlder = (runs.data?.length ?? 0) >= PAGE_SIZE && lastId !== undefined;
  const goOlder = () => {
    if (lastId !== undefined) setCursorState({ filterKey, stack: [...stack, lastId] });
  };
  const goNewer = () => setCursorState({ filterKey, stack: stack.slice(0, -1) });
  const agents = useListAgents(undefined, { query: { queryKey: getListAgentsQueryKey() } });

  const sortedAgents = useMemo(
    () => [...(agents.data ?? [])].sort((a, b) => a.name.localeCompare(b.name, "it")),
    [agents.data],
  );
  const agentNames = useMemo(() => new Map(sortedAgents.map((a) => [a.id, a.name])), [sortedAgents]);
  const agentName = (run: Run) => agentNames.get(run.agentId) ?? `Agente #${run.agentId}`;
  // Con delle righe da mostrare, sotto i 768 px al posto della tabella c'è l'elenco di schede.
  const rows = !runs.isError && !runs.isLoading ? (runs.data ?? []) : [];

  return (
    <div className="mx-auto max-w-screen-2xl space-y-6">
      <PageHeader title="Run" description="Le esecuzioni degli agenti, dalla più recente." />

      <div className="flex flex-wrap gap-3">
        <Select value={agentFilter} onValueChange={(value) => setFilter("agentId", value)}>
          <SelectTrigger className="w-56" aria-label="Filtra per agente">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ALL}>Tutti gli agenti</SelectItem>
            {sortedAgents.map((agent) => (
              <SelectItem key={agent.id} value={String(agent.id)}>
                {agent.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Select value={statusFilter} onValueChange={(value) => setFilter("status", value)}>
          <SelectTrigger className="w-44" aria-label="Filtra per stato">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ALL}>Tutti gli stati</SelectItem>
            {Object.values(RunStatus).map((status) => (
              <SelectItem key={status} value={status}>
                {RUN_STATUS_LABELS[status]}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      {rows.length > 0 && (
        <ListCards label="Run">
          {rows.map((run) => (
            <ListCard
              key={run.id}
              href={`/runs/${run.id}`}
              title={
                <>
                  <span className="font-mono tabular-nums text-muted-foreground">#{run.id}</span> {agentName(run)}
                </>
              }
              status={<RunStatusBadge status={run.status} />}
              fields={[
                { label: "Input", value: <span className="line-clamp-2">{run.input || "—"}</span> },
                { label: "Durata", value: formatDuration(run.durationMs), mono: true },
                { label: "Avviata", value: formatRelative(run.createdAt) },
              ]}
            />
          ))}
        </ListCards>
      )}
      <Card className={cn(rows.length > 0 && "hidden md:block")}>
        <CardContent className="p-0">
          {runs.isError ? (
            <p className="p-6 text-sm text-danger">Impossibile caricare le run: {apiErrorMessage(runs.error)}</p>
          ) : runs.isLoading ? (
            <div className="space-y-2 p-4">
              {Array.from({ length: 4 }, (_, i) => (
                <Skeleton key={i} className="h-10 w-full" />
              ))}
            </div>
          ) : !runs.data?.length ? (
            <EmptyState bare>
              {hasFilters ? "Nessuna run corrisponde ai filtri." : "Nessuna run ancora: si lanciano dalla scheda di un agente."}
            </EmptyState>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="w-16 pl-4">#</TableHead>
                  <TableHead>Agente</TableHead>
                  <TableHead>Stato</TableHead>
                  <TableHead className="hidden md:table-cell">Input</TableHead>
                  <TableHead className="text-right">Durata</TableHead>
                  <TableHead className="hidden pr-4 text-right sm:table-cell">Avviata</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {runs.data.map((run) => (
                  <TableRow key={run.id} className="relative">
                    <TableCell className="pl-4 font-mono tabular-nums text-muted-foreground">
                      {/* Il link copre tutta la riga (after:inset-0) */}
                      <Link href={`/runs/${run.id}`} className="after:absolute after:inset-0 hover:underline">
                        {run.id}
                      </Link>
                    </TableCell>
                    <TableCell className="font-medium">{agentName(run)}</TableCell>
                    <TableCell>
                      <RunStatusBadge status={run.status} />
                    </TableCell>
                    <TableCell className="hidden max-w-xs truncate text-muted-foreground md:table-cell">
                      {run.input || "—"}
                    </TableCell>
                    <TableCell className="whitespace-nowrap text-right font-mono tabular-nums">
                      {formatDuration(run.durationMs)}
                    </TableCell>
                    <TableCell className="hidden whitespace-nowrap pr-4 text-right text-muted-foreground sm:table-cell">
                      {formatRelative(run.createdAt)}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>

      {(stack.length > 0 || hasOlder) && (
        <div className="flex items-center justify-between">
          <Button variant="outline" size="sm" onClick={goNewer} disabled={stack.length === 0}>
            Più recenti
          </Button>
          <span className="text-xs text-muted-foreground">Pagina {stack.length + 1}</span>
          <Button variant="outline" size="sm" onClick={goOlder} disabled={!hasOlder}>
            Precedenti
          </Button>
        </div>
      )}
    </div>
  );
}
