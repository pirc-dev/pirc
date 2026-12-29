// Rex, the terminal multiplexer (docs/design.md, section 4): where pi runs
// in it, a new tab beside pi, and a background session. Every call goes
// through Rex's own command, to the one server named, with autostart off:
// Rex otherwise falls back to the default server when the one named does
// not answer, or starts one. Everything is addressed by Rex's IDs, which
// stay the same when a session, tab or block is renamed or moved; names
// are only shown.
//
// A process in Rex has REX_BLOCK, its block's ID, and often REX_SERVER,
// the server's address. A tmux or herdr server started inside Rex passes
// both on to everything it runs, long after: so pi counts as in Rex only
// when its block is still there and runs pi, which is when the block's
// program is pi or one of pi's ancestors.
import { accessSync, constants, statSync } from "node:fs";
import { join } from "node:path";

import { onPath } from "./launch.ts";

export type Run = (cmd: string, args: string[], env: NodeJS.ProcessEnv) => Promise<string>;

// The background session's name, as tmux's.
export const REX_BACKGROUND = "pirc";

/** A block of Rex's, and where it is now. */
export interface RexAt {
  // The server's address, as the server gives it: unix://... .
  server: string;
  block: string;
  sessionId: string;
  // The session's and tab's labels, and the tab's number (from 1).
  session: string;
  windowId: string;
  window: string;
  windowNumber: number;
  // The block's label, where its tab holds more than one.
  pane: string;
}

/**
 * Rex's command: the one beside the server that started this terminal
 * (REX_BIN_DIR), else rex on the PATH.
 */
export function rexBin(env: NodeJS.ProcessEnv, find: (name: string, path: string) => string | undefined = onPath): string | undefined {
  if (env.REX_BIN_DIR?.startsWith("/")) {
    const own = join(env.REX_BIN_DIR, "rex");
    try {
      accessSync(own, constants.X_OK);
      if (statSync(own).isFile()) return own;
    } catch {
      // Not there.
    }
  }
  return find("rex", env.PATH ?? "");
}

/** The options that keep a call to the server named, or the default one, and start none. */
export function rexServer(server: string | undefined): string[] {
  return ["--autostart=false", ...(server ? ["-S", server] : [])];
}

function json<T>(out: string): T {
  return JSON.parse(out) as T;
}

interface Session {
  session_id?: string;
  label?: string;
  windows?: { window_id?: string; label?: string; layers?: { blocks?: { block_id?: string; label?: string }[] }[] }[];
}

/** Where a block is now: its session, tab and labels; undefined when the server has no such block. */
export async function rexWhere(run: Run, rex: string, env: NodeJS.ProcessEnv, server: string | undefined, block: string): Promise<Omit<RexAt, "server"> | undefined> {
  let s: Session;
  try {
    // A block's ID names its session wherever a session goes.
    s = json<Session>(await run(rex, [...rexServer(server), "session", "inspect", block, "--json"], env));
  } catch (e) {
    if (/not found/i.test((e as Error).message)) return undefined;
    throw e;
  }
  const windows = s.windows ?? [];
  for (let i = 0; i < windows.length; i++) {
    const w = windows[i]!;
    const blocks = (w.layers ?? []).flatMap((l) => l.blocks ?? []);
    const b = blocks.find((x) => x.block_id === block);
    if (!b) continue;
    return {
      block,
      sessionId: s.session_id ?? "",
      session: s.label ?? "",
      windowId: w.window_id ?? "",
      window: w.label ?? "",
      windowNumber: i + 1,
      pane: blocks.length > 1 ? (b.label ?? "") : "",
    };
  }
  return undefined;
}

/** The server's own address, as it gives it, when one answers there. */
export async function rexEndpoint(run: Run, rex: string, env: NodeJS.ProcessEnv, server: string | undefined): Promise<string> {
  const w = json<{ endpoint?: string }>(await run(rex, [...rexServer(server), "whoami", "--json"], env));
  if (!w.endpoint) throw new Error("Rex did not say where its server is");
  return w.endpoint;
}

/** The process a block runs, if it runs one. */
export async function rexChild(run: Run, rex: string, env: NodeJS.ProcessEnv, server: string | undefined, block: string): Promise<{ pid?: number; exit?: { code: number; error?: string } }> {
  const p = json<{ child?: { pid?: number }; last_exit?: { exit_code?: number; error?: string } | null }>(await run(rex, [...rexServer(server), "block", "call", "-b", block, "process"], env));
  return { pid: p.child?.pid, exit: p.last_exit ? { code: p.last_exit.exit_code ?? -1, error: p.last_exit.error } : undefined };
}

/** This process and its ancestors, from ps. */
export async function ancestry(run: Run, env: NodeJS.ProcessEnv, pid = process.pid): Promise<Set<number>> {
  const parent = new Map<number, number>();
  for (const line of (await run("ps", ["-A", "-o", "pid=,ppid="], env)).split("\n")) {
    const [a, b] = line.trim().split(/\s+/).map(Number);
    if (a && b !== undefined && !Number.isNaN(b)) parent.set(a, b);
  }
  const out = new Set<number>();
  for (let p: number | undefined = pid; p && !out.has(p); p = parent.get(p)) out.add(p);
  return out;
}

