// Antigravity CLIs started by hand, found before their first prompt: the
// CLI runs no hook until then, so nothing of its plugin's runs and PiRC
// would not show it. pircd looks for the user's `agy` processes in a Rex,
// tmux or herdr pane that no bridge has claimed (agy-<pid>), and starts the
// plugin's bridge for each, pending (bridge.mjs --pending <pid> <folder>),
// with the pane's variables, so that it shows at once as an empty session.
// A CLI launched through PiRC starts its own (agy/launch.ts).
import { spawn } from "node:child_process";
import { existsSync, readFileSync, readlinkSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { agyClaim, running } from "../agy/files.ts";

// The pane's variables a bridge needs to find and type into it.
export const PANE_KEYS = ["REX_BLOCK", "REX_SERVER", "REX_SESSION", "TMUX", "TMUX_PANE", "HERDR_ENV", "HERDR_SOCKET_PATH", "HERDR_PANE_ID", "ANTIGRAVITY_CLI_HOME"];

// How often to look, and how long a CLI started for is left before trying
// again (its bridge failing at once, say).
export const FIND_MS = 5_000;
export const RETRY_MS = 60_000;

export interface AgyFinder {
  // The user's processes: pid and command name (or path).
  processes(): Promise<{ pid: number; comm: string }[]>;
  // A process's variables and folder, when they can be read.
  env(pid: number): Promise<Record<string, string> | undefined>;
  cwd(pid: number): Promise<string | undefined>;
  // Whether a bridge holds the CLI already.
  claimed(pid: number): boolean;
  // The installed plugin's bridge, if any.
  bridge(): string | undefined;
  start(command: string[], env: Record<string, string>): void;
  now(): number;
  log(line: string): void;
}

/** One look: starts a pending bridge for each CLI that has none; answers their pids. */
export async function findAgys(f: AgyFinder, tried: Map<number, number>): Promise<number[]> {
  const bridge = f.bridge();
  if (!bridge) return [];
  const out: number[] = [];
  const seen = new Set<number>();
  for (const p of await f.processes()) {
    if (basename(p.comm) !== "agy") continue;
    seen.add(p.pid);
    const at = tried.get(p.pid);
    if (at !== undefined && f.now() - at < RETRY_MS) continue;
    if (f.claimed(p.pid)) continue;
    const env = await f.env(p.pid);
    if (!env || !(env.REX_BLOCK || env.TMUX_PANE || env.HERDR_PANE_ID)) continue;
    const cwd = await f.cwd(p.pid);
    if (!cwd) continue;
    const pane: Record<string, string> = {};
    for (const k of PANE_KEYS) if (env[k]) pane[k] = env[k];
    tried.set(p.pid, f.now());
    f.log(`agy ${p.pid}: no bridge yet, starting one pending in ${cwd}`);
    f.start([process.execPath, bridge, "--pending", String(p.pid), cwd], pane);
    out.push(p.pid);
  }
  for (const pid of tried.keys()) if (!seen.has(pid)) tried.delete(pid);
  return out;
}

/** The plugin's bridge where the CLI installs plugins. */
export function agyBridge(home = homedir()): string | undefined {
  const b = join(home, ".gemini", "config", "plugins", "pirc", "bridge", "bridge.mjs");
  return existsSync(b) ? b : undefined;
}

/** Whether the Antigravity plugin is installed here. */
export const agyInstalled = (home = homedir()): boolean => agyBridge(home) !== undefined;

function run(cmd: string, args: string[]): Promise<string> {
  return new Promise((ok, no) => {
    const c = spawn(cmd, args, { stdio: ["ignore", "pipe", "ignore"] });
    let out = "";
    c.stdout.setEncoding("utf8");
    c.stdout.on("data", (d: string) => (out += d));
    c.on("error", no);
    c.on("close", (code) => (code === 0 ? ok(out) : no(new Error(`${cmd} exited ${code}`))));
  });
}

/**
 * A process's variables on macOS, from `ps -E`: the command line then its
 * variables, space-separated, so only those whose values have no space
 * (the pane's: IDs, sockets, URLs) are read, by name.
 */
export function psEnv(line: string, keys: string[] = PANE_KEYS): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of keys) {
    const m = new RegExp(`(?:^|\\s)${k}=(\\S*)`).exec(line);
    if (m) out[k] = m[1]!;
  }
  return out;
}

/** The real finder: ps, /proc on Linux, lsof on macOS. */
export function systemFinder(log: (line: string) => void): AgyFinder {
  const linux = process.platform === "linux";
  const uid = process.getuid?.() ?? 0;
  return {
    async processes() {
      const out = await run("ps", ["-U", String(uid), "-o", "pid=,comm="]);
      return out.split("\n").flatMap((l) => {
        const m = /^\s*(\d+)\s+(.+?)\s*$/.exec(l);
        return m ? [{ pid: Number(m[1]), comm: m[2]! }] : [];
      });
    },
    async env(pid) {
      try {
        if (linux) {
          const all: Record<string, string> = {};
          for (const kv of readFileSync(`/proc/${pid}/environ`, "utf8").split("\0")) {
            const i = kv.indexOf("=");
            if (i > 0) all[kv.slice(0, i)] = kv.slice(i + 1);
          }
          return all;
        }
        return psEnv(await run("ps", ["-E", "-ww", "-o", "command=", "-p", String(pid)]));
      } catch {
        return undefined;
      }
    },
    async cwd(pid) {
      try {
        if (linux) return readlinkSync(`/proc/${pid}/cwd`);
        const out = await run("lsof", ["-a", "-p", String(pid), "-d", "cwd", "-Fn"]);
        return out.split("\n").find((l) => l.startsWith("n"))?.slice(1) || undefined;
      } catch {
        return undefined;
      }
    },
    claimed: (pid) => running(agyClaim(pid)),
    bridge: () => agyBridge(),
    start(command, env) {
      const c = spawn(command[0]!, command.slice(1), { env: { PATH: process.env.PATH ?? "", HOME: homedir(), ...env }, detached: true, stdio: "ignore" });
      c.on("error", (e) => log(`agy bridge: ${e.message}`));
      c.unref();
    },
    now: () => Date.now(),
    log,
  };
}
