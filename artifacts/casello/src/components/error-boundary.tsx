import { Component, type ErrorInfo, type ReactNode } from "react";
import { Button } from "@/components/ui/button";

interface Props {
  /** Cosa si è rotto, nel messaggio: «la pagina», «il pannello». */
  what: string;
  /** Cambiando valore (es. l'indirizzo) l'errore si azzera: un'altra pagina riparte pulita. */
  resetKey?: string;
  /** Riquadro piccolo (pannello laterale) invece della pagina intera. */
  compact?: boolean;
  children: ReactNode;
}

interface State {
  failed: boolean;
  resetKey?: string;
}

/**
 * Ferma un'eccezione in render prima che svuoti lo schermo: il resto della console (menu, barra, pannello) resta in
 * piedi e l'utente può riprovare o cambiare pagina.
 */
export class ErrorBoundary extends Component<Props, State> {
  state: State = { failed: false, resetKey: this.props.resetKey };

  static getDerivedStateFromError(): Partial<State> {
    return { failed: true };
  }

  static getDerivedStateFromProps(props: Props, state: State): Partial<State> | null {
    return props.resetKey === state.resetKey ? null : { failed: false, resetKey: props.resetKey };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    // Solo in console del browser: nessun dato della pagina esce da qui
    console.error(`Errore in ${this.props.what}:`, error, info.componentStack);
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div
        role="alert"
        className={
          this.props.compact
            ? "flex flex-col items-start gap-3 p-4"
            : "mx-auto flex max-w-screen-sm flex-col items-start gap-3 py-12"
        }
      >
        <h2 className="text-h2">Qualcosa si è rotto in {this.props.what}</h2>
        <p className="text-sm text-muted-foreground">
          Il resto di Botcave funziona. Riprova; se succede ancora, ricarica la finestra.
        </p>
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" size="sm" onClick={() => this.setState({ failed: false })}>
            Riprova
          </Button>
          <Button variant="ghost" size="sm" onClick={() => window.location.reload()}>
            Ricarica la finestra
          </Button>
        </div>
      </div>
    );
  }
}
