// Launching new agents with pircd on (docs/design.md, section 4,
// "Launching"): pircd does it for every pi of the computer, and a pi
// connected directly, or on a self-hosted relay, does it for itself, with
// the same code and the same setting, "launch" in host.json:
//
//   "auto"     beside the pi's group, in its Rex session, herdr
//              workspace or tmux session, in that order; else in a
//              background session "pirc", in Rex when a Rex server
//              answers, else in tmux; else nothing, saying why (the
//              default)
//   "rex"      beside the pi's Rex session, else in the Rex session "pirc"
//   "tmux"     beside the pi's tmux session, else in the session "pirc"
//   "herdr"    beside the pi's herdr workspace only
//   a command  ["argv", ...] or {"command": [...], "label", "description",
//              "timeout", "requests"}: run with the request's name as its
//              first argument, before the setting's own, and the request
//              as JSON on standard input
//
// What launching beside a group needs comes from the pi in it (a
// LaunchReport, local.proto): its multiplexer's socket and pane, the
// command that runs pi now, its PATH, SHELL and settings.
//
// The command's interface is fixed: fields may be added, never removed or
// changed; a break would be "v": 2, with 1 kept.
import { execFile, spawn as spawnChild, type ChildProcess, type SpawnOptions } from "node:child_process";
import { homedir } from "node:os";

import { configPath } from "./config.ts";
import { LAUNCH_ENV, launchFolder, onPath, STARTED_MS } from "./launch.ts";
import { rexBackground, rexBin, rexServer, rexStarted, REX_BACKGROUND, type RexAt } from "./rex.ts";
import { isKind, nearestFirst, terminal, terminalOf, type Kind, type Terminal, type Tools } from "./terminals/index.ts";
import { herdrSession } from "./terminals/herdr.ts";
import { BACKGROUND_SESSION, tmuxBackground, tmuxStarted } from "./terminals/tmux.ts";

export { BACKGROUND_SESSION, TMUX_OPENED, tmuxOpened } from "./terminals/tmux.ts";
export { herdrOpened } from "./terminals/herdr.ts";
export const COMMAND_TIMEOUT_MS = 5_000;
// The requests a command can be sent; one not listed in its setting never is.
export const COMMAND_REQUESTS = ["launch"] as const;
const TMUX_MS = 5_000;
// How long whether a Rex server answers is taken as known, for describing.
const REX_KNOWN_MS = 30_000;

export type LaunchSetting =
  | { kind: "auto" | Kind }
  | { kind: "command"; command: string[]; label: string; description: string; timeoutMs: number; requests: string[] };

/** host.json's "launch", or why it cannot be used. */
export function parseLaunch(v: unknown): LaunchSetting | { problem: string } {
  if (v === undefined || v === null || v === "auto") return { kind: "auto" };
  if (typeof v === "string" && isKind(v)) return { kind: v };
  const argv = (a: unknown) => (Array.isArray(a) && a.length > 0 && a.every((x) => typeof x === "string") && (a[0] as string).length > 0 ? (a as string[]) : undefined);
  const text = (t: unknown, max: number) => (typeof t === "string" ? t.replace(/[\p{Cc}\s]+/gu, " ").trim().slice(0, max) : "");
  const direct = argv(v);
  if (direct) return { kind: "command", command: direct, label: "command", description: "", timeoutMs: COMMAND_TIMEOUT_MS, requests: ["launch"] };
  if (typeof v === "object" && !Array.isArray(v)) {
    const o = v as Record<string, unknown>;
    const command = argv(o.command);
    if (!command) return { problem: 'host.json "launch": "command" must be a list of strings, the program first' };
    const timeout = typeof o.timeout === "number" && o.timeout > 0 ? o.timeout * 1000 : COMMAND_TIMEOUT_MS;
    const requests = Array.isArray(o.requests) ? o.requests.filter((r): r is string => typeof r === "string") : ["launch"];
    return { kind: "command", command, label: text(o.label, 64) || "command", description: text(o.description, 120), timeoutMs: timeout, requests };
  }
  return { problem: 'host.json "launch" must be "auto", "rex", "tmux", "herdr", a command, or {"command": [...]}' };
}

