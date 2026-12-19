// Il pannello unico nella console. Su una finestra larga sta agganciato a lato (`ConsolePanelDock`): la pagina resta
// visibile e usabile mentre si parla con Alfred o Lucius, e cambiando pagina il pannello resta. Altrimenti è uno Sheet a
// destra che copre la pagina (`ConsolePanelSheet`), a schermo intero sul telefono. La chiusura la offre il pannello
// («Chiudi»), quindi niente X dello Sheet.
import { ErrorBoundary } from "@/components/error-boundary";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/sheet";
import { BotcavePanel } from "./botcave-panel";
import { usePanel } from "./panel-context";
import { usePanelDocked } from "./use-panel-docked";

/** Un'eccezione nel pannello non porta giù la pagina. */
function PanelBody() {
  return (
    <ErrorBoundary what="questo pannello" compact>
      <BotcavePanel />
    </ErrorBoundary>
  );
}

/** Pannello sovrapposto: solo quando non è agganciato. Esc o un clic fuori lo chiudono. */
export function ConsolePanelSheet() {
  const { state, closePanel } = usePanel();
  const docked = usePanelDocked();
  if (docked) return null;
  return (
    <Sheet
      open={state.open}
      onOpenChange={(open) => {
        if (!open) closePanel();
      }}
    >
      <SheetContent side="right" hideClose className="flex w-full flex-col gap-0 p-0 sm:max-w-[440px]">
        {/* Titolo per i lettori di schermo: quello visibile lo mostra il pannello */}
        <SheetTitle className="sr-only">Botcave</SheetTitle>
        <SheetDescription className="sr-only">Pannello di Alfred e Lucius</SheetDescription>
        <PanelBody />
      </SheetContent>
    </Sheet>
  );
}

/**
 * Pannello agganciato: una colonna a destra della pagina, alta quanto la finestra e ferma mentre la pagina scorre. Va
 * messo nella riga del guscio, dopo il contenuto.
 */
export function ConsolePanelDock() {
  const { state } = usePanel();
  const docked = usePanelDocked();
  if (!docked || !state.open) return null;
  return (
    <aside
      aria-label="Pannello di Botcave: Alfred, Lucius e Barbara"
      className="sticky top-0 flex h-svh w-[440px] shrink-0 flex-col self-start border-l bg-background"
    >
      <PanelBody />
    </aside>
  );
}
