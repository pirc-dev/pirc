// cmux: a tab (cmux's surface) by its ID in a workspace, reached through
// cmux's control socket with its CLI; new tabs in the agent's workspace,
// not focused.
//
// cmux lets only programs started inside it use its socket, unless its
// socket mode is "automation" (or wider): pircd, started outside it, needs
// that setting, and says so when cmux refuses it.
//
// cmux closes a tab whose program ended (one that ended at once stays,
// marked as exited), and a workspace with its last tab, a moment later.
// It moves a running tab to another workspace. It has no background
// workspace of PiRC's: it opens beside an agent only.
import { basename } from "node:path";

import type { Place } from "@pirc/protocol";

import { onPath, STARTED_MS } from "../launch.ts";
import type { Opened, Report } from "../launching.ts";
import { GONE, Refused, screenText, type Key, type Pane } from "../pane.ts";
import { placeOf } from "../place.ts";
import { run as detectRun, type ReportPart, type Run, type Terminal, type Tools } from "./terminal.ts";

// cmux's own name for each key PiRC sends.
const KEYS: Record<Key, string> = { enter: "enter", escape: "escape", up: "up", down: "down", left: "left", right: "right", tab: "tab", backspace: "backspace" };

// Where Homebrew's cask links the CLI, and where the app keeps it.
const APP_CLI = "/Applications/cmux.app/Contents/Resources/bin/cmux";

const REFUSED = /access denied|only processes started inside cmux/i;
const SETTING = 'cmux lets only programs started inside it control it: set its socket mode to automation (Settings, or "automation": {"socketControlMode": "automation"} in ~/.config/cmux/cmux.json)';

type CmuxOpened = Extract<Opened, { kind: "cmux" }>;

/** The process's tab, when it runs in cmux. */
function cmuxHere(env: NodeJS.ProcessEnv): { socket: string; workspace: string; surface: string } | undefined {
  const socket = env.CMUX_SOCKET_PATH;
  const surface = env.CMUX_SURFACE_ID;
  if (!socket || !surface) return undefined;
  return { socket, workspace: env.CMUX_WORKSPACE_ID ?? "", surface };
}

/** A word as a POSIX shell reads it back unchanged. */
function quote(s: string): string {
  return /^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replaceAll("'", `'\\''`)}'`;
}

/** The command as a new tab's shell line runs it (cmux hands it to bash after `exec -l`), with the launch's variables. */
function line(t: Tools, env: Record<string, string>, command: string[]): string {
  const vars = Object.entries(env).map(([k, v]) => `${k}=${v}`);
  const argv = vars.length ? [t.find("env", t.env.PATH ?? "") ?? "/usr/bin/env", ...vars, ...command] : command;
  return argv.map(quote).join(" ");
}

/** The environment the CLI runs with: the socket named on its command line only, no notices. */
function cliEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const e: NodeJS.ProcessEnv = { ...env, CMUX_QUIET: "1" };
  for (const k of ["CMUX_SOCKET", "CMUX_SOCKET_PATH", "CMUX_WORKSPACE_ID", "CMUX_SURFACE_ID", "CMUX_TAB_ID"]) delete e[k];
  return e;
}

interface Tab {
  id: string;
  title: string;
  // cmux's render health: "shell_exited" once its program ended.
  health: string;
  // In its workspace, from 0.
  index: number;
  workspace: string;
  workspaceTitle: string;
}

