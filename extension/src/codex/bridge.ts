// The bridge between one Codex session and PiRC (codex/plugin/README.md).
//
// The PiRC plugin for Codex runs this from Codex's SessionStart hook:
//
//   node bridge.mjs --hook          the hook: reads the hook's input on
//                                   standard input, starts the bridge for
//                                   its session on its own and returns
//   node bridge.mjs <thread id>     the bridge for one session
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
import { mkdirSync, readFileSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import WebSocket from "ws";

import { standIn, type Model, type PromptPart } from "../agent/standin.ts";

declare const PIRC_VERSION: string;
const VERSION = typeof PIRC_VERSION === "string" ? PIRC_VERSION : "dev";
const HERE = dirname(fileURLToPath(import.meta.url));
const CODEX_HOME = process.env.CODEX_HOME || join(homedir(), ".codex");

// --- The hook ---------------------------------------------------------------

async function hook(): Promise<void> {
  let input = "";
  for await (const chunk of process.stdin) input += chunk;
  const e = JSON.parse(input || "{}") as { session_id?: string };
  if (!e.session_id) return;
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), e.session_id], { detached: true, stdio: "ignore", env: process.env });
  child.unref();
}

// --- One session ------------------------------------------------------------

// One bridge per thread: a second for the same thread leaves.
function claim(thread: string): (() => void) | undefined {
  const dir = join(process.env.PLUGIN_DATA || join(tmpdir(), "pirc-codex"), "bridges");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, `${thread.replace(/[^A-Za-z0-9-]/g, "")}.pid`);
  if (existsSync(file)) {
    const pid = Number(readFileSync(file, "utf8"));
    try {
      if (pid && pid !== process.pid) {
        process.kill(pid, 0);
        return undefined;
      }
    } catch {
      // Gone: ours now.
    }
  }
  writeFileSync(file, String(process.pid));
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
// started it, which may not be the session's own: the bridge cannot tell
// which terminal a session is in, so it says none rather than a wrong one.
const PLACE = ["TMUX", "TMUX_PANE", "TMUX_TMPDIR", "REX_BLOCK", "REX_SERVER", "REX_SESSION", "HERDR_ENV", "HERDR_PANE_ID", "HERDR_SOCKET_PATH"];

async function bridge(thread: string): Promise<void> {
  for (const k of PLACE) delete process.env[k];
  const claimed = claim(thread);
  if (!claimed) return;
  const release: () => void = claimed;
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

  let models: Model[] = [];
  let model: string | undefined;
  let effort: string | undefined;
  let turn: string | undefined;

  const s = standIn(
    {
      name: "Codex",
      version: VERSION,
      requests: ["prompt", "abort", "setModel", "setThinkingLevel", "compact", "rename", "answer", "attachmentChunk", "historyRequest", "listModels", "statsRequest", "setMuted"],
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
          if (text) s.history.user(text);
        } else if (item.type === "agentMessage") {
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

  // Codex's approvals, asked of PiRC's clients; the first answer anywhere wins.
  async function approval(id: number | string, method: string, p: Item): Promise<void> {
    const what = method === "item/fileChange/requestApproval" ? `Allow Codex to change files?${p.reason ? ` ${p.reason}` : ""}` : `Allow Codex to run: ${p.command ?? "a command"}?${p.reason ? ` (${p.reason})` : ""}`;
    const pick = await s.select(String(id), what.slice(0, 400), ["Yes", "Yes, for this session", "No"]);
    if (pick === undefined) return;
    const decision = pick === "Yes" ? "accept" : pick === "No" ? "decline" : "acceptForSession";
    send({ id, result: { decision } });
  }

  let closed = false;
  function quit(): void {
    if (closed) return;
    closed = true;
    s.end();
    release();
    ws.close();
    setTimeout(() => process.exit(0), 500).unref();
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
    const p = (m.params ?? {}) as Item;
    if (p.threadId !== undefined && p.threadId !== thread) {
      // Another session's request is answered by its own bridge.
      return;
    }
    try {
      switch (m.method) {
        case "turn/started":
          turn = p.turn?.id;
          return s.working(true);
        case "turn/completed":
          turn = undefined;
          return s.working(false);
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
        case "serverRequest/resolved":
          return s.closeQuestion(String(p.requestId));
        case "thread/closed":
          return quit();
      }
    } catch (err) {
      s.host.fail(`codex ${m.method}`, err);
    }
  });
  ws.on("close", quit);
  ws.on("error", (e) => s.log(`socket: ${e.message}`));

  await request("initialize", { clientInfo: { name: "pirc", title: "PiRC", version: VERSION }, capabilities: { experimentalApi: true } });
  send({ method: "initialized" });

  // The thread can be resumed once its first turn has begun to be written.
  let resumed: Item | undefined;
  for (let i = 0; i < 120 && !resumed; i++) {
    try {
      resumed = await request("thread/resume", { threadId: thread });
    } catch (e) {
      if (!/no rollout/.test((e as Error).message)) throw e;
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  if (!resumed) return quit();

  try {
    const list = await request<{ data: Item[] }>("model/list", {});
    models = list.data.map((m) => ({ provider: resumed!.modelProvider ?? "openai", id: m.model ?? m.id, name: m.displayName ?? m.model, reasoning: (m.supportedReasoningEfforts ?? []).length > 0, contextWindow: 0, input: m.inputModalities ?? ["text"] }));
  } catch {
    // No list: the session's own model alone.
  }
  const own = models.find((m) => m.id === resumed!.model) ?? { provider: resumed.modelProvider ?? "openai", id: resumed.model, name: resumed.model, reasoning: true, contextWindow: 0, input: ["text"] };
  if (!models.some((m) => m.id === own.id)) models.unshift(own);
  s.state.model = own;
  if (resumed.reasoningEffort) s.state.thinking = Object.entries(EFFORT).find(([, v]) => v === resumed!.reasoningEffort)?.[0] ?? "medium";

  const t = resumed.thread as Item;
  const turns = (t.turns ?? []) as { id: string; status: string; items: Item[] }[];
  loadHistory(turns);
  s.start({ sessionId: thread, cwd: t.cwd ?? resumed.cwd, file: t.path ?? "", name: t.name ?? undefined, echo: false });
  // A turn under way when the bridge came: what it did so far is history,
  // the rest comes live.
  const last = turns.at(-1);
  if (last?.status === "inProgress") {
    turn = last.id;
    s.working(true);
  }
}

const arg = process.argv[2];
if (arg === "--hook") await hook();
else if (arg) await bridge(arg);
else {
  console.error("usage: node bridge.mjs --hook | <thread id>");
  process.exit(2);
}
