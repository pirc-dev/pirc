// herdr: a pane by its ID on herdr's socket, in a tab of a workspace; new
// tabs by layout.apply. herdr has no background workspace of PiRC's: it
// opens beside an agent only. A pane moved to another workspace gets a new
// ID, and only as the caller (pane.current) does its first one still find
// it. A pane's ID is reused once herdr restarts, so a pane is taken with
// its terminal (pane.ts). herdr closes a pane whose program ended.
import { createConnection, type Socket } from "node:net";

import type { Place } from "@pirc/protocol";

import type { Opened, Report } from "../launching.ts";
import { AT_SHELL, GONE, isShell, NOT_THERE, Refused, screenText, type Key, type Pane } from "../pane.ts";
import { placeOf } from "../place.ts";
import type { Found } from "../relocate.ts";
import { DETECT_MS, type ReportPart, type Terminal, type Tools } from "./terminal.ts";

// How long herdr has to answer a request of a launch, a pane or a move.
const HERDR_MS = 5000;

const KEYS: Record<Key, string> = { enter: "enter", escape: "esc", up: "up", down: "down", left: "left", right: "right", tab: "tab", backspace: "backspace" };

// Requests on herdr's socket, one JSON object per line each way. herdr
// answers one request per connection and then closes it (its
// src/api/server.rs), so each request opens its own; a second request on
// the first connection failed with EPIPE. close() ends those still open.
export function herdrSession(path: string): { ask(method: string, params: object): Promise<Record<string, unknown>>; close(): void } {
  const open = new Set<Socket>();
  let n = 0;
  let closed = false;
  return {
    ask(method, params) {
      const id = `pirc-${++n}`;
      return new Promise((resolve, reject) => {
        if (closed) return reject(new Error("herdr did not answer in time"));
        const socket = createConnection(path);
        open.add(socket);
        let buf = "";
        let done = false;
        const finish = (err: Error | undefined, result?: Record<string, unknown>) => {
          if (done) return;
          done = true;
          open.delete(socket);
          socket.destroy();
          if (err) reject(err);
          else resolve(result!);
        };
        socket.setEncoding("utf8");
        socket.on("data", (d: string) => {
          buf += d;
          let i;
          while ((i = buf.indexOf("\n")) >= 0) {
            const line = buf.slice(0, i);
            buf = buf.slice(i + 1);
            let m: { id?: string; result?: Record<string, unknown>; error?: { message?: string } };
            try {
              m = JSON.parse(line);
            } catch {
              continue;
            }
            if (m.id !== id) continue;
            if (m.result) finish(undefined, m.result);
            else finish(new Error(`herdr: ${m.error?.message ?? "no result"}`));
          }
        });
        socket.on("error", (e) => finish(new Error(`herdr: ${e.message}`)));
        socket.on("close", () => finish(new Error(closed ? "herdr did not answer in time" : "herdr closed the connection")));
        socket.write(`${JSON.stringify({ id, method, params })}\n`);
      });
    },
    close() {
      closed = true;
      for (const s of open) s.destroy();
    },
  };
}

// One request, with a time to answer.
async function ask<T>(connect: typeof herdrSession, socket: string, method: string, params: object, ms = HERDR_MS): Promise<T> {
  const h = connect(socket);
  const timer = setTimeout(() => h.close(), ms);
  try {
    return (await h.ask(method, params)) as T;
  } finally {
    clearTimeout(timer);
    h.close();
  }
}

/** herdr's socket and this process's pane, when it runs in herdr. */
export function herdrPane(env: NodeJS.ProcessEnv): { socket: string; paneId: string } | undefined {
  const path = env.HERDR_SOCKET_PATH;
  const paneId = env.HERDR_PANE_ID;
  if (env.HERDR_ENV !== "1" || !path || !paneId) return undefined;
  return { socket: process.platform === "win32" ? `\\\\.\\pipe\\${path}` : path, paneId };
}