/** What a pi reports for launching beside it (local.proto, LaunchReport). */
export interface Report {
  // The pi's block, by the server's address and IDs, with its session's and
  // tab's labels; only when the pi runs in it (rex.ts, rexHere).
  rex?: { server: string; block: string; sessionId: string; session: string; window: string };
  tmux?: { socket: string; pane: string; session: string; window: string };
  herdr?: { socket: string; pane: string; workspace: string };
  command: string[];
  path: string;
  shell: string;
  env: Record<string, string>;
  tmuxTmpdir?: string;
  // REX_SERVER, when set: the Rex server a background session opens on,
  // else Rex's default one.
  rexServer?: string;
  // The agent's own process (LaunchReport.agent_pid).
  agentPid?: number;
}

/** One launch: the folder (checked), the window's name, and the request's ID. */
export interface LaunchRequest {
  cwd: string;
  name: string;
  launchId: string;
}

/** How a new agent opens, for the announcement: or why it cannot. */
export interface Described {
  // SessionAnnouncement.launcher, launcher_label, launcher_description.
  name: string;
  label: string;
  description: string;
  // SessionAnnouncement.launcher_unavailable, with name empty.
  unavailable?: string;
}

type Method =
  | { kind: "beside"; t: Terminal; r: Report }
  | { kind: "rex-background"; rex: string }
  | { kind: "background"; tmux: string }
  | { kind: "command" }
  | { kind: "none"; why: string };

/**
 * The pane a launch opened, by its exact ID, with what reaches it: the
 * only pane pircd reads or sends keys to for the launch (pane.ts).
 */
export type Opened =
  | { kind: "rex"; rex: string; server: string; block: string; env: NodeJS.ProcessEnv }
  // tmux's who: the pane's process and the server's ("<pane_pid> <pid>"),
  // and herdr's terminal: what tells this pane from a later one given the
  // same ID; left out, it is taken when the pane is first read.
  | { kind: "tmux"; tmux: string; server: string[]; pane: string; who?: string; env: NodeJS.ProcessEnv }
  | { kind: "herdr"; socket: string; pane: string; terminal?: string };

export type Run = (cmd: string, args: string[], env: NodeJS.ProcessEnv) => Promise<string>;
export const runTool: Run = (cmd, args, env) =>
  new Promise((resolve, reject) =>
    execFile(cmd, args, { env, timeout: TMUX_MS, encoding: "utf8", maxBuffer: 8 * 1024 * 1024 }, (err, out, stderr) => (err ? reject(new Error((stderr || err.message).trim().split("\n")[0])) : resolve(out))),
  );

// What a new agent does not get from the pi beside it: the token, the
// launch ID (its own is set), pi's own marker and the mark of pircd's
// service, which would make the agent act as that service.
const NOT_PASSED = new Set(["PIRC_TOKEN", LAUNCH_ENV, "PI_CODING_AGENT", "PIRC_PIRCD_SERVICE"]);

export interface LaunchingOptions {
  // The account file the new agent joins: this pircd's (config.ts, configPath).
  config?: string;
  // HOME and LANG for the new pi, and the folder the command runs in.
  home?: string;
  lang?: string;
  log?: (line: string) => void;
  run?: Run;
  spawn?: (cmd: string, args: string[], o: SpawnOptions) => ChildProcess;
  wait?: (ms: number) => Promise<void>;
  // Whether a program is on a PATH (launch.ts, onPath).
  find?: (name: string, path: string) => string | undefined;
  // Whether a Rex server answers changed what describe() says.
  onChange?: () => void;
}

export class Launching {
  private queue: Promise<unknown> = Promise.resolve();
  private toldBackground = false;
  private toldRex = false;
  private readonly home: string;
  // Whether a Rex server answers, by Rex's command and server: when last
  // asked, and the answer.
  private readonly rexUp = new Map<string, { at: number; up: boolean; asking?: Promise<boolean> }>();

  constructor(private readonly o: LaunchingOptions = {}) {
    this.home = o.home ?? homedir();
  }

  private find(name: string, path: string): string | undefined {
    return (this.o.find ?? onPath)(name, path);
  }

