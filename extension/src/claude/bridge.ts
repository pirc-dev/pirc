// The bridge between one Claude Code session and PiRC (claude-code/plugin/README.md).
//
// The PiRC plugin for Claude Code starts this process and tells it what the
// session does, one JSON line at a time on standard input; what PiRC's
// clients ask goes back the same way on standard output. In between it runs
// the extension's own host and session code against a stand-in for pi's
// extension API, so that the session is announced, its conversation kept and
// its requests answered exactly as a pi session's are, through the
// computer's pircd: the same account, relay and devices as the pis beside it.
//
// It only ever joins a running pircd's account; it never joins or leaves an
// account, enrols, starts a launcher or connects to a relay by itself.
import { randomBytes } from "node:crypto";
import { appendFileSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";

import { requestName } from "@pirc/protocol";
import { RelayMode, type PircdWelcome } from "@pirc/protocol/local";

import { accountDir, hasAccount, readInfo, readSecrets, signingKeyOf } from "../account.ts";
import { configPath, pircdSettings } from "../config.ts";
import { Host } from "../host.ts";
import type { AgentMessage } from "../convert.ts";
import { pircdPaths } from "../pircd/files.ts";
import { cleanEnv, PircdLink } from "../pircd/link.ts";
import type { PiFrameKind } from "../pircd/wire.ts";

declare const PIRC_VERSION: string;
const VERSION = typeof PIRC_VERSION === "string" ? PIRC_VERSION : "dev";

// The requests a Claude Code session answers; the announcement lists only
// these, so that clients offer nothing else.
const SUPPORTED = new Set(["prompt", "abort", "setModel", "setThinkingLevel", "compact", "rename", "answer", "attachmentChunk", "historyRequest", "listModels", "statsRequest", "listCommands", "setMuted"].map(requestName));

const MODELS = [
  { provider: "anthropic", id: "claude-fable-5-2", name: "Fable 5.2", reasoning: true, contextWindow: 1_000_000, input: ["text", "image"] },
  { provider: "anthropic", id: "claude-opus-5-5", name: "Opus 5.5", reasoning: true, contextWindow: 1_000_000, input: ["text", "image"] },
  { provider: "anthropic", id: "claude-sonnet-5-5", name: "Sonnet 5.5", reasoning: true, contextWindow: 1_000_000, input: ["text", "image"] },
  { provider: "anthropic", id: "claude-haiku-5-5", name: "Haiku 5.5", reasoning: true, contextWindow: 200_000, input: ["text", "image"] },
];
type PiModelish = (typeof MODELS)[number];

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
const log = (s: string) => host.log(`claude: ${s}`);

// --- The stand-in for pi ---------------------------------------------------

type Handler = (e: unknown, ctx: unknown) => unknown;
const entries: Record<string, unknown>[] = [];
let leaf: string | null = null;
const state = {
  sessionId: "",
  cwd: process.cwd(),
  file: "",
  started: new Date().toISOString(),
  name: undefined as string | undefined,
  model: MODELS[2] as PiModelish,
  thinking: "medium",
  working: false,
  context: undefined as number | undefined,
};

function append(e: Record<string, unknown>): string {
  const id = randomBytes(4).toString("hex");
  entries.push({ ...e, id, parentId: leaf, timestamp: new Date().toISOString() });
  leaf = id;
  return id;
}

const sessionManager = {
  getEntries: () => entries,
  getBranch: () => entries,
  getEntry: (id: string) => entries.find((e) => e.id === id),
  getLeafId: () => leaf,
  getSessionId: () => state.sessionId,
  getSessionFile: () => state.file,
  getHeader: () => ({ type: "session", id: state.sessionId, timestamp: state.started, cwd: state.cwd }),
  getCwd: () => state.cwd,
  getSessionDir: () => "",
  usesDefaultSessionDir: () => true,
  appendCustomMessageEntry: (customType: string, content: unknown, display: boolean, details?: unknown) =>
    append({ type: "custom_message", customType, content, display, details }),
};

// pi's dialogs: Claude Code's own dialog is the terminal's; these wait until
// it has been answered there, when the plugin says the question has gone.
const closers = new Map<string, () => void>();
function waitClosed(opts?: { signal?: AbortSignal }): Promise<undefined> {
  return new Promise((resolve) => {
    if (opts?.signal?.aborted) return resolve(undefined);
    opts?.signal?.addEventListener("abort", () => resolve(undefined), { once: true });
  });
}
const ui: Record<string, unknown> = {
  select: (_t: string, _o: string[], opts?: { signal?: AbortSignal }) => waitClosed(opts),
  confirm: (_t: string, _m: string, opts?: { signal?: AbortSignal }) => waitClosed(opts).then(() => false),
  input: (_t: string, _p: string, opts?: { signal?: AbortSignal }) => waitClosed(opts),
  editor: () => new Promise(() => {}),
  custom: () => new Promise(() => {}),
  notify: (m: string, level: string) => log(`notify ${level}: ${m}`),
  setStatus: () => {},
  setWidget: () => {},
  setTitle: () => {},
  setWorkingMessage: () => {},
  theme: {},
};

const notSupported = (what: string) => () => Promise.reject(new Error(`${what} is not available for a Claude Code session`));
let pendingCompact: { onComplete?: () => void; onError?: (e: Error) => void } | undefined;
const ctx = {
  mode: "tui",
  hasUI: true,
  get cwd() {
    return state.cwd;
  },
  get model() {
    return state.model;
  },
  modelRegistry: {
    getAvailable: () => MODELS,
    find: (provider: string, id: string) => MODELS.find((m) => m.provider === provider && m.id === id),
  },
  sessionManager,
  ui,
  isIdle: () => !state.working,
  abort: () => void command({ c: "abort" }),
  compact: (o: { customInstructions?: string; onComplete?: () => void; onError?: (e: Error) => void }) => {
    pendingCompact = o;
    live()?.onCompactStart();
    void command({ c: "compact", instructions: o.customInstructions }).then((r) => {
      const p = pendingCompact;
      pendingCompact = undefined;
      if (!r.ok) {
        live()?.onCompactEnd();
        return p?.onError?.(new Error(r.text || "compaction failed"));
      }
      const id = append({ type: "compaction", summary: "Conversation compacted by Claude Code.", tokensBefore: state.context ?? 0, firstKeptEntryId: leaf });
      live()?.onCompact({ id, timestamp: new Date().toISOString(), summary: "Conversation compacted by Claude Code.", tokensBefore: state.context ?? 0 });
      p?.onComplete?.();
    });
  },
  newSession: notSupported("a new session"),
  fork: notSupported("forking"),
  navigateTree: notSupported("the session tree"),
  reload: notSupported("reloading"),
  switchSession: notSupported("resuming"),
  shutdown: () => {},
  getContextUsage: () => ({ tokens: state.context ?? null, contextWindow: state.model.contextWindow, percent: null }),
};

const handlers = new Map<string, Handler[]>();
const bus = new Map<string, ((d: unknown) => void)[]>();
const pi = {
  on: (name: string, fn: Handler) => handlers.set(name, [...(handlers.get(name) ?? []), fn]),
  events: {
    on: (name: string, fn: (d: unknown) => void) => {
      bus.set(name, [...(bus.get(name) ?? []), fn]);
      return () => bus.set(name, (bus.get(name) ?? []).filter((f) => f !== fn));
    },
    emit: (name: string, d: unknown) => (bus.get(name) ?? []).forEach((f) => f(d)),
  },
  registerFlag: () => {},
  getFlag: () => undefined,
  registerCommand: () => {},
  registerEntryRenderer: () => {},
  getCommands: () => [],
  getAllTools: () => [],
  getSettings: () => ({}),
  getSessionName: () => state.name,
  setSessionName: (name: string) => {
    state.name = name;
    void command({ c: "rename", name });
  },
  getThinkingLevel: () => state.thinking,
  setThinkingLevel: (level: string) => {
    state.thinking = level;
    void command({ c: "effort", level: EFFORT[level] ?? "medium" });
    live()?.onAnnouncementChanged();
  },
  setModel: async (m: PiModelish) => {
    state.model = m;
    await command({ c: "model", id: m.id });
    live()?.onAnnouncementChanged();
    return true;
  },
  appendEntry: (customType: string, data: unknown) => append({ type: "custom", customType, data }),
  sendUserMessage: (content: string | { type: string; text?: string; data?: string; mimeType?: string }[], o?: { deliverAs?: string }) => void sendPrompt(content, o?.deliverAs),
};

const live = () => host.liveFor(pi as never);

// --- Messages, as pi would have them --------------------------------------

function userMessage(content: unknown): AgentMessage {
  return { role: "user", content, timestamp: Date.now() } as AgentMessage;
}

function endMessage(m: AgentMessage): void {
  const l = live();
  l?.onMessageStart(m);
  l?.onMessageEnd(m);
  append({ type: "message", message: m });
}

// A client's prompt: its photos saved where Claude Code can read them, named
// in the prompt; the prompt shown to clients as they sent it.
async function sendPrompt(content: string | { type: string; text?: string; data?: string; mimeType?: string }[], deliverAs?: string): Promise<void> {
  const parts = typeof content === "string" ? [{ type: "text", text: content }] : content;
  let text = parts.filter((p) => p.type === "text").map((p) => p.text).join("\n");
  const images = parts.filter((p) => p.type === "image");
  if (images.length) {
    const dir = join(tmpdir(), "pirc-claude", state.sessionId || "session");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    for (const [i, img] of images.entries()) {
      const ext = (img.mimeType ?? "image/png").split("/")[1]?.replace(/[^a-z0-9]/g, "") || "png";
      const path = join(dir, `${Date.now()}-${i}.${ext}`);
      writeFileSync(path, Buffer.from(img.data ?? "", "base64"), { mode: 0o600 });
      text += `\n\n[Photo from PiRC: ${path}]`;
    }
  }
  live()?.onInput();
  const r = await command({ c: "prompt", text: text.trim(), wait: deliverAs === "steer" && state.working ? false : undefined });
  if (!r.ok) return log(`prompt failed: ${r.text}`);
  endMessage(userMessage(typeof content === "string" ? content : parts));
}

let assistant: { message: AgentMessage & Record<string, unknown>; blocks: Map<number, Record<string, unknown>>; tools: { id: string; name: string }[] } | undefined;

function stepStart(model: string): void {
  const message = {
    role: "assistant",
    content: [] as Record<string, unknown>[],
    api: "anthropic-messages",
    provider: "anthropic",
    model,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: "stop",
    timestamp: Date.now(),
  } as unknown as AgentMessage & Record<string, unknown>;
  assistant = { message, blocks: new Map(), tools: [] };
  live()?.onMessageStart(message);
}

function delta(kind: "text" | "thinking", block: number, text: string): void {
  if (!assistant) stepStart(state.model.id);
  const a = assistant!;
  let b = a.blocks.get(block);
  if (!b) {
    b = kind === "text" ? { type: "text", text: "" } : { type: "thinking", thinking: "" };
    a.blocks.set(block, b);
    (a.message.content as unknown as Record<string, unknown>[]).push(b);
  }
  if (kind === "text") b.text = String(b.text) + text;
  else b.thinking = String(b.thinking) + text;
  live()?.onMessageUpdate({ type: "message_update", message: a.message, assistantMessageEvent: { type: kind === "text" ? "text_delta" : "thinking_delta", contentIndex: block, delta: text, partial: a.message } } as never);
}

// A tool call as it streamed, on a line of its own: the step's end carries
// the model's text too, so Claude Code may scrub ids out of it, and its
// summary of the calls may leave the id out.
function toolBlock(id: string, name: string): void {
  if (!assistant) stepStart(state.model.id);
  assistant!.tools.push({ id, name });
}

function stepEnd(e: { answer: string; stopReason: string | null; usage?: Record<string, number>; toolUses: { id: string; name: string; input: unknown }[] }): void {
  if (!assistant) stepStart(state.model.id);
  const a = assistant!;
  assistant = undefined;
  const content = a.message.content as unknown as Record<string, unknown>[];
  if (!content.some((b) => b.type === "text") && e.answer) content.push({ type: "text", text: e.answer });
  e.toolUses.forEach((u, i) => content.push({ type: "toolCall", id: a.tools[i]?.id ?? u.id, name: a.tools[i]?.name ?? u.name, arguments: u.input ?? {} }));
  const u = e.usage ?? {};
  const input = u.input_tokens ?? 0, output = u.output_tokens ?? 0, cacheRead = u.cache_read_input_tokens ?? 0, cacheWrite = u.cache_creation_input_tokens ?? 0;
  a.message.usage = { input, output, cacheRead, cacheWrite, totalTokens: input + output + cacheRead + cacheWrite, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
  a.message.stopReason = STOP[e.stopReason ?? ""] ?? (e.stopReason === null ? "aborted" : "stop");
  state.context = input + cacheRead + cacheWrite + output;
  live()?.onMessageEnd(a.message);
  append({ type: "message", message: a.message });
}

function toolResult(id: string, name: string, text: string, isError: boolean): void {
  const l = live();
  l?.onToolEnd(id);
  endMessage({ role: "toolResult", toolCallId: id, toolName: name, content: [{ type: "text", text }], isError, timestamp: Date.now() } as AgentMessage);
}

// The conversation so far, when the session already had one (a resume).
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
      if (text) append({ type: "message", message: userMessage(text) });
      continue;
    }
    const content: Record<string, unknown>[] = r.text ? [{ type: "text", text: r.text }] : [];
    for (const u of r.toolUses ?? []) content.push({ type: "toolCall", id: u.tool_use_id, name: u.tool, arguments: u.input ?? {} });
    append({ type: "message", message: { role: "assistant", content, api: "anthropic-messages", provider: "anthropic", model: state.model.id, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { total: 0 } }, stopReason: "stop", timestamp: Date.now() } });
    for (const u of r.toolUses ?? []) {
      if (u.text === undefined) continue;
      append({ type: "message", message: { role: "toolResult", toolCallId: u.tool_use_id, toolName: u.tool, content: [{ type: "text", text: u.text }], isError: u.isError === true, timestamp: Date.now() } });
    }
  }
}

