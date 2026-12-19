import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

interface EmptyStateProps {
  /** Cosa manca, in una frase («Nessuna squadra ancora.»). */
  children: ReactNode;
  /** Il passo successivo, se c'è: un pulsante o un link. */
  action?: ReactNode;
  /** Dentro una carta o una tabella già con il suo bordo: senza riquadro proprio. */
  bare?: boolean;
  className?: string;
}

/** Stato vuoto comune di elenchi e carte: una frase che dice cosa manca e, quando serve, il pulsante per rimediare. */
export function EmptyState({ children, action, bare = false, className }: EmptyStateProps) {
  return (
    <div
      className={cn(
        "flex flex-col items-center gap-3 px-4 py-10 text-center",
        !bare && "rounded-lg border border-dashed",
        className,
      )}
    >
      <p className="max-w-prose text-sm text-muted-foreground">{children}</p>
      {action}
    </div>
  );
}
