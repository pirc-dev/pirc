// The terminal programs PiRC knows (terminal.ts), each an adapter.
import type { Report } from "../launching.ts";
import { cmux } from "./cmux.ts";
import { herdr } from "./herdr.ts";
import { rex } from "./rex.ts";
import type { Kind, Terminal } from "./terminal.ts";
import { tmux } from "./tmux.ts";
import { zellij } from "./zellij.ts";

export type { Kind, NewTab, ReportPart, Terminal, Tools } from "./terminal.ts";

// Read when called, not at load: the adapters and the modules they use
// import each other.

/** In the order they are offered and listed: Rex, tmux, herdr, zellij, cmux. */
export function terminals(): Terminal[] {
  return [rex, tmux, herdr, zellij, cmux];
}

/**
 * In the order a process is looked for in them, the nearest first: Rex,
 * then herdr and zellij before tmux, since they can run inside tmux and
 * are then the nearer; cmux last, a window that any of them can run in.
 */
export function nearestFirst(): Terminal[] {
  return [rex, herdr, zellij, tmux, cmux];
}

export function isKind(k: string): k is Kind {
  return terminals().some((t) => t.kind === k);
}

export function terminal(kind: Kind): Terminal {
  return terminals().find((t) => t.kind === kind)!;
}

/** The program the report places its pi in, if any. */
export function terminalOf(r: Report | undefined): Terminal | undefined {
  return nearestFirst().find((t) => t.in(r));
}
