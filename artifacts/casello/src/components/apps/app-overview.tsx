import { Link } from "wouter";
import {
  type App,
  getListPendingActionsQueryKey,
  getListTeamInstancesQueryKey,
  useListPendingActions,
  useListTeamInstances,
} from "@workspace/api-client-react";
import { ACTION_KIND_LABELS } from "@/components/actions/plan-proposal";
import { LedDot } from "@/components/brand/led";
import { EmptyState } from "@/components/empty-state";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { formatRelative } from "@/lib/format";
import { TEAM_STATUS_LABELS } from "@/components/teams/team-status";

const PENDING = { status: "pending" } as const;
const TEAM_LED = { draft: "idle", active: "ok", closed: "idle" } as const;

/** Panoramica dell'App: le squadre che ci lavorano e le voci che aspettano una decisione, che prima qui mancavano. */
export function AppOverview({ app }: { app: App }) {
  const teamParams = { appId: app.id };
  const teams = useListTeamInstances(teamParams, { query: { queryKey: getListTeamInstancesQueryKey(teamParams) } });
  const pending = useListPendingActions(PENDING, {
    query: { queryKey: getListPendingActionsQueryKey(PENDING), refetchInterval: 30_000 },
  });
  const openTeams = (teams.data ?? []).filter((t) => t.status !== "closed");
  const actions = (pending.data?.actions ?? []).filter((a) => a.app?.id === app.id).sort((a, b) => a.number - b.number);

  return (
    <div className="grid gap-6 lg:grid-cols-2">
      <Card>
        <CardHeader>
          <CardTitle className="text-base">Squadre</CardTitle>
          <CardDescription>Le squadre non chiuse che lavorano su questa App.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          {teams.isLoading ? (
            <Skeleton className="h-10 w-full" />
          ) : teams.isError ? (
            <p className="text-sm text-danger">Impossibile caricare le squadre.</p>
          ) : openTeams.length === 0 ? (
            <EmptyState
              bare
              action={
                <Button asChild variant="outline" size="sm">
                  <Link href="/teams">Apri le Squadre</Link>
                </Button>
              }
            >
              Nessuna squadra al lavoro su questa App.
            </EmptyState>
          ) : (
            openTeams.map((t) => (
              <div key={t.id} className="flex items-start gap-3">
                <LedDot state={TEAM_LED[t.status]} className="mt-1.5" />
                <div className="min-w-0 flex-1">
                  <Link href={`/teams/${t.id}`} className="break-words text-sm font-medium hover:underline">
                    {t.name}
                  </Link>
                  <p className="break-words text-xs text-muted-foreground">
                    {TEAM_STATUS_LABELS[t.status]} · {t.ref.title}
                    {t.lastTurnAt ? ` · ultimo turno del capo ${formatRelative(t.lastTurnAt)}` : ""}
                  </p>
                </div>
              </div>
            ))
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Da confermare</CardTitle>
          <CardDescription>Le voci di questa App che aspettano una tua decisione.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          {pending.isLoading ? (
            <Skeleton className="h-10 w-full" />
          ) : pending.isError ? (
            <p className="text-sm text-danger">Impossibile caricare le voci da confermare.</p>
          ) : actions.length === 0 ? (
            <EmptyState bare>Niente da confermare per questa App.</EmptyState>
          ) : (
            <>
              {actions.map((a) => (
                <div key={a.number} className="flex items-start gap-3">
                  <LedDot state="ask" className="mt-1.5" />
                  <div className="min-w-0 flex-1">
                    <p className="break-words text-sm">
                      <span className="font-mono tabular-nums">#{a.number}</span> · {a.summary}
                    </p>
                    <p className="text-xs text-muted-foreground">
                      {ACTION_KIND_LABELS[a.kind]} · in coda {formatRelative(a.createdAt)}
                    </p>
                  </div>
                </div>
              ))}
              <Button asChild variant="outline" size="sm">
                <Link href="/pending-actions">Apri Da confermare</Link>
              </Button>
            </>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
