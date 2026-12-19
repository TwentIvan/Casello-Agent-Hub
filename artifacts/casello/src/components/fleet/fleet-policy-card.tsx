import { useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  type FleetPolicy,
  getGetDashboardStatsQueryKey,
  getGetFleetQueryKey,
  usePauseFleet,
  useResumeFleet,
  useUpdateFleetPolicy,
} from "@workspace/api-client-react";
import { Led } from "@/components/brand/led";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { useToast } from "@/hooks/use-toast";
import { apiErrorMessage } from "@/lib/api-errors";
import { formatRelative } from "@/lib/format";
import { FLEET_LIMITS, fleetLimitsError } from "@/lib/fleet";

/** Politica comune: pausa centrale e limiti di concorrenza delle run. */
export function FleetPolicyCard({ policy }: { policy: FleetPolicy }) {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const [total, setTotal] = useState(String(policy.maxRunningRuns));
  const [perAgent, setPerAgent] = useState(String(policy.maxRunningPerAgent));
  const [pauseOpen, setPauseOpen] = useState(false);
  const [reason, setReason] = useState("");

  useEffect(() => {
    setTotal(String(policy.maxRunningRuns));
    setPerAgent(String(policy.maxRunningPerAgent));
  }, [policy.maxRunningRuns, policy.maxRunningPerAgent]);

  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: getGetFleetQueryKey() });
    void queryClient.invalidateQueries({ queryKey: getGetDashboardStatsQueryKey() });
  };
  const onError = (error: unknown) =>
    toast({ variant: "destructive", title: "Operazione non riuscita", description: apiErrorMessage(error) });
  const save = useUpdateFleetPolicy({
    mutation: {
      onSuccess: () => {
        refresh();
        toast({ title: "Limiti salvati" });
      },
      onError,
    },
  });
  const pause = usePauseFleet({
    mutation: {
      onSuccess: () => {
        refresh();
        setPauseOpen(false);
        setReason("");
      },
      onError,
    },
  });
  const resume = useResumeFleet({ mutation: { onSuccess: refresh, onError } });

  const totalN = Number(total);
  const perAgentN = Number(perAgent);
  const limitsError = total === "" || perAgent === "" ? "Indica entrambi i limiti" : fleetLimitsError(totalN, perAgentN);
  const changed = totalN !== policy.maxRunningRuns || perAgentN !== policy.maxRunningPerAgent;

  return (
    <Card>
      <CardHeader>
        <CardTitle>Coordinamento</CardTitle>
        <CardDescription>Regole comuni a tutte le run degli agenti: valgono per ogni App e per ogni utente.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-6">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0 space-y-1">
            <Led state={policy.paused ? "ko" : "ok"} label={policy.paused ? "Flotta in pausa" : "Flotta in funzione"} />
            {policy.paused ? (
              <p className="text-sm text-muted-foreground">
                {policy.pausedByName ? `Messa in pausa da ${policy.pausedByName}` : "Messa in pausa"}
                {policy.pausedAt ? ` ${formatRelative(policy.pausedAt)}` : ""}
                {policy.pauseReason ? `: ${policy.pauseReason}` : ""}. Le run nuove restano in coda e gli inneschi non scattano.
              </p>
            ) : (
              <p className="text-sm text-muted-foreground">Le run partono appena c'è posto nei limiti.</p>
            )}
          </div>
          {policy.paused ? (
            <Button onClick={() => resume.mutate()} disabled={resume.isPending}>
              Riprendi la flotta
            </Button>
          ) : (
            <Button variant="secondary" onClick={() => setPauseOpen(true)}>
              Metti in pausa la flotta
            </Button>
          )}
        </div>

        <form
          className="flex flex-wrap items-end gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (limitsError) return;
            save.mutate({ data: { maxRunningRuns: totalN, maxRunningPerAgent: perAgentN } });
          }}
        >
          <div className="space-y-1">
            <Label htmlFor="fleet-total">Run in corso in tutto ({FLEET_LIMITS.maxRunningRuns.min}–{FLEET_LIMITS.maxRunningRuns.max})</Label>
            <Input
              id="fleet-total"
              type="number"
              min={FLEET_LIMITS.maxRunningRuns.min}
              max={FLEET_LIMITS.maxRunningRuns.max}
              value={total}
              onChange={(e) => setTotal(e.target.value)}
              className="w-28 font-mono"
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor="fleet-per-agent">Per agente ({FLEET_LIMITS.maxRunningPerAgent.min}–{FLEET_LIMITS.maxRunningPerAgent.max})</Label>
            <Input
              id="fleet-per-agent"
              type="number"
              min={FLEET_LIMITS.maxRunningPerAgent.min}
              max={FLEET_LIMITS.maxRunningPerAgent.max}
              value={perAgent}
              onChange={(e) => setPerAgent(e.target.value)}
              className="w-28 font-mono"
            />
          </div>
          <Button type="submit" variant="secondary" disabled={!changed || limitsError !== null || save.isPending}>
            Salva i limiti
          </Button>
          {changed && limitsError && <p className="w-full text-sm text-danger">{limitsError}</p>}
        </form>
      </CardContent>

      <Dialog open={pauseOpen} onOpenChange={setPauseOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Metti in pausa la flotta</DialogTitle>
            <DialogDescription>
              Nessuna run nuova parte finché non riprendi: le run restano in coda, sorveglianza e run programmate non scattano, i
              webhook accodano. Le run già in corso arrivano in fondo. Vale per tutti gli utenti.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-1">
            <Label htmlFor="fleet-reason">Motivo (facoltativo, visibile a tutti)</Label>
            <Textarea
              id="fleet-reason"
              value={reason}
              maxLength={FLEET_LIMITS.pauseReason}
              rows={2}
              onChange={(e) => setReason(e.target.value.replace(/[\r\n]+/g, " "))}
            />
          </div>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setPauseOpen(false)}>
              Annulla
            </Button>
            <Button onClick={() => pause.mutate({ data: { reason: reason.trim() || null } })} disabled={pause.isPending}>
              Metti in pausa
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Card>
  );
}
