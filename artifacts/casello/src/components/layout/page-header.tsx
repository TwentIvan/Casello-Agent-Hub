import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

interface PageHeaderProps {
  /** Il nome della pagina: è il titolo principale (h1). */
  title: ReactNode;
  /** Accanto al titolo: stato (LED), ruolo, versione. */
  meta?: ReactNode;
  /** Una riga sotto il titolo che dice a cosa serve la pagina. */
  description?: ReactNode;
  /** A destra: i pulsanti della pagina. Il principale per ultimo. */
  actions?: ReactNode;
  className?: string;
}

/**
 * Intestazione comune delle pagine: titolo, descrizione e azioni sempre con le stesse misure. Il percorso («App / The Hub
 * Up») sta nella barra in alto, non qui.
 */
export function PageHeader({ title, meta, description, actions, className }: PageHeaderProps) {
  return (
    <div className={cn("flex flex-wrap items-end justify-between gap-x-4 gap-y-3", className)}>
      <div className="min-w-0 space-y-1">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <h1 className="break-words text-h2">{title}</h1>
          {meta}
        </div>
        {description && <p className="text-sm text-muted-foreground">{description}</p>}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </div>
  );
}
