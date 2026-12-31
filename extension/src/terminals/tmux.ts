// tmux: a pane by its ID (%N) on the server $TMUX names, its session and
// window; new windows by new-window, the background session "pirc" on the
// person's default server.
//
// tmux expands formats in a window's name and a start folder, where
// #(...) runs a command: a # is doubled to stay one. A pane's ID is
// reused once its server restarts, so a pane is taken with its process and
// its server's (pane.ts).
import type { Place } from "@pirc/protocol";

import { onPath, STARTED_MS } from "../launch.ts";
import type { Opened, Report } from "../launching.ts";
import { isShell as shellInFront, NOT_THERE, Refused, AT_SHELL, GONE, hexBytes, screenText, type Key, type Pane } from "../pane.ts";
import { placeOf } from "../place.ts";
import type { Found, Shape } from "../relocate.ts";
import { run as detectRun, runTool, vars, type NewTab, type ReportPart, type Run, type Terminal, type Tools } from "./terminal.ts";

export const BACKGROUND_SESSION = "pirc";

/** What tmux prints of a pane it opened: its ID, its process and the server's. */
export const TMUX_OPENED = "#{pane_id} #{pane_pid} #{pid}";
export function tmuxOpened(out: string): { pane: string; who?: string } {
  const [pane = "", ...who] = out.trim().split(" ");
  return who.length === 2 ? { pane, who: who.join(" ") } : { pane };
}

function named(name: string): string[] {
  return name ? ["-n", name.replaceAll("#", "##")] : [];
}

function folder(cwd: string): string[] {
  return ["-c", cwd.replaceAll("#", "##")];
}

const KEYS: Record<Key, string> = { enter: "Enter", escape: "Escape", up: "Up", down: "Down", left: "Left", right: "Right", tab: "Tab", backspace: "BSpace" };

function bin(t: Tools): string {
  return t.find("tmux", t.env.PATH ?? "") ?? "tmux";
}

/** The process's tmux session and window, as its server names them now. */
export async function tmuxPlace(env: NodeJS.ProcessEnv): Promise<Place | undefined> {
  const pane = env.TMUX_PANE;
  if (!env.TMUX || !pane) return undefined;
  // $TMUX names the server's socket, so this asks the server pi runs in.
  const out = await detectRun("tmux", ["display-message", "-p", "-t", pane, "#{session_name}\t#{window_index}\t#{window_name}"], env);
  const [group, windowNumber, window] = out.replace(/\n$/, "").split("\t");
  return placeOf({ kind: "tmux", group, window, windowNumber: Number(windowNumber) });
}

/** A pi that does not start closes its window, or leaves it dead: looked for STARTED_MS after. */
export async function tmuxStarted(t: Tools, tmux: string, server: string[], pane: string): Promise<void> {
  if (!pane) return;
  await t.wait(STARTED_MS);
  // A pane that has gone answers for no pane, or another: its own ID
  // comes back only while it is there.
  let dead: string;
  try {
    const [id, ...rest] = (await t.run(tmux, [...server, "display-message", "-p", "-t", pane, "#{pane_id} #{pane_dead} #{pane_dead_status}"], t.env)).trim().split(" ");
    dead = id === pane ? rest.join(" ") : "1";
  } catch {
    dead = "1";
  }
  if (dead.startsWith("1")) {
    const status = dead.split(" ")[1];
    throw new Error(`pi closed as soon as it started${status ? `, with status ${status}` : ""}; start pi by hand in that folder to see why`);
  }
}

/**
 * A window in the background session "pirc" on the person's default
 * tmux server, made if missing; not yet checked to have started
 * (tmuxStarted).
 */
export async function tmuxBackground(t: Tools, tmux: string, tab: NewTab): Promise<Opened | undefined> {
  const target = `=${BACKGROUND_SESSION}`;
  let exists = true;
  try {
    await t.run(tmux, ["has-session", "-t", target], t.env);
  } catch {
    exists = false;
  }
  const opened = tmuxOpened(
    exists
      ? await t.run(tmux, ["new-window", "-d", "-P", "-F", TMUX_OPENED, "-t", `${target}:`, ...named(tab.name), ...folder(tab.cwd), ...vars("-e", tab.env), "--", ...tab.command], t.env)
      : await t.run(tmux, ["new-session", "-d", "-P", "-F", TMUX_OPENED, "-s", BACKGROUND_SESSION, ...named(tab.name), ...folder(tab.cwd), ...vars("-e", tab.env), "--", ...tab.command], t.env),
  );
  return opened.pane ? { kind: "tmux", tmux, server: [], ...opened, env: t.env } : undefined;
}