/** What asks one cmux: its CLI, on its socket. */
function server(run: Run, cmux: string, socket: string, env: NodeJS.ProcessEnv) {
  const e = cliEnv(env);
  const cli = async (args: string[]) => {
    try {
      return await run(cmux, ["--socket", socket, ...args], e);
    } catch (err) {
      if (REFUSED.test((err as Error).message)) throw new Error(SETTING);
      throw err;
    }
  };
  const json = async <T>(args: string[]): Promise<T> => {
    const out = await cli(args);
    try {
      return JSON.parse(out) as T;
    } catch {
      throw new Error(`cmux answered no JSON: ${JSON.stringify(out.slice(0, 200))}`);
    }
  };
  const self = {
    cli,
    rpc: <T>(method: string, params: Record<string, unknown>) => json<T>(["rpc", method, JSON.stringify(params)]),
    /** Every workspace, in every window, with its terminal tabs. */
    async workspaces(): Promise<{ id: string; title: string; tabs: Tab[] }[]> {
      type Surface = { id: string; title?: string; render_health?: string; type?: string };
      type Tree = { windows: { workspaces: { id: string; title?: string; panes: { surfaces: Surface[] }[] }[] }[] };
      const tree = await json<Tree>(["--json", "--id-format", "both", "tree", "--all"]);
      return tree.windows.flatMap((w) =>
        w.workspaces.map((ws) => ({
          id: ws.id,
          title: ws.title ?? "",
          tabs: ws.panes
            .flatMap((p) => p.surfaces)
            .map((s, index) => ({ s, index }))
            .filter(({ s }) => s.type === "terminal")
            .map(({ s, index }) => ({ id: s.id, title: s.title ?? "", health: s.render_health ?? "", index, workspace: ws.id, workspaceTitle: ws.title ?? "" })),
        })),
      );
    },
    /** Every terminal tab, in every window and workspace. */
    async tabs(): Promise<Tab[]> {
      return (await self.workspaces()).flatMap((w) => w.tabs);
    },
  };
  return self;
}

type Server = ReturnType<typeof server>;

function bin(t: Tools): string {
  return t.find("cmux", t.env.PATH ?? "") ?? APP_CLI;
}

const ended = (tab: Tab) => tab.health === "shell_exited";

/** A new tab in the workspace, not focused, labelled `name` if given. Not yet checked to have started (cmuxStarted). */
async function openTab(t: Tools, socket: string, workspace: string, cwd: string, label: string, env: Record<string, string>, command: string[]): Promise<CmuxOpened> {
  const cmux = bin(t);
  const s = server(t.run, cmux, socket, t.env);
  // initial_command takes the place of the tab's shell.
  const made = await s.rpc<{ surface_id?: string; workspace_id?: string }>("surface.create", { workspace_id: workspace, type: "terminal", working_directory: cwd, initial_command: line(t, env, command), focus: false });
  if (!made.surface_id) throw new Error("cmux did not say which tab it opened");
  const ws = made.workspace_id || workspace;
  if (label) await s.cli(["rename-tab", "--workspace", ws, "--surface", made.surface_id, label]);
  return { kind: "cmux", cmux, socket, workspace: ws, surface: made.surface_id, env: t.env };
}

/** A pi that does not start leaves its tab exited, or closed: looked for STARTED_MS after. */
async function cmuxStarted(t: Tools, o: CmuxOpened): Promise<void> {
  await t.wait(STARTED_MS);
  const tab = (await server(t.run, o.cmux, o.socket, t.env).tabs().catch(() => [])).find((x) => x.id === o.surface);
  if (!tab || ended(tab)) throw new Error("pi closed as soon as it started; start pi by hand in that folder to see why");
}

function cmuxPane(o: CmuxOpened, run: Run): Pane {
  const s = server(run, o.cmux, o.socket, o.env);
  // The tab as cmux has it now: a move changes its workspace.
  const now = async (): Promise<Tab | undefined> => {
    let tabs: Tab[];
    try {
      tabs = await s.tabs();
    } catch (e) {
      // cmux quit: its socket is gone.
      if (/socket not found|connection refused|no such file/i.test((e as Error).message)) return undefined;
      throw e;
    }
    return tabs.find((x) => x.id === o.surface);
  };
  const ready = async (): Promise<Tab> => {
    const tab = await now();
    if (!tab) throw new Refused(GONE);
    if (ended(tab)) throw new Refused("the agent has ended");
    return tab;
  };
  const at = (tab: Tab) => ["--workspace", tab.workspace, "--surface", o.surface];
  return {
    async read() {
      const tab = await now();
      if (!tab) return undefined;
      const screen = await s.cli(["read-screen", ...at(tab)]);
      return { screen: screenText(screen), ended: ended(tab) };
    },
    async key(k) {
      await s.cli(["send-key", ...at(await ready()), KEYS[k]]);
    },
    // cmux refuses to type over a draft someone is writing in an agent it knows.
    async text(x, enter) {
      const tab = await ready();
      await s.cli(["send", ...at(tab), "--", x]);
      if (enter) await s.cli(["send-key", ...at(tab), KEYS.enter]);
    },
  };
}

