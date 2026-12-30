// The bridge between one Codex session and PiRC (codex/plugin/README.md).
//
// The PiRC plugin for Codex runs this from Codex's SessionStart hook:
//
//   node bridge.mjs --hook          the hook: reads the hook's input on
//                                   standard input, starts the bridge for
//                                   its session on its own and returns
//   node bridge.mjs <thread id> [<thread it replaces>]
//                                   the bridge for one session; one that
//                                   took another's place (a new chat
//                                   started from PiRC) names it
//   node bridge.mjs --start <thread it replaces> <file>
//                                   starts a new chat in Codex's server,
//                                   as the file says (startChat), and is
//                                   its bridge
//
// The bridge is a client of Codex's own app server, the background server a
// Codex terminal starts and attaches to ($CODEX_HOME/app-server-control/):
// JSON-RPC in a WebSocket on its Unix socket. It subscribes to the session's
// thread, keeps the conversation as a pi session's through the stand-in
// (agent/standin.ts), and turns what PiRC's clients ask into Codex's own
// requests: a prompt starts or steers a turn, stop interrupts it, an
// approval is answered as the terminal would answer it. Codex sends its
// approvals to every client at once and takes the first answer; the others
// are told it was answered.
//
// A Codex terminal started with --no-daemon has no server to attach to: its
// session is not shared.
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { create } from "@bufbuild/protobuf";
import { ManifestSchema } from "@pirc/protocol/local";
import { agent } from "@pirc/protocol/agents";
import WebSocket from "ws";

import { standIn, type Model, type PromptPart } from "../agent/standin.ts";
import { Uploads } from "../attachments.ts";
import { configPath, pircdSettings } from "../config.ts";
import { LAUNCH_ENV, onPath } from "../launch.ts";
import { ModelAdapter, PAGE_MAX } from "../model/adapter.ts";
import { INVALID, Refused } from "../model/session.ts";
import { PlaceTracker } from "../place.ts";
import type { PiFrameKind } from "../pircd/wire.ts";
import { MODEL_MINOR } from "../pircd/wire.ts";
import { CodexSession, EFFORTS, pastOf, THREAD_GONE, type MarkStore, type Model as CodexModel, type NewChat } from "./model.ts";
import { chatEmpty, codexPlace, codexTerminal, codexTerminalProc, PLACE_KEYS } from "./terminal.ts";

declare const PIRC_VERSION: string;
// This agent, as protocol/agents.json lists it.
const SELF = agent("codex");
const VERSION = typeof PIRC_VERSION === "string" ? PIRC_VERSION : "dev";
const HERE = dirname(fileURLToPath(import.meta.url));
const CODEX_HOME = process.env.CODEX_HOME || join(homedir(), ".codex");
// How often the bridge looks whether its session's terminal is still there.
const LEFT_MS = 10_000;

// What the person set on each session (mute, pin, hide), a file per
// session beside host.json, so that a restart or a resume keeps it.
const MARKS = join(dirname(configPath()), "codex-sessions");
const marks: MarkStore = {
  read(id) {
    if (!/^[\w-]+$/.test(id)) return undefined;
    try {
      const m = JSON.parse(readFileSync(join(MARKS, `${id}.json`), "utf8"));
      return { muted: m.muted === true, pinned: typeof m.pinned === "number" && Number.isFinite(m.pinned) && m.pinned > 0 ? m.pinned : 0, hidden: m.hidden === true };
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

// A client's photos, a folder per session; its other files where pi keeps
// them (attachments.ts), swept as the bridge starts.
const PHOTOS = join(tmpdir(), "pirc-codex");
const files = new Uploads();
try {
  files.sweep();
} catch {
  // A directory that is not the user's own: saving a file says so.
}
function savePhoto(sessionId: string, data: Uint8Array, mediaType: string): string {
  const dir = join(PHOTOS, sessionId || "session");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const ext = mediaType.split("/")[1]?.replace(/[^a-z0-9]/g, "") || "png";
  const path = join(dir, `${Date.now()}-${Math.random().toString(36).slice(2, 6)}.${ext}`);
  writeFileSync(path, data, { mode: 0o600 });
  return path;
}
function readPhoto(path: string): Uint8Array | undefined {
  if (!resolve(path).startsWith(PHOTOS + sep)) return undefined;
  try {
    return readFileSync(path);
  } catch {
    return undefined;
  }
}

// --- The hook ---------------------------------------------------------------

async function hook(): Promise<void> {
  let input = "";
  for await (const chunk of process.stdin) input += chunk;
  const e = JSON.parse(input || "{}") as { session_id?: string };
  if (e.session_id) startBridge(e.session_id);
}

// The bridge for a session, on its own; one already there keeps it (claim).
function startBridge(thread: string, replaces?: string): void {
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), thread, ...(replaces ? [replaces] : [])], { detached: true, stdio: "ignore", env: process.env });
  child.unref();
}

// A new chat started from PiRC for a session no terminal shows: its bridge
// starts it, so that its own connection follows it from the start (Codex
// closes a thread no client follows, and follows one not yet saved only for
// the client that started it). What to start goes in a file of its own.
type StartFile = NewChat & { cwd: string; approvalPolicy?: unknown; sandboxPolicy?: unknown };
function startChatBridge(replaces: string, o: StartFile): void {
  const dir = join(tmpdir(), "pirc-codex-start");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, `${replaces}.${process.pid}.${Date.now()}.json`);
  writeFileSync(file, JSON.stringify(o), { mode: 0o600 });
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), "--start", replaces, file], { detached: true, stdio: "ignore", env: process.env });
  child.unref();
}

