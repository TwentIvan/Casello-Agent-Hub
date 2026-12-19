import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { useLocation } from "wouter";
import { type Crumb, crumbsFromPath, documentTitle } from "@/lib/crumbs";

interface Declared {
  /** Indirizzo della pagina che ha dichiarato il percorso: cambiata pagina, il vecchio percorso non vale più. */
  path: string;
  crumbs: Crumb[];
}

interface CrumbsContextValue {
  crumbs: Crumb[];
  declare: (declared: Declared | null) => void;
}

const CrumbsContext = createContext<CrumbsContextValue | null>(null);

/**
 * Percorso della pagina corrente per la barra in alto e titolo della scheda del browser. Parte dal solo indirizzo
 * (`crumbsFromPath`) e passa ai nomi veri quando la pagina li dichiara con `usePageCrumbs`.
 */
export function PageCrumbsProvider({ children }: { children: ReactNode }) {
  const [location] = useLocation();
  const [declared, setDeclared] = useState<Declared | null>(null);
  const crumbs = useMemo(
    () => (declared && declared.path === location ? declared.crumbs : crumbsFromPath(location)),
    [declared, location],
  );

  useEffect(() => {
    document.title = documentTitle(crumbs);
  }, [crumbs]);

  const value = useMemo(() => ({ crumbs, declare: setDeclared }), [crumbs]);
  return <CrumbsContext.Provider value={value}>{children}</CrumbsContext.Provider>;
}

/** Il percorso della pagina corrente. */
export function useCrumbs(): Crumb[] {
  const context = useContext(CrumbsContext);
  if (!context) throw new Error("useCrumbs va usato dentro PageCrumbsProvider");
  return context.crumbs;
}

/**
 * Dichiara il percorso della pagina con i nomi veri (es. «App / The Hub Up / Piano»). `null` finché i dati non ci
 * sono: resta il percorso ricavato dall'indirizzo.
 */
export function usePageCrumbs(crumbs: Crumb[] | null): void {
  const context = useContext(CrumbsContext);
  const [location] = useLocation();
  const declare = context?.declare;
  // Il chiamante passa un array nuovo a ogni render: si confronta il contenuto
  const key = crumbs ? JSON.stringify(crumbs) : null;

  useEffect(() => {
    if (!declare || key === null) return;
    declare({ path: location, crumbs: JSON.parse(key) as Crumb[] });
    return () => declare(null);
  }, [declare, key, location]);
}
