// A tool call in a few words, for the list of a run's calls: the kind of
// call, what it did and to what, and what came of it, read from the call's
// arguments and output. The names of pi's tools, Claude Code's and Codex's
// are known; any other tool is its name and main argument.
import type { ToolView } from "./model.ts";
import type { ToolItem } from "./view.ts";
import { took } from "./chat.ts";

export type ToolKind = "run" | "read" | "find" | "edit" | "web" | "other";

const KINDS: Record<string, ToolKind> = {
  bash: "run", shell: "run", command: "run", commandexecution: "run", exec: "run", exec_command: "run",
  read: "read", view: "read", read_file: "read",
  grep: "find", find: "find", glob: "find", ls: "find", search: "find", list: "find",
  edit: "edit", write: "edit", multiedit: "edit", filechange: "edit", apply_patch: "edit", notebookedit: "edit",
  webfetch: "web", websearch: "web", fetch: "web", web_search: "web",
};

export const kindOf = (t: ToolItem): ToolKind => KINDS[t.name.toLowerCase()] ?? "other";

export function argsOf(t: ToolItem): Record<string, unknown> {
  try {
    const a = JSON.parse(t.args) as unknown;
    return a && typeof a === "object" && !Array.isArray(a) ? (a as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);
const base = (p: string) => p.replace(/\/+$/, "").split("/").at(-1) || p;
const host = (u: string) => {
  try {
    return new URL(u).host || u;
  } catch {
    return u;
  }
};

// The command a call ran, the whole of it.
export const commandOf = (t: ToolItem): string | undefined => {
  const a = argsOf(t);
  const c = a.command ?? a.cmd;
  return Array.isArray(c) ? c.map(String).join(" ") : str(c);
};

// A call's path argument.
export const pathOf = (t: ToolItem): string | undefined => {
  const a = argsOf(t);
  return str(a.path) ?? str(a.file_path) ?? str(a.notebook_path);
};

// Its main argument, for a tool not known: a command, a path, a pattern, a
// URL, else its first text.
export function mainArg(t: ToolItem): string {
  const a = argsOf(t);
  const v = commandOf(t) ?? pathOf(t) ?? str(a.pattern) ?? str(a.url) ?? str(a.query) ?? Object.values(a).find((x): x is string => typeof x === "string");
  return v ?? (Object.keys(a).length ? "" : t.args);
}

// The output's lines, without pi's closing "Command exited with code n".
export function outputLines(text: string): string[] {
  const lines = text.replace(/\n*Command exited with code \d+\s*$/, "").replace(/\n+$/, "").split("\n");
  return lines.length === 1 && lines[0] === "" ? [] : lines;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

// A test runner's count, from its summary near the end of the output:
// vitest's and jest's "Tests  1 failed | 2 passed", pytest's "3 failed, 10
// passed in", node's "# pass 5" and "# fail 1", cargo's "test result: ok. 5
// passed; 0 failed".
export function testsOf(text: string): { passed: number; failed: number } | undefined {
  const tail = text.split("\n").slice(-40).join("\n");
  const num = (re: RegExp) => {
    const m = re.exec(tail);
    return m ? Number(m[1]) : undefined;
  };
  const summary = /^\s*(Tests?:?\s+.*|=+ .* in [\d.]+s.*|test result: .*|# (pass|fail) \d+)$/m;
  if (!summary.test(tail)) return undefined;
  const failed = num(/(\d+) failed/) ?? num(/^# fail (\d+)$/m) ?? 0;
  const passed = num(/(\d+) passed/) ?? num(/^# pass (\d+)$/m) ?? 0;
  return passed || failed ? { passed, failed } : undefined;
}

export const failedOf = (t: ToolItem): boolean => Boolean(t.result && (t.result.isError || (t.result.exitCode ?? 0) !== 0));

export interface Row {
  kind: ToolKind;
  // What it did: the verb, then the object; mono when it is a command.
  verb?: string;
  what: string;
  mono: boolean;
  // How it went, once finished: "120 lines", "42 passed · 41s", "failed ·
  // exit 1 · 12s".
  result: string;
  failed: boolean;
  // An edit's lines added and removed.
  adds?: number;
  dels?: number;
  // What the agent said the call is for, when it says: Claude Code's and
  // opencode's `description` ("Run the unit tests").
  said?: string;
}

const counted = (diff: string) => {
  let adds = 0;
  let dels = 0;
  for (const l of diff.split("\n")) {
    if (l.startsWith("+") && !l.startsWith("+++")) adds++;
    else if (l.startsWith("-") && !l.startsWith("---")) dels++;
  }
  return { adds, dels };
};

export function rowOf(t: ToolItem, v?: ToolView): Row {
  const d = argsOf(t).description;
  const said = (v?.description || (typeof d === "string" ? d : "")).trim().split("\n")[0];
  let row = bare(t);
  // As the agent describes the call, when the computer speaks the session
  // model: its kind for a tool not known by name, what it acts on, and a
  // call cancelled told from one failed.
  if (v) {
    const kind = KIND_OF[v.kind];
    if (row.kind === "other" && kind) row = { ...row, kind, verb: undefined, what: v.summary || row.what, mono: kind === "run" || row.mono };
    if (v.status === 5) row = { ...row, failed: false, result: "cancelled" };
    else if (v.status === 4) row = { ...row, failed: true };
    if (row.adds === undefined && (v.added || v.removed)) row = { ...row, adds: v.added, dels: v.removed };
  }
  return said ? { ...row, said } : row;
}

// ToolCall.kind (session.proto) as the kinds the page draws.
const KIND_OF: Record<number, ToolKind> = { 1: "read", 2: "edit", 3: "edit", 4: "edit", 5: "find", 6: "run", 8: "web" };

function bare(t: ToolItem): Row {
  const kind = kindOf(t);
  const a = argsOf(t);
  const r = t.result;
  const failed = failedOf(t);
  const ms = r?.durationMs !== undefined && r.durationMs >= 1000 ? took(r.durationMs) : undefined;
  const out = r ? outputLines(r.text) : [];
  const timed = (...parts: (string | undefined | false)[]) => [...parts, ms].filter(Boolean).join(" · ");
  const failure = () => timed("failed", r?.exitCode !== undefined && r.exitCode !== 0 && `exit ${r.exitCode}`);
  const path = pathOf(t);
  if (kind === "run" && commandOf(t)) {
    const tests = r && testsOf(r.text);
    const result = !r ? "" : failed ? failure() : tests ? timed(tests.failed ? `${tests.failed} failed` : `${tests.passed} passed`) : timed(r.exitCode !== undefined && `exit ${r.exitCode}`);
    return { kind, what: commandOf(t)!, mono: true, result, failed };
  }
  if (kind === "read" && path) {
    const from = typeof a.offset === "number" ? a.offset : undefined;
    const result = !r ? "" : failed ? failure() : from !== undefined ? `lines ${from}–${from + Math.max(out.length - 1, 0)}` : plural(out.length, "line");
    return { kind, verb: "Read", what: base(path), mono: false, result, failed };
  }
  if (kind === "find") {
    const pattern = str(a.pattern) ?? str(a.query) ?? str(a.glob);
    const n = out.filter((l) => l.trim() && !/^No (files|matches) found/i.test(l)).length;
    const result = !r ? "" : failed ? failure() : n === 0 ? "nothing found" : plural(n, t.name.toLowerCase() === "grep" ? "match" : "found", t.name.toLowerCase() === "grep" ? "matches" : "found");
    if (pattern) return { kind, verb: "Searched", what: path ? `${pattern} in ${path}` : pattern, mono: false, result, failed };
    return { kind, verb: "Listed", what: path ?? ".", mono: false, result, failed };
  }
  if (kind === "edit" && path) {
    const wrote = t.name.toLowerCase() === "write";
    const diff = r?.diff && !r.isError ? counted(r.diff) : undefined;
    const content = str(a.content);
    const lines = content ? content.replace(/\n$/, "").split("\n").length : 0;
    const result = !r ? "" : failed ? failure() : diff ? "" : wrote && lines ? plural(lines, "line") : "";
    return { kind, verb: wrote ? "Wrote" : "Edited", what: base(path), mono: false, result, failed, ...(diff ?? (wrote && r && !failed ? { adds: lines, dels: 0 } : {})) };
  }
  if (kind === "web") {
    const url = str(a.url);
    if (url) return { kind, verb: "Fetched", what: host(url), mono: false, result: !r ? "" : failed ? failure() : timed(), failed };
    const q = str(a.query);
    if (q) return { kind, verb: "Searched the web for", what: q, mono: false, result: !r ? "" : failed ? failure() : timed(), failed };
  }
  return { kind: kind === "run" || kind === "other" ? kind : "other", verb: t.name || "tool", what: mainArg(t).split("\n")[0], mono: true, result: !r ? "" : failed ? failure() : timed(), failed };
}

// A run in one line: "5 tools", "a tool".
export const toolsSaid = (n: number) => (n === 1 ? "a tool" : `${n} tools`);

// What Copy takes from a call: the command or the arguments as the agent
// sent them, and the output whole.
export function argsText(t: ToolItem): string {
  try {
    return JSON.stringify(JSON.parse(t.args), null, 2);
  } catch {
    return t.args;
  }
}
export const outputText = (t: ToolItem): string => outputLines(t.result?.text ?? t.progress ?? "").join("\n");

// A whole run as Markdown, to paste elsewhere: each call's command or
// arguments and its output, an output past its last 40 lines cut, saying so.
export function runMarkdown(tools: ToolItem[]): string {
  const fence = (s: string) => {
    const ticks = "`".repeat(Math.max(3, ...[...s.matchAll(/`+/g)].map((m) => m[0].length + 1)));
    return `${ticks}\n${s}\n${ticks}`;
  };
  return tools.map((t) => {
    const row = rowOf(t);
    const head = `### ${row.said ?? [row.verb, row.what].filter(Boolean).join(" ")}${row.result ? ` (${row.result})` : ""}`;
    const parts = [head];
    if (row.kind !== "run" || !commandOf(t)) parts.push(fence(argsText(t)));
    else parts.push(fence(`$ ${commandOf(t)}`));
    const diff = t.result?.diff;
    const lines = diff ? diff.replace(/\n$/, "").split("\n") : outputLines(t.result?.text ?? t.progress ?? "");
    if (lines.length) parts.push(fence(lines.length > 40 ? [`… ${lines.length - 40} lines before`, ...lines.slice(-40)].join("\n") : lines.join("\n")));
    return parts.join("\n");
  }).join("\n\n");
}
