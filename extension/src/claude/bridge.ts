// The bridge between one Claude Code session and PiRC (claude-code/plugin/README.md).
//
// The PiRC plugin for Claude Code starts this process and tells it what the
// session does, one JSON line at a time on standard input; what PiRC's
// clients ask goes back the same way on standard output. In between, a
// stand-in for pi (agent/standin.ts) carries the session to the computer's
// pircd as a pi session is carried.
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { create } from "@bufbuild/protobuf";
import { ManifestSchema } from "@pirc/protocol/local";
import { agent } from "@pirc/protocol/agents";

import { standIn, type Model, type PromptPart } from "../agent/standin.ts";
import { configPath, pircdSettings } from "../config.ts";
import { LAUNCH_ENV, onPath } from "../launch.ts";
import { ModelAdapter } from "../model/adapter.ts";
import type { PiFrameKind } from "../pircd/wire.ts";
import { MODEL_MINOR } from "../pircd/wire.ts";
import { ClaudeSession, photoLine, type MarkStore } from "./model.ts";
import { Uploads } from "../attachments.ts";
import { readLines } from "./lines.ts";
import { HistoryParts } from "./parts.ts";
import { pastSessions, queuedOf, stampsOf, stepsOf, summariesOf, titleOf } from "./past.ts";

declare const PIRC_VERSION: string;
// This agent, as protocol/agents.json lists it.
const SELF = agent("claude-code");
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

// Where a client's photos are saved, a folder per session.
const PHOTOS = join(tmpdir(), "pirc-claude");
// A client's other files, where pi keeps them (attachments.ts): a folder
// per session, private to the user; a day old, swept as the bridge starts.
const files = new Uploads();
try {
  files.sweep();
} catch {
  // A directory that is not the user's own: saving a file says so.
}

// A client's prompt: its photos saved where Claude Code can read them, named
// in the prompt.
function promptText(parts: PromptPart[]): string {
  let text = parts.filter((p) => p.type === "text").map((p) => p.text).join("\n");
  const images = parts.filter((p) => p.type === "image");
  if (images.length) {
    const dir = join(PHOTOS, s.state.sessionId || "session");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    for (const [i, img] of images.entries()) {
      const ext = (img.mimeType ?? "image/png").split("/")[1]?.replace(/[^a-z0-9]/g, "") || "png";
      const path = join(dir, `${Date.now()}-${i}.${ext}`);
      writeFileSync(path, Buffer.from(img.data ?? "", "base64"), { mode: 0o600 });
      text += `\n\n${photoLine(path)}`;
    }
  }
  return text.trim();
}

// --- The session model (local version 4) -----------------------------------

// pircd on the session model, when opted in and offered: this session as a
// ClaudeSession, the stand-in's carrying idle meanwhile.
let toPircd: ((f: PiFrameKind) => boolean) | undefined;
const CLAUDE = onPath("claude", process.env.PATH);
const adapter = new ModelAdapter(
  { sendFrame: (f) => toPircd?.(f as PiFrameKind) ?? false },
  () => create(ManifestSchema, {
    agent: { id: SELF.id, name: SELF.name, adapterVersion: VERSION },
    launchCommand: CLAUDE ? [CLAUDE] : [],
    nameArgs: ["-n", "{}"],
    resumeArgs: ["--resume", "{}"],
    minor: MODEL_MINOR,
  }),
  (line) => s.host.log(`Claude Code: ${line}`),
  // Every one but this session.
  async (list) => pastSessions(list, undefined, (id) => id === claude?.model.sessionId),
);
let claude: ClaudeSession | undefined;
// What the person set on each session (mute, pin, hide), a file per
// session beside host.json, so that a restart or a resume keeps it.
const MARKS = join(dirname(configPath()), "claude-sessions");
const marks: MarkStore = {
  read(id) {
    if (!/^[\w-]+$/.test(id)) return undefined;
    try {
      const m = JSON.parse(readFileSync(join(MARKS, `${id}.json`), "utf8"));
      return {
        muted: m.muted === true,
        pinned: typeof m.pinned === "number" && Number.isFinite(m.pinned) && m.pinned > 0 ? m.pinned : 0,
        hidden: m.hidden === true,
      };
    } catch {
      return undefined;
    }
  },
  write(id, m) {
    if (!/^[\w-]+$/.test(id)) throw new Error(`not a session ID: ${id}`);
    mkdirSync(MARKS, { recursive: true, mode: 0o700 });
    const path = join(MARKS, `${id}.json`);
    writeFileSync(`${path}.tmp`, JSON.stringify(m) + "\n", { mode: 0o600 });
    renameSync(`${path}.tmp`, path);
  },
};
function savePhoto(sessionId: string, data: Uint8Array, mediaType: string): string {
  const dir = join(PHOTOS, sessionId || "session");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const ext = mediaType.split("/")[1]?.replace(/[^a-z0-9]/g, "") || "png";
  const path = join(dir, `${Date.now()}-${Math.random().toString(36).slice(2, 6)}.${ext}`);
  writeFileSync(path, data, { mode: 0o600 });
  return path;
}
// An image Claude sent the person, copied beside the photos under a name
// from its bytes, so each is kept once; Claude's own file may go before a
// client fetches it.
const SENT_MAX = 20 << 20;
function keepSent(sessionId: string, path: string): string | undefined {
  try {
    const data = readFileSync(path);
    if (!data.length || data.length > SENT_MAX) return undefined;
    const dir = join(PHOTOS, sessionId || "session");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const ext = /\.([a-z0-9]+)$/i.exec(path)?.[1]?.toLowerCase() ?? "png";
    const copy = join(dir, `sent-${createHash("sha256").update(data).digest("hex").slice(0, 24)}.${ext}`);
    if (!existsSync(copy)) writeFileSync(copy, data, { mode: 0o600 });
    return copy;
  } catch {
    return undefined;
  }
}
// One of those photos, for the history; no other file is read.
function readPhoto(path: string): Uint8Array | undefined {
  if (!resolve(path).startsWith(PHOTOS + sep)) return undefined;
  try {
    return readFileSync(path);
  } catch {
    return undefined; // cleared from the temporary folder
  }
}