export async function herdrPlace(env: NodeJS.ProcessEnv): Promise<Place | undefined> {
  const at = herdrPane(env);
  if (!at) return undefined;
  const paneId = at.paneId;
  const h = herdrSession(at.socket);
  const timer = setTimeout(() => h.close(), DETECT_MS);
  try {
    // The pane's current workspace and tab: a pane moved to another
    // workspace keeps answering to its first ID.
    const { pane } = (await h.ask("pane.current", { caller_pane_id: paneId })) as { pane?: { workspace_id?: string; tab_id?: string; label?: string } };
    if (!pane?.workspace_id || !pane.tab_id) return undefined;
    const [{ workspace }, { tab }] = (await Promise.all([
      h.ask("workspace.get", { workspace_id: pane.workspace_id }),
      h.ask("tab.get", { tab_id: pane.tab_id }),
    ])) as [{ workspace?: { label?: string; number?: number } }, { tab?: { label?: string; number?: number } }];
    return placeOf({
      kind: "herdr",
      group: workspace?.label,
      groupNumber: workspace?.number,
      window: tab?.label,
      windowNumber: tab?.number,
      pane: pane.label,
    });
  } finally {
    clearTimeout(timer);
    h.close();
  }
}

/** The pane a layout.apply made: its only pane's ID. */
export function herdrOpened(result: Record<string, unknown>): string | undefined {
  const root = (result.layout as { root?: { type?: string; pane_id?: string | null } } | undefined)?.root;
  return root?.type === "pane" && root.pane_id ? root.pane_id : undefined;
}

function herdrPaneOf(o: Extract<Opened, { kind: "herdr" }>): Pane {
  const call = (method: string, params: object) => ask<Record<string, unknown>>(herdrSession, o.socket, method, params);
  const terminal = async (): Promise<string | undefined> => {
    let r: Record<string, unknown>;
    try {
      r = await call("pane.get", { pane_id: o.pane });
    } catch (e) {
      if (NOT_THERE.test((e as Error).message)) return undefined;
      throw e;
    }
    const pane = (r.pane ?? r) as { pane_id?: string; terminal_id?: string };
    return pane.pane_id === undefined || pane.pane_id === o.pane ? (pane.terminal_id ?? "") : undefined;
  };
  // Which terminal the pane holds: as the launch opened it, else when first seen.
  let was = o.terminal;
  const same = async () => {
    const is = await terminal();
    if (is === undefined) return false;
    was ??= is;
    return is === was;
  };
  const ready = async () => {
    if (!(await same())) throw new Refused(GONE);
    const r = await call("pane.process_info", { pane_id: o.pane });
    // The foreground's processes by name: a shell alone in front is a shell prompt.
    const info = (r.process_info ?? r) as { foreground_processes?: { name?: string; argv0?: string | null }[] };
    const front = info.foreground_processes ?? [];
    if (front.length && front.every((p) => isShell(p.argv0 ?? p.name))) throw new Refused(AT_SHELL);
  };
  return {
    async read() {
      if (!(await same())) return undefined;
      let r: Record<string, unknown>;
      try {
        r = await call("pane.read", { pane_id: o.pane, source: "visible", format: "text", strip_ansi: true });
      } catch (e) {
        if (NOT_THERE.test((e as Error).message)) return undefined;
        throw e;
      }
      const text = (r.read as { text?: string } | undefined)?.text ?? "";
      // herdr closes a pane whose program ended.
      return { screen: screenText(text), ended: false };
    },
    async key(k) {
      await ready();
      await call("pane.send_keys", { pane_id: o.pane, keys: [KEYS[k]] });
    },
    async text(x, enter) {
      await ready();
      await call("pane.send_text", { pane_id: o.pane, text: x });
      if (enter) await call("pane.send_keys", { pane_id: o.pane, keys: [KEYS.enter] });
    },
  };
}

// The agent's pane as herdr has it now (found as the caller, by its first ID).
async function paneNow(t: Tools, r: Report): Promise<{ pane_id?: string; tab_id?: string; workspace_id?: string } | undefined> {
  const { pane } = await ask<{ pane?: { pane_id?: string; tab_id?: string; workspace_id?: string } }>(t.herdr, r.herdr!.socket, "pane.current", { caller_pane_id: r.herdr!.pane });
  return pane;
}

async function paneId(t: Tools, r: Report): Promise<string> {
  return (await paneNow(t, r))?.pane_id ?? r.herdr!.pane;
}