// The agent's cmux, as its report names it.
function of(t: Tools, r: Report): Server {
  return server(t.run, bin(t), r.cmux!.socket, t.env);
}

// The agent's tab, as cmux has it now.
async function tabNow(t: Tools, r: Report): Promise<Tab> {
  const tab = (await of(t, r).tabs()).find((x) => x.id === r.cmux!.surface);
  if (!tab) throw new Error("the agent's cmux tab has gone");
  return tab;
}

/** A process's program's name, and its parent. */
async function comm(t: Tools, pid: number): Promise<string> {
  return basename((await t.run("ps", ["-o", "comm=", "-p", String(pid)], t.env).catch(() => "")).trim());
}
async function parentOf(t: Tools, pid: number): Promise<number | undefined> {
  const n = Number((await t.run("ps", ["-o", "ppid=", "-p", String(pid)], t.env).catch(() => "")).trim());
  return n > 0 ? n : undefined;
}
// cmux starts each tab's program under login(1).
const isLogin = async (t: Tools, pid: number) => (await comm(t, pid)) === "login";

/** The process's tab, where cmux has it now; the environment's workspace where cmux does not answer. */
async function cmuxNow(env: NodeJS.ProcessEnv): Promise<{ socket: string; tab?: Tab; workspace: string; surface: string } | undefined> {
  const c = cmuxHere(env);
  if (!c) return undefined;
  const cmux = onPath("cmux", env.PATH ?? "") ?? APP_CLI;
  const tab = (await server(detectRun, cmux, c.socket, env).tabs().catch(() => [])).find((x) => x.id === c.surface);
  return { ...c, tab, workspace: tab?.workspace ?? c.workspace };
}

function cmuxEnvPart(env: NodeJS.ProcessEnv): ReportPart | undefined {
  const c = cmuxHere(env);
  return c && { cmux: c };
}

async function cmuxPlace(env: NodeJS.ProcessEnv): Promise<Place | undefined> {
  const c = await cmuxNow(env);
  if (!c?.tab) return undefined;
  return placeOf({ kind: "cmux", group: c.tab.workspaceTitle, window: c.tab.title, windowNumber: c.tab.index + 1 });
}

