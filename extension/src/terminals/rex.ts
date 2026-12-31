// Rex: a block by its ID on the server named, in a tab of a session; new
// tabs by `rex window new`, the background session "pirc". Every call goes
// through Rex's own command to that one server, with autostart off (Rex's
// command and its server: ../rex.ts). Rex's IDs never change or come back,
// so a block needs nothing else to name it.
import { spawn } from "node:child_process";

import { STARTED_MS } from "../launch.ts";
import type { Opened, Report } from "../launching.ts";
import { AT_SHELL, GONE, isShell, NOT_THERE, Refused, screenText, type Key, type Pane } from "../pane.ts";
import { placeOf, type PlaceFollow } from "../place.ts";
import { rexBin, rexHere, rexNewTab, rexServer, rexStarted, type RexAt } from "../rex.ts";
import type { Found } from "../relocate.ts";
import { run as detectRun, type ReportPart, type Run, type Terminal, type Tools } from "./terminal.ts";

/** The most of a Rex block's text read: its end, past its scrollback. */
export const REX_TAIL = 64 * 1024;
// The most blob_read replies one read takes.
const BLOB_READS = 64;

// What each key sends: a terminal's bytes.
const BYTES: Record<Key, string> = { enter: "\r", escape: "\x1b", up: "\x1b[A", down: "\x1b[B", left: "\x1b[D", right: "\x1b[C", tab: "\t", backspace: "\x7f" };

function json<T>(out: string): T {
  return JSON.parse(out) as T;
}

export function rexPlace(at: RexAt) {
  return placeOf({ kind: "rex", group: at.session, window: at.window, windowNumber: at.windowNumber, pane: at.pane });
}

// Rex's command, or why it cannot be had: the one beside the server where
// the tools' environment says (REX_BIN_DIR), else on its PATH.
function bin(t: Tools, missing = "Rex's command is not on the agent's PATH"): string {
  const rex = rexBin(t.env, t.find);
  if (!rex) throw new Error(missing);
  return rex;
}

function rexPane(o: Extract<Opened, { kind: "rex" }>, run: Run): Pane {
  const at = [...rexServer(o.server)];
  const call = async <T>(method: string, args?: object): Promise<T> => json<T>(await run(o.rex, [...at, "block", "call", "-b", o.block, method, ...(args ? [JSON.stringify(args)] : [])], o.env));
  type Proc = { child?: { pid?: number } | null; foreground?: { name?: string; argv0?: string } | null; last_exit?: object | null };
  const process = () => call<Proc>("process");
  const write = async (data: string) => {
    let p: Proc;
    try {
      p = await process();
    } catch (e) {
      throw NOT_THERE.test((e as Error).message) ? new Refused(GONE) : e;
    }
    if (p.last_exit) throw new Refused("the agent has ended");
    if (isShell(p.foreground?.argv0 ?? p.foreground?.name)) throw new Refused(AT_SHELL);
    await run(o.rex, [...at, "block", "call", "-b", o.block, "write", JSON.stringify({ data })], o.env);
  };
  return {
    async read() {
      // Only the end of the block's text: a block keeps its scrollback,
      // which can be far more than one reply holds.
      let text: string;
      try {
        const f = await call<{ content: string; id?: number; total?: number; eof?: boolean }>("format", { trim: true, max_bytes: REX_TAIL });
        text = f.content;
        if (f.id !== undefined && f.eof !== true && f.total !== undefined && f.total > REX_TAIL) {
          // Its last part, in as many replies as Rex gives it.
          const parts: string[] = [];
          let at = f.total - REX_TAIL;
          for (let n = 0; n < BLOB_READS && at < f.total; n++) {
            const b = await call<{ data: string; eof?: boolean }>("blob_read", { id: f.id, offset: at, max_bytes: f.total - at });
            if (!b.data) break;
            parts.push(b.data);
            at += Buffer.byteLength(b.data, "utf8");
            if (b.eof) break;
          }
          const tail = parts.join("");
          // The first line can start partway through.
          text = tail.slice(tail.indexOf("\n") + 1);
        }
      } catch (e) {
        if (NOT_THERE.test((e as Error).message)) return undefined;
        throw e;
      }
      // Ended only when Rex says how the program exited.
      const p = await process();
      return { screen: screenText(text), ended: !!p.last_exit };
    },
    key: (k) => write(BYTES[k]),
    text: (t, enter) => write(enter ? `${t}\r` : t),
  };
}

