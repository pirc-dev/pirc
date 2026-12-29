// The host's PiRC configuration: which relay, and where the host key is.
//
// One JSON file, by default $XDG_CONFIG_HOME/pirc/host.json (else
// ~/.config/pirc/host.json), or the file PIRC_CONFIG names:
//
//   { "relay": "wss://relay.example:8443", "keyFile": "...", "label": "..." }
//
// PIRC_RELAY overrides "relay", and PIRC_TOKEN supplies a registration
// token, so a host can be enrolled without the /pirc command. A relay and no
// token enrols too, once the relay's operator approves the host's key.
// "removed" records when the relay removed the host's key while it was
// connected: the host does not connect again until /pirc enrol is run.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { dirname, join } from "node:path";

import { clearStale, createRecord, processId, removeRecordOf, takeLock } from "./pircd/files.ts";

export interface HostConfig {
  // Unset until the host is enrolled.
  relay?: string;
  keyFile: string;
  label: string;
  token?: string;
  // When the relay removed this host, as an ISO time.
  removed?: string;
  path: string;
}

function configDir(): string {
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "pirc");
}

export function configPath(): string {
  return process.env.PIRC_CONFIG || defaultConfigPath();
}

/** Where the config is when PIRC_CONFIG names none. */
export function defaultConfigPath(): string {
  return join(configDir(), "host.json");
}

export interface FileConfig {
  // Each agent's own settings, by its id ("pi", "claude-code"): "args" are
  // added to the command that starts it when PiRC launches one.
  agents?: Record<string, { args?: unknown }>;
  relay?: string;
  keyFile?: string;
  label?: string;
  removed?: string;
  pircd?: boolean;
  pircdIdleSeconds?: number;
  pircdSocketDir?: string;
  pircdStateDir?: string;
  launcher?: boolean;
  model?: boolean;
  launch?: unknown;
  launcherService?: LauncherService;
  [other: string]: unknown;
}

// What the launcher's service needs from the person's shell, saved when
// it is turned on: a service manager's environment is bare.
export interface LauncherService {
  // The command that runs pi, as the pi that turned it on ran (looked at
  // again with runnable() at each use).
  pi?: string[];
  // The PATH the service runs node from, and new agents get.
  path: string;
  // pi's and PiRC's settings (PI_*, PIRC_*) for the agents it starts.
  env: Record<string, string>;
  // PiRC's install as pi names it (npm:pirc-extension, git:...), for pi update.
  source: string;
  autoUpdate: boolean;
  // When pi update last ran, in milliseconds since the epoch.
  updatedAt?: number;
}

// pircd, the computer's one endpoint on a hosted relay (docs/design.md,
// section 4), and its settings: "pircd" (on unless false; PIRC_PIRCD=1 or
// 0 overrides it), "pircdIdleSeconds" (how long it stays after the last pi,
// 60 by default), "pircdSocketDir" and "pircdStateDir" (where its socket
// and its other files go, for setups the defaults do not suit).
export interface PircdSettings {
  enabled: boolean;
  idleMs: number;
  socketDir?: string;
  stateDir?: string;
  // "launcher": true, as host.json says it, whatever a pi's environment
  // says of pircd: a service runs pircd from login, and it never idles
  // out; with pircd off, it runs only to launch (docs/design.md, section 4).
  launcher: boolean;
  service?: LauncherService;
  // "launch": how new agents open (launching.ts, parseLaunch).
  launch: unknown;
  // Sessions go to pircd on the session model (local link version 4) when
  // pircd offers it, which gives the apps that predate the model what they
  // read today. On unless "model": false (or PIRC_MODEL=0).
  model: boolean;
}

export const PIRCD_IDLE_MS = 60_000;

export function pircdSettings(path = configPath(), env: NodeJS.ProcessEnv = process.env): PircdSettings {
  let f: FileConfig = {};
  try {
    f = readFile(path);
  } catch {
    // An unreadable host.json: the defaults.
  }
  const fromEnv = env.PIRC_PIRCD === "1" ? true : env.PIRC_PIRCD === "0" ? false : undefined;
  const idle = typeof f.pircdIdleSeconds === "number" && f.pircdIdleSeconds >= 0 ? f.pircdIdleSeconds * 1000 : PIRCD_IDLE_MS;
  const enabled = fromEnv ?? f.pircd !== false;
  const svc = f.launcherService;
  return {
    enabled,
    launcher: f.launcher === true,
    service: svc && typeof svc === "object" && typeof svc.path === "string" ? { pi: Array.isArray(svc.pi) && svc.pi.every((x) => typeof x === "string") ? svc.pi : undefined, path: svc.path, env: svc.env && typeof svc.env === "object" ? svc.env : {}, source: typeof svc.source === "string" ? svc.source : "", autoUpdate: svc.autoUpdate === true, updatedAt: typeof svc.updatedAt === "number" ? svc.updatedAt : undefined } : undefined,
    launch: f.launch,
    model: env.PIRC_MODEL === "1" ? true : env.PIRC_MODEL === "0" ? false : f.model !== false,
    idleMs: idle,
    socketDir: typeof f.pircdSocketDir === "string" && f.pircdSocketDir ? f.pircdSocketDir : undefined,
    stateDir: typeof f.pircdStateDir === "string" && f.pircdStateDir ? f.pircdStateDir : undefined,
  };
}

