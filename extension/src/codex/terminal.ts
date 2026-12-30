// Which terminal a Codex session shows in. Codex's shared server runs every
// session and its hooks, with the environment of the terminal that started
// the server, so the bridge's own environment says nothing of the
// session's terminal. That terminal is one of the Codex processes on this
// computer, and Codex does not say which: one is taken as the session's
// when its command names the session (codex resume <id>), or else when it
// is the only Codex terminal in the session's folder that names no other
// session, or else when it is the only one of those whose screen shows what
// was last said in the session. Otherwise the session has no place, rather
// than a wrong one.
// Its place is then found as pi's is (place.ts), from that process's
// environment and with that process as the one in the pane.
import { readFileSync, readlinkSync } from "node:fs";
import { basename } from "node:path";

import type { Place } from "@pirc/protocol";

import { runTool } from "../launching.ts";
import { openedOf } from "../opened.ts";
import { paneOf } from "../pane.ts";
import { detectPlace, run as runCmd } from "../place.ts";

export type Run = (cmd: string, args: string[], env: NodeJS.ProcessEnv) => Promise<string>;

// What a terminal's environment says of where it is (place.ts, rex.ts).
export const PLACE_KEYS = ["TMUX", "TMUX_PANE", "TMUX_TMPDIR", "REX_BLOCK", "REX_SERVER", "REX_SESSION", "REX_BIN_DIR", "HERDR_ENV", "HERDR_PANE_ID", "HERDR_SOCKET_PATH"];

// Codex's commands that run no terminal of their own.
const HEADLESS = new Set(["exec", "e", "app-server", "mcp", "mcp-server", "login", "logout", "apply", "a", "sandbox", "debug", "completion", "cloud", "features", "help", "proto", "responses-api-proxy", "stdio-to-uds", "generate-ts", "generate-json-schema"]);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface Proc {
  pid: number;
  ppid: number;
  args: string[];
}

/** Codex's terminals among the processes: each one's own, not a wrapper's child as well. */
export function terminals(procs: Proc[]): Proc[] {
  const out: Proc[] = [];
  for (const p of procs) {
    let a = p.args;
    // npm's codex is node running its script.
    if (a.length > 1 && basename(a[0]!) === "node") a = a.slice(1);
    if (basename(a[0] ?? "") !== "codex") continue;
    if (HEADLESS.has(a[1] ?? "")) continue;
    out.push({ ...p, args: a });
  }
  // A wrapper and the codex it starts are one terminal: the outer one.
  const pids = new Set(out.map((p) => p.pid));
  return out.filter((p) => !pids.has(p.ppid));
}

/**
 * The terminals that may be the session thread's, in folder, among Codex's
 * terminals, each with its working folder: the ones whose command names
 * it, or else the ones in its folder that name no session.
 */
export function candidates(thread: string, folder: string, ts: (Proc & { cwd?: string })[]): Proc[] {
  const named = ts.filter((t) => t.args.includes(thread));
  if (named.length) return named;
  return ts.filter((t) => t.cwd === folder && !t.args.some((a) => UUID.test(a)));
}

/** The terminal of the session thread, when only one may be its. */
export function terminalOf(thread: string, folder: string, ts: (Proc & { cwd?: string })[]): Proc | undefined {
  const c = candidates(thread, folder, ts);
  return c.length === 1 ? c[0] : undefined;
}

