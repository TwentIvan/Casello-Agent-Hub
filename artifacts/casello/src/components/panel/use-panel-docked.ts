import { useSyncExternalStore } from "react";

/**
 * Larghezza della finestra da cui il pannello della console sta agganciato a lato invece di coprire la pagina: sotto,
 * con il menu aperto e i 440 px del pannello, alla pagina resterebbe troppo poco.
 */
export const PANEL_DOCK_MIN_WIDTH = 1440;

const QUERY = `(min-width: ${PANEL_DOCK_MIN_WIDTH}px)`;

function subscribe(onChange: () => void): () => void {
  const media = window.matchMedia(QUERY);
  media.addEventListener("change", onChange);
  return () => media.removeEventListener("change", onChange);
}

/**
 * Vero quando il pannello sta agganciato a lato (finestra larga): la pagina resta visibile e usabile mentre si parla
 * con Alfred o Lucius. Nell'iframe delle app ospiti la finestra è il pannello stesso, quindi è sempre falso.
 */
export function usePanelDocked(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => window.matchMedia(QUERY).matches,
    () => false,
  );
}
