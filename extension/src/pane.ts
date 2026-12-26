// The pane a launch opened (launching.ts, Opened), read and typed into by
// its exact ID: its screen as text, whether its program still runs, and
// keys. Nothing here names any other pane.
import { herdrSession } from "./place.ts";
import { rexChild, rexServer } from "./rex.ts";
import type { Opened, Run } from "./launching.ts";

/** AnswerLaunch.key's values. */
export const KEYS = { 1: "enter", 2: "escape", 3: "up", 4: "down", 5: "left", 6: "right", 7: "tab", 8: "backspace" } as const;
export type Key = (typeof KEYS)[keyof typeof KEYS];

/** The most of a screen kept: its last lines, and characters. */
export const SCREEN_LINES = 200;
export const SCREEN_CHARS = 16_000;
/** The most text typed at once. */
export const TEXT_MAX = 1000;
const HERDR_MS = 5000;

/** What the pane shows; `ended` once its program has stopped. */
export interface Seen {
  screen: string;
  ended: boolean;
}

export interface Pane {
  /** Its screen, or undefined when the pane has gone. */
  read(): Promise<Seen | undefined>;
  key(k: Key): Promise<void>;
  /** Text typed as it is, then Enter when `enter`. */
  text(t: string, enter: boolean): Promise<void>;
}

/** Whether text can be typed: printable, without control characters, not too long. */
export function typable(t: string): boolean {
  return t.length > 0 && t.length <= TEXT_MAX && !/[\p{Cc}]/u.test(t);
}

/** A screen as clients get it: its last lines, without control characters but tabs, trailing blank lines dropped. */
export function screenText(raw: string): string {
  const lines = raw
    .replace(/\r\n?/g, "\n")
    .replace(/[^\P{Cc}\n\t]/gu, "")
    .split("\n")
    .map((l) => l.trimEnd());
  while (lines.length && !lines[lines.length - 1]) lines.pop();
  let out = lines.slice(-SCREEN_LINES).join("\n");
  if (out.length > SCREEN_CHARS) out = out.slice(out.length - SCREEN_CHARS);
  return out;
}

// What each key sends: a terminal's bytes (Rex), tmux's and herdr's names.
const BYTES: Record<Key, string> = { enter: "\r", escape: "\x1b", up: "\x1b[A", down: "\x1b[B", left: "\x1b[D", right: "\x1b[C", tab: "\t", backspace: "\x7f" };
const TMUX: Record<Key, string> = { enter: "Enter", escape: "Escape", up: "Up", down: "Down", left: "Left", right: "Right", tab: "Tab", backspace: "BSpace" };
const HERDR: Record<Key, string> = { enter: "enter", escape: "esc", up: "up", down: "down", left: "left", right: "right", tab: "tab", backspace: "backspace" };

/** The opened pane, reached by `run` (Rex, tmux) or herdr's socket. */
export function paneOf(o: Opened, run: Run): Pane {
  switch (o.kind) {
    case "rex": {
      // A block's ID names its session too: the block is found wherever
      // its tab has gone.
      const at = [...rexServer(o.server)];
      const write = (data: string) => run(o.rex, [...at, "block", "call", "-b", o.block, "write", JSON.stringify({ data })], o.env).then(() => {});
      return {
        async read() {
          let screen: string;
          try {
            screen = await run(o.rex, [...at, "capture", "-s", o.block, "-b", o.block, "--trim"], o.env);
          } catch (e) {
            if (/not found|no such/i.test((e as Error).message)) return undefined;
            throw e;
          }
          const child = await rexChild(run, o.rex, o.env, o.server, o.block).catch(() => ({}) as { pid?: number });
          return { screen: screenText(screen), ended: !child.pid };
        },
        key: (k) => write(BYTES[k]),
        text: (t, enter) => write(enter ? `${t}\r` : t),
      };
    }
    case "tmux": {
      const t = (args: string[]) => run(o.tmux, [...o.server, ...args], o.env);
      return {
        async read() {
          // A pane that has gone answers for no pane, or another: its own
          // ID comes back only while it is there.
          let state: string[];
          try {
            state = (await t(["display-message", "-p", "-t", o.pane, "#{pane_id} #{pane_dead}"])).trim().split(" ");
          } catch {
            return undefined;
          }
          if (state[0] !== o.pane) return undefined;
          const screen = await t(["capture-pane", "-p", "-t", o.pane]);
          return { screen: screenText(screen), ended: state[1] === "1" };
        },
        key: (k) => t(["send-keys", "-t", o.pane, TMUX[k]]).then(() => {}),
        async text(x, enter) {
          await t(["send-keys", "-t", o.pane, "-l", "--", x]);
          if (enter) await t(["send-keys", "-t", o.pane, "Enter"]);
        },
      };
    }
    case "herdr": {
      const ask = async (method: string, params: object) => {
        const h = herdrSession(o.socket);
        const timer = setTimeout(() => h.close(), HERDR_MS);
        try {
          return await h.ask(method, params);
        } finally {
          clearTimeout(timer);
          h.close();
        }
      };
      return {
        async read() {
          let r: Record<string, unknown>;
          try {
            r = await ask("pane.read", { pane_id: o.pane, source: "visible", format: "text", strip_ansi: true });
          } catch (e) {
            if (/not found|no such|unknown pane/i.test((e as Error).message)) return undefined;
            throw e;
          }
          const text = (r.read as { text?: string } | undefined)?.text ?? "";
          // herdr closes a pane whose program ended.
          return { screen: screenText(text), ended: false };
        },
        key: (k) => ask("pane.send_keys", { pane_id: o.pane, keys: [HERDR[k]] }).then(() => {}),
        async text(x, enter) {
          await ask("pane.send_text", { pane_id: o.pane, text: x });
          if (enter) await ask("pane.send_keys", { pane_id: o.pane, keys: [HERDR.enter] });
        },
      };
    }
  }
}
