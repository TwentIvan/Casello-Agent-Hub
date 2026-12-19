import { Link, useLocation, useParams, useSearch } from "wouter";
import { usePanelSubject } from "@/components/panel/panel-context";
import { MessagesSquare } from "lucide-react";
import { ApiError, getGetAppQueryKey, useGetApp } from "@workspace/api-client-react";
import { LuciusButton } from "@/components/characters/lucius-button";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { AgentModelsCard } from "@/components/apps/agent-models-card";
import { AnalysesCard } from "@/components/apps/analyses-card";
import { AppSourcesCard } from "@/components/apps/app-sources-card";
import { BugReportsCard } from "@/components/apps/bug-reports-card";
import { BotNamesCard } from "@/components/apps/bot-names-card";
import { PageActionsCard } from "@/components/apps/page-actions-card";
import { AppArchitectureCard } from "@/components/apps/app-architecture-card";
import { FirstDeployCard } from "@/components/apps/first-deploy-card";
import { ReleaseTestCard } from "@/components/apps/release-test-card";
import { EvolutionCard } from "@/components/apps/evolution-card";
import { ToolCatalog } from "@/components/apps/tool-catalog";
import { AppOverview } from "@/components/apps/app-overview";
import { PageHeader } from "@/components/layout/page-header";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { readTab, tabHref } from "@/lib/tab-param";
import { StatusBadge } from "@/components/status-badge";
import { apiErrorMessage } from "@/lib/api-errors";
import { usePageCrumbs } from "@/components/layout/page-crumbs";
import { SECTION_LABELS } from "@/lib/crumbs";

function Field({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="truncate font-mono text-sm">{value}</dd>
    </div>
  );
}

/** Le schede della scheda App: la prima è quella senza parametro nell'indirizzo (`/apps/3?scheda=codice`). */
const APP_TABS = ["panoramica", "strumenti", "codice", "evoluzione", "plugin"] as const;
type AppTab = (typeof APP_TABS)[number];
const APP_TAB_LABELS: Record<AppTab, string> = {
  panoramica: "Panoramica",
  strumenti: "Strumenti e agenti",
  codice: "Codice",
  evoluzione: "Evoluzione e rilascio",
  plugin: "Plugin",
};
// Tutte le schede restano montate (le carte tengono le modifiche non salvate cambiando scheda): la scheda chiusa è nascosta
const PANEL = "space-y-6 data-[state=inactive]:hidden";

export default function AppDetailPage() {
  const params = useParams<{ id: string }>();
  const appId = Number(params.id);
  const validId = Number.isInteger(appId) && appId > 0;
  const app = useGetApp(appId, { query: { queryKey: getGetAppQueryKey(appId), enabled: validId } });
  const search = useSearch();
  const [location, navigate] = useLocation();
  const tab = readTab(search, APP_TABS);

  usePanelSubject({ lucius: app.data ? { kind: "plan", appId } : null });

  usePageCrumbs(app.data ? [{ label: SECTION_LABELS.apps, href: "/apps" }, { label: app.data.name }] : null);
  const notFound = !validId || (app.error instanceof ApiError && app.error.status === 404);

  return (
    <div className="mx-auto max-w-screen-2xl space-y-6">
      {notFound ? (
        <p className="text-sm text-muted-foreground">App non trovata.</p>
      ) : app.isError ? (
        <p className="text-sm text-danger">Impossibile caricare l'app: {apiErrorMessage(app.error)}</p>
      ) : !app.data ? (
        <Skeleton className="h-24 w-full" />
      ) : (
        <>
          <PageHeader
            title={app.data.name}
            meta={<StatusBadge kind="app" status={app.data.status} />}
            description={app.data.description || undefined}
            actions={
              <>
                <LuciusButton />
                <Button variant="outline" size="sm" asChild>
                  <Link href={`/apps/${appId}/plan`}>
                    <MessagesSquare />
                    Piano e chat
                  </Link>
                </Button>
              </>
            }
          />
          <Tabs
            value={tab}
            // La scheda sta nell'indirizzo, senza riempire la cronologia a ogni clic
            onValueChange={(next) => navigate(tabHref(location, search, next as AppTab, APP_TABS), { replace: true })}
            className="space-y-6"
          >
            <TabsList className="h-auto max-w-full flex-wrap justify-start">
              {APP_TABS.map((value) => (
                <TabsTrigger key={value} value={value}>
                  {APP_TAB_LABELS[value]}
                </TabsTrigger>
              ))}
            </TabsList>
            <TabsContent value="panoramica" forceMount className={PANEL}>
              <dl className="grid gap-3 sm:grid-cols-3">
                <Field label="Slug" value={app.data.slug} />
                <Field label="Base URL" value={app.data.baseUrl} />
                <Field label="Indirizzo interno" value={app.data.internalBaseUrl || "—"} />
              </dl>
              <FirstDeployCard app={app.data} />
              <AppOverview app={app.data} />
            </TabsContent>
            <TabsContent value="strumenti" forceMount className={PANEL}>
              <ToolCatalog appId={appId} />
              <AgentModelsCard appId={appId} />
            </TabsContent>
            <TabsContent value="codice" forceMount className={PANEL}>
              <AppSourcesCard app={app.data} />
              <AppArchitectureCard app={app.data} />
              <AnalysesCard app={app.data} />
            </TabsContent>
            <TabsContent value="evoluzione" forceMount className={PANEL}>
              <EvolutionCard app={app.data} />
              <ReleaseTestCard app={app.data} />
            </TabsContent>
            <TabsContent value="plugin" forceMount className={PANEL}>
              <BugReportsCard app={app.data} />
              <BotNamesCard app={app.data} />
              <PageActionsCard app={app.data} />
            </TabsContent>
          </Tabs>
        </>
      )}
    </div>
  );
}