// --- Questions -------------------------------------------------------------

// A permission prompt or an AskUserQuestion, asked of clients as pi's
// dialogs are (questions.ts): a select or a confirm on the wrapped ui.
async function ask(id: string, tool: string, input: Record<string, unknown>): Promise<void> {
  const closing = new AbortController();
  closers.set(id, () => closing.abort());
  const u = ui as { select: (t: string, o: string[], opts: object) => Promise<string | undefined> };
  try {
    if (tool === "AskUserQuestion" && Array.isArray(input.questions)) {
      const answers: Record<string, string> = {};
      for (const q of input.questions as { question: string; options: { label: string }[] }[]) {
        const pick = await u.select(q.question, q.options.map((o) => o.label), { signal: closing.signal });
        if (pick === undefined) return;
        answers[q.question] = pick;
      }
      out({ c: "answer", id, decision: { behavior: "allow", answers } });
      return;
    }
    const pick = await u.select(`Allow ${tool}? ${describe(input)}`, ["Yes", "No"], { signal: closing.signal });
    if (pick === undefined) return;
    out({ c: "answer", id, decision: pick === "Yes" ? { behavior: "allow" } : { behavior: "deny", message: "Denied from PiRC." } });
  } finally {
    closers.delete(id);
  }
}

function describe(input: Record<string, unknown>): string {
  const v = input.command ?? input.file_path ?? input.url ?? input.pattern ?? input.path;
  return typeof v === "string" ? v.slice(0, 300) : JSON.stringify(input).slice(0, 300);
}