export const cmux: Terminal = {
  kind: "cmux",
  name: "cmux",
  envKeys: ["CMUX_SOCKET_PATH", "CMUX_WORKSPACE_ID", "CMUX_SURFACE_ID"],
  paneKey: "CMUX_SURFACE_ID",

  envPart: cmuxEnvPart,
  async ownPart(env) {
    const c = await cmuxNow(env);
    return c && { cmux: { socket: c.socket, workspace: c.workspace, surface: c.surface } };
  },
  async locate(env) {
    const place = await cmuxPlace(env);
    return place && { place };
  },
  async openedOf(env) {
    const c = cmuxHere(env);
    if (!c) return undefined;
    return { kind: "cmux", cmux: onPath("cmux", env.PATH ?? "") ?? APP_CLI, socket: c.socket, workspace: c.workspace, surface: c.surface, env };
  },
  in: (r) => !!r?.cmux,
  groupKey: (r) => `cmux\0${r.cmux!.socket}\0${r.cmux!.workspace}`,
  commandGroup: (r) => ({ kind: "cmux", socket: r.cmux!.socket, workspace: r.cmux!.workspace }),
  current: (r, shape) => (shape.workspace ? { ...r, cmux: { ...r.cmux!, workspace: shape.workspace } } : r),
  groupWords: (r) => `cmux workspace ${r.cmux!.workspace}`,

  besideWords: (_r, group) => ({ label: "new cmux tab", description: group ? `a tab in cmux workspace ${group}` : "a tab in its cmux workspace" }),
  where: (group) => `a tab in cmux workspace ${group}`,
  // In the workspace the pi's tab is in now: a move changes it.
  async openBeside(t, r, tab) {
    const c = r.cmux!;
    const workspace = (await of(t, r).tabs().catch(() => [])).find((x) => x.id === c.surface)?.workspace ?? c.workspace;
    const o = await openTab(t, c.socket, workspace, tab.cwd, tab.name, tab.env, tab.command);
    await cmuxStarted(t, o);
    return o;
  },

  pane: (o, run) => cmuxPane(o as CmuxOpened, run),

  // A tab holds one terminal: the agent is always alone in it.
  async rename(t, r, name) {
    const tab = await tabNow(t, r);
    if (tab.title === name) return false;
    await of(t, r).cli(["rename-tab", "--workspace", tab.workspace, "--surface", tab.id, name]);
    return true;
  },
  async shape(t, r, _pid, ppid, via, how) {
    const tab = await tabNow(t, r);
    const agentRoot = await isLogin(t, ppid);
    const above = agentRoot ? undefined : await parentOf(t, ppid);
    const shellRoot = above !== undefined && (await isLogin(t, above));
    return {
      alone: true,
      how: how(await via((pp) => pp === ppid && shellRoot), agentRoot),
      label: tab.title,
      window: tab.id,
      index: tab.index + 1,
      tab: tab.id,
      workspace: tab.workspace,
      workspaceName: tab.workspaceTitle,
    };
  },
  // The tab started again where it lasts (cmux closes one whose program
  // ended); else a tab in its workspace; else, the workspace closed with
  // it, a workspace again by its name.
  async replace(t, r, shape, s) {
    const c = r.cmux!;
    const srv = of(t, r);
    const cmd = line(t, s.env, s.command);
    const workspace = shape.workspace || c.workspace;
    if ((await srv.tabs()).some((x) => x.id === c.surface && !ended(x))) {
      const made = await srv.rpc<{ surface_id?: string }>("surface.respawn", { workspace_id: workspace, surface_id: c.surface, working_directory: s.folder, initial_command: cmd }).catch(() => undefined);
      if (made?.surface_id) return { kind: "cmux", cmux: bin(t), socket: c.socket, workspace, surface: made.surface_id, env: t.env };
    }
    // The workspace may close as this runs: its last tab has just ended.
    try {
      if ((await srv.tabs()).some((x) => x.workspace === workspace)) return await openTab(t, c.socket, workspace, s.folder, shape.label, s.env, s.command);
    } catch (e) {
      if (!/not.?found/i.test((e as Error).message)) throw e;
    }
    const ws = await srv.rpc<{ workspace_id?: string; surface_id?: string }>("workspace.create", { ...(shape.workspaceName ? { title: shape.workspaceName } : {}), working_directory: s.folder, initial_command: cmd, focus: false });
    if (!ws.workspace_id || !ws.surface_id) throw new Error("cmux made no workspace");
    if (shape.label) await srv.cli(["rename-tab", "--workspace", ws.workspace_id, "--surface", ws.surface_id, shape.label]);
    return { kind: "cmux", cmux: bin(t), socket: c.socket, workspace: ws.workspace_id, surface: ws.surface_id, env: t.env };
  },
  async keepPane() {},
  async type(t, r, text) {
    const tab = await tabNow(t, r);
    const srv = of(t, r);
    await srv.cli(["send", "--workspace", tab.workspace, "--surface", tab.id, "--", text]);
    await srv.cli(["send-key", "--workspace", tab.workspace, "--surface", tab.id, KEYS.enter]);
  },
  async paneOfReport(t, r) {
    const c = r.cmux!;
    return { kind: "cmux", cmux: bin(t), socket: c.socket, workspace: c.workspace, surface: c.surface, env: t.env };
  },
  // Each cmux the reports name.
  async groups(tools, reports, _base, add) {
    const found = new Map<string, Report>();
    for (const r of reports) if (r.cmux) found.set(r.cmux.socket, r);
    for (const [socket, r] of found) {
      const t = tools(r);
      try {
        for (const w of await server(t.run, bin(t), socket, t.env).workspaces()) add({ kind: "cmux", name: w.title, server: socket, target: w.id });
      } catch {
        // cmux not running there, or refusing pircd.
      }
    }
  },
  movesLive: (r, _shape, g) => !!r.cmux && r.cmux.socket === g.server,
  async moveLive(t, r, _shape, g) {
    await of(t, r).cli(["move-surface", "--surface", r.cmux!.surface, "--workspace", g.target, "--focus", "false"]);
  },
  async startIn(t, g, s, name) {
    return openTab(t, g.server, g.target, s.folder, name, s.env, s.command);
  },
};