  // rex: Rex's command when a Rex server answers, for a background session.
  private method(s: LaunchSetting, r: Report | undefined, rex: string | undefined): Method {
    if (s.kind === "command") return s.requests.includes("launch") ? { kind: "command" } : { kind: "none", why: 'the command in host.json "launch" takes no launch request' };
    const auto = s.kind === "auto";
    // Beside the pi, in the nearest program it runs in that the setting allows.
    for (const t of nearestFirst()) if ((auto || s.kind === t.kind) && r && t.in(r)) return { kind: "beside", t, r };
    // A background session: Rex's, else tmux's; none of other programs.
    if (s.kind !== "auto" && s.kind !== "rex" && s.kind !== "tmux") return { kind: "none", why: `no pi here runs in ${terminal(s.kind).name}, which host.json "launch" names` };
    if (s.kind !== "tmux" && rex) return { kind: "rex-background", rex };
    if (s.kind === "rex") return { kind: "none", why: 'no Rex server answers here, which host.json "launch" names: start Rex, or set "launch" in host.json' };
    const tmux = this.find("tmux", r?.path || process.env.PATH || "");
    if (!tmux) return { kind: "none", why: this.rexCommand(r) ? 'tmux is not installed and no Rex server answers: start Rex or install tmux, or set "launch" in host.json' : 'tmux is not installed: install it, or set "launch" in host.json' };
    return { kind: "background", tmux };
  }

  // Whether a background session could open in Rex: the setting allows it
  // and nothing nearer comes first.
  private mayRexBackground(s: LaunchSetting, r: Report | undefined): boolean {
    if (s.kind !== "auto" && s.kind !== "rex") return false;
    return s.kind === "auto" ? !terminalOf(r) : !r?.rex;
  }

  private rexCommand(r: Report | undefined): string | undefined {
    return rexBin({ PATH: r?.path || process.env.PATH || "" }, (n, p) => this.find(n, p));
  }

  private rexKey(rex: string, r: Report | undefined): string {
    return `${rex}\0${r?.rexServer ?? ""}`;
  }

  // Asks whether a Rex server answers, once at a time per command and
  // server; a change from what was known is told (onChange).
  private askRex(rex: string, r: Report | undefined): Promise<boolean> {
    const key = this.rexKey(rex, r);
    const known = this.rexUp.get(key);
    if (known?.asking) return known.asking;
    const run = this.o.run ?? runTool;
    const asking = run(rex, [...rexServer(r?.rexServer), "whoami", "--json"], this.toolEnv(r))
      .then(() => true, () => false)
      .then((up) => {
        this.rexUp.set(key, { at: Date.now(), up });
        if (known && known.up !== up) this.o.onChange?.();
        return up;
      });
    this.rexUp.set(key, { at: known?.at ?? 0, up: known?.up ?? false, asking });
    return asking;
  }

  // As known for describing, asking again when not known lately.
  private rexKnown(s: LaunchSetting, r: Report | undefined): string | undefined {
    if (!this.mayRexBackground(s, r)) return undefined;
    const rex = this.rexCommand(r);
    if (!rex) return undefined;
    const known = this.rexUp.get(this.rexKey(rex, r));
    if (!known) {
      // Not known yet: told once asked.
      this.rexUp.set(this.rexKey(rex, r), { at: 0, up: false });
      void this.askRex(rex, r);
    } else if (!known.asking && Date.now() - known.at > REX_KNOWN_MS) void this.askRex(rex, r);
    return known?.up ? rex : undefined;
  }

  // As it is now, for a launch.
  private async rexNow(s: LaunchSetting, r: Report | undefined): Promise<string | undefined> {
    if (!this.mayRexBackground(s, r)) return undefined;
    const rex = this.rexCommand(r);
    return rex && (await this.askRex(rex, r)) ? rex : undefined;
  }