const s = standIn(
  {
    name: SELF.name,
    version: VERSION,
    // Claude Code starts the bridge itself (the plugin's process.open).
    pid: process.ppid,
    requests: ["prompt", "abort", "setModel", "setThinkingLevel", "compact", "rename", "answer", "attachmentChunk", "historyRequest", "listModels", "statsRequest", "listCommands", "setMuted", "setPinned", "setHidden"],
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
    model: {
      connected: (send, version) => {
        toPircd = send;
        adapter.onConnected(version);
      },
      lost: () => {
        toPircd = undefined;
        adapter.lost();
      },
      frame: (f) => adapter.onFrame(f),
    },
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
// dialogs are, with Claude Code's own choices.
type Suggestion = { type: string; destination?: string; rules?: { toolName: string; ruleContent?: string }[]; behavior?: string; mode?: string; directories?: string[] };
type Ask = { id: string; tool: string; input: Record<string, unknown>; suggestions?: Suggestion[]; planFile?: string };

const WHERE: Record<string, string> = { session: "for this session", localSettings: "in this project, for you", projectSettings: "in this project", userSettings: "everywhere", cliArg: "for this session" };
const MODE: Record<string, string> = { acceptEdits: "accept edits", default: "ask before edits", plan: "plan", auto: "auto", dontAsk: "don't ask", bypassPermissions: "bypass permissions" };

// A suggestion as the terminal words it, or undefined for one PiRC does not offer.
function offer(u: Suggestion): string | undefined {
  const where = WHERE[u.destination ?? "session"] ?? "";
  switch (u.type) {
    case "addRules":
    case "replaceRules": {
      const rules = (u.rules ?? []).map((r) => (r.ruleContent ? `${r.toolName}(${r.ruleContent})` : r.toolName)).join(", ");
      return u.behavior === "allow" ? `Yes, and don't ask again for ${rules} ${where}` : undefined;
    }
    case "setMode":
      return `Yes, and switch to ${MODE[u.mode ?? ""] ?? u.mode} mode`;
    case "addDirectories":
      return `Yes, and allow access to ${(u.directories ?? []).join(", ")} ${where}`;
    default:
      return undefined;
  }
}

// What Claude Code waits on that PiRC does not ask itself (a trust dialog,
// an MCP form, a sandbox request): said, so a client does not show the
// session as working, and answered at the computer.
const asking = new Set<string>();
let waitTimer: ReturnType<typeof setTimeout> | undefined;
const WAIT = "waiting";
function waiting(on: string | undefined): void {
  clearTimeout(waitTimer);
  if (on === undefined) return s.closeQuestion(WAIT);
  // A prompt PiRC asks comes just before or after the state.
  waitTimer = setTimeout(() => {
    if (asking.size === 0) void s.select(WAIT, `Claude Code is waiting for ${on} at the computer.`, ["I'll answer it there"]);
  }, 1500);
}

async function ask(a: Ask): Promise<void> {
  asking.add(a.id);
  try {
    await askOne(a);
  } finally {
    asking.delete(a.id);
  }
}

async function askOne(a: Ask): Promise<void> {
  const { id, tool, input } = a;
  if (tool === "AskUserQuestion" && Array.isArray(input.questions)) return questionnaire(id, input.questions as Q[]);
  const no = "No";
  const instead = tool === "ExitPlanMode" ? "Tell Claude what to change" : "No, and tell Claude what to do differently";
  const choices: { label: string; decision: unknown }[] = [];
  let title: string;
  if (tool === "ExitPlanMode") {
    // Claude Code takes a plugin's "change it" for a plan, never its
    // approval, which only the person at the computer (or Claude Code's own
    // remote) gives: the plan is shown, and the one answer that works offered.
    let plan = typeof input.plan === "string" ? input.plan.trim() : "";
    try {
      if (!plan && a.planFile) plan = readFileSync(a.planFile, "utf8").trim();
    } catch {
      // No plan file: the question alone.
    }
    title = `Claude's plan is ready. Approve it at the computer, or tell Claude what to change.${plan ? `\n\n${plan.slice(0, 4000)}${plan.length > 4000 ? "\n…" : ""}` : ""}`;
  } else {
    title = `Allow ${tool}? ${describe(input)}`;
    choices.push({ label: "Yes", decision: { behavior: "allow" } });
    for (const u of a.suggestions ?? []) {
      const label = offer(u);
      if (label) choices.push({ label, decision: { behavior: "allow", updatedPermissions: [u] } });
    }
  }
  const labels = [...choices.map((c) => c.label), ...(tool === "ExitPlanMode" ? [] : [no]), instead];
  const pick = await s.select(id, title, labels);
  if (pick === undefined) return;
  if (pick === instead) {
    const words = await s.input(`${id}:instead`, tool === "ExitPlanMode" ? "What should change in the plan?" : "What should Claude do instead?");
    if (words === undefined) return;
    out({ c: "answer", id, decision: { behavior: "deny", message: words.trim() || "Denied from PiRC.", ...(tool === "ExitPlanMode" ? {} : { interrupt: !words.trim() }) } });
    return;
  }
  const c = choices.find((x) => x.label === pick);
  out({ c: "answer", id, decision: c ? c.decision : { behavior: "deny", message: "Denied from PiRC." } });
}

// AskUserQuestion, asked whole: every question, options with their
// descriptions, one or several picked, or the person's own words.
type Q = { question: string; header?: string; multiSelect?: boolean; options: { label: string; description?: string }[] };
async function questionnaire(id: string, qs: Q[]): Promise<void> {
  const r = await s.questionnaire(
    id,
    qs.map((q) => ({ header: q.header ?? "", question: q.question, multiSelect: q.multiSelect === true, options: q.options.map((o) => ({ label: o.label, description: o.description ?? "" })) })),
  );
  if (!r) return;
  const answers: Record<string, string> = {};
  const last = r.answers.length - 1;
  r.answers.forEach((a, n) => {
    const q = qs[a.questionIndex];
    if (!q) return;
    const picked = [...(a.optionIndexes ?? []).map((i) => q.options[i]?.label).filter(Boolean), ...(a.text?.trim() ? [a.text.trim()] : [])].join(", ");
    // Notes, and the questionnaire's own note with the last answer, as the
    // terminal adds them.
    const notes = [a.notes?.trim(), n === last ? r.globalNote?.trim() : ""].filter(Boolean).join(" ");
    answers[q.question] = notes ? `${picked} (${notes})` : picked;
  });
  out({ c: "answer", id, decision: { behavior: "allow", answers } });
}

function describe(input: Record<string, unknown>): string {
  const v = input.command ?? input.file_path ?? input.url ?? input.pattern ?? input.path;
  return typeof v === "string" ? v.slice(0, 300) : JSON.stringify(input).slice(0, 300);
}

// --- The session's name and spending ---------------------------------------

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
  const session = { sessionId: h.sessionId, cwd: h.cwd, file: h.transcript, name: titleOf(h.transcript) };
  // The same session's hello again (a resume of itself): it goes on.
  if (s.state.sessionId === h.sessionId) {
    if (replacing) clearTimeout(replacing.timer);
    replacing = undefined;
    return;
  }
  if (replacing || s.state.sessionId) {
    // A /clear, a resume or a fork: the process goes on under this session.
    const r = replacing;
    replacing = undefined;
    if (r) clearTimeout(r.timer);
    calls.clear();
    return s.replace(session, r?.reason === "clear" ? "new" : "resume", () => loadHistory(h.history ?? []));
  }
  loadHistory(h.history ?? []);
  s.start(session);
}

// A session that ended for another to take its place in this process (a
// /clear, a resume): the next hello names it. With none in a while, the
// process is taken to be going.
let replacing: { reason: string; timer: NodeJS.Timeout } | undefined;
const REPLACED_WAIT_MS = 30_000;

const TRACE = process.env.PIRC_CLAUDE_TRACE;
// The mod's key for each tool call running -> the call's id.
const calls = new Map<string, string>();

// A long history's parts, held until their hello.
const parts = new HistoryParts();

function onLine(line: Record<string, any>): void {
  if (TRACE) appendFileSync(TRACE, JSON.stringify(line).slice(0, 400) + "\n");
  const e = parts.take(line);
  if (!e) return;
  modelLine(e);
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
    case "state":
      return waiting(e.status === "waiting" ? (e.waitingFor ?? "you") : undefined);
    case "turn_end":
      s.rename(titleOf(s.state.file));
      return s.working(false);
    case "ask":
      return void ask({ id: e.id, tool: e.tool, input: e.input ?? {}, suggestions: e.suggestions, planFile: e.planFile });
    case "ask_closed":
      s.closeQuestion(`${e.id}:instead`);
      return s.closeQuestion(e.id);
    case "end":
      if (e.reason === "clear" || e.reason === "resume") {
        // With no session in its place in a while, the old one goes on:
        // Claude Code runs yet (stdin open), and its end ends the bridge.
        replacing = {
          reason: e.reason,
          timer: setTimeout(() => (replacing = undefined), REPLACED_WAIT_MS),
        };
        return;
      }
      s.end();
      setTimeout(() => process.exit(0), 500).unref();
      return;
  }
}