async function tabOf(t: Tools, r: Report): Promise<{ tab: string; workspace: string; workspaceName: string; label: string; panes: number; shell?: number } | undefined> {
  const at = r.herdr!;
  const pane = await paneNow(t, r);
  if (!pane?.tab_id) return undefined;
  const workspace = pane.workspace_id ?? at.workspace;
  const [{ tab }, info, ws] = await Promise.all([
    ask<{ tab?: { label?: string; pane_count?: number } }>(t.herdr, at.socket, "tab.get", { tab_id: pane.tab_id }),
    ask<{ process_info?: { shell_pid?: number } }>(t.herdr, at.socket, "pane.process_info", { pane_id: pane.pane_id ?? at.pane }).catch(() => ({}) as { process_info?: { shell_pid?: number } }),
    ask<{ workspace?: { label?: string } }>(t.herdr, at.socket, "workspace.get", { workspace_id: workspace }).catch(() => ({}) as { workspace?: { label?: string } }),
  ]);
  return { tab: pane.tab_id, workspace, workspaceName: ws.workspace?.label ?? "", label: tab?.label ?? "", panes: tab?.pane_count ?? 0, shell: info.process_info?.shell_pid };
}

function opened(socket: string, made: Record<string, unknown>): Opened | undefined {
  const pane = herdrOpened(made);
  return pane ? { kind: "herdr", socket, pane } : undefined;
}

// The pane's part of a report, from herdr's variables, the socket's path as given.
function herdrEnvPart(env: NodeJS.ProcessEnv): ReportPart | undefined {
  return env.HERDR_ENV === "1" && env.HERDR_SOCKET_PATH && env.HERDR_PANE_ID ? { herdr: { socket: env.HERDR_SOCKET_PATH, pane: env.HERDR_PANE_ID, workspace: "" } } : undefined;
}

// How long herdr has to name a pane's workspace for a report.
const REPORT_MS = 5_000;

/** The workspace, by ID, of the pane $HERDR_PANE_ID names. */
async function herdrAt(env: NodeJS.ProcessEnv): Promise<string | undefined> {
  const part = herdrEnvPart(env)?.herdr;
  if (!part) return undefined;
  const s = herdrSession(part.socket);
  const timer = setTimeout(() => s.close(), REPORT_MS);
  try {
    const { pane } = (await s.ask("pane.current", { caller_pane_id: part.pane })) as { pane?: { workspace_id?: string } };
    return pane?.workspace_id;
  } finally {
    clearTimeout(timer);
    s.close();
  }
}