  /** How a new agent beside this report's pi opens; groupName is its group as the place names it. */
  describe(s: LaunchSetting | { problem: string }, r: Report | undefined, groupName = ""): Described {
    if ("problem" in s) return { name: "", label: "", description: "", unavailable: s.problem };
    const m = this.method(s, r, this.rexKnown(s, r));
    switch (m.kind) {
      case "command":
        return { name: "command", label: s.kind === "command" ? s.label : "command", description: s.kind === "command" ? s.description : "" };
      case "beside":
        return { name: m.t.kind, ...m.t.besideWords(m.r, groupName) };
      case "rex-background":
        return { name: "rex", label: "new Rex session", description: `a tab in Rex session ${REX_BACKGROUND}` };
      case "background":
        return { name: "tmux", label: "new tmux session", description: `a window in tmux session ${BACKGROUND_SESSION}` };
      case "none":
        return { name: "", label: "", description: "", unavailable: m.why };
    }
  }

  /** What the new pi gets on top of a bare environment (the command's "env"). */
  env(r: Report, launchId: string): Record<string, string> {
    const out: Record<string, string> = {};
    if (r.path) out.PATH = r.path;
    if (r.shell) out.SHELL = r.shell;
    out.HOME = this.home;
    const lang = this.o.lang ?? process.env.LANG;
    if (lang) out.LANG = lang;
    for (const [k, v] of Object.entries(r.env)) if (/^(PI|PIRC)_/.test(k) && !NOT_PASSED.has(k)) out[k] = v;
    // This pircd's account, whatever the pi beside says or leaves out.
    out.PIRC_CONFIG = this.o.config ?? configPath();
    // The Rex server the pi named, so that the new pi's background
    // sessions open there too; in Rex, its own server replaces it.
    if (r.rexServer) out.REX_SERVER = r.rexServer;
    out[LAUNCH_ENV] = launchId;
    return out;
  }

  /**
   * Opens a new pi, one launch at a time; resolves once it has opened, or
   * rejects with why not, in words for the person. The pane it opened,
   * where it knows it.
   */
  launch(s: LaunchSetting | { problem: string }, r: Report, req: LaunchRequest): Promise<Opened | undefined> {
    const next = this.queue.then(() => this.launchNow(s, r, req));
    this.queue = next.catch(() => {});
    return next;
  }

  private async launchNow(s: LaunchSetting | { problem: string }, r: Report, req: LaunchRequest): Promise<Opened | undefined> {
    if ("problem" in s) throw new Error(s.problem);
    const folder = launchFolder(req.cwd, this.home);
    if ("problem" in folder) throw new Error(folder.problem);
    if (!r.command.length) throw new Error("no pi here has said how to run pi: start one, or /reload one");
    const m = this.method(s, r, await this.rexNow(s, r));
    const env = this.env(r, req.launchId);
    switch (m.kind) {
      case "none":
        throw new Error(m.why);
      case "command":
        await this.command(s as Extract<LaunchSetting, { kind: "command" }>, r, { cwd: folder.path, name: req.name, env });
        return undefined;
      case "beside":
        return m.t.openBeside(this.tools(r), r, { cwd: folder.path, command: r.command, env, name: req.name });
      case "rex-background":
        return this.rexBackground(m.rex, folder.path, r.command, env, req.name, r);
      case "background":
        return this.background(m.tmux, folder.path, r.command, env, req.name, r);
    }
  }

  // What reaches the programs, for a launch beside or for the report's pi.
  private tools(r: Report | undefined): Tools {
    return { run: this.o.run ?? runTool, env: this.toolEnv(r), find: (n, p) => this.find(n, p), wait: this.o.wait ?? sleep, herdr: herdrSession };
  }

  // The tools' own environment: the pi's PATH, never a $TMUX or Rex
  // variable of pircd's; Rex's server is always named (rexServer), or its
  // default found from HOME and XDG_RUNTIME_DIR.
  private toolEnv(r: Report | undefined): NodeJS.ProcessEnv {
    const e: NodeJS.ProcessEnv = { PATH: r?.path || process.env.PATH || "/usr/bin:/bin", HOME: this.home };
    if (r?.tmuxTmpdir) e.TMUX_TMPDIR = r.tmuxTmpdir;
    else if (process.env.TMUX_TMPDIR) e.TMUX_TMPDIR = process.env.TMUX_TMPDIR;
    if (process.env.XDG_RUNTIME_DIR) e.XDG_RUNTIME_DIR = process.env.XDG_RUNTIME_DIR;
    return e;
  }

