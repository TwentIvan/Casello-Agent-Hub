import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  type QueuedAction,
  getGetDashboardStatsQueryKey,
  getListAgentActivityQueryKey,
  useApprovePendingAction,
  useRejectPendingAction,
} from "@workspace/api-client-react";
import { ConfirmItem } from "@/components/brand/confirm-item";
import { Button } from "@/components/ui/button";
import { useToast } from "@/hooks/use-toast";
import { approvalOutcome } from "@/lib/action-outcome";
import { apiErrorMessage } from "@/lib/api-errors";
import { bugApprovalBlocker, readBugArgs } from "@/lib/bug-status";
import { formatRelative } from "@/lib/format";
import { ACTION_KIND_LABELS, isPlanItem } from "./plan-proposal";
import { BugDetail } from "./bug-detail";
import { MergeDetail } from "./merge-detail";
import { ReleaseDetail } from "./release-detail";
import { AppBootstrapDetail } from "./app-bootstrap-detail";
import { ProposalSteps } from "./proposal-steps";
import { useProposalSelection } from "./use-proposal-selection";

/** «Azione n. 3 approvata», «Piano n. 4 rifiutato», «Modifica del piano n. 5 approvata». */
export function decidedTitle(action: QueuedAction, approved: boolean): string {
  const masculine = action.kind === "plan" || action.kind === "merge" || action.kind === "bug" || action.kind === "release";
  const ending = masculine ? (approved ? "approvato" : "rifiutato") : approved ? "approvata" : "rifiutata";
  return `${ACTION_KIND_LABELS[action.kind]} n. ${action.number} ${ending}`;
}

/**
 * Avviso dopo «Approva»: la richiesta riesce anche quando l'esecuzione fallisce (voce `failed`), e allora l'avviso è in
 * tono d'errore e non dice «approvata».
 */
export function approvedToast(saved: QueuedAction): { title: string; description?: string; variant?: "destructive" } {
  const outcome = approvalOutcome(saved);
  if (!outcome.failed) return { title: decidedTitle(saved, true), description: outcome.description };
  const what = isPlanItem(saved) ? "approvazione non riuscita" : "esecuzione non riuscita";
  return {
    variant: "destructive",
    title: `${ACTION_KIND_LABELS[saved.kind]} n. ${saved.number}: ${what}`,
    description: outcome.description,
  };
}

/** Serve la scheda per approvare: un piano va letto per intero, uno strumento con identità utente vuole il token. */
export function needsDialogToApprove(action: QueuedAction): boolean {
  // «Porta in produzione» va letta per intero (versione di prova, compiti, script -post): si decide dalla scheda
  return isPlanItem(action) || action.kind === "release" || action.kind === "app_bootstrap" || (action.kind === "action" && action.tool?.identity === "user");
}

/**
 * Voce in attesa della pagina «Da confermare»: decisione diretta con ConfirmItem. «Approva» apre la scheda quando la
 * voce va letta per intero o chiede il token dell'utente; «Dettagli» la apre sempre.
 * Nel pannello incorporato (`consoleHref`) non c'è la scheda: quelle voci si approvano nella console («Apri in Botcave»,
 * nuova scheda) e «Dettagli» non compare; «Rifiuta» con nota resta per tutte.
 */
