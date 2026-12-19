import type { ReactNode } from "react";
import { Link } from "wouter";
import { cn } from "@/lib/utils";

export interface ListCardField {
  label: string;
  value: ReactNode;
  /** Numeri e codici: carattere mono con cifre allineate. */
  mono?: boolean;
}

interface ListCardProps {
  href: string;
  /** Il nome della riga: è il link, e copre tutta la scheda. */
  title: ReactNode;
  /** Lo stato, con lo stesso componente (LED) della tabella. */
  status?: ReactNode;
  /** Le altre colonne della tabella, una per riga. */
  fields: ListCardField[];
}

/**
 * Riga di un elenco sul telefono: sotto i 768 px le tabelle larghe diventano un elenco di queste schede (`ListCards`), con
 * gli stessi dati della tabella.
 */
export function ListCard({ href, title, status, fields }: ListCardProps) {
  return (
    <li className="relative rounded-md border bg-card p-4 text-sm hover:bg-surface-2">
      <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-1">
        <Link href={href} className="min-w-0 break-words font-medium after:absolute after:inset-0 hover:underline">
          {title}
        </Link>
        {status}
      </div>
      <dl className="mt-2 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1">
        {fields.map((field) => (
          <div key={field.label} className="contents">
            <dt className="text-muted-foreground">{field.label}</dt>
            <dd className={cn("min-w-0 break-words", field.mono && "font-mono tabular-nums")}>{field.value}</dd>
          </div>
        ))}
      </dl>
    </li>
  );
}

/** Elenco di schede visibile solo sotto i 768 px: la tabella accanto si mostra da `md` in su. */
export function ListCards({ children, label }: { children: ReactNode; label: string }) {
  return (
    <ul className="space-y-3 md:hidden" aria-label={label}>
      {children}
    </ul>
  );
}
