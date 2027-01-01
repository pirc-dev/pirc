// What pircd does to the terminal a session's agent runs in (computer.proto:
// Restart, Move, ListGroups; and a rename followed): in Rex, tmux or
// herdr, from what the agent reported (local.proto, LaunchReport).
//
//   rename   the agent's tab takes the session's new name, when the agent
//            is alone in it
//   groups   every Rex session, tmux session and herdr workspace of the
//            servers the agents run in, and of the default ones
//   move     to a group of the same server: the tab moves when the agent
//            is alone in it, else its pane alone (tmux, herdr); anywhere
//            else (another multiplexer or server, a Rex tab it shares) the
//            agent stops and starts again there on the same session
//   restart  the agent stops and starts again on the same session in its
//            pane: typed into the shell it ran from; else, where it was
//            the pane's own program, the pane's program replaced (tmux)
//            or a tab in its tab's place (Rex, herdr); else a new tab
//            beside it
//
// Stopping asks the agent first (`stop`, its quit), then sends SIGTERM,
// then SIGKILL.
import { execFile, execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { basename } from "node:path";

import { LAUNCH_ENV, onPath } from "./launch.ts";
import type { Opened, Report } from "./launching.ts";
import type { Run } from "./rex.ts";
import { herdrSession } from "./terminals/herdr.ts";
import { terminal, terminalOf, terminals, type Kind, type Terminal, type Tools } from "./terminals/index.ts";

const TOOL_MS = 5_000;
// How long a stopped agent has to exit, asked and then signalled.
export const QUIT_MS = 5_000;
export const TERM_MS = 5_000;
const POLL_MS = 100;
// How long a shell has to show its prompt again before the line is typed.
const PROMPT_MS = 300;

// Shells a line can be typed into, by their program's name.
// Only those that read the typed line's `&&` and single quotes as POSIX
// shells do (fish too).
const SHELLS = new Set(["sh", "bash", "zsh", "fish", "dash", "ksh", "mksh", "oksh", "yash"]);

export function isShell(name: string): boolean {
  return SHELLS.has(basename(name.replace(/^-/, "")));
}

const runTool: Run = (cmd, args, env) =>
  new Promise((resolve, reject) =>
    execFile(cmd, args, { env, timeout: TOOL_MS, encoding: "utf8" }, (err, out, stderr) => (err ? reject(new Error((stderr || err.message).trim().split("\n")[0])) : resolve(out))),
  );

/** A word as a POSIX shell (and fish) reads it back unchanged. */
export function quote(s: string): string {
  return /^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replaceAll("'", `'\\''`)}'`;
}

/** The line typed into a shell to start the agent again: in its folder, with its launch's ID. */
export function typedLine(folder: string, command: string[], env: Record<string, string>): string {
  const vars = Object.entries(env).map(([k, v]) => quote(`${k}=${v}`));
  return `cd ${quote(folder)} && env ${[...vars, ...command.map(quote)].join(" ")}`;
}

/** A group an agent can move to (computer.proto, Group), with what reaches it. */
export interface Found {
  id: string;
  kind: Kind;
  name: string;
  number?: number;
  // The Rex server's address, the tmux server's socket, the herdr socket,
  // zellij's folders (zellij.ts, Folders), the cmux socket.
  server: string;
  // The Rex session's ID, the tmux session's ($N), the herdr or cmux workspace's.
  target: string;
}

export function groupId(kind: string, server: string, target: string): string {
  return Buffer.from(JSON.stringify([kind, server, target])).toString("base64url");
}

/** How the agent sits in its pane, found before it stops. */
export interface Shape {
  // Alone in its tab.
  alone: boolean;
  // How it starts again in place: typed into the shell it ran from, the
  // pane's own program replaced, or neither.
  how: "typed" | "replaced" | "beside";
  // The tab's label, kept by a tab made in its place.
  label: string;
  // Rex: the tab's ID and position (from 1); tmux: the window's ID.
  window: string;
  index: number;
  // Rex: the session the tab is in now (a move changes it).
  session?: string;
  // herdr and cmux: the tab's ID, and the workspace's ID and name.
  tab?: string;
  workspace?: string;
  workspaceName?: string;
}

/** What the relocator needs of the computer. */
export interface RelocateOptions {
  home: string;
  run?: Run;
  find?: (name: string, path: string) => string | undefined;
  // A process's parent and its program's name; undefined once it has gone.
  processOf?: (pid: number) => Promise<{ ppid: number; name: string; args?: string } | undefined>;
  alive?: (pid: number) => boolean;
  signal?: (pid: number, sig: NodeJS.Signals) => void;
  wait?: (ms: number) => Promise<void>;
  herdr?: typeof herdrSession;
  log?: (line: string) => void;
}