  // A tab in the background session "pirc" on the Rex server that
  // answers, made if missing.
  private async rexBackground(rex: string, cwd: string, command: string[], env: Record<string, string>, name: string, r: Report): Promise<Opened> {
    const run = this.o.run ?? runTool;
    const e = this.toolEnv(r);
    const { block, server } = await rexBackground(run, rex, e, r.rexServer, { cwd, command, env, name });
    if (!this.toldRex) {
      this.toldRex = true;
      this.o.log?.(`new agents open in Rex session ${REX_BACKGROUND}: Rex shows it among its sessions`);
    }
    await rexStarted(run, rex, e, server, block, () => (this.o.wait ?? sleep)(STARTED_MS));
    return { kind: "rex", rex, server, block, env: e };
  }

  // A window in the background session "pirc" on the person's default
  // tmux server, made if missing.
  private async background(tmux: string, cwd: string, command: string[], env: Record<string, string>, name: string, r: Report): Promise<Opened | undefined> {
    const t = this.tools(r);
    const opened = await tmuxBackground(t, tmux, { cwd, command, env, name });
    if (!this.toldBackground) {
      this.toldBackground = true;
      this.o.log?.(`new agents open in tmux session ${BACKGROUND_SESSION}: tmux attach -t ${BACKGROUND_SESSION} shows them`);
    }
    await tmuxStarted(t, tmux, [], opened?.kind === "tmux" ? opened.pane : "");
    return opened;
  }

  // The person's own command: the request's name as its first argument,
  // the request as JSON on standard input, in a process group of its own,
  // judged by its exit.
  private command(s: Extract<LaunchSetting, { kind: "command" }>, r: Report, req: { cwd: string; name: string; env: Record<string, string> }): Promise<void> {
    const at = terminalOf(r);
    const group = at ? at.commandGroup(r) : null;
    const input = JSON.stringify({ v: 1, cwd: req.cwd, command: r.command, env: req.env, name: req.name, group }) + "\n";
    const spawn = this.o.spawn ?? spawnChild;
    const env: Record<string, string> = { PATH: r.path || process.env.PATH || "/usr/bin:/bin", HOME: this.home };
    for (const k of ["USER", "LANG", "TMPDIR", "PIRC_CONFIG"]) if (process.env[k]) env[k] = process.env[k]!;
    return new Promise((resolve, reject) => {
      let child: ChildProcess;
      try {
        child = spawn(s.command[0]!, ["launch", ...s.command.slice(1)], { cwd: this.home, env, detached: true, stdio: ["pipe", "ignore", "pipe"] });
      } catch (e) {
        return reject(new Error(`the launch command could not be run: ${(e as Error).message}`));
      }
      let err = "";
      let done = false;
      let kill: NodeJS.Timeout | undefined;
      const finish = (e?: Error) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        // Its standard error may be held open by what it started.
        child.stderr?.destroy();
        if (e) reject(e);
        else resolve();
      };
      child.stderr?.setEncoding("utf8");
      child.stderr?.on("data", (d: string) => {
        if (err.length < 4096) err += d;
      });
      child.stdin?.on("error", () => {});
      child.stdin?.end(input);
      child.on("error", (e) => finish(new Error(`the launch command could not be run: ${e.message}`)));
      child.on("exit", (code, signal) => {
        clearTimeout(kill);
        if (code === 0) return finish();
        if (code === 126 || code === 127) return finish(new Error(`the launch command could not be run (status ${code})`));
        const line = err.trim().split("\n")[0]?.trim();
        finish(new Error(line ? line.slice(0, 300) : signal ? `the launch command was ended by ${signal}` : `the launch command failed with status ${code}`));
      });
      const timer = setTimeout(() => {
        signalGroup(child, "SIGTERM");
        kill = setTimeout(() => signalGroup(child, "SIGKILL"), 1000);
        kill.unref();
        finish(new Error("the launch command did not finish"));
      }, s.timeoutMs);
    });
  }
}