function tmuxPane(o: Extract<Opened, { kind: "tmux" }>, run: Run): Pane {
  const t = (args: string[]) => run(o.tmux, [...o.server, ...args], o.env);
  // The pane's ID, its process and its server's, then whether it is dead
  // and its foreground command.
  const FORMAT = "#{pane_id} #{pane_pid} #{pid} #{pane_dead} #{pane_current_command}";
  type State = { id: string; who: string; dead: boolean; command: string };
  const state = async (): Promise<State | undefined> => {
    let out: string;
    try {
      out = (await t(["display-message", "-p", "-t", o.pane, FORMAT])).trim();
    } catch (e) {
      if (NOT_THERE.test((e as Error).message)) return undefined;
      throw e;
    }
    const [id, panePid, serverPid, dead, ...command] = out.split(" ");
    // A pane that has gone answers for no pane, or another.
    if (id !== o.pane) return undefined;
    return { id, who: `${panePid} ${serverPid}`, dead: dead === "1", command: command.join(" ") };
  };
  // Who the pane is: as the launch opened it, else when first seen.
  let was = o.who;
  const now = async (): Promise<State | undefined> => {
    const s = await state();
    if (!s) return undefined;
    was ??= s.who;
    return s.who === was ? s : undefined;
  };
  const ready = async () => {
    const s = await now();
    if (!s) throw new Refused(GONE);
    if (s.dead) throw new Refused("the agent has ended");
    if (shellInFront(s.command)) throw new Refused(AT_SHELL);
  };
  return {
    async read() {
      const s = await now();
      if (!s) return undefined;
      const screen = await t(["capture-pane", "-p", "-t", o.pane]);
      return { screen: screenText(screen), ended: s.dead };
    },
    async key(k) {
      await ready();
      await t(["send-keys", "-t", o.pane, KEYS[k]]);
    },
    async text(x, enter) {
      await ready();
      await t(["send-keys", "-t", o.pane, "-H", ...hexBytes(x)]);
      if (enter) await t(["send-keys", "-t", o.pane, "Enter"]);
    },
  };
}

// The agent's pane as its server has it now.
async function paneNow(t: Tools, r: Report): Promise<{ pid: number; panes: number; window: string; name: string; index: number; session: string }> {
  // Spaces between, the name last: tmux shows a tab as _ with no locale.
  const out = await t.run(bin(t), ["-S", r.tmux!.socket, "display-message", "-p", "-t", r.tmux!.pane, "#{pane_id} #{pane_pid} #{window_panes} #{window_id} #{window_index} #{session_id} #{window_name}"], t.env);
  const [id, pid, panes, window, index, session, ...name] = out.replace(/\n$/, "").split(" ");
  // A pane gone answers for another.
  if (id !== r.tmux!.pane) throw new Error("the agent's tmux pane has gone");
  return { pid: Number(pid), panes: Number(panes), window: window!, name: name.join(" "), index: Number(index), session: session! };
}

// The pane's part of a report, from $TMUX and $TMUX_PANE.
function tmuxEnvPart(env: NodeJS.ProcessEnv): ReportPart | undefined {
  return env.TMUX && env.TMUX_PANE ? { tmux: { socket: env.TMUX.split(",")[0]!, pane: env.TMUX_PANE, session: "", window: "" } } : undefined;
}

/** The session and window of the pane $TMUX_PANE names, as its server names them now. */
async function tmuxAt(env: NodeJS.ProcessEnv): Promise<{ session: string; window: string } | undefined> {
  if (!env.TMUX || !env.TMUX_PANE) return undefined;
  const [session = "", window = ""] = (await runTool("tmux", ["display-message", "-p", "-t", env.TMUX_PANE, "#{session_name}\t#{window_name}"], env)).replace(/\n$/, "").split("\t");
  return { session, window };
}