/** The new agent's command and environment, and where it starts. */
export interface Start {
  command: string[];
  // Its environment on top of the terminal's (Launching.env): only the
  // launch's ID is typed into a shell, which has the rest.
  env: Record<string, string>;
  folder: string;
}

export class Relocator {
  constructor(private readonly o: RelocateOptions) {}

  private run(cmd: string, args: string[], e: NodeJS.ProcessEnv): Promise<string> {
    return (this.o.run ?? runTool)(cmd, args, e);
  }

  // The tools' environment: the agent's PATH, never pircd's own $TMUX.
  private env(r: Report): NodeJS.ProcessEnv {
    const e: NodeJS.ProcessEnv = { PATH: r.path || process.env.PATH || "/usr/bin:/bin", HOME: this.o.home };
    if (r.tmuxTmpdir) e.TMUX_TMPDIR = r.tmuxTmpdir;
    else if (process.env.TMUX_TMPDIR) e.TMUX_TMPDIR = process.env.TMUX_TMPDIR;
    if (process.env.XDG_RUNTIME_DIR) e.XDG_RUNTIME_DIR = process.env.XDG_RUNTIME_DIR;
    // tmux shows names in UTF-8 only with a locale that says so.
    if (process.env.LANG) e.LANG = process.env.LANG;
    return e;
  }

  // What reaches the programs, for the report's agent.
  private tools(r: Report): Tools {
    return { run: (c, a, e) => this.run(c, a, e), env: this.env(r), find: this.o.find ?? onPath, wait: (ms) => this.wait(ms), herdr: this.o.herdr ?? herdrSession };
  }

  // The program the report's agent runs in.
  private at(r: Report): Terminal | undefined {
    return terminalOf(r);
  }

  private wait(ms: number): Promise<void> {
    return (this.o.wait ?? ((n) => new Promise((r) => setTimeout(r, n))))(ms);
  }

  private processOf(pid: number): Promise<{ ppid: number; name: string; args?: string } | undefined> {
    if (this.o.processOf) return this.o.processOf(pid);
    const ps = (o: string) => this.run("ps", ["-o", o, "-p", String(pid)], { PATH: "/bin:/usr/bin" });
    return Promise.all([ps("ppid=,comm="), ps("args=")]).then(
      ([out, args]) => {
        const m = /^\s*(\d+)\s+(.*)$/.exec(out.trim());
        return m ? { ppid: Number(m[1]), name: m[2]!.trim(), args: args.trim() } : undefined;
      },
      () => undefined,
    );
  }

  // --- Rename ---------------------------------------------------------------

  /** The agent's tab takes `name` when the agent is alone in it; whether it did. */
  async rename(r: Report, name: string): Promise<boolean> {
    const n = name.trim();
    if (!n) return false;
    const t = this.at(r);
    return t ? t.rename(this.tools(r), r, n) : false;
  }

  // --- Where the agent is ------------------------------------------------------

  /** The report, with where the agent is now (`shape`) in place of where it said it was. */
  current(r: Report, shape: Shape): Report {
    return this.at(r)?.current(r, shape) ?? r;
  }

  /** How the agent `pid` sits in its pane. */
  async shape(r: Report, pid: number): Promise<Shape> {
    const parent = await this.processOf(pid);
    if (!parent) throw new Error("the agent's process has gone");
    // The shell the agent was typed into: one running a script (sh -c),
    // which ends with the agent, takes no line, and counts as the pane's
    // own program where it is the pane's.
    const viaShell = async (root: (ppid: number) => boolean): Promise<"typed" | "script" | undefined> => {
      if (!root(parent.ppid)) return undefined;
      const p = await this.processOf(parent.ppid);
      if (!p || !isShell(p.name)) return undefined;
      return /(^|\s)-[a-z]*c[a-z]*(\s|$)/.test(p.args?.replace(/^\S+/, "") ?? "") ? "script" : "typed";
    };
    const howOf = (via: "typed" | "script" | undefined, root: boolean): Shape["how"] => (via === "typed" ? "typed" : via === "script" || root ? "replaced" : "beside");
    const t = this.at(r);
    if (!t) throw new Error("the agent runs in none of Rex, tmux, herdr, zellij and cmux");
    return t.shape(this.tools(r), r, pid, parent.ppid, viaShell, howOf);
  }

  // --- Stopping -------------------------------------------------------------

