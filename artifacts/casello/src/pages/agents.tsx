import { useMemo, useState } from "react";
import { usePanelSubject } from "@/components/panel/panel-context";
import { Link, useLocation, useSearch } from "wouter";
import { Plus } from "lucide-react";
import {
  type Agent,
  type AgentModelDeprecation,
  type AgentStatus,
  type App,
  getGetDashboardStatsQueryKey,
  getGetFleetQueryKey,
  getListAgentsQueryKey,
  getListAgentModelDeprecationsQueryKey,
  getListAppsQueryKey,
  useGetDashboardStats,
  useGetFleet,
  useListAgentModelDeprecations,
  useListAgents,
  useListApps,
} from "@workspace/api-client-react";
import { LedDot } from "@/components/brand/led";
import { LuciusButton } from "@/components/characters/lucius-button";
import { EmptyState } from "@/components/empty-state";
import { FleetView } from "@/components/fleet/fleet-view";
import { PageHeader } from "@/components/layout/page-header";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { AgentCreateDialog } from "@/components/agents/agent-create-dialog";
import { AgentDeprecationBadge } from "@/components/ai/agent-deprecation-badge";
import { ModelDeprecationBadge } from "@/components/ai/model-deprecation-badge";
import { AgentRoleBadge } from "@/components/agents/agent-role-badge";
import { AgentActivityLed } from "@/components/agents/agent-activity-led";
import { useAgentActivity } from "@/components/live/live-updates";
import { AGENT_STATUS_LABELS, StatusBadge } from "@/components/status-badge";
import { type AgentsTab, agentsTabFromSearch, agentsTabHref, healthTabAlert } from "@/lib/agents-tabs";
import { apiErrorMessage } from "@/lib/api-errors";
import { formatRelative } from "@/lib/format";

const ALL = "all";
type StatusFilter = AgentStatus | typeof ALL;

/** Modello dell'agente con l'avviso del catalogo (ritirato o in dismissione): uguale in tabella e nelle schede del telefono. */
function AgentModelInfo({ agent, deprecation }: { agent: Agent; deprecation: AgentModelDeprecation | undefined }) {
  return (
    <div className="flex flex-wrap items-center gap-2 font-mono text-xs text-muted-foreground">
      {agent.aiModelId === null ? (
        <span className="text-accent-text">nessun modello</span>
      ) : (
        <span className="min-w-0 break-words">{agent.model}</span>
      )}
      {deprecation ? (
        <AgentDeprecationBadge item={deprecation} href={`/agents/${agent.id}`} />
      ) : (
        <ModelDeprecationBadge aiModelId={agent.aiModelId} href={`/agents/${agent.id}`} />
      )}
    </div>
  );
}

interface AgentsListProps {
  /** Le app in ordine di nome: le legge la pagina, che le usa anche per «Nuovo agente». */
  apps: App[];
  appsLoading: boolean;
  appFilter: string;
  onAppFilter: (value: string) => void;
  statusFilter: StatusFilter;
  onStatusFilter: (value: StatusFilter) => void;
  onCreate: () => void;
}