// Says that a bridge for this thread is connected to pircd, for the one
// whose session it took the place of.
const upFile = (thread: string) => join(tmpdir(), "pirc-codex-up", `${thread}.up`);

// --- One session ------------------------------------------------------------

// One bridge per thread: a second for the same thread leaves.
function claim(thread: string): (() => void) | undefined {
  const dir = join(process.env.PLUGIN_DATA || join(tmpdir(), "pirc-codex"), "bridges");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, `${thread.replace(/[^A-Za-z0-9-]/g, "")}.pid`);
  // Made only if not there, so that of two bridges started at once one
  // has it; one a bridge left behind, gone since, is taken over.
  const take = (): boolean => {
    try {
      writeFileSync(file, String(process.pid), { flag: "wx" });
      return true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      return false;
    }
  };
  if (!take()) {
    let pid = 0;
    try {
      pid = Number(readFileSync(file, "utf8"));
    } catch {
      // Gone meanwhile.
    }
    if (pid === process.pid) return undefined;
    if (pid) {
      try {
        process.kill(pid, 0);
        return undefined;
      } catch {
        // Gone.
      }
    }
    // Others may be taking it over at once: the one that makes the lock
    // does, unless one finished before it; a lock left by one that died
    // midway is old.
    const lock = `${file}.lock`;
    try {
      if (Date.now() - statSync(lock).mtimeMs > 10_000) rmSync(lock, { recursive: true, force: true });
    } catch {
      // None.
    }
    try {
      mkdirSync(lock);
    } catch {
      return undefined;
    }
    try {
      let now: number | undefined;
      try {
        now = Number(readFileSync(file, "utf8"));
      } catch {
        // Gone: free.
      }
      // Taken over by one that finished first.
      if (now !== undefined && now !== pid) return undefined;
      rmSync(file, { force: true });
      if (!take()) return undefined;
    } finally {
      rmSync(lock, { recursive: true, force: true });
    }
  }
  return () => {
    try {
      if (Number(readFileSync(file, "utf8")) === process.pid) rmSync(file);
    } catch {
      // Already gone.
    }
  };
}

// pi's thinking levels to Codex's reasoning effort.
const EFFORT: Record<string, string> = { off: "none", minimal: "minimal", low: "low", medium: "medium", high: "high", xhigh: "xhigh" };

type Item = Record<string, any>;