export const tmux: Terminal = {
  kind: "tmux",
  name: "tmux",
  envKeys: ["TMUX", "TMUX_PANE"],
  paneKey: "TMUX_PANE",

  envPart: tmuxEnvPart,
  // Unnamed where tmux does not answer: still beside this pane.
  async ownPart(env) {
    const part = tmuxEnvPart(env);
    if (!part?.tmux) return undefined;
    const at = await tmuxAt(env).catch(() => undefined);
    return { tmux: { ...part.tmux, session: at?.session ?? "", window: at?.window ?? "" } };
  },
  async locate(env) {
    const place = await tmuxPlace(env);
    return place && { place };
  },
  async openedOf(env) {
    const cmd = onPath("tmux", env.PATH ?? "");
    const socket = env.TMUX?.split(",")[0];
    if (cmd && socket && env.TMUX_PANE) return { kind: "tmux", tmux: cmd, server: ["-S", socket], pane: env.TMUX_PANE, env };
    return undefined;
  },
  in: (r) => !!r?.tmux,
  groupKey: (r) => `tmux\0${r.tmux!.socket}\0${r.tmux!.session}`,
  commandGroup: (r) => ({ kind: "tmux", socket: r.tmux!.socket, session: r.tmux!.session, window: r.tmux!.window }),
  current: (r) => r,
  groupWords: (r) => `tmux session ${r.tmux!.session}`,

  besideWords: (r, group) => ({ label: "new tmux window", description: `a window in tmux session ${group || r.tmux!.session}` }),
  where: (group) => `a window in tmux session ${group}`,
  // A new window after the pi's, in its tmux session and server, left in
  // the background so that the terminal stays where it is. new-window
  // takes a window, not a pane, so the pi's pane's window is asked for
  // first. A name given turns tmux's automatic renaming off for that
  // window.
  async openBeside(t, r, tab) {
    const server = ["-S", r.tmux!.socket];
    const tmux = bin(t);
    const window = (await t.run(tmux, [...server, "display-message", "-p", "-t", r.tmux!.pane, "#{window_id}"], t.env)).trim();
    if (!window) throw new Error("tmux did not say which window pi is in");
    const opened = tmuxOpened(await t.run(tmux, [...server, "new-window", "-d", "-a", "-P", "-F", TMUX_OPENED, "-t", window, ...named(tab.name), ...folder(tab.cwd), ...vars("-e", tab.env), "--", ...tab.command], t.env));
    await tmuxStarted(t, tmux, server, opened.pane);
    return opened.pane ? { kind: "tmux", tmux, server, ...opened, env: t.env } : undefined;
  },

  pane: (o, run) => tmuxPane(o as Extract<Opened, { kind: "tmux" }>, run),

  async rename(t, r, name) {
    const p = await paneNow(t, r);
    if (p.panes !== 1 || p.name === name) return false;
    await t.run(bin(t), ["-S", r.tmux!.socket, "rename-window", "-t", p.window, "--", name.replaceAll("#", "##")], t.env);
    return true;
  },
  async shape(t, r, pid, _ppid, via, how) {
    const p = await paneNow(t, r);
    return { alone: p.panes === 1, how: how(await via((pp) => pp === p.pid), p.pid === pid), label: p.name, window: p.window, index: p.index };
  },
  async replace(t, r, _shape, s) {
    const cmd = bin(t);
    await t.run(cmd, ["-S", r.tmux!.socket, "respawn-pane", "-k", "-t", r.tmux!.pane, ...folder(s.folder), ...vars("-e", s.env), "--", ...s.command], t.env);
    await t.run(cmd, ["-S", r.tmux!.socket, "set-option", "-p", "-u", "-t", r.tmux!.pane, "remain-on-exit"], t.env).catch(() => "");
    return tmux.paneOfReport(t, r);
  },
  async keepPane(t, r, shape) {
    if (shape.how !== "replaced") return;
    await t.run(bin(t), ["-S", r.tmux!.socket, "set-option", "-p", "-t", r.tmux!.pane, "remain-on-exit", "on"], t.env);
  },
  async type(t, r, line) {
    await t.run(bin(t), ["-S", r.tmux!.socket, "send-keys", "-t", r.tmux!.pane, "-l", "--", line], t.env);
    await t.run(bin(t), ["-S", r.tmux!.socket, "send-keys", "-t", r.tmux!.pane, "Enter"], t.env);
  },
  async paneOfReport(t, r) {
    return { kind: "tmux", tmux: bin(t), server: ["-S", r.tmux!.socket], pane: r.tmux!.pane, env: t.env };
  },
  // Each socket named, and the default server.
  async groups(tools, reports, base, add) {
    const sockets = new Map<string, Report>();
    for (const r of reports) if (r.tmux) sockets.set(r.tmux.socket, r);
    const b = tools(base);
    const tmux = b.find("tmux", b.env.PATH!);
    if (!tmux) return;
    for (const [socket, r] of [...sockets, ["", base] as const]) {
      try {
        const t = tools(r);
        const server = [...(socket ? ["-S", socket] : [])];
        const lines = (await t.run(tmux, [...server, "list-sessions", "-F", "#{session_id} #{session_name}"], t.env)).split("\n").filter(Boolean);
        if (!lines.length) continue;
        const path = (await t.run(tmux, [...server, "display-message", "-p", "-t", lines[0]!.split(" ")[0]!, "#{socket_path}"], t.env)).replace(/\n$/, "");
        for (const line of lines) {
          const [id, ...name] = line.split(" ");
          if (path && id) add({ kind: "tmux", name: name.join(" "), server: path, target: id });
        }
      } catch {
        // No server there.
      }
    }
  },
  movesLive: (r, _shape, g: Found) => !!r.tmux && r.tmux.socket === g.server,
  async moveLive(t, r, shape: Shape, g) {
    const tmux = bin(t);
    if (shape.alone) await t.run(tmux, ["-S", r.tmux!.socket, "move-window", "-d", "-s", shape.window, "-t", `${g.target}:`], t.env);
    else await t.run(tmux, ["-S", r.tmux!.socket, "break-pane", "-d", "-s", r.tmux!.pane, "-t", `${g.target}:`], t.env);
  },
  async startIn(t, g, s, name) {
    const tmux = bin(t);
    const opened = tmuxOpened(await t.run(tmux, ["-S", g.server, "new-window", "-d", "-P", "-F", TMUX_OPENED, "-t", `${g.target}:`, ...named(name), ...folder(s.folder), ...vars("-e", s.env), "--", ...s.command], t.env));
    return opened.pane ? { kind: "tmux", tmux, server: ["-S", g.server], ...opened, env: t.env } : undefined;
  },
};