// --- pircd ------------------------------------------------------------------

const host = Host.succeeding(undefined, randomBytes(8).toString("hex"), { pi: "Claude Code", extension: `${VERSION} (Claude Code bridge)` });

// pircd, as published beside the bridge (sh/build.sh claude-code): a
// session starts it when none runs, as a pi does, so that no pi is needed.
const PIRCD = join(dirname(fileURLToPath(import.meta.url)), "pircd.mjs");

// The status line's words, as the module shows them.
function status(text: string): void {
  out({ c: "status", text });
}

function linkPircd(): PircdLink {
  const config = configPath();
  const dir = accountDir(config);
  // Why nothing is shared, while pircd is off or there is no account; the
  // link looks again every so often, so that /pirc join shares the session.
  const why = () => (!hasAccount(dir) ? "PiRC: not joined (/pirc join)" : "PiRC: pircd is off (\"pircd\": false in host.json, or PIRC_PIRCD=0)");
  const carried = (w: PircdWelcome) => ({ kind: "carried" as const, send: (k: PiFrameKind) => link.sendFrame(k), signingKey: w.signingKey });
  let mode = RelayMode.UNSPECIFIED;
  const link: PircdLink = new PircdLink({
    paths: pircdPaths(config, pircdSettings(config)),
    uid: userInfo().uid,
    instanceId: host.instanceId,
    version: VERSION,
    expected: () => {
      try {
        return { accountId: readInfo(dir).accountId, signingKey: signingKeyOf(readSecrets(dir).signing) };
      } catch {
        return undefined;
      }
    },
    enabled: () => pircdSettings(config).enabled && hasAccount(dir),
    command: () => (existsSync(PIRCD) ? [process.execPath, PIRCD] : ["/usr/bin/false"]),
    env: cleanEnv(process.env),
    systemd: process.platform === "linux" && existsSync(`/run/user/${userInfo().uid}/systemd/private`),
    cwd: userInfo().homedir,
    log: (line) => host.log(line),
    say: (text) => process.stderr.write(`pirc: ${text}\n`),
    onState: (st) => {
      switch (st.kind) {
        case "connected":
          mode = RelayMode.UNSPECIFIED;
          if (st.welcome.version >= 2) {
            status("shared on PiRC");
            return host.usePircd(carried(st.welcome));
          }
          status("PiRC: this computer's pircd is too old");
          return;
        case "connecting":
          status("PiRC: connecting");
          return host.usePircd({ kind: "waiting" });
        case "direct":
          // No connection of its own: the session waits for pircd.
          status(st.why === "pircd is turned off" ? why() : `PiRC: ${st.why}`);
          return host.usePircd({ kind: "waiting" });
        case "stopped":
          status(`PiRC: ${st.why}`);
          return host.usePircd({ kind: "stopped", why: st.why });
      }
    },
    onFrame: (f) => {
      const k = f.kind;
      switch (k.case) {
        case "relay":
          host.pircdRelayState(k.value);
          if (k.value.mode === mode || link.state.kind !== "connected") return;
          mode = k.value.mode;
          if (mode === RelayMode.DIRECT) status("PiRC: not shared on this relay");
          else {
            status("shared on PiRC");
            host.usePircd(carried(link.state.welcome));
          }
          return;
        case "request":
          return host.carriedRequest(k.value.id, k.value.sessionId, k.value.clientKey, k.value.message);
        case "pushed":
          return host.pushed(k.value.sessionId, k.value.number);
      }
    },
  });
  host.usePircd({ kind: "waiting" });
  link.start();
  return link;
}