function signalGroup(child: ChildProcess, sig: NodeJS.Signals): void {
  try {
    if (child.pid) process.kill(-child.pid, sig);
  } catch {
    // Gone already.
  }
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** A report as the local link carries it (local.proto, LaunchReport). */
export function reportFrame(r: Report) {
  return { case: "report" as const, value: { rex: r.rex, tmux: r.tmux, herdr: r.herdr, command: r.command, path: r.path, shell: r.shell, env: r.env, tmuxTmpdir: r.tmuxTmpdir ?? "", rexServer: r.rexServer ?? "", agentPid: r.agentPid ?? 0 } };
}

/**
 * This process's own report: what launching beside it needs, with its
 * group named. Rex comes first, when this process runs in it.
 */
export async function ownReport(env: NodeJS.ProcessEnv, command: string[], tmuxAt: () => Promise<{ session: string; window: string } | undefined>, herdrWorkspace: () => Promise<string | undefined>, rexAt: () => Promise<RexAt | undefined> = async () => undefined): Promise<Report> {
  const rex = await rexAt().catch(() => undefined);
  const r = envReport(env, command, rex);
  if (r.rex) return r;
  if (r.herdr) r.herdr.workspace = (await herdrWorkspace().catch(() => undefined)) ?? "";
  else if (r.tmux) {
    const at = await tmuxAt().catch(() => undefined);
    r.tmux.session = at?.session ?? "";
    r.tmux.window = at?.window ?? "";
  }
  return r;
}

/**
 * What the environment says of where this process runs, without asking
 * tmux or herdr: enough to choose a method and describe it. Rex's block
 * counts only once found to run this process (rexHere), and then alone.
 */
export function envReport(env: NodeJS.ProcessEnv, command: string[] = [], rex?: Pick<RexAt, "server" | "block" | "sessionId" | "session" | "window">): Report {
  const r: Report = { command, path: env.PATH ?? "", shell: env.SHELL ?? "", env: {} };
  for (const [k, v] of Object.entries(env)) if (v !== undefined && /^(PI|PIRC)_/.test(k) && k !== "PIRC_TOKEN" && k !== LAUNCH_ENV && k !== "PI_CODING_AGENT") r.env[k] = v;
  if (env.TMUX_TMPDIR) r.tmuxTmpdir = env.TMUX_TMPDIR;
  if (env.REX_SERVER) r.rexServer = env.REX_SERVER;
  if (rex) r.rex = { server: rex.server, block: rex.block, sessionId: rex.sessionId, session: rex.session, window: rex.window };
  else if (env.HERDR_ENV === "1" && env.HERDR_SOCKET_PATH && env.HERDR_PANE_ID) r.herdr = { socket: env.HERDR_SOCKET_PATH, pane: env.HERDR_PANE_ID, workspace: "" };
  else if (env.TMUX && env.TMUX_PANE) r.tmux = { socket: env.TMUX.split(",")[0]!, pane: env.TMUX_PANE, session: "", window: "" };
  return r;
}

/** This process's tmux session and window, as its server names them now. */
export async function tmuxAt(env: NodeJS.ProcessEnv, run: Run = runTool): Promise<{ session: string; window: string } | undefined> {
  if (!env.TMUX || !env.TMUX_PANE) return undefined;
  const [session = "", window = ""] = (await run("tmux", ["display-message", "-p", "-t", env.TMUX_PANE, "#{session_name}\t#{window_name}"], env)).replace(/\n$/, "").split("\t");
  return { session, window };
}

/** This process's herdr workspace, by ID. */
export async function herdrAt(env: NodeJS.ProcessEnv): Promise<string | undefined> {
  if (env.HERDR_ENV !== "1" || !env.HERDR_SOCKET_PATH || !env.HERDR_PANE_ID) return undefined;
  const h = herdrSession(env.HERDR_SOCKET_PATH);
  const timer = setTimeout(() => h.close(), TMUX_MS);
  try {
    const { pane } = (await h.ask("pane.current", { caller_pane_id: env.HERDR_PANE_ID })) as { pane?: { workspace_id?: string } };
    return pane?.workspace_id;
  } finally {
    clearTimeout(timer);
    h.close();
  }
}