export function PendingActionItem({
  action,
  onOpenDetails,
  onDecided,
  consoleHref,
}: {
  action: QueuedAction;
  onDecided: () => void;
} & (
  | { onOpenDetails: () => void; consoleHref?: undefined }
  | {
      onOpenDetails?: undefined;
      /** Indirizzo della pagina «Da confermare» della console (pannello incorporato). */
      consoleHref: string;
    }
)) {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const [note, setNote] = useState("");
  const selection = useProposalSelection(action);
  const { proposal, excluded, toggle, nothingLeft } = selection;
  const after = () => {
    void queryClient.invalidateQueries({ queryKey: getGetDashboardStatsQueryKey() });
    // La voce decisa cambia lo stato dell'agente che l'ha proposta («Aspetta te»)
    void queryClient.invalidateQueries({ queryKey: getListAgentActivityQueryKey() });
    onDecided();
  };
  const approve = useApprovePendingAction({
    mutation: {
      onSuccess: (saved) => {
        toast(approvedToast(saved));
        after();
      },
      onError: (error) => {
        toast({ variant: "destructive", title: "Approvazione non riuscita", description: apiErrorMessage(error) });
        after();
      },
    },
  });
  const reject = useRejectPendingAction({
    mutation: {
      onSuccess: (saved) => {
        toast({ title: decidedTitle(saved, false) });
        after();
      },
      onError: (error) => {
        toast({ variant: "destructive", title: "Rifiuto non riuscito", description: apiErrorMessage(error) });
        after();
      },
    },
  });
  const busy = approve.isPending || reject.isPending;
  const meta = [action.team?.name, action.app?.name, `in coda ${formatRelative(action.createdAt)}`]
    .filter(Boolean)
    .join(" · ");
  const plan = isPlanItem(action);
  const bugBlocker = action.kind === "bug" ? bugApprovalBlocker(readBugArgs(action.args)) : null;
  const toConsole = consoleHref !== undefined && needsDialogToApprove(action);

  return (
    <ConfirmItem
      number={action.number}
      title={proposal ? proposal.title : action.summary}
      meta={meta}
      summary={
        proposal ? (
          <>
            {proposal.reason && <span className="block whitespace-pre-wrap">{proposal.reason}</span>}
            <span className="block">Destinatario: {action.recipient}</span>
          </>
        ) : action.kind === "bug" ? (
          <>
            Segnalazione dall'app: approvando la affidi alla squadra per i bug. La nota di un rifiuto la vede l'utente che ha segnalato.
            {bugBlocker && <span className="mt-1 block text-danger">{bugBlocker}</span>}
          </>
        ) : action.kind === "merge" ? (
          <>Merge chiesto dalla squadra: dopo il deploy applica su Neon lo script -post.</>
        ) : action.kind === "release" ? (
          <>Lavoro finito e in prova: {consoleHref !== undefined ? "aprilo in Botcave" : "apri i dettagli"} per provarlo e portarlo in produzione.</>
        ) : action.kind === "app_bootstrap" ? (
          <>Nuova app da zero: {consoleHref !== undefined ? "aprila in Botcave" : "apri i dettagli"} per leggere i quattro passi prima di approvare.</>
        ) : plan ? (
          <>
            {ACTION_KIND_LABELS[action.kind]} proposto dal capo della squadra:{" "}
            {consoleHref !== undefined ? "aprilo in Botcave" : "apri i dettagli"} per leggerlo prima di decidere.
          </>
        ) : (
          <>
            Destinatario: {action.recipient}
            {action.tool && (
              <>
                {" · "}strumento <span className="font-mono text-xs">{action.tool.name}</span>
              </>
            )}
          </>
        )
      }
      note={note}
      onNoteChange={setNote}
      busy={busy}
      approveDisabled={nothingLeft || bugBlocker !== null}
      approveLabel={
        plan || action.kind === "release" || action.kind === "app_bootstrap"
          ? "Leggi e approva"
          : action.kind === "bug"
            ? approve.isPending
              ? "Affido…"
              : "Approva e affida alla squadra"
            : approve.isPending
            ? "Esecuzione…"
            : selection.approveLabel
      }
      rejectLabel={reject.isPending ? "Rifiuto…" : "Rifiuta"}
      onApprove={() => {
        if (needsDialogToApprove(action)) return onOpenDetails?.();
        approve.mutate({ number: action.number, data: selection.approveData() });
      }}
      onReject={() => reject.mutate({ number: action.number, data: note.trim() ? { note: note.trim() } : {} })}
      approveSlot={
        toConsole ? (
          <Button asChild>
            <a href={consoleHref} target="_blank" rel="noopener">
              Apri in Botcave
            </a>
          </Button>
        ) : undefined
      }
      extraActions={
        onOpenDetails ? (
          <Button variant="ghost" size="sm" onClick={onOpenDetails} disabled={busy}>
            Dettagli
          </Button>
        ) : undefined
      }
    >
      {proposal && <ProposalSteps proposal={proposal} excluded={excluded} onToggle={toggle} />}
      {action.kind === "bug" && <BugDetail args={action.args} linkTeam={consoleHref === undefined} />}
      {action.kind === "merge" && <MergeDetail args={action.args} />}
      {action.kind === "release" && <ReleaseDetail args={action.args} status={action.status} releaseTest={action.releaseTest ?? null} consoleHref={consoleHref} />}
      {action.kind === "app_bootstrap" && <AppBootstrapDetail args={action.args} status={action.status} number={action.number} />}
    </ConfirmItem>
  );
}