// Codex's server runs its hooks with the environment of the terminal that
// started it, which may not be the session's own: the session's terminal
// is found by itself (terminal.ts), and the bridge's own says nothing.
async function bridge(threadId: string, replaces?: string, startFile?: string): Promise<void> {
  for (const k of PLACE_KEYS) delete process.env[k];
  // A bridge that starts its chat (startChatBridge) has its thread once Codex has.
  let thread = startFile ? "" : threadId;
  let release: () => void = () => {};
  if (thread) {
    const claimed = claim(thread);
    if (!claimed) return;
    release = claimed;
  }
  let terminalsTimer: ReturnType<typeof setInterval> | undefined;
  let leftTimer: ReturnType<typeof setInterval> | undefined;
  const socket = join(CODEX_HOME, "app-server-control", "app-server-control.sock");
  if (!existsSync(socket)) {
    release();
    return;
  }

  const ws = new WebSocket(`ws+unix://${socket}:/`);
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });

  // JSON-RPC: our requests and their answers; Codex's requests come in with
  // an id of theirs and a method.
  let nextId = 1;
  const waiting = new Map<number, { resolve: (r: any) => void; reject: (e: Error) => void }>();
  const send = (m: object) => ws.send(JSON.stringify({ jsonrpc: "2.0", ...m }));
  const request = <T = any>(method: string, params: object): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const id = nextId++;
      waiting.set(id, { resolve, reject });
      send({ id, method, params });
    }).catch((e: Error) => {
      s.log(`${method} failed: ${e.message}`);
      throw e;
    });

  // pircd on the session model, when opted in and offered: this session as
  // a CodexSession, the stand-in's carrying idle meanwhile.
  let toPircd: ((f: PiFrameKind) => boolean) | undefined;
  const CODEX = onPath("codex", process.env.PATH);
  const adapter = new ModelAdapter(
    { sendFrame: (f) => toPircd?.(f as PiFrameKind) ?? false },
    () => create(ManifestSchema, {
      agent: { id: SELF.id, name: SELF.name, adapterVersion: VERSION },
      launchCommand: CODEX ? [CODEX] : [],
      resumeArgs: ["resume", "{}"],
      minor: MODEL_MINOR,
    }),
    (line) => s.host.log(`Codex: ${line}`),
    // Every one but this session, newest change first.
    async (list) => {
      const r = await request("thread/list", { limit: Math.min(list.max || 50, PAGE_MAX), cursor: list.cursor || undefined, cwd: list.folder || undefined, sortKey: "updated_at" }).catch((e: Error) => {
        throw /cursor/i.test(e.message) ? new Refused(INVALID, e.message) : e;
      });
      return pastOf(r, thread);
    },
  );
  let codex: CodexSession | undefined;
  // The session's last few prompts and replies: what its terminal's screen
  // shows, when its terminal must be told from others (terminal.ts).
  const said: string[] = [];
  const say = (text: string | undefined): void => {
    if (!text?.trim()) return;
    said.push(text);
    if (said.length > 4) said.shift();
  };
  // Where the session's terminal is, checked every so often.
  let places: PlaceTracker | undefined;

  let models: Model[] = [];
  let model: string | undefined;
  let effort: string | undefined;
  let turn: string | undefined;

  const s = standIn(
    {
      name: SELF.name,
      version: VERSION,
      requests: ["prompt", "abort", "setModel", "setThinkingLevel", "compact", "rename", "answer", "attachmentChunk", "historyRequest", "listModels", "statsRequest", "setMuted", "setPinned", "setHidden"],
      models: () => models,
      api: "openai-responses",
      prompt: async (parts, steer) => {
        try {
          const input = toInput(parts);
          if (steer && turn) await request("turn/steer", { threadId: thread, expectedTurnId: turn, input });
          else await request("turn/start", { threadId: thread, input, ...(model ? { model } : {}), ...(effort ? { effort } : {}) });
          return { ok: true, text: "" };
        } catch (e) {
          return { ok: false, text: (e as Error).message };
        }
      },
      abort: () => {
        s.log(`stop asked; turn ${turn ?? "none"}`);
        if (turn) void request("turn/interrupt", { threadId: thread, turnId: turn }).catch(() => {});
      },
      compact: async () => {
        try {
          await request("thread/compact/start", { threadId: thread });
          return { ok: true, text: "" };
        } catch (e) {
          return { ok: false, text: (e as Error).message };
        }
      },
      rename: (name) => void request("thread/name/set", { threadId: thread, name }).catch(() => {}),
      setModel: async (m) => {
        model = m.id;
      },
      setThinking: (level) => {
        effort = EFFORT[level] ?? "medium";
      },
      status: (text) => s.log(text),
      pircd: join(HERE, "pircd.mjs"),
      offline: (joined) => (joined ? "PiRC: pircd is turned off" : "PiRC: this computer is not on a PiRC account"),
      model: {
        connected: (sendFrame, version) => {
          toPircd = sendFrame;
          adapter.onConnected(version);
          markUp();
        },
        lost: () => {
          toPircd = undefined;
          adapter.lost();
        },
        frame: (f) => adapter.onFrame(f),
      },
    },
    { provider: "openai", id: "codex", name: "Codex", reasoning: true, contextWindow: 0, input: ["text", "image"] },
  );

  // A client's photos go to Codex as local images.
  function toInput(parts: PromptPart[]): object[] {
    const out: object[] = [];
    for (const [i, p] of parts.entries()) {
      if (p.type === "text" && p.text) out.push({ type: "text", text: p.text, text_elements: [] });
      if (p.type === "image" && p.data) {
        const dir = join(tmpdir(), "pirc-codex", thread);
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        const ext = (p.mimeType ?? "image/png").split("/")[1]?.replace(/[^a-z0-9]/g, "") || "png";
        const path = join(dir, `${Date.now()}-${i}.${ext}`);
        writeFileSync(path, Buffer.from(p.data, "base64"), { mode: 0o600 });
        out.push({ type: "localImage", path });
      }
    }
    return out;
  }

  const textOf = (content: { type: string; text?: string; path?: string }[] = []) =>
    content.map((c) => (c.type === "text" ? c.text : c.type === "localImage" || c.type === "image" ? "[image]" : "")).filter(Boolean).join("\n");

  // A tool call as pi's clients know one: a name and its arguments.
  function tool(item: Item): { name: string; args: unknown } | undefined {
    switch (item.type) {
      case "commandExecution":
        return { name: "bash", args: { command: item.command, cwd: item.cwd } };
      case "fileChange":
        return { name: "edit", args: { changes: (item.changes ?? []).map((c: Item) => ({ path: c.path, kind: c.kind?.type ?? c.kind, diff: c.diff })) } };
      case "mcpToolCall":
        return { name: `${item.server}.${item.tool}`, args: item.arguments ?? {} };
      case "dynamicToolCall":
        return { name: item.namespace ? `${item.namespace}.${item.tool}` : item.tool, args: item.arguments ?? {} };
      case "webSearch":
        return { name: "web_search", args: { query: item.query } };
      case "collabAgentToolCall":
        return { name: "agent", args: { tool: item.tool, prompt: item.prompt } };
      default:
        return undefined;
    }
  }

  function result(item: Item): { text: string; isError: boolean } {
    switch (item.type) {
      case "commandExecution":
        return { text: item.aggregatedOutput ?? (item.status === "declined" ? "Declined." : ""), isError: item.status !== "completed" || (item.exitCode ?? 0) !== 0 };
      case "fileChange":
        return { text: (item.changes ?? []).map((c: Item) => c.diff || c.path).join("\n"), isError: item.status !== "completed" };
      case "mcpToolCall":
        return { text: item.error?.message ?? JSON.stringify(item.result?.content ?? item.result ?? ""), isError: item.status === "failed" || !!item.error };
      case "dynamicToolCall":
        return { text: (item.contentItems ?? []).map((c: Item) => c.text ?? "").join("\n"), isError: item.success === false };
      case "webSearch":
        return { text: JSON.stringify(item.results ?? item.action ?? ""), isError: false };
      default:
        return { text: item.status ?? "", isError: item.status === "failed" };
    }
  }

  // The conversation so far, from the thread as resumed.
  function loadHistory(turns: { items: Item[] }[]): void {
    for (const t of turns) {
      for (const item of t.items ?? []) {
        if (item.type === "userMessage") {
          const text = textOf(item.content);
          say(text);
          if (text) s.history.user(text);
        } else if (item.type === "agentMessage") {
          say(item.text);
          if (item.text) s.history.assistant(item.text);
        } else {
          const call = tool(item);
          if (!call) continue;
          s.history.assistant("", [{ id: item.id, name: call.name, input: call.args }]);
          const r = result(item);
          s.history.toolResult(item.id, call.name, r.text, r.isError);
        }
      }
    }
  }

  function started(item: Item): void {
    if (item.type === "fileChange") changing.set(item.id, (item.changes ?? []).map((c: Item) => c.path));
    if (item.type === "agentMessage" || item.type === "reasoning") return;
    const call = tool(item);
    if (call) s.toolCall(item.id, call.name, call.args);
  }

  function completed(item: Item): void {
    switch (item.type) {
      case "userMessage":
        return s.user(textOf(item.content));
      case "agentMessage":
        s.settle("text", item.id, item.text ?? "");
        return s.stepEnd();
      case "reasoning": {
        const summary = (item.summary ?? []).join("\n\n");
        if (summary) s.settle("thinking", item.id, summary);
        return;
      }
      default: {
        const call = tool(item);
        if (!call) return;
        const r = result(item);
        s.toolResult(item.id, call.name, r.text, r.isError);
      }
    }
  }

  // Codex's requests, asked of PiRC's clients with Codex's own choices; the
  // first answer anywhere wins. A subagent's requests are asked too, marked
  // as its, since only an answer lets its parent go on.
  type Choice = { label: string; reply: unknown };
  async function choose(id: number | string, title: string, choices: Choice[]): Promise<void> {
    const pick = await s.select(String(id), title.slice(0, 400), choices.map((c) => c.label));
    const c = choices.find((x) => x.label === pick);
    if (c) send({ id, result: c.reply });
  }

  const who = (p: Item) => (p.threadId && p.threadId !== thread ? "A subagent of Codex" : "Codex");
  const changing = new Map<string, string[]>();

  function approval(id: number | string, method: string, p: Item): Promise<void> {
    const decide = (decision: unknown) => ({ decision });
    if (method === "item/fileChange/requestApproval") {
      const paths = changing.get(p.itemId) ?? [];
      const title = `Allow ${who(p)} to change ${paths.length ? paths.join(", ") : "files"}?${p.reason ? ` (${p.reason})` : ""}`;
      return choose(id, title, [
        { label: "Yes", reply: decide("accept") },
        { label: "Yes, for this session", reply: decide("acceptForSession") },
        { label: "No, and tell Codex what to do differently", reply: decide("cancel") },
        { label: "No, carry on", reply: decide("decline") },
      ]);
    }
    const kind = p.kind ?? "command";
    const net = p.networkApprovalContext;
    const title =
      kind === "writeStdin"
        ? `Allow ${who(p)} to type into: ${p.command ?? "a running command"}?`
        : net
          ? `Allow ${who(p)} to reach ${net.host} (${net.protocol})${p.command ? ` for: ${p.command}` : ""}?`
          : `Allow ${who(p)} to run: ${p.command ?? "a command"}${p.cwd ? ` in ${p.cwd}` : ""}?`;
    const choices: Choice[] = [{ label: "Yes", reply: decide("accept") }];
    if (kind !== "humanCommand") {
      choices.push({ label: "Yes, for this session", reply: decide("acceptForSession") });
      const rule = p.proposedExecpolicyAmendment as string[] | undefined;
      if (rule?.length) choices.push({ label: `Yes, and don't ask again for commands that start with: ${rule.join(" ")}`, reply: decide({ acceptWithExecpolicyAmendment: { execpolicy_amendment: rule } }) });
      for (const a of (p.proposedNetworkPolicyAmendments ?? []) as { action: string; host: string }[]) {
        choices.push({ label: `${a.action === "deny" ? "Always block" : "Always allow"} ${a.host}`, reply: decide({ applyNetworkPolicyAmendment: { network_policy_amendment: a } }) });
      }
    }
    choices.push({ label: "No, and tell Codex what to do differently", reply: decide("cancel") }, { label: "No, carry on", reply: decide("decline") });
    return choose(id, `${title}${p.reason ? ` (${p.reason})` : ""}`, choices);
  }

  // A grant of more file-system or network access, for the turn or the session.
  function permissions(id: number | string, p: Item): Promise<void> {
    const asked = p.permissions ?? {};
    const what = [
      ...((asked.fileSystem?.write ?? asked.fileSystem?.writableRoots ?? []) as string[]).map((r) => `write ${r}`),
      ...((asked.fileSystem?.read ?? asked.fileSystem?.readableRoots ?? []) as string[]).map((r) => `read ${r}`),
      ...(asked.network ? ["network access"] : []),
    ];
    const title = `${who(p)} asks for more access${what.length ? `: ${what.join(", ")}` : ""}${p.reason ? ` (${p.reason})` : ""}`;
    return choose(id, title, [
      { label: "Allow for this turn", reply: { permissions: asked, scope: "turn" } },
      { label: "Allow for this session", reply: { permissions: asked, scope: "session" } },
      { label: "No", reply: { permissions: {} } },
    ]);
  }

  // Codex's questions to the person (request_user_input, as plan mode asks),
  // one at a time; a secret is answered only at the computer.
  async function questions(id: number | string, p: Item): Promise<void> {
    const answers: Record<string, { answers: string[] }> = {};
    const qs = (p.questions ?? []) as { id: string; header: string; question: string; isOther?: boolean; isSecret?: boolean; options?: { label: string; description: string }[] | null }[];
    for (const [n, q] of qs.entries()) {
      const qid = `${id}:${n}`;
      const title = `${q.header ? `${q.header}: ` : ""}${q.question}`;
      if (q.isSecret) {
        await s.select(qid, `${title} (a secret: answer it at the computer)`, ["I'll answer it at the computer"]);
        return;
      }
      let answer: string | undefined;
      if (q.options?.length) {
        const other = "Something else…";
        const labels = q.options.map((o) => (o.description ? `${o.label}: ${o.description}` : o.label));
        const pick = await s.select(qid, title, q.isOther ? [...labels, other] : labels);
        if (pick === undefined) return;
        answer = pick === other ? await s.input(`${qid}:other`, title) : q.options[labels.indexOf(pick)]?.label;
      } else {
        answer = await s.input(qid, title);
      }
      if (answer === undefined) return;
      answers[q.id] = { answers: [answer] };
    }
    send({ id, result: { answers } });
  }

  // An MCP server's form: shown, so a client knows what the session waits on,
  // and answered at the computer.
  function elicitation(id: number | string, p: Item): Promise<void> {
    const what = p.message ?? p.request?.message ?? "asks for input";
    return choose(id, `MCP server ${p.serverName}: ${what} (answer it at the computer)`, [{ label: "Decline", reply: { action: "decline" } }]);
  }

  // Follows the thread, its turns read page by page (Codex warns against
  // having them all come with the resume).
  async function resume(): Promise<Item> {
    const r = await request<Item>("thread/resume", { threadId: thread, excludeTurns: true });
    const turns: Item[] = [];
    let cursor: string | null = null;
    do {
      const page: Item = await request("thread/turns/list", { threadId: thread, cursor, limit: 100, sortDirection: "asc", itemsView: "full" });
      turns.push(...((page.data ?? []) as Item[]));
      cursor = page.nextCursor ?? null;
    } while (cursor);
    return { ...r, thread: { ...(r.thread ?? {}), turns } };
  }

  // The session as read, Codex having yet to save it, until followed.
  let unsaved = false;
  let following: Promise<void> | undefined;
  function follow(): Promise<void> {
    following ??= (async () => {
      for (let i = 0; i < 60 && unsaved && !closed; i++) {
        let r: Item;
        try {
          r = await resume();
        } catch (e) {
          if (!/no rollout/.test((e as Error).message)) return quit();
          await new Promise((res) => setTimeout(res, 500));
          continue;
        }
        unsaved = false;
        s.log("followed from its first turn");
        codex?.resumedWith(r);
        const turns = ((r.thread as Item | undefined)?.turns ?? []) as { id: string; status: string; items: Item[] }[];
        codex?.catchUp(turns);
        loadHistory(turns);
        const last = turns.at(-1);
        if (last?.status === "inProgress") {
          turn = last.id;
          s.working(true);
        }
        return;
      }
    })().finally(() => (following = undefined));
    return following;
  }

  let closed = false;
  function quit(reason = 1, replacedBy = ""): void {
    if (closed) return;
    closed = true;
    places?.stop();
    clearInterval(terminalsTimer);
    clearInterval(leftTimer);
    rmSync(upFile(thread), { force: true });
    if (codex) {
      codex.model.ended(reason, replacedBy);
      adapter.remove(codex.model.sessionId);
    }
    s.end();
    release();
    ws.close();
    setTimeout(() => process.exit(0), 500).unref();
  }

  // This session's thread and its subagents' threads, which Codex names on
  // the spawning call and when each starts.
  const family = new Set<string>(thread ? [thread] : []);
  function noteChild(item: Item | undefined): void {
    if (item?.type === "collabAgentToolCall") for (const t of (item.receiverThreadIds ?? []) as string[]) family.add(t);
  }
  // A request asked as several questions closes them all.
  function closeAll(id: string): void {
    s.closeQuestion(id);
    for (let n = 0; n < 10; n++) {
      s.closeQuestion(`${id}:${n}`);
      s.closeQuestion(`${id}:${n}:other`);
    }
  }

  // The session's approvals and sandbox as Codex last said, for a new chat
  // started from here to keep (startChat).
  let kept: { approvalPolicy?: unknown; sandboxPolicy?: unknown } = {};
  // A new chat started from here for a session no terminal shows, until it
  // has started (startChat).
  let chatStarted: (() => void) | undefined;

  // A new chat started from here (/new typed into the session's terminal):
  // the new thread's bridge first, and this session ends as replaced by it
  // once pircd has that one's.
  // One started from here, or seen in the terminal (leftFor), has its bridge
  // already.
  async function handOver(next: string, started = !!chatStarted): Promise<void> {
    if (!started) rmSync(upFile(next), { force: true });
    if (!started) startBridge(next, thread);
    chatStarted = undefined;
    for (let i = 0; i < 50 && !closed && !existsSync(upFile(next)); i++) await new Promise((r) => setTimeout(r, 100));
    await request("thread/unsubscribe", { threadId: thread }).catch(() => undefined);
    quit(2, next);
  }

  // A new thread in this session's folder, from a terminal: whether this
  // session's terminal left it for that one (its /new, /fork). A terminal
  // PiRC can read (tmux, Rex, herdr) says so at once by showing an empty
  // chat (a /new). Otherwise: Codex says
  // nothing of who follows a thread, but closes one no client follows, a
  // minute after the last lets go: this bridge lets go of the thread, and
  // Codex closing it says the terminal had left (thread/closed, then this
  // session is replaced). Meanwhile the thread is watched by reading it, and
  // followed again as soon as anything runs on it or anything is sent from
  // here. Only while no turn runs, and only when a Codex terminal is in the
  // folder at all (one without any runs in Codex's server alone, and stays).
  let probing = "";
  let probedFrom = "";
  // probing's value while it is not for a new chat (terminalLeft).
  const LEFT = " left";
  let rejoining: Promise<void> | undefined;
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  function rejoin(): Promise<void> {
    if (!probing) return rejoining ?? Promise.resolve();
    probing = "";
    rejoining ??= (async () => {
      try {
        const r = await resume();
        const turns = (((r.thread as Item | undefined)?.turns ?? []) as { id: string; status: string; items: Item[] }[]);
        const since = turns.findIndex((t) => t.id === probedFrom);
        codex?.catchUp(since >= 0 ? turns.slice(since + 1) : probedFrom ? [] : turns);
      } catch (e) {
        s.log(`following the session again: ${(e as Error).message}`);
        quit();
      } finally {
        rejoining = undefined;
      }
    })();
    return rejoining;
  }
  async function leftFor(next: string): Promise<void> {
    if (probing || rejoining || closed || turn) return;
    await sleep(2000);
    if (probing || rejoining || closed || turn) return;
    const t = await codexTerminalProc(thread, folderOf(), undefined, () => said).catch(() => undefined);
    if (t === undefined) return;
    // The session's terminal (tmux, Rex, herdr) showing an empty chat now,
    // where it showed this session's turns: it left it for that one.
    if (typeof t !== "string" && !unsaved) {
      const term = await codexTerminal(t.pid, t.env).catch(() => undefined);
      const screen = term && typeof term !== "string" ? await term.screen().catch(() => undefined) : undefined;
      if (screen !== undefined && chatEmpty(screen) && !probing && !closed) return handOver(next, true);
    }
    await probe(next);
  }
  // Lets go of the thread for a while, as `marker` (leftFor's next thread,
  // or LEFT): Codex closing it meanwhile says no other client follows it.
  async function probe(marker: string): Promise<void> {
    const last = await request<Item>("thread/turns/list", { threadId: thread, limit: 1, sortDirection: "desc", itemsView: "notLoaded" }).catch(() => undefined);
    probedFrom = String((last?.data ?? [])[0]?.id ?? "");
    probing = marker;
    try {
      const r = await request<{ status?: string }>("thread/unsubscribe", { threadId: thread });
      if (r?.status !== "unsubscribed") {
        probing = "";
        return;
      }
      for (let i = 0; i < 75 && !closed && probing === marker; i++) {
        await sleep(1000);
        const st = (await request<{ thread?: Item }>("thread/read", { threadId: thread, includeTurns: false }).catch(() => undefined))?.thread?.status?.type;
        if (st === "active") break;
      }
      if (!closed && probing === marker) await rejoin();
    } catch (e) {
      s.log(`whether the terminal left: ${(e as Error).message}`);
      await rejoin();
    }
  }
  // The session's terminal quit (its /quit, its window closed): this bridge
  // alone holding the thread would keep it open in Codex for good, so it
  // lets go as leftFor does, and the session ends if Codex closes it. A
  // terminal seen once and then none: another client (a terminal that
  // resumed it, the Codex app) keeps it, and this bridge follows it again.
  let terminalSeen = false;
  let sessionFolder = "";
  async function terminalLeft(): Promise<void> {
    if (probing || rejoining || closed || !sessionFolder) return;
    const t = await codexTerminalProc(thread, sessionFolder, undefined, () => said).catch(() => null);
    if (t === null) return;
    if (t !== undefined) {
      terminalSeen = true;
      return;
    }
    if (!terminalSeen || turn) return;
    terminalSeen = false;
    await probe(LEFT);
  }
  let folderOf = (): string => "";
  // For the bridge whose session this one took the place of: pircd has
  // this one's, once connected with the session added.
  function markUp(): void {
    if (!toPircd || !codex) return;
    try {
      mkdirSync(dirname(upFile(thread)), { recursive: true, mode: 0o700 });
      writeFileSync(upFile(thread), String(process.pid), { mode: 0o600 });
    } catch {
      // The one waiting gives up after a while.
    }
  }

  ws.on("message", (data) => {
    let m: Item;
    try {
      m = JSON.parse(data.toString());
    } catch {
      return;
    }
    if (m.id !== undefined && !m.method) {
      const w = waiting.get(m.id);
      waiting.delete(m.id);
      if (m.error) w?.reject(new Error(m.error.message ?? "failed"));
      else w?.resolve(m.result);
      return;
    }
    // Starting its chat: nothing is this bridge's yet.
    if (!thread) return;
    const p = (m.params ?? {}) as Item;
    if (m.method === "thread/settings/updated" && p.threadId === thread && p.threadSettings) kept = { approvalPolicy: p.threadSettings.approvalPolicy, sandboxPolicy: p.threadSettings.sandboxPolicy };
    // Codex tells every client of a new session, and runs PiRC's hook only
    // once its first turn begins: each bridge starts the bridge of one
    // (a session's own, not a subagent's nor a passing one such as the
    // naming of a session).
    if (m.method === "thread/started" && p.thread && !p.thread.ephemeral && !p.thread.parentThreadId && typeof p.thread.id === "string" && p.thread.id !== thread) {
      const cwd = String(p.thread.cwd ?? "");
      if (codex?.newChat(cwd)) {
        chatStarted?.();
        void handOver(p.thread.id);
      }
      else {
        startBridge(p.thread.id);
        if (cwd === folderOf()) void leftFor(p.thread.id);
      }
    }
    if (unsaved && m.method === "thread/status/changed" && p.threadId === thread && p.status?.type === "active") void follow();
    try {
      if (codex) {
        if (m.id !== undefined) codex.onRequest(m.id, m.method, p);
        // Closed while this bridge had let go of it: replaced, which quit() below says.
        else if (!(m.method === "thread/closed" && probing)) codex.onNotification(m.method, p);
      }
    } catch (err) {
      s.host.fail(`codex model ${m.method}`, err);
    }
    if (m.method === "thread/started" && p.thread?.parentThreadId && family.has(p.thread.parentThreadId)) family.add(p.thread.id);
    if (p.threadId !== undefined && !family.has(p.threadId)) {
      // Another session's request is answered by its own bridge.
      return;
    }
    if (m.method === "item/completed" && p.threadId === thread) say(p.item?.type === "userMessage" ? textOf(p.item.content) : p.item?.type === "agentMessage" ? p.item.text : undefined);
    try {
      if (p.threadId !== undefined && p.threadId !== thread) {
        // A subagent's thread: only what waits on the person comes through.
        noteChild(p.item);
        switch (m.method) {
          case "item/started":
            if (p.item?.type === "fileChange") changing.set(p.item.id, (p.item.changes ?? []).map((c: Item) => c.path));
            return;
          case "item/commandExecution/requestApproval":
          case "item/fileChange/requestApproval":
            return void approval(m.id, m.method, p);
          case "item/permissions/requestApproval":
            return void permissions(m.id, p);
          case "item/tool/requestUserInput":
            return void questions(m.id, p);
          case "mcpServer/elicitation/request":
            return void elicitation(m.id, p);
          case "serverRequest/resolved":
            return closeAll(String(p.requestId));
        }
        return;
      }
      noteChild(p.item);
      switch (m.method) {
        case "turn/started":
          turn = p.turn?.id;
          return s.working(true);
        case "turn/completed": {
          turn = undefined;
          // A turn that failed or was stopped says so, rather than ending as
          // if it had finished.
          const st = p.turn?.status;
          if (st === "failed") s.stepEnd({ answer: `Codex: the turn failed${p.turn?.error?.message ? `: ${p.turn.error.message}` : ""}`, stopReason: "error" }, true);
          else if (st === "interrupted") s.stepEnd({ stopReason: "aborted" });
          return s.working(false);
        }
        case "item/started":
          return started(p.item);
        case "item/completed":
          return completed(p.item);
        case "item/agentMessage/delta":
          return s.delta("text", p.itemId, p.delta);
        case "item/reasoning/summaryTextDelta":
          return s.delta("thinking", p.itemId, p.delta);
        case "thread/tokenUsage/updated": {
          const last = p.tokenUsage?.last;
          return s.context(last ? last.inputTokens + last.outputTokens : undefined, p.tokenUsage?.modelContextWindow ?? undefined);
        }
        case "thread/name/updated":
          return s.rename(p.threadName ?? undefined);
        case "item/commandExecution/requestApproval":
        case "item/fileChange/requestApproval":
          return void approval(m.id, m.method, p);
        case "item/permissions/requestApproval":
          return void permissions(m.id, p);
        case "item/tool/requestUserInput":
          return void questions(m.id, p);
        case "mcpServer/elicitation/request":
          return void elicitation(m.id, p);
        case "serverRequest/resolved":
          return closeAll(String(p.requestId));
      }
      // Closed while this bridge had let go of it: its terminal quit
      // (terminalLeft), or left it for that chat (leftFor).
      if (m.method === "thread/closed" && probing) return probing === LEFT ? quit() : quit(2, probing);
      if (THREAD_GONE.has(m.method)) return quit();
    } catch (err) {
      s.host.fail(`codex ${m.method}`, err);
    }
  });
  ws.on("close", quit);
  ws.on("error", (e) => s.log(`socket: ${e.message}`));

  await request("initialize", { clientInfo: { name: "pirc", title: "PiRC", version: VERSION }, capabilities: { experimentalApi: true } });
  send({ method: "initialized" });

  if (startFile) {
    let o: StartFile;
    try {
      o = JSON.parse(readFileSync(startFile, "utf8")) as StartFile;
    } finally {
      rmSync(startFile, { force: true });
    }
    const r = await request<Item>("thread/start", { cwd: o.cwd, ...(o.model ? { model: o.model } : {}), sessionStartSource: "clear" });
    thread = String(r?.thread?.id ?? "");
    const claimed = thread ? claim(thread) : undefined;
    if (!claimed) return quit();
    release = claimed;
    family.add(thread);
    const set: Item = { ...(o.approvalPolicy ? { approvalPolicy: o.approvalPolicy } : {}), ...(o.sandboxPolicy ? { sandboxPolicy: o.sandboxPolicy } : {}), ...(o.effort ? { effort: o.effort } : {}), ...(o.collaborationMode ? { collaborationMode: o.collaborationMode } : {}) };
    if (Object.keys(set).length) await request("thread/settings/update", { threadId: thread, ...set }).catch(() => undefined);
    // The plan in the new chat's context, and the prompt Codex makes of it.
    const prompt = o.plan ? String((await request<Item>("thread/prepareApprovedPlan", { threadId: thread, markdown: o.plan }))?.prompt ?? "") : "";
    if (prompt) await request("turn/start", { threadId: thread, input: [{ type: "text", text: prompt, text_elements: [] }], ...(o.model ? { model: o.model } : {}), ...(o.effort ? { effort: o.effort } : {}), ...(o.collaborationMode ? { collaborationMode: o.collaborationMode } : {}) });
  }

  // Codex saves a new session once its first turn begins, and resumes,
  // which is to follow, only a saved one: until then the session is read,
  // and followed once its first turn begins (follow).
  let resumed: Item | undefined;
  try {
    resumed = await resume();
  } catch (e) {
    // A Codex started with -c, --enable or --disable runs its own server,
    // which holds the session: Codex's shared one cannot follow it.
    if (/active writer/.test((e as Error).message)) {
      s.log("its Codex runs without the shared background server (started with -c, --enable or --disable): not shared");
      return quit();
    }
    if (!/no rollout/.test((e as Error).message)) throw e;
  }
  if (!resumed) {
    const rt = (await request<{ thread?: Item }>("thread/read", { threadId: thread, includeTurns: false }).catch(() => undefined))?.thread;
    if (!rt || rt.ephemeral || rt.parentThreadId) return quit();
    resumed = { thread: { ...rt, turns: [] }, model: rt.model, reasoningEffort: rt.reasoningEffort, modelProvider: rt.modelProvider, cwd: rt.cwd };
    unsaved = true;
  }

  let listed: Item[] = [];
  try {
    const list = await request<{ data: Item[] }>("model/list", {});
    listed = list.data;
    models = list.data.map((m) => ({ provider: resumed!.modelProvider ?? "openai", id: m.model ?? m.id, name: m.displayName ?? m.model, reasoning: (m.supportedReasoningEfforts ?? []).length > 0, contextWindow: 0, input: m.inputModalities ?? ["text"] }));
  } catch {
    // No list: the session's own model alone.
  }
  const own = models.find((m) => m.id === resumed!.model) ?? { provider: resumed.modelProvider ?? "openai", id: resumed.model, name: resumed.model, reasoning: true, contextWindow: 0, input: ["text"] };
  if (!models.some((m) => m.id === own.id)) models.unshift(own);
  s.state.model = own;
  if (resumed.reasoningEffort) s.state.thinking = Object.entries(EFFORT).find(([, v]) => v === resumed!.reasoningEffort)?.[0] ?? "medium";

  kept = { approvalPolicy: resumed.approvalPolicy, sandboxPolicy: resumed.sandbox };
  const t = resumed.thread as Item;
  sessionFolder = String(t.cwd ?? resumed.cwd ?? "");
  void terminalLeft();
  leftTimer = setInterval(() => void terminalLeft(), LEFT_MS);
  // Codex's models as the session model offers them, with each one's efforts.
  const codexModels: CodexModel[] = models.map((m) => {
    const l = listed.find((x) => (x.model ?? x.id) === m.id);
    const efforts = ((l?.supportedReasoningEfforts ?? []) as Item[]).map((e) => String(e.reasoningEffort ?? e)).filter((e) => EFFORTS.includes(e));
    return { ...m, efforts };
  });
  const turns = (t.turns ?? []) as { id: string; status: string; items: Item[] }[];
  loadHistory(turns);
  // On the session model, when this computer's pircd takes it.
  if (pircdSettings(configPath()).model) {
    const folder = String(t.cwd ?? resumed.cwd ?? "");
    const p = new PlaceTracker(
      () => codex?.placeChanged(),
      (e) => s.log(`where the terminal is: ${(e as Error).message ?? e}`),
      () => codexPlace(thread, folder, undefined, () => said),
    );
    places = p;
    await p.refresh();
    const c = new CodexSession({
      version: VERSION,
      emit: (b) => adapter.emitter(c.model.sessionId)(b),
      // Followed again first, should the bridge have let go of it (leftFor).
      rpc: async (method, params) => {
        if (probing || rejoining) await rejoin();
        return request(method, params);
      },
      respond: (id, result) => send({ id, result }),
      savePhoto,
      readPhoto,
      saveFile: (sessionId, client, a) => (a.path ? files.takeFile(sessionId || "session", client, a.name, a.mediaType, a.path) : files.saveWhole(sessionId || "session", client, a.name, a.mediaType, a.inline)),
      launchId: replaces ? "" : process.env[LAUNCH_ENV],
      replaces,
      marks,
      place: () => p.current,
      terminal: async () => {
        const t = await codexTerminalProc(thread, folder, undefined, () => said).catch(() => undefined);
        return t && typeof t !== "string" ? codexTerminal(t.pid, t.env) : t;
      },
      startChat: (o) =>
        new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => {
            chatStarted = undefined;
            reject(new Error("it did not start in time"));
          }, 20_000);
          chatStarted = () => {
            clearTimeout(timer);
            resolve();
          };
          startChatBridge(thread, { ...o, cwd: folder, ...kept });
        }),
      end: (reason, replacedBy) => {
        void request("thread/unsubscribe", { threadId: thread }).catch(() => undefined).finally(() => quit(reason, replacedBy ?? ""));
      },
    });
    c.start(thread, resumed, codexModels);
    codex = c;
    folderOf = () => folder;
    void c.refreshSkills();
    adapter.add(c.model);
    markUp();
    terminalsTimer = setInterval(() => void c.lookAtTerminals().catch((e: Error) => s.log(`background terminals: ${e.message}`)), 3000);
    p.watch();
  }
  s.start({ sessionId: thread, cwd: t.cwd ?? resumed.cwd, file: t.path ?? "", name: t.name ?? undefined, echo: false });
  // A turn under way when the bridge came: what it did so far is history,
  // the rest comes live.
  const last = turns.at(-1);
  if (last?.status === "inProgress") {
    turn = last.id;
    s.working(true);
  }
  if (unsaved) {
    // Its first turn may have begun meanwhile; and a session left before
    // any is gone from Codex's server.
    if ((t.status as Item | undefined)?.type === "active") void follow();
    const gone = setInterval(() => {
      if (!unsaved) return clearInterval(gone);
      // An unsaved session Codex no longer holds cannot be read.
      void request("thread/read", { threadId: thread, includeTurns: false }).catch(() => unsaved && quit());
    }, 30_000);
    gone.unref();
  }
}

const arg = process.argv[2];
const replacing = process.argv[3];
if (arg === "--hook") await hook();
else if (arg === "--start" && replacing && /^[\w-]+$/.test(replacing) && process.argv[4]) await bridge("", replacing, process.argv[4]);
else if (arg) await bridge(arg, replacing && /^[\w-]+$/.test(replacing) ? replacing : undefined);
else {
  console.error("usage: node bridge.mjs --hook | <thread id>");
  process.exit(2);
}