/**
 * The arguments host.json adds to the command that starts an agent PiRC
 * launches ("agents": {"<id>": {"args": [...]}}): none when unset,
 * unreadable or not a list of strings.
 */
export function agentArgs(agent: string, path = configPath()): string[] {
  let f: FileConfig;
  try {
    f = readFile(path);
  } catch {
    return [];
  }
  const args = f.agents?.[agent]?.args;
  return Array.isArray(args) && args.every((a) => typeof a === "string") ? args : [];
}

function readFile(path: string): FileConfig {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as FileConfig;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new Error(`${path}: ${(e as Error).message}`);
  }
}

export function loadConfig(): HostConfig {
  const path = configPath();
  const f = readFile(path);
  return {
    relay: process.env.PIRC_RELAY || f.relay,
    keyFile: f.keyFile || join(dirname(path), "host.key"),
    label: f.label || hostname(),
    token: process.env.PIRC_TOKEN || undefined,
    removed: f.removed,
    path,
  };
}

// Records the relay in the file, keeping its other settings: enrolling,
// which forgets a removal.
export function saveRelay(relay: string): void {
  updateConfig(({ removed: _, ...f }) => ({ ...f, relay }), configPath(), true);
}

// The relay host.json holds on a computer that joined a hosted account,
// and keeps after it left (host.ts reports it as such): every
// release before the hosted relay refuses it before it opens a socket, as
// it refuses anything but ws: and wss: (docs/e2e.md, section 9).
export const HOSTED_MARKER = "pirc-e2e:anchor";

// Records that the relay removed this host.
export function saveRemoved(at: Date): void {
  updateConfig((f) => ({ ...f, removed: at.toISOString() }), configPath(), true);
}

const LOCK_WAIT_MS = 10_000;

/**
 * Changes host.json, which pis and pircd both write: under a lock beside
 * it, taken as pircd's start.lock is (pircd/files.ts), the file is read
 * again, `change` sets its own keys on it, and the result replaces it by
 * rename. A lock whose holder has gone is cleared. The lock is held only
 * for that. `unlocked` writes without it when it cannot be taken, as
 * every write did before pircd: for the writes pis made then (the relay,
 * a removal), which must not fail for it.
 */
export function updateConfig(change: (f: FileConfig) => FileConfig, path = configPath(), unlocked = false): void {
  let release: () => void = () => {};
  try {
    release = lockConfig(path);
  } catch (e) {
    if (!unlocked) throw e;
  }
  try {
    rewriteConfig(change, path);
  } finally {
    release();
  }
}

/** updateConfig, waiting for the lock without holding up the event loop: pircd's. */
export async function updateConfigAsync(change: (f: FileConfig) => FileConfig, path = configPath()): Promise<void> {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const me = processId(process.pid);
  if (!me) throw new Error("cannot read this process's own start time");
  const release = await takeLock(`${path}.lock`, me, { timeoutMs: LOCK_WAIT_MS });
  try {
    rewriteConfig(change, path);
  } finally {
    release();
  }
}

/** Takes host.json's lock; the function returned lets it go. */
export function lockConfig(path = configPath()): () => void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const lock = `${path}.lock`;
  const me = processId(process.pid);
  if (!me) throw new Error("cannot read this process's own start time");
  const until = Date.now() + LOCK_WAIT_MS;
  const nap = new Int32Array(new SharedArrayBuffer(4));
  while (!createRecord(lock, me)) {
    clearStale(lock);
    if (Date.now() > until) throw new Error(`${lock} is held by another process`);
    Atomics.wait(nap, 0, 0, 20 + Math.random() * 30);
  }
  return () => void removeRecordOf(lock, me);
}

/** updateConfig's change, for a caller that holds the lock already. */
export function rewriteConfig(change: (f: FileConfig) => FileConfig, path = configPath()): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const next = change(readFile(path));
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(next, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, path);
}

/**
 * Whether pircd carries this computer's sessions on its self-hosted relay:
 * with pircd and the session model on (host.json "model", PIRC_MODEL).
 */
export function selfHostedPircd(config: HostConfig): boolean {
  const s = pircdSettings(configPath());
  return !!config.relay && !config.removed && !config.relay.startsWith("pirc-e2e:") && s.enabled && s.model;
}
