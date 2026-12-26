// pi's /session and /export, for a client: what pi's own commands show and
// write at its terminal (pi 1.10, interactive mode), from what pi gives an
// extension. pi keeps both for its terminal and exports neither.
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { homedir, tmpdir } from "node:os";

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

type SessionManager = ExtensionContext["sessionManager"];

export interface SessionInfo {
  name?: string;
  file?: string;
  id: string;
  messages: { total: number; user: number; assistant: number; toolCalls: number; toolResults: number };
  tokens: { input: number; output: number; cacheRead: number; cacheWrite: number };
  cost: number;
  context?: { tokens?: number; window: number };
}

interface Usage {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  cost?: { total?: number };
}

/** The session's counts and totals, as pi's getSessionStats sums them: the whole file, every branch. */
export function sessionInfo(sm: SessionManager, context?: { tokens: number | null; contextWindow: number }): SessionInfo {
  const m = { total: 0, user: 0, assistant: 0, toolCalls: 0, toolResults: 0 };
  const t = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  let cost = 0;
  const add = (u: Usage | undefined) => {
    if (!u) return;
    t.input += u.input ?? 0;
    t.output += u.output ?? 0;
    t.cacheRead += u.cacheRead ?? 0;
    t.cacheWrite += u.cacheWrite ?? 0;
    cost += u.cost?.total ?? 0;
  };
  for (const e of sm.getEntries() as readonly { type: string; usage?: Usage; message?: { role: string; usage?: Usage; content?: unknown } }[]) {
    if (e.type === "usage" || e.type === "compaction" || e.type === "branch_summary") add(e.usage);
    if (e.type !== "message" || !e.message) continue;
    m.total++;
    const r = e.message.role;
    if (r === "user") m.user++;
    else if (r === "toolResult") {
      m.toolResults++;
      add(e.message.usage);
    } else if (r === "assistant") {
      m.assistant++;
      if (Array.isArray(e.message.content)) m.toolCalls += e.message.content.filter((c: { type?: string }) => c?.type === "toolCall").length;
      add(e.message.usage);
    }
  }
  return {
    name: sm.getSessionName() || undefined,
    file: sm.getSessionFile(),
    id: sm.getSessionId(),
    messages: m,
    tokens: t,
    cost,
    context: context && context.contextWindow > 0 ? { tokens: context.tokens ?? undefined, window: context.contextWindow } : undefined,
  };
}

const n = (x: number) => Math.round(x).toLocaleString("en-US");

/** The info as text, in the order and words of pi's /session. */
export function sessionInfoText(s: SessionInfo): string {
  const lines: string[] = [];
  if (s.name) lines.push(`Name: ${s.name}`);
  lines.push(`File: ${s.file ?? "not saved yet"}`, `ID: ${s.id}`, "");
  lines.push("Messages", `Total: ${n(s.messages.total)}`, `User: ${n(s.messages.user)}`, `Assistant: ${n(s.messages.assistant)}`, `Tools: ${n(s.messages.toolCalls)} calls, ${n(s.messages.toolResults)} results`, "");
  const { input, output, cacheRead, cacheWrite } = s.tokens;
  const prompt = input + cacheRead + cacheWrite;
  lines.push("Tokens", `Input: ${n(prompt)}`);
  if (prompt > 0 && (cacheRead > 0 || cacheWrite > 0)) {
    lines.push(`  Cached: ${n(cacheRead)} (${((cacheRead / prompt) * 100).toFixed(1)}%)`);
    lines.push(`  Uncached: ${n(input + cacheWrite)}${cacheWrite > 0 ? ` (${n(cacheWrite)} written to cache)` : ""}`);
  }
  lines.push(`Output: ${n(output)}`, `Total: ${n(prompt + output)}`);
  if (s.context) {
    const c = s.context;
    lines.push("", "Context", c.tokens === undefined ? `Window: ${n(c.window)} (use not known until the next reply)` : `${n(c.tokens)} of ${n(c.window)} (${((c.tokens / c.window) * 100).toFixed(1)}%)`);
  }
  if (s.cost > 0) lines.push("", "Cost", `Total: $${s.cost.toFixed(3)}`);
  return lines.join("\n");
}

