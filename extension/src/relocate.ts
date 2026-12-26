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
import { execFile } from "node:child_process";
import { basename } from "node:path";

import { LAUNCH_ENV, onPath } from "./launch.ts";
import { herdrOpened, TMUX_OPENED, tmuxOpened, type Opened, type Report } from "./launching.ts";
import { herdrSession } from "./place.ts";
import { rexBin, rexNewTab, rexServer, type Run } from "./rex.ts";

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
  kind: "rex" | "tmux" | "herdr";
  name: string;
  number?: number;
  // The Rex server's address, the tmux server's socket, the herdr socket.
  server: string;
  // The Rex session's ID, the tmux session's ($N), the herdr workspace's.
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
  // herdr: the tab's ID, and the workspace's ID and name.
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

  private tmux(r: Report): string {
    return (this.o.find ?? onPath)("tmux", this.env(r).PATH!) ?? "tmux";
  }

  private rex(r: Report): string {
    const rex = rexBin({ PATH: this.env(r).PATH }, this.o.find ?? onPath);
    if (!rex) throw new Error("Rex's command is not on the agent's PATH");
    return rex;
  }

  private wait(ms: number): Promise<void> {
    return (this.o.wait ?? ((n) => new Promise((r) => setTimeout(r, n))))(ms);
  }

  private async herdrAsk<T>(socket: string, method: string, params: object): Promise<T> {
    const h = (this.o.herdr ?? herdrSession)(socket);
    const timer = setTimeout(() => h.close(), TOOL_MS);
    try {
      return (await h.ask(method, params)) as T;
    } finally {
      clearTimeout(timer);
      h.close();
    }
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
    const e = this.env(r);
    if (r.rex) {
      const rex = this.rex(r);
      const w = await this.rexWindow(r, rex);
      if (!w || w.blocks !== 1 || w.label === n) return false;
      await this.run(rex, [...rexServer(r.rex.server), "window", "rename", "--", w.id, n], e);
      return true;
    }
    if (r.tmux) {
      const t = await this.tmuxPane(r);
      if (t.panes !== 1 || t.name === n) return false;
      // tmux expands formats in a name, #(...) running a command: # doubled.
      await this.run(this.tmux(r), ["-S", r.tmux.socket, "rename-window", "-t", t.window, "--", n.replaceAll("#", "##")], e);
      return true;
    }
    if (r.herdr) {
      const h = await this.herdrPane(r);
      if (!h || h.panes !== 1 || h.label === n) return false;
      await this.herdrAsk(r.herdr.socket, "tab.rename", { tab_id: h.tab, label: n });
      return true;
    }
    return false;
  }

  // --- Where the agent is ------------------------------------------------------

  private async rexWindow(r: Report, rex: string): Promise<{ id: string; label: string; blocks: number; index: number; session: string } | undefined> {
    const at = r.rex!;
    let s: { session_id?: string; windows?: { window_id?: string; label?: string; layers?: { blocks?: { block_id?: string }[] }[] }[] };
    try {
      s = JSON.parse(await this.run(rex, [...rexServer(at.server), "session", "inspect", at.block, "--json"], this.env(r)));
    } catch (e) {
      if (/not found/i.test((e as Error).message)) return undefined;
      throw e;
    }
    const windows = s.windows ?? [];
    for (let i = 0; i < windows.length; i++) {
      const w = windows[i]!;
      const blocks = (w.layers ?? []).flatMap((l) => l.blocks ?? []);
      if (blocks.some((b) => b.block_id === at.block)) return { id: w.window_id ?? "", label: w.label ?? "", blocks: blocks.length, index: i + 1, session: s.session_id ?? at.sessionId };
    }
    return undefined;
  }

  private async tmuxPane(r: Report): Promise<{ pid: number; panes: number; window: string; name: string; index: number; session: string }> {
    // Spaces between, the name last: tmux shows a tab as _ with no locale.
    const out = await this.run(this.tmux(r), ["-S", r.tmux!.socket, "display-message", "-p", "-t", r.tmux!.pane, "#{pane_id} #{pane_pid} #{window_panes} #{window_id} #{window_index} #{session_id} #{window_name}"], this.env(r));
    const [id, pid, panes, window, index, session, ...name] = out.replace(/\n$/, "").split(" ");
    // A pane gone answers for another.
    if (id !== r.tmux!.pane) throw new Error("the agent's tmux pane has gone");
    return { pid: Number(pid), panes: Number(panes), window: window!, name: name.join(" "), index: Number(index), session: session! };
  }

  // The agent's pane as herdr has it now: a pane moved to another workspace
  // gets a new ID, and only as the caller does the reported one still find it.
  private async herdrNow(r: Report): Promise<{ pane_id?: string; tab_id?: string; workspace_id?: string } | undefined> {
    const at = r.herdr!;
    const { pane } = await this.herdrAsk<{ pane?: { pane_id?: string; tab_id?: string; workspace_id?: string } }>(at.socket, "pane.current", { caller_pane_id: at.pane });
    return pane;
  }

  private async herdrPaneId(r: Report): Promise<string> {
    return (await this.herdrNow(r))?.pane_id ?? r.herdr!.pane;
  }

  private async herdrPane(r: Report): Promise<{ tab: string; workspace: string; workspaceName: string; label: string; panes: number; shell?: number } | undefined> {
    const at = r.herdr!;
    const pane = await this.herdrNow(r);
    if (!pane?.tab_id) return undefined;
    const workspace = pane.workspace_id ?? at.workspace;
    const [{ tab }, info, ws] = await Promise.all([
      this.herdrAsk<{ tab?: { label?: string; pane_count?: number } }>(at.socket, "tab.get", { tab_id: pane.tab_id }),
      this.herdrAsk<{ process_info?: { shell_pid?: number } }>(at.socket, "pane.process_info", { pane_id: pane.pane_id ?? at.pane }).catch(() => ({}) as { process_info?: { shell_pid?: number } }),
      this.herdrAsk<{ workspace?: { label?: string } }>(at.socket, "workspace.get", { workspace_id: workspace }).catch(() => ({}) as { workspace?: { label?: string } }),
    ]);
    return { tab: pane.tab_id, workspace, workspaceName: ws.workspace?.label ?? "", label: tab?.label ?? "", panes: tab?.pane_count ?? 0, shell: info.process_info?.shell_pid };
  }

  /** The report, with where the agent is now (`shape`) in place of where it said it was. */
  current(r: Report, shape: Shape): Report {
    if (r.rex && shape.session) return { ...r, rex: { ...r.rex, sessionId: shape.session } };
    if (r.herdr && shape.workspace) return { ...r, herdr: { ...r.herdr, workspace: shape.workspace } };
    return r;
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
    if (r.rex) {
      const rex = this.rex(r);
      const w = await this.rexWindow(r, rex);
      if (!w) throw new Error("the agent's Rex block has gone");
      const p = JSON.parse(await this.run(rex, [...rexServer(r.rex.server), "block", "call", "-b", r.rex.block, "process"], this.env(r))) as { child?: { pid?: number }; ancestors?: { pid?: number }[] };
      const chain = new Set([p.child?.pid, ...(p.ancestors ?? []).map((a) => a.pid)].filter((x): x is number => !!x));
      const via = await viaShell((pp) => chain.has(pp));
      const how = via === "script" && p.child?.pid !== parent.ppid ? "beside" : howOf(via, p.child?.pid === pid);
      return { alone: w.blocks === 1, how, label: w.label, window: w.id, index: w.index, session: w.session };
    }
    if (r.tmux) {
      const t = await this.tmuxPane(r);
      const how = howOf(await viaShell((pp) => pp === t.pid), t.pid === pid);
      return { alone: t.panes === 1, how, label: t.name, window: t.window, index: t.index };
    }
    if (r.herdr) {
      const h = await this.herdrPane(r);
      if (!h) throw new Error("the agent's herdr pane has gone");
      const how = howOf(await viaShell((pp) => pp === h.shell), h.shell === pid);
      return { alone: h.panes === 1, how, label: h.label, window: "", index: 0, tab: h.tab, workspace: h.workspace, workspaceName: h.workspaceName };
    }
    throw new Error("the agent runs in none of Rex, tmux and herdr");
  }

  // --- Stopping -------------------------------------------------------------

  private alive(pid: number): boolean {
    if (this.o.alive) return this.o.alive(pid);
    try {
      process.kill(pid, 0);
      return true;
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === "EPERM";
    }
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
    throw new Error("the agent did not stop");
  }

  // --- Restart --------------------------------------------------------------

  /** Starts the agent again in its pane, as `shape` found it before it stopped; the pane it runs in. */
  async startInPlace(r: Report, shape: Shape, s: Start): Promise<Opened | undefined> {
    const e = this.env(r);
    if (shape.how === "typed") {
      await this.type(r, typedLine(s.folder, s.command, { [LAUNCH_ENV]: s.env[LAUNCH_ENV] ?? "" }));
      return this.paneOf(r);
    }
    if (shape.how === "replaced") {
      if (r.tmux) {
        await this.run(this.tmux(r), ["-S", r.tmux.socket, "respawn-pane", "-k", "-t", r.tmux.pane, "-c", s.folder.replaceAll("#", "##"), ...vars(s.env), "--", ...s.command], e);
        await this.run(this.tmux(r), ["-S", r.tmux.socket, "set-option", "-p", "-u", "-t", r.tmux.pane, "remain-on-exit"], e).catch(() => "");
        return this.paneOf(r);
      }
      if (r.rex) {
        const rex = this.rex(r);
        const block = await rexNewTab(this.run.bind(this), rex, e, r.rex.server, r.rex.sessionId, { cwd: s.folder, command: s.command, env: s.env, name: shape.label });
        const w = await this.rexWindow({ ...r, rex: { ...r.rex, block } }, rex);
        // Where its tab was; after it, where that tab is left (it held others).
        const at = shape.alone ? ["--index", String(shape.index)] : ["--after", shape.window];
        if (w) await this.run(rex, [...rexServer(r.rex.server), "window", "move", w.id, "-s", r.rex.sessionId, ...at], e).catch(() => "");
        return { kind: "rex", rex, server: r.rex.server, block, env: e };
      }
      if (r.herdr && shape.tab) {
        const root = { type: "pane", cwd: s.folder, command: s.command, env: s.env };
        // Its tab replaced while it lasts (alone, it may have closed with the agent).
        const opened = (made: Record<string, unknown>): Opened | undefined => {
          const pane = herdrOpened(made);
          return pane ? { kind: "herdr", socket: r.herdr!.socket, pane } : undefined;
        };
        if (shape.alone) {
          const made = await this.herdrAsk<Record<string, unknown>>(r.herdr.socket, "layout.apply", { tab_id: shape.tab, tab_label: shape.label, focus: false, root }).catch(() => undefined);
          if (made) return opened(made);
        }
        const made = await this.herdrAsk<Record<string, unknown>>(r.herdr.socket, "layout.apply", { workspace_id: shape.workspace, tab_label: shape.label, focus: false, root }).catch(() => undefined);
        if (made) return opened(made);
        // Its workspace closed with it, the agent its only program: the
        // workspace again, by its name, its first tab the agent's.
        const ws = await this.herdrAsk<{ tab?: { tab_id?: string } }>(r.herdr.socket, "workspace.create", { label: shape.workspaceName || null, cwd: s.folder, focus: false });
        if (!ws.tab?.tab_id) throw new Error("herdr made no workspace");
        return opened(await this.herdrAsk<Record<string, unknown>>(r.herdr.socket, "layout.apply", { tab_id: ws.tab.tab_id, tab_label: shape.label, focus: false, root }));
      }
    }
    throw new Error("beside");
  }

  // The agent's own pane, which it starts again in.
  private async paneOf(r: Report): Promise<Opened | undefined> {
    const e = this.env(r);
    if (r.tmux) return { kind: "tmux", tmux: this.tmux(r), server: ["-S", r.tmux.socket], pane: r.tmux.pane, env: e };
    if (r.rex) return { kind: "rex", rex: this.rex(r), server: r.rex.server, block: r.rex.block, env: e };
    if (r.herdr) return { kind: "herdr", socket: r.herdr.socket, pane: await this.herdrPaneId(r).catch(() => r.herdr!.pane) };
    return undefined;
  }

  /** A pane whose program is the agent outlives it, for its program to be replaced (tmux). */
  async keepPane(r: Report, shape: Shape): Promise<void> {
    if (shape.how !== "replaced" || !r.tmux) return;
    await this.run(this.tmux(r), ["-S", r.tmux.socket, "set-option", "-p", "-t", r.tmux.pane, "remain-on-exit", "on"], this.env(r));
  }

  // A line typed into the agent's pane, once its shell shows its prompt.
  private async type(r: Report, line: string): Promise<void> {
    const e = this.env(r);
    await this.wait(PROMPT_MS);
    if (r.tmux) {
      await this.run(this.tmux(r), ["-S", r.tmux.socket, "send-keys", "-t", r.tmux.pane, "-l", "--", line], e);
      await this.run(this.tmux(r), ["-S", r.tmux.socket, "send-keys", "-t", r.tmux.pane, "Enter"], e);
      return;
    }
    if (r.rex) {
      await this.run(this.rex(r), [...rexServer(r.rex.server), "block", "call", "-b", r.rex.block, "write", JSON.stringify({ data: `${line}\r` })], e);
      return;
    }
    if (r.herdr) {
      await this.herdrAsk(r.herdr.socket, "pane.send_input", { pane_id: await this.herdrPaneId(r), text: line, keys: ["Enter"] });
      return;
    }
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
    // Rex: each server named, and the default one.
    const rexServers = new Map<string, Report>();
    for (const r of reports) if (r.rex) rexServers.set(r.rex.server, r);
    const rex = rexBin({ PATH: this.env(base).PATH }, this.o.find ?? onPath);
    if (rex) {
      const tried = new Set<string>();
      for (const [server, r] of [...rexServers, ["", base] as const]) {
        try {
          const e = this.env(r);
          const endpoint = server || (JSON.parse(await this.run(rex, [...rexServer(r.rexServer || undefined), "whoami", "--json"], e)) as { endpoint?: string }).endpoint || "";
          if (!endpoint || tried.has(endpoint)) continue;
          tried.add(endpoint);
          const { sessions = [] } = JSON.parse(await this.run(rex, [...rexServer(endpoint), "ls", "--json"], e)) as { sessions?: { session_id?: string; label?: string }[] };
          sessions.forEach((s, i) => s.session_id && add({ kind: "rex", name: s.label ?? "", number: i + 1, server: endpoint, target: s.session_id }));
        } catch {
          // No server there.
        }
      }
    }
    // tmux: each socket named, and the default server.
    const sockets = new Map<string, Report>();
    for (const r of reports) if (r.tmux) sockets.set(r.tmux.socket, r);
    const tmux = (this.o.find ?? onPath)("tmux", this.env(base).PATH!);
    if (tmux) {
      for (const [socket, r] of [...sockets, ["", base] as const]) {
        try {
          const e = this.env(r);
          const server = [...(socket ? ["-S", socket] : [])];
          const lines = (await this.run(tmux, [...server, "list-sessions", "-F", "#{session_id} #{session_name}"], e)).split("\n").filter(Boolean);
          if (!lines.length) continue;
          const path = (await this.run(tmux, [...server, "display-message", "-p", "-t", lines[0]!.split(" ")[0]!, "#{socket_path}"], e)).replace(/\n$/, "");
          for (const line of lines) {
            const [id, ...name] = line.split(" ");
            if (path && id) add({ kind: "tmux", name: name.join(" "), server: path, target: id });
          }
        } catch {
          // No server there.
        }
      }
    }
    // herdr: each socket named.
    const herdrs = new Set<string>();
    for (const r of reports) if (r.herdr) herdrs.add(r.herdr.socket);
    for (const socket of herdrs) {
      try {
        const { workspaces = [] } = await this.herdrAsk<{ workspaces?: { workspace_id?: string; label?: string; number?: number }[] }>(socket, "workspace.list", {});
        for (const w of workspaces) if (w.workspace_id) add({ kind: "herdr", name: w.label ?? "", number: w.number, server: socket, target: w.workspace_id });
      } catch {
        // herdr has gone.
      }
    }
    return out;
  }

  /** Whether the agent can move to `g` running on: the same server, and not a Rex tab it shares. */
  movesLive(r: Report, shape: Shape, g: Found): boolean {
    if (g.kind === "rex") return !!r.rex && r.rex.server === g.server && shape.alone;
    if (g.kind === "tmux") return !!r.tmux && r.tmux.socket === g.server;
    return !!r.herdr && r.herdr.socket === g.server;
  }

  /** Moves the agent's tab, or its pane alone, to `g` (movesLive). */
  async moveLive(r: Report, shape: Shape, g: Found): Promise<void> {
    const e = this.env(r);
    if (g.kind === "rex" && r.rex) {
      await this.run(this.rex(r), [...rexServer(r.rex.server), "window", "move", shape.window, "-s", r.rex.sessionId, "--to", g.target], e);
      return;
    }
    if (g.kind === "tmux" && r.tmux) {
      const tmux = this.tmux(r);
      if (shape.alone) await this.run(tmux, ["-S", r.tmux.socket, "move-window", "-d", "-s", shape.window, "-t", `${g.target}:`], e);
      else await this.run(tmux, ["-S", r.tmux.socket, "break-pane", "-d", "-s", r.tmux.pane, "-t", `${g.target}:`], e);
      return;
    }
    if (g.kind === "herdr" && r.herdr) {
      await this.herdrAsk(r.herdr.socket, "pane.move", { pane_id: await this.herdrPaneId(r), destination: { type: "new_tab", workspace_id: g.target, ...(shape.label ? { label: shape.label } : {}) }, focus: false });
      return;
    }
    throw new Error("the agent cannot move there running");
  }

  /** Starts the agent in a new tab of `g`, labelled `name`. */
  async startIn(g: Found, base: Report, s: Start, name: string): Promise<Opened | undefined> {
    const r = { ...base };
    const e = this.env(r);
    if (g.kind === "rex") {
      const rex = this.rex(r);
      const block = await rexNewTab(this.run.bind(this), rex, e, g.server, g.target, { cwd: s.folder, command: s.command, env: s.env, name });
      return { kind: "rex", rex, server: g.server, block, env: e };
    }
    if (g.kind === "tmux") {
      const tmux = this.tmux(r);
      const opened = tmuxOpened(await this.run(tmux, ["-S", g.server, "new-window", "-d", "-P", "-F", TMUX_OPENED, "-t", `${g.target}:`, ...(name ? ["-n", name.replaceAll("#", "##")] : []), "-c", s.folder.replaceAll("#", "##"), ...vars(s.env), "--", ...s.command], e));
      return opened.pane ? { kind: "tmux", tmux, server: ["-S", g.server], ...opened, env: e } : undefined;
    }
    const pane = herdrOpened(await this.herdrAsk<Record<string, unknown>>(g.server, "layout.apply", { workspace_id: g.target, ...(name ? { tab_label: name } : {}), focus: false, root: { type: "pane", cwd: s.folder, command: s.command, env: s.env } }));
    return pane ? { kind: "herdr", socket: g.server, pane } : undefined;
  }
}

function vars(env: Record<string, string>): string[] {
  return Object.entries(env).flatMap(([k, v]) => ["-e", `${k}=${v}`]);
}
