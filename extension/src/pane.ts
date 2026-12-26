// The pane a launch opened (launching.ts, Opened), read and typed into by
// its exact ID: its screen as text, whether its program still runs, and
// keys. Nothing here names any other pane.
//
// A tmux pane's ID (%N) is reused once its server restarts, and a herdr
// pane's once herdr restarts, so each is taken with what else identifies
// it when it is first seen (tmux: the pane's process and the server's; herdr:
// its terminal), and checked again before every read and every key: a pane
// that no longer matches has gone. A Rex block's ID is a UUID, never reused.
//
// Keys go only to the agent: while the pane's foreground program is a
// shell (an agent typed into a shell that has exited back to it), they are
// refused, since text there would run as commands.
import { herdrSession } from "./place.ts";
import { rexServer } from "./rex.ts";
import type { Opened, Run } from "./launching.ts";

/** AnswerLaunch.key's values. */
export const KEYS = { 1: "enter", 2: "escape", 3: "up", 4: "down", 5: "left", 6: "right", 7: "tab", 8: "backspace" } as const;
export type Key = (typeof KEYS)[keyof typeof KEYS];

/** The most of a screen kept: its last lines, and characters. */
export const SCREEN_LINES = 200;
export const SCREEN_CHARS = 16_000;
/** The most text typed at once. */
export const TEXT_MAX = 1000;
/** The most of a Rex block's text read: its end, past its scrollback. */
export const REX_TAIL = 64 * 1024;
// The most blob_read replies one read takes.
const BLOB_READS = 64;
const HERDR_MS = 5000;

/** Programs that are a shell: keys are not typed into one. */
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "fish", "ksh", "mksh", "tcsh", "csh", "nu", "elvish", "xonsh", "login"]);
export function isShell(name: string | undefined): boolean {
  if (!name) return false;
  return SHELLS.has(name.replace(/^-/, "").split("/").pop()!);
}

/** Why keys were refused, for the person. */
export class Refused extends Error {}
const GONE = "the pane has gone";
const AT_SHELL = "the agent is no longer running there: its terminal is back at a shell, where keys would run as commands";

/** What the pane shows; `ended` once its program has stopped. */
export interface Seen {
  screen: string;
  ended: boolean;
}

export interface Pane {
  /** Its screen, or undefined when the pane has gone; throws when it could not be read this time. */
  read(): Promise<Seen | undefined>;
  key(k: Key): Promise<void>;
  /** Text typed as it is, then Enter when `enter`. */
  text(t: string, enter: boolean): Promise<void>;
}

/** Whether text can be typed: printable, without control or format characters, not too long. */
export function typable(t: string): boolean {
  return t.length > 0 && t.length <= TEXT_MAX && !/[\p{Cc}\p{Cf}]/u.test(t);
}

/** A screen as clients get it: its last lines, without control or format characters but tabs, trailing blank lines dropped. */
export function screenText(raw: string): string {
  const lines = raw
    .replace(/\r\n?/g, "\n")
    .replace(/[^\P{Cc}\n\t]|\p{Cf}/gu, "")
    .split("\n")
    .map((l) => l.trimEnd());
  while (lines.length && !lines[lines.length - 1]) lines.pop();
  let out = lines.slice(-SCREEN_LINES).join("\n");
  if (out.length > SCREEN_CHARS) out = out.slice(out.length - SCREEN_CHARS);
  return out;
}

// Whether an error says the pane, block or server is not there, as
// against a failure to ask this time.
const NOT_THERE = /not.?found|no such|unknown pane|can't find|no server running|no current target|error connecting to/i;

// What each key sends: a terminal's bytes (Rex), tmux's and herdr's names.
const BYTES: Record<Key, string> = { enter: "\r", escape: "\x1b", up: "\x1b[A", down: "\x1b[B", left: "\x1b[D", right: "\x1b[C", tab: "\t", backspace: "\x7f" };
const TMUX: Record<Key, string> = { enter: "Enter", escape: "Escape", up: "Up", down: "Down", left: "Left", right: "Right", tab: "Tab", backspace: "BSpace" };
const HERDR: Record<Key, string> = { enter: "enter", escape: "esc", up: "up", down: "down", left: "left", right: "right", tab: "tab", backspace: "backspace" };

/** Text as tmux's send-keys -H takes it: each byte in hex, so nothing in it is read as a key name or a command separator. */
export function hexBytes(t: string): string[] {
  return [...Buffer.from(t, "utf8")].map((b) => b.toString(16).padStart(2, "0"));
}

function json<T>(out: string): T {
  return JSON.parse(out) as T;
}

/** The opened pane, reached by `run` (Rex, tmux) or herdr's socket. */
export function paneOf(o: Opened, run: Run): Pane {
  switch (o.kind) {
    case "rex":
      return rexPane(o, run);
    case "tmux":
      return tmuxPane(o, run);
    case "herdr":
      return herdrPane(o);
  }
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
    if (isShell(s.command)) throw new Refused(AT_SHELL);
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
      await t(["send-keys", "-t", o.pane, TMUX[k]]);
    },
    async text(x, enter) {
      await ready();
      await t(["send-keys", "-t", o.pane, "-H", ...hexBytes(x)]);
      if (enter) await t(["send-keys", "-t", o.pane, "Enter"]);
    },
  };
}

function herdrPane(o: Extract<Opened, { kind: "herdr" }>): Pane {
  const ask = async (method: string, params: object): Promise<Record<string, unknown>> => {
    const h = herdrSession(o.socket);
    const timer = setTimeout(() => h.close(), HERDR_MS);
    try {
      return (await h.ask(method, params)) as Record<string, unknown>;
    } finally {
      clearTimeout(timer);
      h.close();
    }
  };
  const terminal = async (): Promise<string | undefined> => {
    let r: Record<string, unknown>;
    try {
      r = await ask("pane.get", { pane_id: o.pane });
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
    const r = await ask("pane.process_info", { pane_id: o.pane });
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
        r = await ask("pane.read", { pane_id: o.pane, source: "visible", format: "text", strip_ansi: true });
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
      await ask("pane.send_keys", { pane_id: o.pane, keys: [HERDR[k]] });
    },
    async text(x, enter) {
      await ready();
      await ask("pane.send_text", { pane_id: o.pane, text: x });
      if (enter) await ask("pane.send_keys", { pane_id: o.pane, keys: [HERDR.enter] });
    },
  };
}