// --- The plugin's lines -----------------------------------------------------

let link: PircdLink | undefined;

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

function rereadTitle(): void {
  const name = titleOf(state.file);
  if (name && name !== state.name) {
    state.name = name;
    live()?.onAnnouncementChanged();
  }
}

// What the session has cost, from Claude Code's own ledger, kept as pi keeps
// spending outside its messages (a usage entry), and how full the context is.
let costSoFar = 0;
function usage(e: { usd?: number; tokens?: number; window?: number }): void {
  if (e.usd !== undefined) {
    if (e.usd < costSoFar) costSoFar = 0; // /clear starts the ledger over
    const more = e.usd - costSoFar;
    if (more > 0) append({ type: "usage", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: more } } });
    costSoFar = e.usd;
  }
  if (e.tokens !== undefined) state.context = e.tokens;
  if (e.window) state.model = { ...state.model, contextWindow: e.window };
  live()?.onAnnouncementChanged();
}

function start(h: { sessionId: string; cwd: string; transcript: string; model: unknown; history: never[] }): void {
  state.sessionId = h.sessionId;
  state.cwd = h.cwd;
  state.file = h.transcript;
  const id = typeof h.model === "string" ? h.model : String((h.model as { id?: string })?.id ?? "");
  state.model = MODELS.find((m) => m.id === id || id.includes(m.name.split(" ")[0].toLowerCase())) ?? state.model;
  state.name = titleOf(h.transcript);
  loadHistory(h.history ?? []);
  link = linkPircd();
  host.dialogs.install(ui as never, () => host.dialogs);
  host.widgets.install(ui as never, () => host.widgets);
  host.bind(pi as never, ctx as never, { type: "session_start", reason: "startup" } as never);
  // Clients offer only what a Claude Code session answers.
  const l = live();
  if (l) {
    const own = l.announcement.bind(l);
    l.announcement = () => {
      const a = own();
      a.requests = a.requests.filter((r) => SUPPORTED.has(r));
      return a;
    };
    l.onAnnouncementChanged();
  }
  log(`session ${h.sessionId} in ${h.cwd}`);
}

