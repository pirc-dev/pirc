// The bridge between one Claude Code session and PiRC (claude-code/plugin/README.md).
//
// The PiRC plugin for Claude Code starts this process and tells it what the
// session does, one JSON line at a time on standard input; what PiRC's
// clients ask goes back the same way on standard output. In between, a
// stand-in for pi (agent/standin.ts) carries the session to the computer's
// pircd as a pi session is carried.
import { appendFileSync, closeSync, fstatSync, mkdirSync, openSync, readSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";

import { standIn, type Model, type PromptPart } from "../agent/standin.ts";

declare const PIRC_VERSION: string;
const VERSION = typeof PIRC_VERSION === "string" ? PIRC_VERSION : "dev";

const MODELS: Model[] = [
  { provider: "anthropic", id: "claude-fable-5-2", name: "Fable 5.2", reasoning: true, contextWindow: 1_000_000, input: ["text", "image"] },
  { provider: "anthropic", id: "claude-opus-5-5", name: "Opus 5.5", reasoning: true, contextWindow: 1_000_000, input: ["text", "image"] },
  { provider: "anthropic", id: "claude-sonnet-5-5", name: "Sonnet 5.5", reasoning: true, contextWindow: 1_000_000, input: ["text", "image"] },
  { provider: "anthropic", id: "claude-haiku-5-5", name: "Haiku 5.5", reasoning: true, contextWindow: 200_000, input: ["text", "image"] },
];

// pi's thinking levels to Claude Code's effort.
const EFFORT: Record<string, string> = { off: "low", minimal: "low", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" };

const STOP: Record<string, string> = { end_turn: "stop", stop_sequence: "stop", tool_use: "toolUse", max_tokens: "length", pause_turn: "stop", refusal: "error" };

// --- The link to the Claude Code plugin -----------------------------------

const out = (o: object) => process.stdout.write(JSON.stringify(o) + "\n");
const replies = new Map<number, (r: { ok: boolean; text: string }) => void>();
let nextRid = 1;
function command(c: Record<string, unknown>): Promise<{ ok: boolean; text: string }> {
  const rid = nextRid++;
  return new Promise((resolve) => {
    replies.set(rid, resolve);
    out({ ...c, rid });
  });
}

// pircd, as published beside the bridge (sh/build.sh claude-code): a
// session starts it when none runs, as a pi does, so that no pi is needed.
const PIRCD = join(dirname(fileURLToPath(import.meta.url)), "pircd.mjs");

// A client's prompt: its photos saved where Claude Code can read them, named
// in the prompt.
function promptText(parts: PromptPart[]): string {
  let text = parts.filter((p) => p.type === "text").map((p) => p.text).join("\n");
  const images = parts.filter((p) => p.type === "image");
  if (images.length) {
    const dir = join(tmpdir(), "pirc-claude", s.state.sessionId || "session");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    for (const [i, img] of images.entries()) {
      const ext = (img.mimeType ?? "image/png").split("/")[1]?.replace(/[^a-z0-9]/g, "") || "png";
      const path = join(dir, `${Date.now()}-${i}.${ext}`);
      writeFileSync(path, Buffer.from(img.data ?? "", "base64"), { mode: 0o600 });
      text += `\n\n[Photo from PiRC: ${path}]`;
    }
  }
  return text.trim();
}

const s = standIn(
  {
    name: "Claude Code",
    version: VERSION,
    requests: ["prompt", "abort", "setModel", "setThinkingLevel", "compact", "rename", "answer", "attachmentChunk", "historyRequest", "listModels", "statsRequest", "listCommands", "setMuted"],
    models: () => MODELS,
    api: "anthropic-messages",
    prompt: (parts, steer) => command({ c: "prompt", text: promptText(parts), wait: steer ? false : undefined }),
    abort: () => void command({ c: "abort" }),
    compact: (instructions) => command({ c: "compact", instructions }),
    rename: (name) => void command({ c: "rename", name }),
    setModel: async (m) => void (await command({ c: "model", id: m.id })),
    setThinking: (level) => void command({ c: "effort", level: EFFORT[level] ?? "medium" }),
    status: (text) => out({ c: "status", text }),
    pircd: PIRCD,
    offline: (joined) => (joined ? "PiRC: pircd is off (\"pircd\": false in host.json, or PIRC_PIRCD=0)" : "PiRC: not joined (/pirc join)"),
  },
  MODELS[2],
);

// --- History ----------------------------------------------------------------

// What a person typed, from a user row of Claude Code's history: a slash
// command is kept as they typed it (`/model opus`); its output and Claude
// Code's own notes in user rows are not theirs, and are left out.
function typed(text: string): string {
  const command = /<command-name>([^<]*)<\/command-name>/.exec(text);
  if (command) {
    const args = /<command-args>([^<]*)<\/command-args>/.exec(text)?.[1].trim();
    const name = command[1].trim();
    return args ? `${name} ${args}` : name;
  }
  if (/^\s*<(local-command-stdout|local-command-stderr|local-command-caveat|system-reminder|bash-stdout|bash-stderr)>/.test(text)) return "";
  return text;
}

function loadHistory(rows: { role: string; text: string; toolUses?: { tool_use_id: string; tool: string; input: unknown; text?: string; isError?: boolean }[] }[]): void {
  for (const r of rows) {
    if (r.role === "user") {
      const text = typed(r.text ?? "");
      if (text) s.history.user(text);
      continue;
    }
    const uses = r.toolUses ?? [];
    s.history.assistant(r.text ?? "", uses.map((u) => ({ id: u.tool_use_id, name: u.tool, input: u.input })));
    for (const u of uses) if (u.text !== undefined) s.history.toolResult(u.tool_use_id, u.tool, u.text, u.isError === true);
  }
}

// --- Questions -------------------------------------------------------------

// A permission prompt or an AskUserQuestion, asked of clients as pi's
// dialogs are.
async function ask(id: string, tool: string, input: Record<string, unknown>): Promise<void> {
  if (tool === "AskUserQuestion" && Array.isArray(input.questions)) {
    const answers: Record<string, string> = {};
    for (const q of input.questions as { question: string; options: { label: string }[] }[]) {
      const pick = await s.select(id, q.question, q.options.map((o) => o.label));
      if (pick === undefined) return;
      answers[q.question] = pick;
    }
    out({ c: "answer", id, decision: { behavior: "allow", answers } });
    return;
  }
  const pick = await s.select(id, `Allow ${tool}? ${describe(input)}`, ["Yes", "No"]);
  if (pick === undefined) return;
  out({ c: "answer", id, decision: pick === "Yes" ? { behavior: "allow" } : { behavior: "deny", message: "Denied from PiRC." } });
}

function describe(input: Record<string, unknown>): string {
  const v = input.command ?? input.file_path ?? input.url ?? input.pattern ?? input.path;
  return typeof v === "string" ? v.slice(0, 300) : JSON.stringify(input).slice(0, 300);
}

// --- The session's name and spending ---------------------------------------

// The session's name: the one `claude -n` or /rename set, else the title
// Claude Code gives the conversation itself. Claude Code keeps both in the
// transcript, again every so often, and plugins have no call for either. Its
// last megabyte is enough.
function titleOf(transcript: string): string | undefined {
  let name: string | undefined;
  let made: string | undefined;
  try {
    const fd = openSync(transcript, "r");
    try {
      const size = fstatSync(fd).size;
      const buf = Buffer.alloc(Math.min(size, 1 << 20));
      readSync(fd, buf, 0, buf.length, size - buf.length);
      const text = buf.toString("utf8");
      for (const m of text.matchAll(/"type":"custom-title","customTitle":("(?:[^"\\]|\\.)*")/g)) name = JSON.parse(m[1]) as string;
      for (const m of text.matchAll(/"type":"ai-title","aiTitle":("(?:[^"\\]|\\.)*")/g)) made = JSON.parse(m[1]) as string;
    } finally {
      closeSync(fd);
    }
  } catch {
    // No transcript yet: a new session has none until its first message.
  }
  return name || made || undefined;
}

// What the session has cost, from Claude Code's own ledger, and how full the
// context is.
let costSoFar = 0;
function usage(e: { usd?: number; tokens?: number; window?: number }): void {
  if (e.usd !== undefined) {
    if (e.usd < costSoFar) costSoFar = 0; // /clear starts the ledger over
    s.spent(e.usd - costSoFar);
    costSoFar = e.usd;
  }
  s.context(e.tokens, e.window);
}

// --- The plugin's lines -----------------------------------------------------

function start(h: { sessionId: string; cwd: string; transcript: string; model: unknown; history: never[] }): void {
  const id = typeof h.model === "string" ? h.model : String((h.model as { id?: string })?.id ?? "");
  s.state.model = MODELS.find((m) => m.id === id || id.includes(m.name.split(" ")[0].toLowerCase())) ?? s.state.model;
  loadHistory(h.history ?? []);
  s.start({ sessionId: h.sessionId, cwd: h.cwd, file: h.transcript, name: titleOf(h.transcript) });
}

const TRACE = process.env.PIRC_CLAUDE_TRACE;
// The mod's key for each tool call running -> the call's id.
const calls = new Map<string, string>();

function onLine(e: Record<string, any>): void {
  if (TRACE) appendFileSync(TRACE, JSON.stringify(e).slice(0, 400) + "\n");
  switch (e.t) {
    case "hello":
      return start(e as never);
    case "reply":
      replies.get(e.rid)?.({ ok: e.ok, text: e.text });
      replies.delete(e.rid);
      return;
    case "user":
      return s.user(e.text);
    case "turn_start":
      return s.working(true);
    case "step_start":
      if (typeof e.model === "string") s.state.model = MODELS.find((m) => m.id === e.model) ?? s.state.model;
      return s.stepStart(e.model ?? s.state.model.id);
    case "delta":
      return s.delta(e.kind, e.block, e.text);
    case "step_end": {
      // A step always ends one, even one that streamed nothing.
      const u = (e.usage ?? {}) as Record<string, number>;
      return s.stepEnd({
        answer: e.answer,
        stopReason: STOP[e.stopReason ?? ""] ?? (e.stopReason === null ? "aborted" : "stop"),
        usage: { input: u.input_tokens ?? 0, output: u.output_tokens ?? 0, cacheRead: u.cache_read_input_tokens ?? 0, cacheWrite: u.cache_creation_input_tokens ?? 0 },
        toolUses: e.toolUses ?? [],
      }, true);
    }
    case "tool_block":
      return s.toolBlock(e.id, e.name);
    case "tool_start":
      calls.set(e.key, e.id);
      return s.live()?.onToolStart(e.id);
    case "tool_end": {
      // Matched by the mod's short key: Claude Code may scrub the call id out
      // of a line that carries a tool's output.
      const id = calls.get(e.key);
      calls.delete(e.key);
      if (id === undefined) return;
      return s.toolResult(id, e.name, e.text, e.isError);
    }
    case "usage":
      return usage(e);
    case "turn_end":
      s.rename(titleOf(s.state.file));
      return s.working(false);
    case "ask":
      return void ask(e.id, e.tool, e.input ?? {});
    case "ask_closed":
      return s.closeQuestion(e.id);
    case "end":
      s.end();
      setTimeout(() => process.exit(0), 500).unref();
      return;
  }
}

createInterface({ input: process.stdin })
  .on("line", (line) => {
    try {
      onLine(JSON.parse(line));
    } catch (err) {
      s.host.fail("claude line", err);
    }
  })
  .on("close", () => {
    s.end();
    setTimeout(() => process.exit(0), 500).unref();
  });