/** Scheda «Elenco»: filtri e agenti (tabella da md in su, una scheda per agente sul telefono). */
function AgentsList({ apps, appsLoading, appFilter, onAppFilter, statusFilter, onStatusFilter, onCreate }: AgentsListProps) {
  const appId = appFilter === ALL ? undefined : Number(appFilter);
  const params = appId ? { appId } : undefined;
  const agents = useListAgents(params, { query: { queryKey: getListAgentsQueryKey(params) } });
  const activity = useAgentActivity();
  // Avvisi del catalogo (modello ritirato o in dismissione entro 30 giorni) con il sostituto proposto
  const deprecations = useListAgentModelDeprecations({ query: { queryKey: getListAgentModelDeprecationsQueryKey() } });
  const deprecationByAgent = useMemo(
    () => new Map((deprecations.data?.items ?? []).map((item) => [item.agentId, item])),
    [deprecations.data],
  );

  const appNames = useMemo(() => new Map(apps.map((app) => [app.id, app.name])), [apps]);
  const appName = (agent: Agent) => appNames.get(agent.appId) ?? `App #${agent.appId}`;
  // Il filtro per app lo fa l'API, quello per stato si applica qui.
  const visible = useMemo(
    () =>
      (agents.data ?? [])
        .filter((agent) => statusFilter === ALL || agent.status === statusFilter)
        .sort((a, b) => a.name.localeCompare(b.name, "it")),
    [agents.data, statusFilter],
  );
  const noApps = apps.length === 0 && !appsLoading;
  const noAgents = (agents.data?.length ?? 0) === 0;

  return (
    <>
      <div className="flex flex-wrap gap-3">
        <Select value={appFilter} onValueChange={onAppFilter}>
          <SelectTrigger className="w-48" aria-label="Filtra per app">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ALL}>Tutte le app</SelectItem>
            {apps.map((app) => (
              <SelectItem key={app.id} value={String(app.id)}>
                {app.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Select value={statusFilter} onValueChange={(value) => onStatusFilter(value as StatusFilter)}>
          <SelectTrigger className="w-40" aria-label="Filtra per stato">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ALL}>Tutti gli stati</SelectItem>
            {Object.entries(AGENT_STATUS_LABELS).map(([value, label]) => (
              <SelectItem key={value} value={value}>
                {label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      <Card>
        <CardContent className="p-0">
          {agents.isError ? (
            <p className="p-6 text-sm text-danger">Impossibile caricare gli agenti: {apiErrorMessage(agents.error)}</p>
          ) : agents.isLoading ? (
            <div className="space-y-2 p-4">
              {Array.from({ length: 3 }, (_, i) => (
                <Skeleton key={i} className="h-10 w-full" />
              ))}
            </div>
          ) : visible.length === 0 ? (
            noApps ? (
              <EmptyState
                bare
                action={
                  <Button asChild variant="outline" size="sm">
                    <Link href="/apps">Vai alle app</Link>
                  </Button>
                }
              >
                Per creare un agente serve prima un'app.
              </EmptyState>
            ) : noAgents ? (
              <EmptyState
                bare
                action={
                  <Button variant="outline" size="sm" onClick={onCreate}>
                    <Plus />
                    Crea il primo agente
                  </Button>
                }
              >
                Nessun agente ancora.
              </EmptyState>
            ) : (
              <EmptyState bare>Nessun agente corrisponde ai filtri.</EmptyState>
            )
          ) : (
            <>
              {/* Telefono: una scheda per agente, con gli stessi dati della tabella */}
              <ul className="divide-y md:hidden">
                {visible.map((agent) => (
                  <li key={agent.id} className="relative space-y-3 p-4">
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        {/* Il link copre tutta la scheda (after:inset-0) */}
                        <Link href={`/agents/${agent.id}`} className="break-words font-medium after:absolute after:inset-0 hover:underline">
                          {agent.name}
                        </Link>
                        <p className="text-xs text-muted-foreground">{appName(agent)}</p>
                      </div>
                      <StatusBadge kind="agent" status={agent.status} className="shrink-0" />
                    </div>
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                      <AgentRoleBadge agent={agent} />
                      <AgentActivityLed activity={activity.byAgent.get(agent.id)} />
                    </div>
                    <AgentModelInfo agent={agent} deprecation={deprecationByAgent.get(agent.id)} />
                    <p className="text-xs text-muted-foreground">Aggiornato {formatRelative(agent.updatedAt)}</p>
                  </li>
                ))}
              </ul>

              <div className="hidden md:block">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead className="pl-4">Nome</TableHead>
                      <TableHead>App</TableHead>
                      <TableHead>Ruolo</TableHead>
                      <TableHead>Modello</TableHead>
                      <TableHead>Attività</TableHead>
                      <TableHead>Stato</TableHead>
                      <TableHead className="hidden pr-4 text-right lg:table-cell">Aggiornato</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {visible.map((agent) => (
                      <TableRow key={agent.id} className="relative">
                        <TableCell className="pl-4 font-medium">
                          {/* Il link copre tutta la riga (after:inset-0) */}
                          <Link href={`/agents/${agent.id}`} className="after:absolute after:inset-0 hover:underline">
                            {agent.name}
                          </Link>
                        </TableCell>
                        <TableCell className="text-muted-foreground">{appName(agent)}</TableCell>
                        <TableCell>
                          <AgentRoleBadge agent={agent} />
                        </TableCell>
                        <TableCell>
                          <AgentModelInfo agent={agent} deprecation={deprecationByAgent.get(agent.id)} />
                        </TableCell>
                        <TableCell className="whitespace-nowrap">
                          <AgentActivityLed activity={activity.byAgent.get(agent.id)} />
                        </TableCell>
                        <TableCell>
                          <StatusBadge kind="agent" status={agent.status} />
                        </TableCell>
                        <TableCell className="hidden whitespace-nowrap pr-4 text-right text-muted-foreground lg:table-cell">
                          {formatRelative(agent.updatedAt)}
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
    </>
  );
}

/**
 * Pagina «Agenti» con due schede: «Elenco» (gli agenti configurati) e «Salute» (la vecchia «Flotta»). La scheda aperta
 * sta nell'indirizzo (`/agents` = Elenco, `/agents?scheda=salute` = Salute) e ogni scheda monta le sue query solo
 * quando è aperta.
 */
export default function AgentsPage() {
  usePanelSubject({ lucius: { kind: "character", subjectType: "area_agents", subjectId: null, title: "Area Agenti" } });
  const search = useSearch();
  const [, navigate] = useLocation();
  const tab = agentsTabFromSearch(search);

  // I filtri dell'Elenco stanno qui: restano cambiando scheda e l'app scelta preseleziona «Nuovo agente».
  const [appFilter, setAppFilter] = useState<string>(ALL);
  const [statusFilter, setStatusFilter] = useState<StatusFilter>(ALL);
  const [createKey, setCreateKey] = useState(0);
  const [createOpen, setCreateOpen] = useState(false);

  const apps = useListApps({ query: { queryKey: getListAppsQueryKey() } });
  const sortedApps = useMemo(
    () => [...(apps.data ?? [])].sort((a, b) => a.name.localeCompare(b.name, "it")),
    [apps.data],
  );
  const hasApps = sortedApps.length > 0;

  // LED della linguetta «Salute», senza chiamate in più: la pausa viene dalle statistiche che la barra in alto già
  // rilegge ogni 30 s (qui si ascolta soltanto), gli agenti che falliscono dalla flotta che la scheda «Salute» legge
  // quando è aperta (a scheda chiusa quel numero non è aggiornato e non si usa).
  const stats = useGetDashboardStats({ query: { queryKey: getGetDashboardStatsQueryKey(), staleTime: Infinity } });
  const fleet = useGetFleet({ query: { queryKey: getGetFleetQueryKey(), enabled: false } });
  const healthAlert = healthTabAlert({
    fleetPaused: stats.data?.fleetPaused,
    failing: tab === "health" ? fleet.data?.summary.failing : null,
  });

  const openCreate = () => {
    setCreateKey((key) => key + 1);
    setCreateOpen(true);
  };

  return (
    <div className="mx-auto max-w-screen-2xl space-y-6">
      <PageHeader
        title="Agenti"
        description="Gli agenti configurati sulle app: nell'Elenco istruzioni, modello e stato, in Salute l'andamento delle ultime 24 ore e le regole di coordinamento comuni."
        actions={
          <>
            <LuciusButton />
            <Button onClick={openCreate} disabled={!hasApps} title={hasApps ? undefined : "Registra prima un'app"}>
              <Plus />
              Nuovo agente
            </Button>
          </>
        }
      />

      {/* Cambiare scheda sostituisce l'indirizzo: la cronologia non si riempie */}
      <Tabs value={tab} onValueChange={(value) => navigate(agentsTabHref(value as AgentsTab, search), { replace: true })}>
        <TabsList>
          <TabsTrigger value="list">Elenco</TabsTrigger>
          <TabsTrigger value="health" className="gap-2" title={healthAlert ?? undefined}>
            Salute
            {healthAlert && (
              <>
                <LedDot state="ko" />
                <span className="sr-only">: {healthAlert}</span>
              </>
            )}
          </TabsTrigger>
        </TabsList>
        <TabsContent value="list" className="mt-6 space-y-6">
          <AgentsList
            apps={sortedApps}
            appsLoading={apps.isLoading}
            appFilter={appFilter}
            onAppFilter={setAppFilter}
            statusFilter={statusFilter}
            onStatusFilter={setStatusFilter}
            onCreate={openCreate}
          />
        </TabsContent>
        <TabsContent value="health" className="mt-6">
          <FleetView />
        </TabsContent>
      </Tabs>

      <AgentCreateDialog
        key={createKey}
        open={createOpen}
        onOpenChange={setCreateOpen}
        apps={sortedApps}
        defaultAppId={appFilter === ALL ? undefined : Number(appFilter)}
      />
    </div>
  );
}
