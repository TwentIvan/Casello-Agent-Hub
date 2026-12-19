import type { ReactNode } from "react";
import { getGetCurrentUserQueryKey, useGetCurrentUser } from "@workspace/api-client-react";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { isUnauthorized } from "@/lib/auth";
import Login from "@/pages/login";

/**
 * Mostra l'app solo con una sessione valida, altrimenti la pagina di login. Un errore passeggero al refetch (es. un 502
 * durante un deploy) con i dati dell'utente già letti non smonta la console: si perderebbero modifiche non salvate, bozze
 * e la voce di Alfred. Il 401 porta al login in ogni caso.
 */
export function AuthGate({ children }: { children: ReactNode }) {
  const me = useGetCurrentUser({
    query: { queryKey: getGetCurrentUserQueryKey(), retry: false, staleTime: 5 * 60_000 },
  });

  if (me.isLoading) {
    return (
      <div className="flex min-h-screen items-center justify-center">
        <Spinner className="size-6 text-muted-foreground" />
      </div>
    );
  }
  if (me.isError && isUnauthorized(me.error)) {
    return <Login />;
  }
  if (me.isError && !me.data) {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center gap-3 p-4 text-center">
        <p className="text-sm text-muted-foreground">Impossibile contattare l'API di Botcave.</p>
        <Button variant="outline" size="sm" onClick={() => me.refetch()}>
          Riprova
        </Button>
      </div>
    );
  }
  return <>{children}</>;
}