// The agent's tab: its ID, label, blocks, position and session now.
async function windowOf(t: Tools, rex: string, r: Report): Promise<{ id: string; label: string; blocks: number; index: number; session: string } | undefined> {
  const at = r.rex!;
  let s: { session_id?: string; windows?: { window_id?: string; label?: string; layers?: { blocks?: { block_id?: string }[] }[] }[] };
  try {
    s = JSON.parse(await t.run(rex, [...rexServer(at.server), "session", "inspect", at.block, "--json"], t.env));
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

// Rex's events after which a block's session, tab or their names or
// numbers may differ: a label changed, a tab moved, opened or closed, a
// session made or removed. Clients coming and going, the most frequent,
// change nothing.
const REX_MOVES = new Set([
  "window_label_changed",
  "session_label_changed",
  "session_view_changed",
  "window_created",
  "window_closed",
  "block_label_changed",
  "session_created",
  "session_removed",
]);

/** Whether a line of `rex events --json` may have moved a block. */
export function rexMoved(line: string): boolean {
  let e: { type?: unknown; payload?: { event?: { type?: unknown } } };
  try {
    e = JSON.parse(line);
  } catch {
    return false;
  }
  return REX_MOVES.has(String(e?.payload?.event?.type ?? "")) || REX_MOVES.has(String(e?.type ?? ""));
}

/**
 * Follows the Rex server this process runs in through `rex events`, so
 * that a rename or a move is checked at once: moved on each event that may
 * have moved a block, ended when the stream stops. Nothing when the
 * process is not in Rex.
 */
export function rexFollow(env: NodeJS.ProcessEnv = process.env, start: typeof spawn = spawn): PlaceFollow {
  return (p, moved, ended) => {
    if (p.kind !== "rex") return undefined;
    let stopped = false;
    let kill = () => {};
    void (async () => {
      const at = await rexHere(env, detectRun).catch(() => undefined);
      const rex = rexBin(env);
      if (stopped) return;
      if (!at || !rex) return ended();
      const child = start(rex, [...rexServer(at.server), "events", "--json"], { env, stdio: ["ignore", "pipe", "ignore"] });
      // Never what keeps the process going.
      child.unref();
      (child.stdout as unknown as { unref?: () => void } | null)?.unref?.();
      const onExit = () => child.kill();
      process.once("exit", onExit);
      kill = () => {
        process.off("exit", onExit);
        child.kill();
      };
      let buf = "";
      child.stdout?.setEncoding("utf8");
      child.stdout?.on("data", (d: string) => {
        buf += d;
        let i;
        while ((i = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, i);
          buf = buf.slice(i + 1);
          if (rexMoved(line)) moved();
        }
      });
      child.on("error", () => {});
      child.on("close", () => {
        process.off("exit", onExit);
        if (!stopped) ended();
      });
    })();
    return () => {
      stopped = true;
      kill();
    };
  };
}

/** A Rex block's part of a report, once found to run the process (rexHere). */
export function rexPart(at: Pick<RexAt, "server" | "block" | "sessionId" | "session" | "window">): ReportPart {
  return { rex: { server: at.server, block: at.block, sessionId: at.sessionId, session: at.session, window: at.window } };
}

export const rex: Terminal = {
  kind: "rex",
  name: "Rex",
  envKeys: ["REX_BLOCK", "REX_SERVER", "REX_SESSION"],
  paneKey: "REX_BLOCK",
  follow: (env) => rexFollow(env),

  envPart: () => undefined,
  async ownPart(env, pid) {
    const at = await rexHere(env, detectRun, undefined, pid);
    return at && rexPart(at);
  },
  // Only where the block is still there and runs the process (../rex.ts, rexHere).
  async locate(env, pid) {
    const at = await rexHere(env, detectRun, undefined, pid);
    return { place: at && rexPlace(at), at };
  },
  async openedOf(env, pid) {
    const at = await rexHere(env, detectRun, undefined, pid).catch(() => undefined);
    const cmd = rexBin(env);
    return at && cmd ? { kind: "rex", rex: cmd, server: at.server, block: at.block, env } : undefined;
  },
  in: (r) => !!r?.rex,
  groupKey: (r) => `rex\0${r.rex!.server}\0${r.rex!.sessionId}`,
  commandGroup: (r) => ({ kind: "rex", server: r.rex!.server, session: r.rex!.session, sessionId: r.rex!.sessionId, block: r.rex!.block, window: r.rex!.window }),
  current: (r, shape) => (shape.session ? { ...r, rex: { ...r.rex!, sessionId: shape.session } } : r),
  groupWords: (r) => `Rex session ${r.rex!.sessionId}`,

  besideWords(r, group) {
    const g = group || r.rex!.session;
    return { label: "new Rex tab", description: g ? `a tab in Rex session ${g}` : "" };
  },
  where: (group) => `a tab in Rex session ${group}`,
  // A new tab in the session that holds the pi's block now, wherever the
  // block is, left in the background.
  async openBeside(t, r, tab) {
    const cmd = bin(t, "Rex's command is not on the PATH of the pi in Rex");
    const block = await rexNewTab(t.run, cmd, t.env, r.rex!.server, r.rex!.block, tab);
    await rexStarted(t.run, cmd, t.env, r.rex!.server, block, () => t.wait(STARTED_MS));
    return { kind: "rex", rex: cmd, server: r.rex!.server, block, env: t.env };
  },

  pane: (o, run) => rexPane(o as Extract<Opened, { kind: "rex" }>, run),

  async rename(t, r, name) {
    const cmd = bin(t);
    const w = await windowOf(t, cmd, r);
    if (!w || w.blocks !== 1 || w.label === name) return false;
    await t.run(cmd, [...rexServer(r.rex!.server), "window", "rename", "--", w.id, name], t.env);
    return true;
  },
  async shape(t, r, pid, ppid, via, how) {
    const cmd = bin(t);
    const w = await windowOf(t, cmd, r);
    if (!w) throw new Error("the agent's Rex block has gone");
    const p = JSON.parse(await t.run(cmd, [...rexServer(r.rex!.server), "block", "call", "-b", r.rex!.block, "process"], t.env)) as { child?: { pid?: number }; ancestors?: { pid?: number }[] };
    const chain = new Set([p.child?.pid, ...(p.ancestors ?? []).map((a) => a.pid)].filter((x): x is number => !!x));
    const v = await via((pp) => chain.has(pp));
    const h = v === "script" && p.child?.pid !== ppid ? "beside" : how(v, p.child?.pid === pid);
    return { alone: w.blocks === 1, how: h, label: w.label, window: w.id, index: w.index, session: w.session };
  },
  // A tab in its tab's place: where its tab was, or after it, where that
  // tab is left (it held others).
  async replace(t, r, shape, s) {
    const cmd = bin(t);
    const block = await rexNewTab(t.run, cmd, t.env, r.rex!.server, r.rex!.sessionId, { cwd: s.folder, command: s.command, env: s.env, name: shape.label });
    const w = await windowOf(t, cmd, { ...r, rex: { ...r.rex!, block } });
    const at = shape.alone ? ["--index", String(shape.index)] : ["--after", shape.window];
    if (w) await t.run(cmd, [...rexServer(r.rex!.server), "window", "move", w.id, "-s", r.rex!.sessionId, ...at], t.env).catch(() => "");
    return { kind: "rex", rex: cmd, server: r.rex!.server, block, env: t.env };
  },
  async keepPane() {},
  async type(t, r, line) {
    await t.run(bin(t), [...rexServer(r.rex!.server), "block", "call", "-b", r.rex!.block, "write", JSON.stringify({ data: `${line}\r` })], t.env);
  },
  async paneOfReport(t, r) {
    return { kind: "rex", rex: bin(t), server: r.rex!.server, block: r.rex!.block, env: t.env };
  },
  // Each server named, and the default one.
  async groups(tools, reports, base, add) {
    const servers = new Map<string, Report>();
    for (const r of reports) if (r.rex) servers.set(r.rex.server, r);
    const b = tools(base);
    const cmd = rexBin(b.env, b.find);
    if (!cmd) return;
    const tried = new Set<string>();
    for (const [server, r] of [...servers, ["", base] as const]) {
      try {
        const t = tools(r);
        const endpoint = server || (JSON.parse(await t.run(cmd, [...rexServer(r.rexServer || undefined), "whoami", "--json"], t.env)) as { endpoint?: string }).endpoint || "";
        if (!endpoint || tried.has(endpoint)) continue;
        tried.add(endpoint);
        const { sessions = [] } = JSON.parse(await t.run(cmd, [...rexServer(endpoint), "ls", "--json"], t.env)) as { sessions?: { session_id?: string; label?: string }[] };
        sessions.forEach((s, i) => s.session_id && add({ kind: "rex", name: s.label ?? "", number: i + 1, server: endpoint, target: s.session_id }));
      } catch {
        // No server there.
      }
    }
  },
  // Not a tab it shares: the others would go with it.
  movesLive: (r, shape, g: Found) => !!r.rex && r.rex.server === g.server && shape.alone,
  async moveLive(t, r, shape, g) {
    await t.run(bin(t), [...rexServer(r.rex!.server), "window", "move", shape.window, "-s", r.rex!.sessionId, "--to", g.target], t.env);
  },
  async startIn(t, g, s, name) {
    const cmd = bin(t);
    const block = await rexNewTab(t.run, cmd, t.env, g.server, g.target, { cwd: s.folder, command: s.command, env: s.env, name });
    return { kind: "rex", rex: cmd, server: g.server, block, env: t.env };
  },
};