const TRACE = process.env.PIRC_CLAUDE_TRACE;
// The mod's key for each tool call running -> the call's id.
const calls = new Map<string, string>();

function onLine(e: Record<string, any>): void {
  if (TRACE) appendFileSync(TRACE, JSON.stringify(e).slice(0, 400) + "\n");
  const l = live();
  switch (e.t) {
    case "hello":
      return start(e as never);
    case "reply":
      replies.get(e.rid)?.({ ok: e.ok, text: e.text });
      replies.delete(e.rid);
      return;
    case "user":
      l?.onInput();
      return endMessage(userMessage(e.text));
    case "turn_start":
      state.working = true;
      return l?.onWorking(true);
    case "step_start":
      if (typeof e.model === "string") state.model = MODELS.find((m) => m.id === e.model) ?? state.model;
      return stepStart(e.model ?? state.model.id);
    case "delta":
      return delta(e.kind, e.block, e.text);
    case "step_end":
      return stepEnd(e as never);
    case "tool_block":
      return toolBlock(e.id, e.name);
    case "tool_start":
      calls.set(e.key, e.id);
      return l?.onToolStart(e.id);
    case "tool_end": {
      // Matched by the mod's short key: Claude Code may scrub the call id out
      // of a line that carries a tool's output.
      const id = calls.get(e.key);
      calls.delete(e.key);
      if (id === undefined) return;
      return toolResult(id, e.name, e.text, e.isError);
    }
    case "usage":
      return usage(e);
    case "turn_end":
      rereadTitle();
      state.working = false;
      assistant = undefined;
      return l?.onWorking(false);
    case "ask":
      return void ask(e.id, e.tool, e.input ?? {});
    case "ask_closed":
      return closers.get(e.id)?.();
    case "end":
      host.unbind(pi as never, "quit");
      link?.close();
      setTimeout(() => process.exit(0), 500).unref();
      return;
  }
}

createInterface({ input: process.stdin })
  .on("line", (line) => {
    try {
      onLine(JSON.parse(line));
    } catch (err) {
      host.fail("claude line", err);
    }
  })
  .on("close", () => {
    host.unbind(pi as never, "quit");
    link?.close();
    setTimeout(() => process.exit(0), 500).unref();
  });
