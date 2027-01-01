// zellij: a pane by its ID (terminal_N) in a session, reached through
// zellij's folders: its sockets, named by each session's ID, and its
// cache, which holds the sessions' names; new tabs by new-tab, not
// focused.
//
// zellij makes a tab only while a client is attached to its session: with
// none, new-tab answers with an ID and makes nothing. A new agent in a
// session nobody has open is a pane in its current tab instead. zellij has
// no background session of PiRC's (it opens beside an agent only), and
// moves no pane to another session: a move starts the agent again there.
//
// zellij keeps a pane whose command ended, marked as exited, and says
// nothing of a pane that is not there: text typed into one is lost, a
// screen read of one is empty. So a pane is always looked for first. A
// session started again under its name numbers its panes from the start,
// so a pane is taken with its session's ID, the name of its socket.
import { existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import type { Place } from "@pirc/protocol";

import { onPath, STARTED_MS } from "../launch.ts";
import type { Opened, Report } from "../launching.ts";
import { GONE, NOT_THERE, Refused, screenText, type Key, type Pane } from "../pane.ts";
import { placeOf } from "../place.ts";
import { run as detectRun, type ReportPart, type Run, type Terminal, type Tools } from "./terminal.ts";

const KEYS: Record<Key, string> = { enter: "Enter", escape: "Esc", up: "Up", down: "Down", left: "Left", right: "Right", tab: "Tab", backspace: "Backspace" };

type ZellijOpened = Extract<Opened, { kind: "zellij" }>;

/**
 * The folder of zellij's sockets, as zellij finds it for this
 * environment: $ZELLIJ_SOCKET_DIR, else on Linux $XDG_RUNTIME_DIR/zellij,
 * else zellij-<uid> in the temporary folder. A pane is not told it, and
 * pircd has none of these but the last, so a report names it.
 */
export function zellijSockets(env: NodeJS.ProcessEnv): string {
  if (env.ZELLIJ_SOCKET_DIR) return env.ZELLIJ_SOCKET_DIR;
  if (process.platform === "linux" && env.XDG_RUNTIME_DIR) return join(env.XDG_RUNTIME_DIR, "zellij");
  return join(env.TMPDIR || tmpdir(), `zellij-${process.getuid?.() ?? 0}`);
}

/** Whether a session of that ID still runs: its socket, in a folder per version of zellij's protocol. */
function sessionLives(sockets: string, id: string): boolean {
  try {
    return readdirSync(sockets).some((v) => existsSync(join(sockets, v, id)));
  } catch {
    return false;
  }
}

/** The process's session and pane, when it runs in zellij, with zellij's folders as it finds them. */
function zellijHere(env: NodeJS.ProcessEnv): Folders & { session: string; sessionId: string; pane: string } | undefined {
  const session = env.ZELLIJ_SESSION_NAME;
  const pane = env.ZELLIJ_PANE_ID;
  if (env.ZELLIJ === undefined || !session || !pane) return undefined;
  return { sockets: zellijSockets(env), cache: env.XDG_CACHE_HOME ?? "", session, sessionId: env.ZELLIJ_SESSION_ID ?? "", pane };
}

/**
 * Where a zellij is: its sockets' folder, and $XDG_CACHE_HOME ("" for
 * zellij's default), where it keeps its sessions' names. A process with
 * another cache finds a session by its ID alone.
 */
export interface Folders {
  sockets: string;
  cache: string;
}

/** The environment that reaches the zellij at `f`. */
function reaching(env: NodeJS.ProcessEnv, f: Folders): NodeJS.ProcessEnv {
  const e: NodeJS.ProcessEnv = { ...env, ZELLIJ_SOCKET_DIR: f.sockets };
  if (f.cache) e.XDG_CACHE_HOME = f.cache;
  else delete e.XDG_CACHE_HOME;
  return e;
}

/** A group's server (Found.server): both folders. */
const serverOf = (f: Folders) => JSON.stringify([f.sockets, f.cache]);
function foldersOf(server: string): Folders {
  const [sockets = "", cache = ""] = JSON.parse(server) as string[];
  return { sockets, cache };
}

interface PaneInfo {
  id: number;
  is_plugin: boolean;
  is_floating: boolean;
  exited: boolean;
  exit_status: number | null;
  tab_id: number;
  tab_position: number;
  tab_name: string;
}

/** What asks one session: `zellij --session <session> action ...`. */
function session(run: Run, zellij: string, f: Folders, name: string, env: NodeJS.ProcessEnv) {
  const e = reaching(env, f);
  const action = (args: string[]) => run(zellij, ["--session", name, "action", ...args], e);
  return {
    action,
    async panes(): Promise<PaneInfo[]> {
      const out = await action(["list-panes", "--json", "--all"]);
      let all: PaneInfo[];
      try {
        all = JSON.parse(out) as PaneInfo[];
      } catch {
        throw new Error(`zellij listed no panes: ${JSON.stringify(out.slice(0, 200))}`);
      }
      return all.filter((p) => !p.is_plugin);
    },
  };
}

function bin(t: Tools): string {
  return t.find("zellij", t.env.PATH ?? "") ?? "zellij";
}

const paneName = (id: number | string) => `terminal_${id}`;

/** The command as a pane runs it, with the launch's variables. */
function withEnv(t: Tools, env: Record<string, string>, command: string[]): string[] {
  const vars = Object.entries(env).map(([k, v]) => `${k}=${v}`);
  return vars.length ? [t.find("env", t.env.PATH ?? "") ?? "/usr/bin/env", ...vars, ...command] : command;
}

/**
 * A new tab in the session, not focused, labelled `name` if given; a pane
 * in its current tab where no client is attached. Not yet checked to
 * have started (zellijStarted).
 */
async function openTab(t: Tools, f: Folders, group: string, cwd: string, label: string, env: Record<string, string>, command: string[], sessionId?: string): Promise<ZellijOpened> {
  const zellij = bin(t);
  const s = session(t.run, zellij, f, group, t.env);
  const argv = withEnv(t, env, command);
  const opened = (pane: string): ZellijOpened => ({ kind: "zellij", zellij, sockets: f.sockets, cache: f.cache, session: group, pane, ...(sessionId ? { sessionId } : {}), env: t.env });
  // The first line of list-clients is its heading.
  if ((await s.action(["list-clients"])).trim().split("\n").length > 1) {
    const tab = (await s.action(["new-tab", "--no-focus", ...(label ? ["--name", label] : []), "--cwd", cwd, "--", ...argv])).trim();
    const pane = (await s.panes()).find((p) => String(p.tab_id) === tab);
    if (pane) return opened(String(pane.id));
  }
  const made = (await s.action(["new-pane", "--no-focus", "--cwd", cwd, ...(label ? ["--name", label] : []), "--", ...argv])).trim();
  const id = /^terminal_(\d+)$/.exec(made)?.[1];
  if (!id) throw new Error(`zellij did not say which pane it opened${made ? `: ${made.slice(0, 120)}` : ""}`);
  return opened(id);
}

/** A pi that does not start leaves its pane exited: looked for STARTED_MS after. */
async function zellijStarted(t: Tools, o: ZellijOpened): Promise<void> {
  await t.wait(STARTED_MS);
  let p: PaneInfo | undefined;
  try {
    p = (await session(t.run, o.zellij, o, o.session, t.env).panes()).find((x) => String(x.id) === o.pane);
  } catch {
    p = undefined;
  }
  if (!p || p.exited) {
    const status = p?.exit_status;
    throw new Error(`pi closed as soon as it started${status != null ? `, with status ${status}` : ""}; start pi by hand in that folder to see why`);
  }
}

function zellijPane(o: ZellijOpened, run: Run): Pane {
  const s = session(run, o.zellij, o, o.session, o.env);
  // Who the pane is: its session's ID, as the launch opened it.
  const now = async (): Promise<PaneInfo | undefined> => {
    if (o.sessionId && !sessionLives(o.sockets, o.sessionId)) return undefined;
    let panes: PaneInfo[];
    try {
      panes = await s.panes();
    } catch (e) {
      if (NOT_THERE.test((e as Error).message) || /not found|no session|no active/i.test((e as Error).message)) return undefined;
      throw e;
    }
    return panes.find((p) => String(p.id) === o.pane);
  };
  const ready = async () => {
    const p = await now();
    if (!p) throw new Refused(GONE);
    if (p.exited) throw new Refused("the agent has ended");
  };
  return {
    async read() {
      const p = await now();
      if (!p) return undefined;
      const screen = await s.action(["dump-screen", "--pane-id", paneName(o.pane)]);
      return { screen: screenText(screen), ended: p.exited };
    },
    async key(k) {
      await ready();
      await s.action(["send-keys", "--pane-id", paneName(o.pane), KEYS[k]]);
    },
    async text(x, enter) {
      await ready();
      await s.action(["write-chars", "--pane-id", paneName(o.pane), x]);
      if (enter) await s.action(["send-keys", "--pane-id", paneName(o.pane), KEYS.enter]);
    },
  };
}

// The agent's session, as its report names it.
function of(t: Tools, r: Report) {
  return session(t.run, bin(t), r.zellij!, r.zellij!.session, t.env);
}

// The agent's pane and its tab's, as zellij has them now.
async function paneNow(t: Tools, r: Report): Promise<{ pane: PaneInfo; panes: number }> {
  const all = await of(t, r).panes();
  const pane = all.find((p) => String(p.id) === r.zellij!.pane);
  if (!pane) throw new Error("the agent's zellij pane has gone");
  return { pane, panes: all.filter((p) => p.tab_id === pane.tab_id && !p.is_floating).length };
}

/** Whether a process is zellij's (its server): the program of a pane is its child. */
async function isZellij(t: Tools, pid: number): Promise<boolean> {
  const name = await t.run("ps", ["-o", "comm=", "-p", String(pid)], t.env).catch(() => "");
  return basename(name.trim()) === "zellij";
}

async function parentOf(t: Tools, pid: number): Promise<number | undefined> {
  const out = await t.run("ps", ["-o", "ppid=", "-p", String(pid)], t.env).catch(() => "");
  const n = Number(out.trim());
  return n > 0 ? n : undefined;
}

// The pane's part of a report, from zellij's variables.
function zellijEnvPart(env: NodeJS.ProcessEnv): ReportPart | undefined {
  const z = zellijHere(env);
  return z && { zellij: { sockets: z.sockets, cache: z.cache, session: z.session, sessionId: z.sessionId, pane: z.pane } };
}

/** The process's tab, as its session names it now. */
async function zellijPlace(env: NodeJS.ProcessEnv): Promise<Place | undefined> {
  const z = zellijHere(env);
  if (!z) return undefined;
  const pane = (await session(detectRun, "zellij", z, z.session, env).panes()).find((p) => String(p.id) === z.pane);
  return placeOf({ kind: "zellij", group: z.session, window: pane?.tab_name, windowNumber: pane && pane.tab_position + 1 });
}

export const zellij: Terminal = {
  kind: "zellij",
  name: "zellij",
  // The last three find zellij's folders, which a pane is not told.
  envKeys: ["ZELLIJ", "ZELLIJ_SESSION_NAME", "ZELLIJ_SESSION_ID", "ZELLIJ_PANE_ID", "ZELLIJ_SOCKET_DIR", "XDG_RUNTIME_DIR", "XDG_CACHE_HOME"],
  paneKey: "ZELLIJ_PANE_ID",

  envPart: zellijEnvPart,
  // The session is named by the variables: zellij names no session by its ID.
  async ownPart(env) {
    return zellijEnvPart(env);
  },
  async locate(env) {
    const place = await zellijPlace(env);
    return place && { place };
  },
  async openedOf(env) {
    const z = zellijHere(env);
    if (!z) return undefined;
    return { kind: "zellij", zellij: onPath("zellij", env.PATH ?? "") ?? "zellij", sockets: z.sockets, cache: z.cache, session: z.session, pane: z.pane, ...(z.sessionId ? { sessionId: z.sessionId } : {}), env };
  },
  in: (r) => !!r?.zellij,
  groupKey: (r) => `zellij\0${serverOf(r.zellij!)}\0${r.zellij!.session}`,
  commandGroup: (r) => ({ kind: "zellij", sockets: r.zellij!.sockets, cache: r.zellij!.cache, session: r.zellij!.session }),
  current: (r) => r,
  groupWords: (r) => `zellij session ${r.zellij!.session}`,

  besideWords: (r, group) => ({ label: "new zellij tab", description: `a tab in zellij session ${group || r.zellij!.session}` }),
  where: (group) => `a tab in zellij session ${group}`,
  async openBeside(t, r, tab) {
    const z = r.zellij!;
    const o = await openTab(t, z, z.session, tab.cwd, tab.name, tab.env, tab.command, z.sessionId || undefined);
    await zellijStarted(t, o);
    return o;
  },

  pane: (o, run) => zellijPane(o as ZellijOpened, run),

  async rename(t, r, name) {
    const { pane, panes } = await paneNow(t, r);
    if (panes !== 1 || pane.tab_name === name) return false;
    await of(t, r).action(["rename-tab-by-id", String(pane.tab_id), name]);
    return true;
  },
  // zellij names no pane's process: the pane's own program is a child of
  // zellij's server.
  async shape(t, r, _pid, ppid, via, how) {
    const { pane, panes } = await paneNow(t, r);
    const agentRoot = await isZellij(t, ppid);
    const above = agentRoot ? undefined : await parentOf(t, ppid);
    const shellRoot = above !== undefined && (await isZellij(t, above));
    return {
      alone: panes === 1,
      how: how(await via((pp) => pp === ppid && shellRoot), agentRoot),
      label: pane.tab_name,
      window: String(pane.tab_id),
      index: pane.tab_position + 1,
      tab: String(pane.tab_id),
    };
  },
  // The pane replaced where it lasts (zellij keeps a pane whose command
  // ended); else a tab in its session.
  async replace(t, r, shape, s) {
    const z = r.zellij!;
    const argv = withEnv(t, s.env, s.command);
    const made = await of(t, r)
      .action(["new-pane", "--in-place", "--pane-id", paneName(z.pane), "--close-replaced-pane", "--cwd", s.folder, "--", ...argv])
      .catch(() => "");
    const id = /^terminal_(\d+)$/.exec(made.trim())?.[1];
    if (id) return { kind: "zellij", zellij: bin(t), sockets: z.sockets, cache: z.cache, session: z.session, pane: id, ...(z.sessionId ? { sessionId: z.sessionId } : {}), env: t.env };
    return openTab(t, z, z.session, s.folder, shape.label, s.env, s.command, z.sessionId || undefined);
  },
  async keepPane() {},
  async type(t, r, line) {
    const s = of(t, r);
    await s.action(["write-chars", "--pane-id", paneName(r.zellij!.pane), line]);
    await s.action(["send-keys", "--pane-id", paneName(r.zellij!.pane), KEYS.enter]);
  },
  async paneOfReport(t, r) {
    const z = r.zellij!;
    return { kind: "zellij", zellij: bin(t), sockets: z.sockets, cache: z.cache, session: z.session, pane: z.pane, ...(z.sessionId ? { sessionId: z.sessionId } : {}), env: t.env };
  },
  // Each zellij the reports name: pircd cannot find the person's own.
  // Sessions that ended, kept to be brought back, are left out.
  async groups(tools, reports, _base, add) {
    const found = new Map<string, Report>();
    for (const r of reports) if (r.zellij) found.set(serverOf(r.zellij), r);
    for (const [server, r] of found) {
      const t = tools(r);
      const zellij = t.find("zellij", t.env.PATH ?? "");
      if (!zellij) continue;
      try {
        const out = await t.run(zellij, ["list-sessions", "--no-formatting"], reaching(t.env, r.zellij!));
        for (const line of out.split("\n")) {
          if (!line.trim() || line.includes("(EXITED")) continue;
          const name = line.replace(/ \[Created .*$/, "").trim();
          if (name) add({ kind: "zellij", name, server, target: name });
        }
      } catch {
        // No session there.
      }
    }
  },
  movesLive: () => false,
  async moveLive() {
    throw new Error("zellij moves no pane to another session");
  },
  async startIn(t, g, s, name) {
    return openTab(t, foldersOf(g.server), g.target, s.folder, name, s.env, s.command);
  },
};

