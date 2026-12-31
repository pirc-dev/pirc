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
import type { Opened, Run } from "./launching.ts";
import { terminal } from "./terminals/index.ts";

export { REX_TAIL } from "./terminals/rex.ts";

/** AnswerLaunch.key's values. */
export const KEYS = { 1: "enter", 2: "escape", 3: "up", 4: "down", 5: "left", 6: "right", 7: "tab", 8: "backspace" } as const;
export type Key = (typeof KEYS)[keyof typeof KEYS];

/** The most of a screen kept: its last lines, and characters. */
export const SCREEN_LINES = 200;
export const SCREEN_CHARS = 16_000;
/** The most text typed at once. */
export const TEXT_MAX = 1000;

/** Programs that are a shell: keys are not typed into one. */
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "fish", "ksh", "mksh", "tcsh", "csh", "nu", "elvish", "xonsh", "login"]);
export function isShell(name: string | undefined): boolean {
  if (!name) return false;
  return SHELLS.has(name.replace(/^-/, "").split("/").pop()!);
}

/** Why keys were refused, for the person. */
export class Refused extends Error {}
export const GONE = "the pane has gone";
export const AT_SHELL = "the agent is no longer running there: its terminal is back at a shell, where keys would run as commands";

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
export const NOT_THERE = /not.?found|no such|unknown pane|can't find|no server running|no current target|error connecting to/i;

/** Text as tmux's send-keys -H takes it: each byte in hex, so nothing in it is read as a key name or a command separator. */
export function hexBytes(t: string): string[] {
  return [...Buffer.from(t, "utf8")].map((b) => b.toString(16).padStart(2, "0"));
}

/** The opened pane, reached by `run` or its program's socket (terminals/). */
export function paneOf(o: Opened, run: Run): Pane {
  return terminal(o.kind).pane(o, run);
}
