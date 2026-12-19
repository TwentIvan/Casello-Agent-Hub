// Percorsi che fanno eseguire codice senza passare da un modello: non li scrive un ruolo e non li unisce un merge
// automatico. Una sola regola per `checkPath` (scrittura dei ruoli cloud) e `classifyPull` (merge di ogni PR, comprese
// quelle dei ruoli sul nodo, che committano con Git e non passano da `checkPath`).

export type ProtectedPath = "workflows" | "agentConfig";

/**
 * - `workflows`: workflow della CI e azioni composite che i workflow eseguono (`.github/workflows/`, `.github/actions/`);
 * - `agentConfig`: configurazione di Claude Code, a qualunque profondità: la cartella `.claude` (impostazioni con hook,
 *   comandi, agenti, skill) e `.mcp.json` (connettori). Il compito successivo sul Mac la caricherebbe da sola.
 * `CLAUDE.md` resta scrivibile: è testo letto da un modello, come il codice.
 */
export function protectedPath(path: string): ProtectedPath | null {
  const segs = path.split("/");
  if (segs[0] === ".github" && (segs[1] === "workflows" || segs[1] === "actions")) return "workflows";
  if (segs.slice(0, -1).includes(".claude") || segs[segs.length - 1] === ".mcp.json") return "agentConfig";
  return null;
}