  private alive(pid: number): boolean {
    if (this.o.alive) return this.o.alive(pid);
    return running(pid);
  }

  private async gone(pid: number, ms: number): Promise<boolean> {
    for (let t = 0; t < ms; t += POLL_MS) {
      if (!this.alive(pid)) return true;
      await this.wait(POLL_MS);
    }
    return !this.alive(pid);
  }

  /**
   * Stops the agent: asked to quit (`quit`, when it can be), then SIGTERM,
   * then SIGKILL; rejects if it will not go.
   */
  async stop(pid: number, quit?: () => Promise<boolean>): Promise<void> {
    const signal = this.o.signal ?? ((p, s) => process.kill(p, s));
    // An agent that never answers (stuck, the usual reason to restart it) is signalled.
    const asked = quit ? await Promise.race([quit().catch(() => false), this.wait(QUIT_MS).then(() => false)]) : false;
    if (asked && (await this.gone(pid, QUIT_MS))) return;
    for (const [sig, ms] of [["SIGTERM", TERM_MS], ["SIGKILL", TERM_MS]] as const) {
      try {
        signal(pid, sig);
      } catch {
        return;
      }
      if (await this.gone(pid, ms)) return;
    }
    throw new Error(`the agent did not stop${psOf(pid)}`);
  }

  // --- Restart --------------------------------------------------------------

  /** Starts the agent again in its pane, as `shape` found it before it stopped; the pane it runs in. */
  async startInPlace(r: Report, shape: Shape, s: Start): Promise<Opened | undefined> {
    const t = this.at(r);
    if (shape.how === "typed" && t) {
      await this.wait(PROMPT_MS);
      await t.type(this.tools(r), r, typedLine(s.folder, s.command, { [LAUNCH_ENV]: s.env[LAUNCH_ENV] ?? "" }));
      return t.paneOfReport(this.tools(r), r);
    }
    if (shape.how === "replaced" && t) return t.replace(this.tools(r), r, shape, s);
    throw new Error("beside");
  }

  /** A pane whose program is the agent outlives it, for its program to be replaced (tmux). */
  async keepPane(r: Report, shape: Shape): Promise<void> {
    await this.at(r)?.keepPane(this.tools(r), r, shape);
  }

  // --- Groups and moving ---------------------------------------------------------

  /** Every group of the servers the reports name, and of the default ones. */
  async groups(reports: Report[]): Promise<Found[]> {
    const out: Found[] = [];
    const seen = new Set<string>();
    const add = (f: Omit<Found, "id">) => {
      const id = groupId(f.kind, f.server, f.target);
      if (seen.has(id)) return;
      seen.add(id);
      out.push({ id, ...f });
    };
    const base = reports[0] ?? ({ command: [], path: process.env.PATH ?? "", shell: "", env: {} } as Report);
    for (const t of terminals()) await t.groups((r) => this.tools(r), reports, base, add);
    return out;
  }

  /** Whether the agent can move to `g` running on: the same server, and not a Rex tab it shares. */
  movesLive(r: Report, shape: Shape, g: Found): boolean {
    return terminal(g.kind).movesLive(r, shape, g);
  }

  /** Moves the agent's tab, or its pane alone, to `g` (movesLive). */
  async moveLive(r: Report, shape: Shape, g: Found): Promise<void> {
    if (!terminal(g.kind).in(r)) throw new Error("the agent cannot move there running");
    await terminal(g.kind).moveLive(this.tools(r), r, shape, g);
  }

  /** Starts the agent in a new tab of `g`, labelled `name`. */
  async startIn(g: Found, base: Report, s: Start, name: string): Promise<Opened | undefined> {
    return terminal(g.kind).startIn(this.tools({ ...base }), g, s, name);
  }
}

/** Whether a process runs: one that ended is a zombie until its parent (a busy tmux server, say) collects it, and has stopped. */
export function running(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
  return !zombie(pid);
}

// Whether a process has ended and waits for its parent to collect it.
function zombie(pid: number): boolean {
  try {
    if (process.platform === "linux") return /^\d+ \(.*\) Z/s.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
    return execFileSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8", timeout: 2000 }).trim().startsWith("Z");
  } catch {
    return false;
  }
}

// What ps says of a process: its state, parent and command, for an error.
function psOf(pid: number): string {
  try {
    const out = execFileSync("ps", ["-o", "stat=,ppid=,comm=", "-p", String(pid)], { encoding: "utf8", timeout: 2000 }).trim().replace(/\s+/g, " ");
    return out ? ` (ps: ${out})` : "";
  } catch {
    return "";
  }
}
