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
  return process.env.PIRC_CONFIG || join(configDir(), "host.json");
}

interface FileConfig {
  relay?: string;
  keyFile?: string;
  label?: string;
  removed?: string;
  pircd?: boolean;
  pircdIdleSeconds?: number;
  pircdSocketDir?: string;
  pircdStateDir?: string;
}

// pircd, the computer's one endpoint on a hosted relay (docs/design.md,
// section 4), and its settings: "pircd" (off unless true; PIRC_PIRCD=1 or
// 0 overrides it), "pircdIdleSeconds" (how long it stays after the last pi,
// 60 by default), "pircdSocketDir" and "pircdStateDir" (where its socket
// and its other files go, for setups the defaults do not suit).
export interface PircdSettings {
  enabled: boolean;
  idleMs: number;
  socketDir?: string;
  stateDir?: string;
}

export const PIRCD_IDLE_MS = 60_000;

export function pircdSettings(path = configPath(), env: NodeJS.ProcessEnv = process.env): PircdSettings {
  let f: FileConfig = {};
  try {
    f = readFile(path);
  } catch {
    // An unreadable host.json turns nothing on.
  }
  const fromEnv = env.PIRC_PIRCD === "1" ? true : env.PIRC_PIRCD === "0" ? false : undefined;
  const idle = typeof f.pircdIdleSeconds === "number" && f.pircdIdleSeconds >= 0 ? f.pircdIdleSeconds * 1000 : PIRCD_IDLE_MS;
  return {
    enabled: fromEnv ?? f.pircd === true,
    idleMs: idle,
    socketDir: typeof f.pircdSocketDir === "string" && f.pircdSocketDir ? f.pircdSocketDir : undefined,
    stateDir: typeof f.pircdStateDir === "string" && f.pircdStateDir ? f.pircdStateDir : undefined,
  };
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
  const { removed: _, ...f } = readFile(configPath());
  write({ ...f, relay });
}

// The relay host.json holds on a computer that joined a hosted account,
// and keeps after it left (host.ts reports it as such): every
// release before the hosted relay refuses it before it opens a socket, as
// it refuses anything but ws: and wss: (docs/e2e.md, section 9).
export const HOSTED_MARKER = "pirc-e2e:anchor";

// Records that the relay removed this host.
export function saveRemoved(at: Date): void {
  write({ ...readFile(configPath()), removed: at.toISOString() });
}

function write(f: FileConfig): void {
  const path = configPath();
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(f, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, path);
}