// Why the session on the model ended, while the one in its place is awaited.
let ending: string | undefined;
// Given up on as no hello came: a later replacement is not that one's.
let endingTimer: NodeJS.Timeout | undefined;

// Where Claude Code's terminal is, for the session on the model: the
// stand-in's own, watched by its host, and checked at hello and each prompt.
const places = s.host.places;
places.listen(() => claude?.placeChanged());

// Every line also to the session's model, made at hello.
function modelLine(e: Record<string, any>): void {
  if (e.t === "reply") return;
  try {
    // Another session's hello (after a /clear, a resume, a fork: with an
    // end before it or not): the one it replaces ends, named by it. The
    // same session's again changes nothing.
    let replaces: string | undefined;
    if (e.t === "hello" && claude) {
      if (String(e.sessionId ?? "") === claude.model.sessionId) {
        ending = undefined;
        return;
      }
      replaces = claude.model.sessionId;
      claude.model.ended(ending === "clear" ? 2 : 3, String(e.sessionId ?? ""));
      adapter.remove(replaces);
      claude = undefined;
      ending = undefined;
    }
    // Only when the session may go on the model at all.
    if (e.t === "hello" && !claude && pircdSettings(configPath()).model) {
      const c = new ClaudeSession({
        version: VERSION,
        models: MODELS,
        command,
        emit: (b) => adapter.emitter(c.model.sessionId)(b),
        savePhoto,
        readPhoto,
        saveFile: (sessionId, client, a) => (a.path ? files.takeFile(sessionId || "session", client, a.name, a.mediaType, a.path) : files.saveWhole(sessionId || "session", client, a.name, a.mediaType, a.inline)),
        keepSent,
        title: titleOf,
        stamps: stampsOf,
        summaries: summariesOf,
        steps: stepsOf,
        queued: queuedOf,
        readPlan: (path) => {
          try {
            return readFileSync(path, "utf8");
          } catch {
            return undefined;
          }
        },
        replaces,
        // The launch's ID names the session Claude Code started with, not
        // one that took its place.
        launchId: replaces ? undefined : process.env[LAUNCH_ENV],
        place: () => places.current,
        marks,
      });
      c.onLine(e);
      void places.refresh();
      claude = c;
      adapter.add(c.model);
      return;
    }
    if (e.t === "end" && claude && (e.reason === "clear" || e.reason === "resume")) {
      // Ended once the session in its place is known (its hello), or as
      // the process goes.
      ending = e.reason;
      clearTimeout(endingTimer);
      endingTimer = setTimeout(() => (ending = undefined), REPLACED_WAIT_MS);
      endingTimer.unref?.();
      return;
    }
    claude?.onLine(e);
    if (e.t === "user" && claude) void places.refresh();
    if (e.t === "end" && claude) adapter.remove(claude.model.sessionId);
  } catch (err) {
    s.host.fail("claude model", err);
  }
}

readLines(
  process.stdin,
  (line) => {
    try {
      onLine(JSON.parse(line));
    } catch (err) {
      s.host.fail("claude line", err);
    }
  },
  () => {
    s.end();
    setTimeout(() => process.exit(0), 500).unref();
  },
);
