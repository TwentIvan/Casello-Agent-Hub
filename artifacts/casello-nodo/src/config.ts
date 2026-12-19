import { readFileSync, statSync } from "node:fs";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { z } from "zod";

/** Configurazione del nodo (`~/.casello-nodo/config.json`, permessi 600). */
export interface Config {
  caselloUrl: string;
  token: string;
  workspaceRoot: string;
  claudeBin: string;
  permissionMode: string;
  skillsDirs: string[];
  maxConcurrent: number;
  /** Turni delegati in parallelo (1..4, default 2). */
  maxConcurrentTurns: number;
  taskTimeoutMinutes: number;
  /**
   * Connettori MCP visibili a Claude Code nei compiti: `botcave` (default) = solo gli strumenti di Botcave; `all` = anche
   * quelli personali del Mac e il `.mcp.json` del repository (i compiti girano senza conferme: usarlo solo se una skill del
   * nodo ne ha bisogno).
   */
  taskMcpServers: "botcave" | "all";
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

export interface NodePaths {
  configPath: string;
  logsDir: string;
  /** Cartelle temporanee dei turni (una per turno, cancellata a fine turno). */
  turnsDir: string;
  statePath: string;
  /** Copia del programma usata dal servizio con la CLI (`node casello-nodo.mjs run`). */
  programPath: string;
  /** Copia dell'eseguibile dell'app (`casello-nodo run`, senza node davanti). */
  appProgramPath: string;
}

/** Indirizzo di Botcave fisso nella build dell'app. */
export const DEFAULT_URL = "https://casello.fantamister.cloud";

/**
 * Indirizzo di Botcave valido per il token (https, http solo verso questa macchina), senza `/` finale; null se non
 * valido.
 */
export function secureBaseUrl(raw: string): string | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
  if (u.protocol !== "https:" && !(u.protocol === "http:" && local)) return null;
  return raw.replace(/\/+$/, "");
}

/** Indirizzo dell'app: `BOTCAVE_NODO_URL` (sviluppo) se valido, altrimenti quello fisso. */
export function appBaseUrl(env: Record<string, string | undefined> = process.env): string {
  const override = env.BOTCAVE_NODO_URL?.trim();
  return (override && secureBaseUrl(override)) || DEFAULT_URL;
}

/** Percorsi predefiniti del nodo sotto `~/.casello-nodo`. */
export function defaultPaths(home = homedir()): NodePaths {
  const dir = path.join(home, ".casello-nodo");
  return {
    configPath: path.join(dir, "config.json"),
    logsDir: path.join(dir, "logs"),
    turnsDir: path.join(dir, "turns"),
    statePath: path.join(dir, "state.json"),
    programPath: path.join(dir, "bin", "casello-nodo.mjs"),
    appProgramPath: path.join(dir, "bin", "casello-nodo"),
  };
}

/** Cartelle delle skill di Claude Code: quelle dell'utente e la cache dei plugin. */
export function defaultSkillsDirs(home = homedir()): string[] {
  return [path.join(home, ".claude", "skills"), path.join(home, ".claude", "plugins", "cache")];
}

const ConfigFile = z.object({
  caselloUrl: z.string().url(),
  token: z.string().min(1),
  workspaceRoot: z.string().min(1),
  claudeBin: z.string().min(1).default("claude"),
  permissionMode: z.string().min(1).default("bypassPermissions"),
  skillsDirs: z.array(z.string().min(1)).optional(),
  maxConcurrent: z.number().int().min(1).max(3).default(1),
  maxConcurrentTurns: z.number().int().min(1).max(4).default(2),
  taskMcpServers: z.enum(["botcave", "all"]).default("botcave"),
  taskTimeoutMinutes: z
    .number()
    .positive()
    .max(24 * 60)
    .default(60),
});

/** Il token viaggia nell'header: https obbligatorio, http solo verso questa macchina (sviluppo e test). */
function isSecureUrl(url: string): boolean {
  const u = new URL(url);
  if (u.protocol === "https:") return true;
  return u.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
}

function expandHome(p: string, home: string): string {
  if (p === "~") return home;
  if (p.startsWith("~/")) return path.join(home, p.slice(2));
  return p;
}

/**
 * Legge e valida la configurazione. Rifiuta un file leggibile o scrivibile da altri (permessi diversi da 600):
 * contiene il token del nodo.
 */
export function loadConfig(configPath = defaultPaths().configPath, opts: { home?: string } = {}): Config {
  const home = opts.home ?? homedir();
  let mode: number;
  try {
    mode = statSync(configPath).mode & 0o777;
  } catch {
    throw new ConfigError(`config non trovata: ${configPath}`);
  }
  if (mode !== 0o600) throw new ConfigError("config leggibile da altri: chmod 600");

  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(configPath, "utf8"));
  } catch {
    throw new ConfigError("config non valida: JSON non leggibile");
  }
  const parsed = ConfigFile.safeParse(raw);
  if (!parsed.success) {
    // Solo i nomi dei campi, mai i valori (il token non deve finire nei messaggi)
    const fields = [...new Set(parsed.error.issues.map((i) => i.path.join(".") || "(radice)"))];
    throw new ConfigError(`config non valida: controlla ${fields.join(", ")}`);
  }
  const c = parsed.data;
  if (!isSecureUrl(c.caselloUrl)) throw new ConfigError("caselloUrl deve essere https");
  return {
    caselloUrl: c.caselloUrl.replace(/\/+$/, ""),
    token: c.token,
    workspaceRoot: expandHome(c.workspaceRoot, home),
    claudeBin: expandHome(c.claudeBin, home),
    permissionMode: c.permissionMode,
    skillsDirs: (c.skillsDirs ?? defaultSkillsDirs(home)).map((d) => expandHome(d, home)),
    maxConcurrent: c.maxConcurrent,
    maxConcurrentTurns: c.maxConcurrentTurns,
    taskTimeoutMinutes: c.taskTimeoutMinutes,
    taskMcpServers: c.taskMcpServers,
  };
}

/**
 * Scrive i campi dati sopra la config esistente (gli altri campi restano). Il token non passa mai da un file con
 * permessi larghi: file temporaneo creato 600, poi rename sulla config; la cartella è 700.
 */
export async function writeConfigMerged(configPath: string, patch: Record<string, unknown>): Promise<void> {
  const dir = path.dirname(configPath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  // La cartella può esistere già con permessi più larghi
  await chmod(dir, 0o700);
  let current: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(await readFile(configPath, "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) current = parsed as Record<string, unknown>;
  } catch {
    // assente o non leggibile: si riparte dai soli campi dati
  }
  const tmp = `${configPath}.${process.pid}.tmp`;
  await rm(tmp, { force: true });
  await writeFile(tmp, `${JSON.stringify({ ...current, ...patch }, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  await rename(tmp, configPath);
}