// Text as a screen may show it: without spaces, line breaks and the marks
// a terminal renders Markdown and prompts with, so that a wrapped or styled
// line still matches.
const squash = (t: string): string => t.replace(/[\s*`_#>•│|─›❯-]/g, "");
// Shorter than this, a text may well be on another screen too.
const SAID_MIN = 16;
const SAID_PART = 48;

/**
 * Of several screens, the one that alone shows what was said in the
 * session: each text's start and end are looked for, and one found on one
 * screen only names it, unless another names a different one.
 */
export function shownOn(said: string[], screens: (string | undefined)[]): number | undefined {
  const shown = screens.map((x) => (x === undefined ? undefined : squash(x)));
  let found: number | undefined;
  for (const text of said) {
    const t = squash(text);
    if (t.length < SAID_MIN) continue;
    for (const part of new Set([t.slice(0, SAID_PART), t.slice(-SAID_PART)])) {
      const on = shown.flatMap((x, i) => (x?.includes(part) ? [i] : []));
      if (on.length !== 1) continue;
      if (found !== undefined && found !== on[0]) return undefined;
      found = on[0];
    }
  }
  return found;
}

/** The variables of place among a process's environment as ps -E gives it after the command. */
export function placeVars(line: string): Record<string, string> {
  const out: Record<string, string> = {};
  let last: string | undefined;
  for (const w of line.split(" ")) {
    const m = /^([A-Z_][A-Z0-9_]*)=(.*)$/.exec(w);
    if (m) {
      last = m[1]!;
      out[last] = m[2]!;
    } else if (last) {
      // A value with a space in it.
      out[last] += ` ${w}`;
    }
  }
  return Object.fromEntries(Object.entries(out).filter(([k]) => PLACE_KEYS.includes(k)));
}

export interface Look {
  run: Run;
  /** A process's working folder. */
  cwd(pid: number): Promise<string | undefined>;
  /** A process's variables of place. */
  env(pid: number): Promise<Record<string, string>>;
  /** Its place, from those variables, with pid as the process in the pane. */
  place(env: NodeJS.ProcessEnv, pid: number): Promise<Place | undefined>;
  /** What its pane shows, from those variables; undefined when it cannot be read. */
  screen(env: NodeJS.ProcessEnv, pid: number): Promise<string | undefined>;
}

export const look: Look = {
  run: runCmd,
  async cwd(pid) {
    if (process.platform === "linux") {
      try {
        return readlinkSync(`/proc/${pid}/cwd`);
      } catch {
        return undefined;
      }
    }
    try {
      const out = await runCmd("lsof", ["-a", "-p", String(pid), "-d", "cwd", "-Fn"], process.env);
      return out.split("\n").find((l) => l.startsWith("n"))?.slice(1);
    } catch {
      return undefined;
    }
  },
  async env(pid) {
    if (process.platform === "linux") {
      try {
        const vars = readFileSync(`/proc/${pid}/environ`, "utf8").split("\0");
        return Object.fromEntries(vars.map((v) => [v.slice(0, v.indexOf("=")), v.slice(v.indexOf("=") + 1)]).filter(([k]) => PLACE_KEYS.includes(k!)));
      } catch {
        return {};
      }
    }
    try {
      return placeVars((await runCmd("ps", ["-E", "-ww", "-o", "command=", "-p", String(pid)], process.env)).trim());
    } catch {
      return {};
    }
  },
  place: (env, pid) => detectPlace(env, undefined, pid),
  async screen(env, pid) {
    const o = await openedOf(env, pid).catch(() => undefined);
    return o ? (await paneOf(o, runTool).read().catch(() => undefined))?.screen : undefined;
  },
};

/** Where the session thread, in folder, shows: its terminal's place, when that is known. */
export async function codexPlace(thread: string, folder: string, l: Look = look, said: () => string[] = () => []): Promise<Place | undefined> {
  const t = await codexTerminalProc(thread, folder, l, said);
  return t && typeof t !== "string" ? l.place(t.env, t.pid) : undefined;
}

/**
 * The terminal process of the session thread, in folder, with its
 * variables of place: undefined when no Codex terminal may show it, a
 * reason when several may and which does is not known.
 */
export async function codexTerminalProc(thread: string, folder: string, l: Look = look, said: () => string[] = () => []): Promise<{ pid: number; env: NodeJS.ProcessEnv } | string | undefined> {
  const procs: Proc[] = [];
  for (const line of (await l.run("ps", ["-A", "-ww", "-o", "pid=,ppid=,args="], process.env)).split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (m) procs.push({ pid: Number(m[1]), ppid: Number(m[2]), args: m[3]!.trim().split(/\s+/) });
  }
  const ts = await Promise.all(terminals(procs).map(async (t) => ({ ...t, cwd: await l.cwd(t.pid) })));
  const c = candidates(thread, folder, ts);
  if (!c.length) return undefined;
  const base: NodeJS.ProcessEnv = { ...process.env };
  for (const k of PLACE_KEYS) delete base[k];
  const envs = await Promise.all(c.map(async (t) => ({ ...base, ...(await l.env(t.pid)) })));
  let i: number | undefined = 0;
  if (c.length > 1) {
    const texts = said();
    i = texts.length ? shownOn(texts, await Promise.all(c.map((t, j) => l.screen(envs[j]!, t.pid).catch(() => undefined)))) : undefined;
  }
  if (i === undefined) return "several Codex terminals in this folder may show this session: do it in its own";
  return { pid: c[i]!.pid, env: envs[i]! };
}

/**
 * Whether a Codex terminal's screen shows a chat with nothing in it yet: its
 * header, and above the composer no prompt (›) nor anything Codex did (•).
 * A chat with a turn shows one or the other, or has scrolled its header
 * away; undefined when the screen is not Codex's.
 */
export function chatEmpty(screen: string): boolean | undefined {
  const lines = screen.split("\n");
  const rules = lines.flatMap((l, i) => (/^─{20,}/.test(l) ? [i] : []));
  if (rules.length < 2 || !/^›/.test(lines[rules.at(-2)! + 1] ?? "")) return undefined;
  const above = lines.slice(0, rules.at(-2));
  if (!above.some((l) => /OpenAI Codex \(v/.test(l))) return false;
  return !above.some((l) => /^\s*[›•]\s/.test(l));
}

/** The Codex terminal of a process, as the adapter types into it (model.ts). */
export async function codexTerminal(pid: number, env: NodeJS.ProcessEnv): Promise<import("./model.ts").CodexTerminal | string> {
  const o = await openedOf(env, pid).catch(() => undefined);
  if (!o) return "Codex's terminal is not in Rex, tmux or herdr, which PiRC can type into";
  const p = paneOf(o, runTool);
  return {
    pid,
    screen: async () => (await p.read().catch(() => undefined))?.screen,
    async type(text, enter = true) {
      await p.text(text, false);
      if (!enter) return;
      // Codex's menu follows what is typed: Enter once it shows the command.
      await new Promise((r) => setTimeout(r, 400));
      await p.key("enter");
    },
    key: (k) => p.key(k),
    alive() {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    },
  };
}