export const herdr: Terminal = {
  kind: "herdr",
  name: "herdr",
  envKeys: ["HERDR_ENV", "HERDR_SOCKET_PATH", "HERDR_PANE_ID"],
  paneKey: "HERDR_PANE_ID",

  envPart: herdrEnvPart,
  // Unnamed where herdr does not answer: still beside this pane.
  async ownPart(env) {
    const part = herdrEnvPart(env);
    if (!part?.herdr) return undefined;
    return { herdr: { ...part.herdr, workspace: (await herdrAt(env).catch(() => undefined)) ?? "" } };
  },
  async locate(env) {
    const place = await herdrPlace(env);
    return place && { place };
  },
  async openedOf(env) {
    const h = herdrPane(env);
    return h ? { kind: "herdr", socket: h.socket, pane: h.paneId } : undefined;
  },
  in: (r) => !!r?.herdr,
  groupKey: (r) => `herdr\0${r.herdr!.socket}\0${r.herdr!.workspace}`,
  commandGroup: (r) => ({ kind: "herdr", socket: r.herdr!.socket, workspace: r.herdr!.workspace }),
  current: (r, shape) => (shape.workspace ? { ...r, herdr: { ...r.herdr!, workspace: shape.workspace } } : r),
  groupWords: (r) => `herdr workspace ${r.herdr!.workspace}`,

  besideWords: (_r, group) => ({ label: "new herdr tab", description: group ? `a tab in herdr workspace ${group}` : "" }),
  where: (group) => `a tab in herdr workspace ${group}`,
  // A new tab in the pi's workspace now (a pane moved keeps its first
  // ID), not focused, labelled with the name if given.
  async openBeside(t, r, tab) {
    const at = r.herdr!;
    const h = t.herdr(at.socket);
    const timer = setTimeout(() => h.close(), HERDR_MS);
    try {
      const { pane } = (await h.ask("pane.current", { caller_pane_id: at.pane })) as { pane?: { workspace_id?: string } };
      const workspace = pane?.workspace_id || at.workspace;
      if (!workspace) throw new Error("herdr did not say which workspace pi is in");
      const made = await h.ask("layout.apply", { workspace_id: workspace, ...(tab.name ? { tab_label: tab.name } : {}), focus: false, root: { type: "pane", cwd: tab.cwd, command: tab.command, env: tab.env } });
      return opened(at.socket, made);
    } finally {
      clearTimeout(timer);
      h.close();
    }
  },

  pane: (o) => herdrPaneOf(o as Extract<Opened, { kind: "herdr" }>),

  async rename(t, r, name) {
    const h = await tabOf(t, r);
    if (!h || h.panes !== 1 || h.label === name) return false;
    await ask(t.herdr, r.herdr!.socket, "tab.rename", { tab_id: h.tab, label: name });
    return true;
  },
  async shape(t, r, pid, _ppid, via, how) {
    const h = await tabOf(t, r);
    if (!h) throw new Error("the agent's herdr pane has gone");
    return { alone: h.panes === 1, how: how(await via((pp) => pp === h.shell), h.shell === pid), label: h.label, window: "", index: 0, tab: h.tab, workspace: h.workspace, workspaceName: h.workspaceName };
  },
  // Its tab replaced while it lasts (alone, it may have closed with the
  // agent); else a tab in its workspace; else, the workspace closed with
  // it, the workspace again by its name, its first tab the agent's.
  async replace(t, r, shape, s) {
    if (!shape.tab) throw new Error("beside");
    const socket = r.herdr!.socket;
    const root = { type: "pane", cwd: s.folder, command: s.command, env: s.env };
    if (shape.alone) {
      const made = await ask<Record<string, unknown>>(t.herdr, socket, "layout.apply", { tab_id: shape.tab, tab_label: shape.label, focus: false, root }).catch(() => undefined);
      if (made) return opened(socket, made);
    }
    const made = await ask<Record<string, unknown>>(t.herdr, socket, "layout.apply", { workspace_id: shape.workspace, tab_label: shape.label, focus: false, root }).catch(() => undefined);
    if (made) return opened(socket, made);
    const ws = await ask<{ tab?: { tab_id?: string } }>(t.herdr, socket, "workspace.create", { label: shape.workspaceName || null, cwd: s.folder, focus: false });
    if (!ws.tab?.tab_id) throw new Error("herdr made no workspace");
    return opened(socket, await ask<Record<string, unknown>>(t.herdr, socket, "layout.apply", { tab_id: ws.tab.tab_id, tab_label: shape.label, focus: false, root }));
  },
  async keepPane() {},
  async type(t, r, line) {
    await ask(t.herdr, r.herdr!.socket, "pane.send_input", { pane_id: await paneId(t, r), text: line, keys: ["Enter"] });
  },
  async paneOfReport(t, r) {
    return { kind: "herdr", socket: r.herdr!.socket, pane: await paneId(t, r).catch(() => r.herdr!.pane) };
  },
  // Each socket named: herdr has no default one to ask.
  async groups(tools, reports, _base, add) {
    const sockets = new Map<string, Report>();
    for (const r of reports) if (r.herdr) sockets.set(r.herdr.socket, r);
    for (const [socket, r] of sockets) {
      try {
        const { workspaces = [] } = await ask<{ workspaces?: { workspace_id?: string; label?: string; number?: number }[] }>(tools(r).herdr, socket, "workspace.list", {});
        for (const w of workspaces) if (w.workspace_id) add({ kind: "herdr", name: w.label ?? "", number: w.number, server: socket, target: w.workspace_id });
      } catch {
        // herdr has gone.
      }
    }
  },
  movesLive: (r, _shape, g: Found) => !!r.herdr && r.herdr.socket === g.server,
  async moveLive(t, r, shape, g) {
    await ask(t.herdr, r.herdr!.socket, "pane.move", { pane_id: await paneId(t, r), destination: { type: "new_tab", workspace_id: g.target, ...(shape.label ? { label: shape.label } : {}) }, focus: false });
  },
  async startIn(t, g, s, name) {
    return opened(g.server, await ask<Record<string, unknown>>(t.herdr, g.server, "layout.apply", { workspace_id: g.target, ...(name ? { tab_label: name } : {}), focus: false, root: { type: "pane", cwd: s.folder, command: s.command, env: s.env } }));
  },
};