/** Runs pi with these arguments; rejects with what it said on failure. */
export type RunPi = (args: string[]) => Promise<void>;

/** How long pi --export may take: within the 45 s a client waits for an answer. */
export const EXPORT_MS = 30_000;

export function runPi(command: string[], ms = EXPORT_MS): RunPi {
  return (args) =>
    new Promise((ok, fail) =>
      execFile(command[0]!, [...command.slice(1), ...args], { timeout: ms, encoding: "utf8", maxBuffer: 1 << 20 }, (err, _out, stderr) => {
        if (!err) return ok();
        if (err.killed) return fail(new Error(`pi --export took too long (over ${Math.round(ms / 1000)} s)`));
        fail(new Error((stderr.trim().split("\n").pop() || err.message).replace(/^Error: /, "").slice(0, 300)));
      }),
    );
}

/**
 * Writes the session as pi's /export does: the current branch as JSONL to
 * a path ending .jsonl, else HTML, by default in the session's folder as
 * pi names it. A path not absolute is the session folder's. Resolves with
 * the path written. The HTML is pi --export's of a copy of the session
 * (sessionCopy), never of its file, which pi is writing to.
 */
export async function exportSession(sm: SessionManager, path: string, run: RunPi): Promise<string> {
  const cwd = sm.getCwd();
  const want = unquote(path.trim());
  const out = want ? (want.startsWith("~/") ? join(homedir(), want.slice(2)) : isAbsolute(want) ? want : resolve(cwd, want)) : undefined;
  if (out?.endsWith(".jsonl")) {
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, branchJsonl(sm));
    return out;
  }
  const file = sm.getSessionFile();
  if (!file || !sm.getEntries().length) throw new Error("the session is not saved yet: send a message first");
  const html = out ?? join(cwd, `pi-session-${basename(file, ".jsonl")}.html`);
  mkdirSync(dirname(html), { recursive: true });
  const dir = mkdtempSync(join(tmpdir(), "pirc-export-"));
  try {
    const copy = join(dir, basename(file));
    writeFileSync(copy, sessionCopy(sm));
    await run(["--export", copy, html]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  return html;
}

/**
 * The session as pi holds it now, as a session file: its header, then
 * every entry, the one it is at last. pi opens a file at its last entry,
 * and pi --export draws that entry's branch, which is then the live one,
 * not the one written last (after a move back, or /tree).
 */
export function sessionCopy(sm: SessionManager): string {
  const entries = [...(sm.getEntries() as readonly { id: string }[])];
  const leaf = sm.getLeafId();
  const at = leaf ? entries.findIndex((e) => e.id === leaf) : -1;
  if (at >= 0) entries.push(...entries.splice(at, 1));
  const header = { type: "session", version: 3, id: sm.getSessionId(), timestamp: new Date().toISOString(), cwd: sm.getCwd(), ...(sm.getHeader() ?? {}) };
  return `${[header, ...entries].map((e) => JSON.stringify(e)).join("\n")}\n`;
}

// pi's serializeSessionBranch: a header, then the branch, each entry's
// parent the one before it.
export function branchJsonl(sm: SessionManager): string {
  const entries: unknown[] = [{ type: "session", version: (sm.getHeader() as { version?: number } | null)?.version ?? 3, id: sm.getSessionId(), timestamp: new Date().toISOString(), cwd: sm.getCwd() }];
  let parentId: string | null = null;
  for (const e of sm.getBranch()) {
    entries.push({ ...e, parentId });
    parentId = (e as { id: string }).id;
  }
  return `${entries.map((e) => JSON.stringify(e)).join("\n")}\n`;
}

function unquote(s: string): string {
  const q = s[0];
  if ((q === '"' || q === "'") && s.length > 1) {
    const end = s.indexOf(q, 1);
    // Unclosed: no path, as pi takes it.
    return end < 0 ? "" : s.slice(1, end);
  }
  return s.split(/\s/, 1)[0] ?? "";
}