// Blocks already looked at, by server and block: the server's address
// when the block runs this process, which does not change while it runs;
// when it does not, the time that was found. A block not found, or not
// running this process, is asked about again after NOT_HERE_MS: Rex may
// answer so for a moment (restoring its sessions, moving a tab), and one
// answer must not lose the place for the process's life.
const verified = new Map<string, string | number>();
export const NOT_HERE_MS = 60_000;

/**
 * Where this process runs in Rex, when it does: its block is on the
 * server, and the block's program is this process or an ancestor of it.
 */
export async function rexHere(env: NodeJS.ProcessEnv, run: Run, find?: (name: string, path: string) => string | undefined, pid = process.pid, now: () => number = Date.now): Promise<RexAt | undefined> {
  const block = env.REX_BLOCK;
  if (!block?.startsWith("block:")) return undefined;
  const rex = rexBin(env, find);
  if (!rex) return undefined;
  const given = env.REX_SERVER || undefined;
  const key = `${given ?? ""}\0${block}\0${pid}`;
  const had = verified.get(key);
  if (typeof had === "number" && now() - had < NOT_HERE_MS) return undefined;
  let server = typeof had === "string" ? had : undefined;
  if (server === undefined) {
    let endpoint: string;
    try {
      endpoint = await rexEndpoint(run, rex, env, given);
    } catch {
      // No server answers there: Rex has gone, or never ran here.
      return undefined;
    }
    let child;
    try {
      child = await rexChild(run, rex, env, endpoint, block);
    } catch (e) {
      if (!/not found/i.test((e as Error).message)) throw e;
      verified.set(key, now());
      return undefined;
    }
    if (!child.pid || !(await ancestry(run, env, pid)).has(child.pid)) {
      verified.set(key, now());
      return undefined;
    }
    verified.set(key, endpoint);
    server = endpoint;
  }
  const at = await rexWhere(run, rex, env, server, block);
  // Not found in its session: closed, or in the middle of a move.
  if (!at) verified.set(key, now());
  return at && { server, ...at };
}

/** The variables of a new terminal, as Rex takes them. */
function envArgs(env: Record<string, string>): string[] {
  return Object.entries(env).flatMap(([k, v]) => ["--env", `${k}=${v}`]);
}

export interface RexOpen {
  cwd: string;
  command: string[];
  env: Record<string, string>;
  // The tab's label; empty leaves it to Rex.
  name: string;
}

/**
 * A new tab in the session that holds `near` (a session's or block's ID),
 * on the server at `server`, in the background, running the command
 * directly with the variables given and REX_SERVER, which Rex does not
 * set, so that the new pi finds its server; its block's ID. A label is
 * set after, as a name is never taken for an option that way.
 */
export async function rexNewTab(run: Run, rex: string, env: NodeJS.ProcessEnv, server: string, near: string, o: RexOpen): Promise<string> {
  const made = json<{ window_id?: string; block_ids?: string[] }>(
    await run(rex, [...rexServer(server), "window", "new", "-s", near, "--shell=none", "--focus=false", "-c", o.cwd, ...envArgs({ ...o.env, REX_SERVER: server }), "--json", "--", ...o.command], env),
  );
  const block = made.block_ids?.[0];
  if (!block) throw new Error("Rex did not say which block it opened");
  if (o.name && made.window_id) await run(rex, [...rexServer(server), "window", "rename", "--", made.window_id, o.name], env);
  return block;
}

/**
 * A new tab in the session "pirc", made if missing, found by its label
 * among the sessions of the server named, else of Rex's default one;
 * its block's ID, and the server's address, as it gives it.
 */
export async function rexBackground(run: Run, rex: string, env: NodeJS.ProcessEnv, named: string | undefined, o: RexOpen): Promise<{ block: string; server: string }> {
  const server = await rexEndpoint(run, rex, env, named);
  const { sessions = [] } = json<{ sessions?: { session_id?: string; label?: string }[] }>(await run(rex, [...rexServer(server), "ls", "--json"], env));
  const there = sessions.find((s) => s.label === REX_BACKGROUND && s.session_id);
  if (there) return { block: await rexNewTab(run, rex, env, server, there.session_id!, o), server };
  const made = json<{ initial_windows?: { block_ids?: string[] }[] }>(
    await run(rex, [...rexServer(server), "new", REX_BACKGROUND, "--shell=none", "-c", o.cwd, ...(o.name ? [`--window=${o.name}`] : []), ...envArgs({ ...o.env, REX_SERVER: server }), "--json", "--", ...o.command], env),
  );
  const block = made.initial_windows?.[0]?.block_ids?.[0];
  if (!block) throw new Error("Rex did not say which block it opened");
  return { block, server };
}

/**
 * Whether the new pi is still running, `wait` after its tab opened: Rex
 * keeps a block whose program failed at once, with its exit, and closes
 * one that ended later.
 */
export async function rexStarted(run: Run, rex: string, env: NodeJS.ProcessEnv, server: string | undefined, block: string, wait: () => Promise<void>): Promise<void> {
  await wait();
  let state;
  try {
    state = await rexChild(run, rex, env, server, block);
  } catch {
    state = {};
  }
  if (state.pid) return;
  const status = state.exit && state.exit.code >= 0 ? `, with status ${state.exit.code}` : "";
  throw new Error(`pi closed as soon as it started${status}; start pi by hand in that folder to see why`);
}
