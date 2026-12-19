import { useState } from "react";
import { Link } from "wouter";
import { useQueryClient } from "@tanstack/react-query";
import {
  type QueuedAction,
  getGetDashboardStatsQueryKey,
  getListAgentActivityQueryKey,
  getGetPendingActionQueryKey,
  useApprovePendingAction,
  useRejectPendingAction,
} from "@workspace/api-client-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { useToast } from "@/hooks/use-toast";
import { userTokenMissing } from "@/lib/action-outcome";
import { apiErrorMessage } from "@/lib/api-errors";
import { bugApprovalBlocker, readBugArgs } from "@/lib/bug-status";
import { formatRelative } from "@/lib/format";
import { ActionStatusBadge } from "./action-status";
import { approvedToast, decidedTitle } from "./pending-action-item";
import { ACTION_KIND_LABELS, PlanProposalDetail, isPlanItem } from "./plan-proposal";
import { BugDetail } from "./bug-detail";
import { MergeDetail } from "./merge-detail";
import { ReleaseDetail } from "./release-detail";
import { AppBootstrapDetail } from "./app-bootstrap-detail";
import { ProposalSteps } from "./proposal-steps";
import { useProposalSelection } from "./use-proposal-selection";

function formatDateTime(value: string): string {
  return new Date(value).toLocaleString("it-IT", { dateStyle: "short", timeStyle: "medium" });
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="break-words text-sm">{children}</dd>
    </div>
  );
}

/**
 * Scheda di una voce della coda: dettagli, esito e, se in attesa, «Approva» / «Rifiuta». Dopo l'approvazione di una
 * proposta la scheda resta aperta con l'esito passo per passo (la voce decisa esce dall'elenco di chi l'ha aperta: la
 * tiene la scheda finché non si chiude).
 */
