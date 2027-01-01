// What PiRC needs of a terminal program an agent runs in (Rex, tmux,
// herdr, zellij, cmux): one adapter each, in this folder, so that nothing else asks
// which program it is. An adapter does these things, and no more:
//
//   where    where a process runs: its place (group, tab, names), the pane
//            that reaches it, and its part of a launch report
//   open     a new tab beside an agent, or in a background group, running
//            a command, checked to be still running a moment later
//   pane     a pane's screen read, and keys and text typed into it
//   relocate an agent's tab renamed, how it sits in its pane, started
//            again in its place, moved to another group, the groups listed
//
// The launch report (local.proto, LaunchReport) carries one field per
// program; an adapter reads and writes only its own.
import { execFile } from "node:child_process";

import type { Place } from "@pirc/protocol";

import type { herdrSession } from "./herdr.ts";
import type { Opened, Report } from "../launching.ts";
import type { Pane } from "../pane.ts";
import type { PlaceFollow } from "../place.ts";
import type { Found, Shape, Start } from "../relocate.ts";

export type Kind = "rex" | "tmux" | "herdr" | "zellij" | "cmux";

/** A program's part of a launch report: its own field, and no other. */
export type ReportPart = Partial<Pick<Report, Kind>>;

export type Run = (cmd: string, args: string[], env: NodeJS.ProcessEnv) => Promise<string>;

// How long a program has to answer where a process runs.
export const DETECT_MS = 2000;

/** A command run with where-it-runs' time, its output on success. */
export function run(cmd: string, args: string[], env: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { env, timeout: DETECT_MS, encoding: "utf8" }, (err, out) => (err ? reject(err) : resolve(out)));
  });
}

// How long a program has to do what it is asked: open a tab, name a pane's group.
export const TOOL_MS = 5_000;

/** A command run with a tool's time, its output on success, else its first line of errors. */
export const runTool: Run = (cmd, args, env) =>
  new Promise((resolve, reject) =>
    execFile(cmd, args, { env, timeout: TOOL_MS, encoding: "utf8", maxBuffer: 8 * 1024 * 1024 }, (err, out, stderr) => (err ? reject(new Error((stderr || err.message).trim().split("\n")[0])) : resolve(out))),
  );

/** What reaches the programs, as the caller has it. */
export interface Tools {
  run: Run;
  // The programs' own environment.
  env: NodeJS.ProcessEnv;
  // Whether a program is on a PATH (launch.ts, onPath).
  find: (name: string, path: string) => string | undefined;
  wait: (ms: number) => Promise<void>;
  // herdr's socket, one request per connection (herdr.ts).
  herdr: typeof herdrSession;
}

/** A new tab: its folder, command and variables, and its label ("" leaves it to the program). */
export interface NewTab {
  cwd: string;
  command: string[];
  env: Record<string, string>;
  name: string;
}

/** Whether the agent was typed into a shell: one the pane's program, or above it (`root`), running it as a script, or neither. */
export type ViaShell = (root: (ppid: number) => boolean) => Promise<"typed" | "script" | undefined>;
export type HowOf = (via: "typed" | "script" | undefined, root: boolean) => Shape["how"];

export interface Terminal {
  readonly kind: Kind;
  // As people read it: "Rex", "tmux", "herdr", "zellij", "cmux".
  readonly name: string;
  // The variables a process in it has, that say where: those a bridge
  // started for it needs (pircd/agy-find.ts), and the one that alone says
  // a process runs in it.
  readonly envKeys: string[];
  readonly paneKey: string;

  // --- Where -------------------------------------------------------------

  /** Where the process `pid` runs, from its environment: its place, and what else the adapter found (Rex: RexAt). */
  locate(env: NodeJS.ProcessEnv, pid: number): Promise<{ place: Place | undefined; at?: unknown } | undefined>;
  /** Its part of a report, from the environment alone, the group not named; none where that cannot say (Rex's block counts only once found to run the process: never). */
  envPart(env: NodeJS.ProcessEnv): ReportPart | undefined;
  /** Its part of the report of the process `pid`, the group named as the program names it now; none where the process does not run in it. */
  ownPart(env: NodeJS.ProcessEnv, pid: number): Promise<ReportPart | undefined>;
  /** Follows the program for a place it found, so that a change is checked at once; none where it tells nothing. */
  follow?(env: NodeJS.ProcessEnv): PlaceFollow;
  /** The pane the process `pid` runs in, by its exact ID. */
  openedOf(env: NodeJS.ProcessEnv, pid: number): Promise<Opened | undefined>;
  /** Whether the report places its pi in this program. */
  in(r: Report | undefined): boolean;
  /** The report's group, as a key: the same session or workspace of the same server. */
  groupKey(r: Report): string;
  /** The report's group as a person's launch command is told it (v1 JSON, launching.ts). */
  commandGroup(r: Report): Record<string, string>;
  /** The report with where the agent is now, as `shape` found it. */
  current(r: Report, shape: Shape): Report;
  /** "Rex session web", for the log. */
  groupWords(r: Report): string;

  // --- Open ---------------------------------------------------------------

  /** The launcher's label and one line, beside the report's pi, its group named `group` by its place. */
  besideWords(r: Report, group: string): { label: string; description: string };
  /** One line for a new tab beside a pi in group `group`. */
  where(group: string): string;
  /** A new tab beside the report's pi, in its group, in the background; the pane it opened, when known. */
  openBeside(t: Tools, r: Report, tab: NewTab): Promise<Opened | undefined>;

  // --- Pane ---------------------------------------------------------------

  /** The pane opened, reached by `run` (or its socket). */
  pane(o: Opened, run: Run): Pane;

  // --- Relocate -----------------------------------------------------------

  /** The agent's tab takes `name` when the agent is alone in it; whether it did. */
  rename(t: Tools, r: Report, name: string): Promise<boolean>;
  /** How the agent `pid` (whose parent is `ppid`) sits in its pane. */
  shape(t: Tools, r: Report, pid: number, ppid: number, via: ViaShell, how: HowOf): Promise<Shape>;
  /** The agent started again in place of its pane's own program (how "replaced"); throws "beside" where it cannot be. */
  replace(t: Tools, r: Report, shape: Shape, s: Start): Promise<Opened | undefined>;
  /** Before the agent stops: a pane whose program it is outlives it, where it must (tmux). */
  keepPane(t: Tools, r: Report, shape: Shape): Promise<void>;
  /** A line typed into the agent's pane, then Enter. */
  type(t: Tools, r: Report, line: string): Promise<void>;
  /** The agent's own pane. */
  paneOfReport(t: Tools, r: Report): Promise<Opened | undefined>;
  /** Every group of the servers the reports name, and of the default one; `tools` for a report. */
  groups(tools: (r: Report) => Tools, reports: Report[], base: Report, add: (f: Omit<Found, "id">) => void): Promise<void>;
  /** Whether the agent can move to `g`, one of this program's groups, running on. */
  movesLive(r: Report, shape: Shape, g: Found): boolean;
  /** Moves the agent's tab, or its pane alone, to `g` (movesLive). */
  moveLive(t: Tools, r: Report, shape: Shape, g: Found): Promise<void>;
  /** A new tab in `g`, one of this program's groups, labelled `name`, running the agent. */
  startIn(t: Tools, g: Found, s: Start, name: string): Promise<Opened | undefined>;
}

/** Variables as tmux's and Rex's -e/--env take them. */
export function vars(flag: string, env: Record<string, string>): string[] {
  return Object.entries(env).flatMap(([k, v]) => [flag, `${k}=${v}`]);
}