export function ActionDialog({
  action: listed,
  onOpenChange,
  onDecided,
}: {
  action: QueuedAction | null;
  onOpenChange: (open: boolean) => void;
  /** Chiamata dopo una decisione riuscita (o un errore che rende la voce obsoleta): rilegge elenco e contatore. */
  onDecided: () => void;
}) {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const [userToken, setUserToken] = useState("");
  const [note, setNote] = useState("");
  // Proposta appena approvata: resta in vista con l'esito dei passi anche quando sparisce dall'elenco in attesa
  const [decided, setDecided] = useState<QueuedAction | null>(null);
  const action = decided ?? listed;
  const selection = useProposalSelection(action);

  const afterDecision = (saved: QueuedAction | null) => {
    if (saved) queryClient.setQueryData(getGetPendingActionQueryKey(saved.number), saved);
    void queryClient.invalidateQueries({ queryKey: getGetDashboardStatsQueryKey() });
    // La voce decisa cambia lo stato dell'agente che l'ha proposta («Aspetta te»)
    void queryClient.invalidateQueries({ queryKey: getListAgentActivityQueryKey() });
    onDecided();
  };
  const approve = useApprovePendingAction({
    mutation: {
      // Il token dell'utente passa nelle variabili: non deve restare nella cache delle mutazioni
      gcTime: 0,
      onSuccess: (saved) => {
        toast(approvedToast(saved));
        // L'esito di ogni passo di una proposta non sta in un avviso: la scheda resta aperta e lo mostra
        if (saved.kind === "proposal" && saved.proposal) setDecided(saved);
        afterDecision(saved);
        if (saved.kind !== "proposal" || !saved.proposal) onOpenChange(false);
      },
      onError: (error) => {
        toast({ variant: "destructive", title: "Approvazione non riuscita", description: apiErrorMessage(error) });
        // Un 409 vuol dire che la voce è già stata decisa o non è più eseguibile: si riallinea l'elenco.
        afterDecision(null);
      },
    },
  });
  const reject = useRejectPendingAction({
    mutation: {
      onSuccess: (saved) => {
        toast({ title: decidedTitle(saved, false) });
        afterDecision(saved);
        onOpenChange(false);
      },
      onError: (error) => {
        toast({ variant: "destructive", title: "Rifiuto non riuscito", description: apiErrorMessage(error) });
        afterDecision(null);
      },
    },
  });
  const busy = approve.isPending || reject.isPending;
  // Solo le azioni di uno strumento con identità utente: i piani non hanno strumento
  const needsToken = action?.kind === "action" && action.tool?.identity === "user";
  const tokenMissing = userTokenMissing(needsToken, userToken);
  const plan = action !== null && isPlanItem(action);
  const bugBlocker = action?.kind === "bug" ? bugApprovalBlocker(readBugArgs(action.args)) : null;

  return (
    <Dialog open={action !== null} onOpenChange={(open) => {
        if (busy) return;
        if (!open) {
          setUserToken("");
          setNote("");
          setDecided(null);
        }
        onOpenChange(open);
      }}
    >
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-2xl">
        {action && (
          <>
            <DialogHeader>
              <DialogTitle className="flex flex-wrap items-center gap-2">
                {ACTION_KIND_LABELS[action.kind]} n. {action.number}
                <ActionStatusBadge status={action.status} />
              </DialogTitle>
              <DialogDescription className="break-words">{action.summary}</DialogDescription>
            </DialogHeader>
            <dl className="grid gap-3 sm:grid-cols-2">
              {action.app && (
                <Row label="App">
                  <Link href={`/apps/${action.app.id}`} className="hover:underline">
                    {action.app.name}
                  </Link>
                </Row>
              )}
              {action.tool && (
                <Row label="Strumento">
                  <span className="font-mono text-xs">{action.tool.name}</span>
                </Row>
              )}
              {action.team && (
                <Row label="Squadra">
                  <Link href={`/teams/${action.team.id}`} className="hover:underline">
                    {action.team.name}
                  </Link>
                </Row>
              )}
              <Row label="Destinatario">{action.recipient}</Row>
              <Row label="Accodata">
                <span title={formatDateTime(action.createdAt)}>{formatRelative(action.createdAt)}</span>
              </Row>
              {action.runId != null && (
                <Row label="Run d'origine">
                  <Link href={`/runs/${action.runId}`} className="hover:underline">
                    Run #{action.runId}
                  </Link>
                </Row>
              )}
              {action.agentId != null && (
                <Row label="Agente">
                  <Link href={`/agents/${action.agentId}`} className="hover:underline">
                    Agente #{action.agentId}
                  </Link>
                </Row>
              )}
              {action.decidedAt && <Row label="Decisa">{formatDateTime(action.decidedAt)}</Row>}
              {action.finishedAt && <Row label="Conclusa">{formatDateTime(action.finishedAt)}</Row>}
            </dl>
            {action.kind === "proposal" && action.proposal ? (
              <div className="space-y-3 rounded-md border p-3">
                {action.proposal.reason && (
                  <p className="whitespace-pre-wrap break-words text-sm">{action.proposal.reason}</p>
                )}
                <ProposalSteps
                  proposal={action.proposal}
                  {...(action.status === "pending" ? { excluded: selection.excluded, onToggle: selection.toggle } : {})}
                />
              </div>
            ) : action.kind === "bug" ? (
              <div className="rounded-md border p-3">
                <BugDetail args={action.args} />
              </div>
            ) : action.kind === "merge" ? (
              <div className="rounded-md border p-3">
                <MergeDetail args={action.args} />
              </div>
            ) : action.kind === "release" ? (
              <div className="rounded-md border p-3">
                <ReleaseDetail args={action.args} status={action.status} releaseTest={action.releaseTest ?? null} />
              </div>
            ) : action.kind === "app_bootstrap" ? (
              <div className="rounded-md border p-3">
                <AppBootstrapDetail args={action.args} status={action.status} number={action.number} />
              </div>
            ) : plan ? (
              <div className="rounded-md border p-3">
                <PlanProposalDetail args={action.args} />
              </div>
            ) : (
              <div>
                <div className="mb-1 text-xs text-muted-foreground">Argomenti (i valori sensibili sono oscurati)</div>
                <pre className="max-h-60 overflow-auto whitespace-pre-wrap break-words rounded-md bg-muted p-3 font-mono text-xs">
                  {JSON.stringify(action.args, null, 2)}
                </pre>
              </div>
            )}
            {action.result && (
              <div>
                <div className="mb-1 text-xs text-muted-foreground">Risultato</div>
                <pre className="max-h-60 overflow-auto whitespace-pre-wrap break-words rounded-md bg-muted p-3 font-mono text-xs">
                  {action.result}
                </pre>
              </div>
            )}
            {action.errorMessage && <p className="break-words text-sm text-danger">{action.errorMessage}</p>}
            {action.decidedByCycle && (
              <Row label="Decisione">
                <span>Approvata dal ciclo di evoluzione</span>
              </Row>
            )}
            {action.decisionNote && (
              <Row label="Nota del rifiuto">
                <span className="whitespace-pre-wrap">{action.decisionNote}</span>
              </Row>
            )}
            {action.status === "pending" && (
              <div className="space-y-3 border-t pt-4">
                {needsToken && (
                  <div className="space-y-1.5">
                    <Label htmlFor="action-user-token">Token dell'utente dell'app</Label>
                    <Input
                      id="action-user-token"
                      type="password"
                      autoComplete="off"
                      value={userToken}
                      onChange={(e) => setUserToken(e.target.value)}
                      placeholder="Serve per eseguire l'azione a nome tuo"
                    />
                    <p className="text-xs text-muted-foreground">Resta in memoria per questa esecuzione: non viene salvato.</p>
                  </div>
                )}
                <div className="space-y-1.5">
                  <Label htmlFor="action-note">Nota del rifiuto (facoltativa)</Label>
                  {action.kind === "bug" && (
                    <p className="text-xs text-muted-foreground">La nota la vede l'utente che ha segnalato.</p>
                  )}
                  {action.kind === "release" && (
                    <p className="text-xs text-muted-foreground">La nota arriva al capo della squadra: scrivi cosa correggere.</p>
                  )}
                  <Textarea
                    id="action-note"
                    rows={2}
                    maxLength={500}
                    value={note}
                    onChange={(e) => setNote(e.target.value)}
                  />
                </div>
                {bugBlocker && <p className="text-sm text-danger">{bugBlocker}</p>}
                <DialogFooter>
                  <Button
                    variant="outline"
                    disabled={busy}
                    onClick={() => reject.mutate({ number: action.number, data: note.trim() ? { note: note.trim() } : {} })}
                  >
                    {reject.isPending ? "Rifiuto…" : "Rifiuta"}
                  </Button>
                  <Button
                    disabled={busy || selection.nothingLeft || bugBlocker !== null || tokenMissing}
                    onClick={() => {
                      approve.mutate({
                        number: action.number,
                        data: needsToken ? { userToken: userToken.trim() } : selection.approveData(),
                      });
                      // Il token non resta nello stato dopo l'invio (nemmeno se l'approvazione fallisce).
                      setUserToken("");
                    }}
                  >
                    {approve.isPending ? (plan ? "Approvazione…" : "Esecuzione…") : plan ? "Approva" : action.kind === "proposal" ? selection.approveLabel : action.kind === "merge" ? "Approva e unisci" : action.kind === "release" ? "Porta in produzione" : action.kind === "app_bootstrap" ? "Approva e crea" : action.kind === "bug" ? "Approva e affida alla squadra" : "Approva ed esegui"}
                  </Button>
                </DialogFooter>
              </div>
            )}
            {decided && (
              <DialogFooter>
                <Button
                  variant="outline"
                  onClick={() => {
                    setDecided(null);
                    onOpenChange(false);
                  }}
                >
                  Chiudi
                </Button>
              </DialogFooter>
            )}
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
