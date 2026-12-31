// One Codex session on the session model (pirc.v2alpha1): what Codex's app
// server says of the session's thread as ModelSession calls, and clients'
// commands as the app server's own requests. Pure of any socket or process:
// bridge.ts feeds it the app server's messages and carries its requests, and
// tests do the same.
import { create } from "@bufbuild/protobuf";
import type { MessageInitShape } from "@bufbuild/protobuf";
import type { Place } from "@pirc/protocol";
import { agent } from "@pirc/protocol/agents";
import type { Attachment, EntrySchema, FileChange, Option, Request, RequestSchema } from "@pirc/protocol/session";
import { AttachmentSchema, conversation, latestReply, OptionSchema } from "@pirc/protocol/session";
import type { PastSessionsSchema } from "@pirc/protocol/v2";

import { splitAttachments, withAttachments, type Saved } from "../attachments.ts";
import { bytesAsked, bytesReply } from "../model/detail.ts";
import { ANSWERED, ANSWERED_OUTSIDE, BUSY, DISMISSED, FAILED, GONE, INVALID, ModelSession, NOT_OFFERED, pinPlace, Refused, WITHDRAWN, type Handler } from "../model/session.ts";
import { nextNumber, noticeText, plainText } from "../notice.ts";
import { cutText, diffCounts, images, tailText } from "../pi/items.ts";
import { placeInfo } from "../place.ts";
import { ownCommands, skillCommands, type CodexCommand } from "./commands.ts";

export type Model = { provider: string; id: string; name: string; reasoning: boolean; contextWindow: number; input: string[]; efforts?: string[] };

// Codex's reasoning efforts, as it names them.
export const EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh"];

// What Codex sends when a thread is gone from its server: closed, archived
// or deleted. Archiving and deleting unload it without a thread/closed.
export const THREAD_GONE = new Set(["thread/closed", "thread/archived", "thread/deleted"]);

type Item = Record<string, any>;

/** What the person set on a session, which every client shares. */
export type Marks = { muted?: boolean; pinned?: number; hidden?: boolean };

export interface MarkStore {
  read(sessionId: string): Marks | undefined;
  write(sessionId: string, marks: Marks): void;
}

export interface CodexOptions {
  version: string;
  emit: ConstructorParameters<typeof ModelSession>[0]["emit"];
  /** A request of the app server; rejects with its error. */
  rpc: (method: string, params: object) => Promise<any>;
  /** The answer to one of the app server's requests. */
  respond: (id: number | string, result: unknown) => void;
  /** Saves a client's photo where Codex can read it; its path. */
  savePhoto: (sessionId: string, data: Uint8Array, mediaType: string) => string;
  /** A photo savePhoto saved, read back for the history; undefined when gone. */
  readPhoto?: (path: string) => Uint8Array | undefined;
  /** Keeps a client's other file where Codex can read it (attachments.ts takeFile and saveWhole). */
  saveFile?: (sessionId: string, client: string, a: { name: string; mediaType: string; inline: Uint8Array; path: string }) => Saved;
  /** The launch that started Codex (PIRC_LAUNCH). */
  launchId?: string;
  /** The session this one took the place of (a new chat started from PiRC). */
  replaces?: string;
  /** What the person set on each session, kept across restarts, by session ID. */
  marks?: MarkStore;
  /** Where the session's terminal is (terminal.ts), if known. */
  place?: () => Place | undefined;
  /**
   * The Codex terminal that shows this session, to type into: undefined
   * when none does; a string when one may, but which is not known.
   */
  terminal?: () => Promise<CodexTerminal | string | undefined>;
  /** Ends the bridge's session: quit (1), or replaced by another thread. */
  end?: (reason: number, replacedBy?: string) => void;
  /**
   * Starts a new chat in Codex's server, in this session's folder and with
   * its settings, to take this session's place (thread/started, newChat):
   * for a session no terminal shows. With a plan, its first turn carries it out.
   */
  startChat?: (o: NewChat) => Promise<void>;
  now?: () => number;
}

/**
 * A new chat's settings, from this session's; and a plan to carry out as
 * its first turn, which Codex puts in the new chat's context and makes the
 * turn's prompt of (thread/prepareApprovedPlan, on the new thread).
 */
export type NewChat = { model?: string; effort?: string; collaborationMode?: Item; plan?: string };

// What one of Codex's requests waits on, kept to answer it.
// A question Codex asked in its reply (request_user_input_async) is answered
// by a message (asked), not by a reply to a request.
type Pending = { rpcId: number | string; answers: Map<string, unknown>; questions?: Q[]; answered?: string; asked?: Asked; plan?: boolean; text?: string };
type Asked = { itemId: string; turn: string; open: number[]; all: Item[]; stale?: boolean };
type Q = { id: string; header: string; question: string; isOther?: boolean; isSecret?: boolean; options?: { label: string; description: string }[] | null };

// The message that answers Codex's questions, as its terminal sends it.
// This agent, as protocol/agents.json lists it.
const SELF = agent("codex");
const REPLY_START = "<send_user_message_question_reply>";
const REPLY_END = "</send_user_message_question_reply>";

/** A question's item ID in Codex's reply: the tool, its reply's ID, its place. */
function formQuestions(qs: Q[]) {
  return qs.map((q, i) => ({
    id: `q${i}`, header: q.header ?? "", text: q.question, kind: q.options?.length ? 4 : 1, other: q.isOther === true || !q.options?.length, secret: q.isSecret === true, required: true,
    options: (q.options ?? []).map((o, j) => opt(`o${j}`, o.label, 0, { description: o.description ?? "" })),
  }));
}

export function questionItemId(itemId: string, n: number): string {
  return JSON.stringify(["request_user_input_async", itemId, n]);
}

/** The message that answers questions of Codex's, as Codex's terminal writes it. */
export function questionReply(answers: { itemId: string; n: number; question: string; answer: string }[]): string {
  const field = (v: string) => JSON.stringify(v).replaceAll("$", "\\u0024").replaceAll("@", "\\u0040");
  const entries = answers.map((a) => {
    let q = a.question.replace(/[\r\n]/g, " ");
    while (new TextEncoder().encode(q).length > 512) q = [...q].slice(0, -1).join("");
    return `{"answer":${JSON.stringify(a.answer)},"question":${field(q)},"questionItemId":${field(questionItemId(a.itemId, a.n))}}`;
  });
  return `${REPLY_START}\n[${entries.join(",")}]\n${REPLY_END}`;
}

/** The answers a message carries, when it is a reply to Codex's questions. */
export function repliesOf(text: string): { itemId: string; n: number; question: string; answer: string }[] | undefined {
  const t = text.trim();
  if (!t.startsWith(REPLY_START) || !t.endsWith(REPLY_END)) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(t.slice(REPLY_START.length, -REPLY_END.length));
  } catch {
    return undefined;
  }
  const list = (Array.isArray(parsed) ? parsed : [parsed]) as Item[];
  const out = list.map((r) => {
    let id: unknown;
    try {
      id = JSON.parse(String(r?.questionItemId ?? ""));
    } catch {
      id = undefined;
    }
    const [, itemId, n] = Array.isArray(id) ? id : [];
    return { itemId: typeof itemId === "string" ? itemId : "", n: typeof n === "number" ? n : -1, question: String(r?.question ?? ""), answer: String(r?.answer ?? "") };
  });
  return out.length ? out : undefined;
}

/** A reply to Codex's questions as the person reads it. */
export function shownReply(replies: { question: string; answer: string }[]): string {
  return replies.map((r) => `${r.question.split("\n").map((l) => `> ${l}`).join("\n")}\n\n${r.answer}`).join("\n\n");
}

/** A Codex terminal as the adapter types into it. */
export interface CodexTerminal {
  pid: number;
  screen(): Promise<string | undefined>;
  /** Types text, then Enter unless told not to. */
  type(text: string, enter?: boolean): Promise<void>;
  key(k: "enter" | "escape"): Promise<void>;
  /** Whether its process still runs. */
  alive(): boolean;
}

// The composer's hints while nothing is typed in it, as codex 0.180 shows
// them: anything else on its line is text the person typed.
const EMPTY_COMPOSER = ["Ask Codex to do anything", "Explain this codebase", "Summarize recent commits", "Implement {feature}", "Find and fix a bug in @filename", "Write tests for @filename", "Improve documentation in @filename", "Run /review on my current changes", "Use /skills to list available skills"];

/** A collaboration mode's kind, as the Mode setting has it: "" when not known. */
export function modeOf(m: unknown): string {
  const kind = (m as { mode?: unknown } | null | undefined)?.mode;
  return kind === "plan" || kind === "default" ? kind : "";
}

/** Whether a Codex terminal's composer is empty: true, false, or undefined when it shows none. */
export function composerEmpty(screen: string): boolean | undefined {
  const lines = screen.split("\n");
  // The composer: the line after the last rule but one, "› " and its text.
  const rules = lines.flatMap((l, i) => (/^─{20,}/.test(l) ? [i] : []));
  if (rules.length < 2) return undefined;
  const line = lines[rules.at(-2)! + 1] ?? "";
  const m = /^›\s?(.*)$/.exec(line.trimEnd());
  if (!m) return undefined;
  const text = m[1]!.trim();
  return text === "" || EMPTY_COMPOSER.includes(text);
}

export class CodexSession {
  model!: ModelSession;
  private o: CodexOptions;
  private thread = "";
  private models: Model[] = [];
  private current: Model | undefined;
  private effort = "";
  private working = false;
  private turn = "";
  private turns = 0;
  private stopped = false;
  private failed = "";
  private stopping = false;
  private name = "";
  private lastReply = "";
  private noticeNumber: bigint | undefined;
  // The plan this turn wrote (Codex's plan mode), to offer to carry out.
  private planned = "";
  // What Codex says while it tries a request again (a stream cut, a server
  // busy), shown as the terminal shows it until the turn moves on.
  private retrying = "";
  // The warnings shown in this run, once each.
  private warned = new Set<string>();
  private warnN = 0;
  // The session's thread and its subagents' threads.
  private family = new Set<string>();
  // Codex's requests open, by their request's id here.
  private pending = new Map<string, Pending>();
  // Prompts sent from here whose message Codex has yet to give back.
  private sent: { client: string; key: string; attachments: Attachment[] }[] = [];
  // The changes a fileChange item makes, by its id, for its approval.
  private changing = new Map<string, Item[]>();
  // Each client photo's file, by its ref.
  private photos = new Map<string, string>();
  private output = new Map<string, string>();
  private tokens = { inputTokens: 0n, outputTokens: 0n, cacheReadTokens: 0n, cacheWriteTokens: 0n };
  private userN = 0;
  // The mode set from here, sent with each turn started from here (Codex's
  // collaboration mode); "" until set, when a turn takes the thread's own.
  private mode = "";
  // Prompts to send once the turn under way ends.
  // Prompts queued from here in Codex's own queue, by the id Codex gives
  // back on the message once it runs (clientUserMessageId).
  private queued = new Map<string, { client: string; key: string; attachments: Attachment[] }>();
  private queueN = 0;
  // Subagents, by their thread: what started each, and how it stands.
  private kids = new Map<string, { title: string; detail: string; task: string; model: string; turn: string; startedAt: number; endedAt: number; stopReason: number; error: string; stopping: boolean }>();
  // A /new or /exit typed from here, until Codex's terminal does it.
  private typed: { what: "clear" | "quit"; at: number } | undefined;
  private skills: CodexCommand[] = [];
  // Commands left running in the background (Codex's background terminals),
  // by "bg.<thread>.<process id>".
  private terminals = new Map<string, { thread: string; process: string; command: string; cwd: string; startedAt: number; stopping: boolean }>();
  private looking = false;
  private lookedOnce = false;
  // Ids of this run, so that history read again names no entry twice.
  private readonly runTag = Math.random().toString(36).slice(2, 10);

  constructor(o: CodexOptions) {
    this.o = o;
  }

  private id(local: string): string {
    return `${this.runTag}.${local}`;
  }

  private now(): number {
    return (this.o.now ?? Date.now)();
  }

  private turnId(): string {
    return this.turn ? `t.${this.turn}` : `t${this.turns}`;
  }

  // --- the session as resumed ------------------------------------------------

  /** The terminal's place changed: the info says the new one. */
  placeChanged(): void {
    if (this.model) this.model.infoChange({ place: placeInfo(this.o.place?.()) });
  }

  /**
   * What Codex did in the session before it could be followed (a session
   * Codex had yet to save, which takes no subscriber, until its first turn
   * began): the turns of `thread/resume`'s answer once it can, as though
   * they had come live. What Codex then gives live of the same items is
   * written once.
   */
  catchUp(turns: { id: string; status: string; items?: Item[] }[]): void {
    const at = { threadId: this.thread };
    for (const t of turns) {
      if (t.id !== this.turn) this.onNotification("turn/started", { ...at, turn: { id: t.id } });
      for (const item of t.items ?? []) {
        if (item.status === "inProgress") {
          this.onNotification("item/started", { ...at, item });
        } else {
          this.onNotification("item/completed", { ...at, item });
        }
      }
      if (t.status !== "inProgress") this.onNotification("turn/completed", { ...at, turn: t });
    }
  }

  /** The session from `thread/resume`'s answer, with Codex's models. */
  start(thread: string, resumed: Item, models: Model[]): void {
    this.thread = thread;
    this.family.add(thread);
    this.models = models;
    this.current = models.find((m) => m.id === resumed.model) ?? models[0];
    this.effort = EFFORTS.includes(resumed.reasoningEffort) ? resumed.reasoningEffort : "";
    this.mode = modeOf(resumed.collaborationMode);
    const t = (resumed.thread ?? {}) as Item;
    this.name = typeof t.name === "string" ? t.name : "";
    this.model = new ModelSession({ sessionId: thread, emit: this.o.emit, handler: this.handler(), now: this.o.now });
    const marks = this.o.marks?.read(thread) ?? (this.o.replaces ? this.o.marks?.read(this.o.replaces) : undefined);
    this.model.info({
      agent: { id: SELF.id, name: SELF.name, adapterVersion: this.o.version },
      name: this.name,
      launchId: this.o.launchId ?? "",
      replaces: this.o.replaces ?? "",
      folder: String(t.cwd ?? resumed.cwd ?? ""),
      // Codex resumes a session by its ID (codex resume).
      pastId: thread,
      runsAt: 1,
      startedAt: BigInt(this.now()),
      state: { status: 1 },
      modelLabel: this.current?.name ?? String(resumed.model ?? ""),
      effortLabel: this.effort,
      deliveries: [1, 2, 3],
      place: placeInfo(this.o.place?.()),
      muted: marks?.muted === true,
      pinned: marks?.pinned ?? 0,
      hidden: marks?.hidden === true,
    });
    this.settings();
    this.history((t.turns ?? []) as { id: string; status: string; items: Item[] }[]);
    // A turn under way when the bridge came: what it did so far is history,
    // the rest comes live.
    const last = ((t.turns ?? []) as { id: string; status: string }[]).at(-1);
    if (last?.status === "inProgress") {
      this.turn = last.id;
      this.working = true;
    }
    this.reask((t.turns ?? []) as { id: string; status: string; items: Item[] }[]);
    this.state();
    this.actions();
    this.listCommands();
  }

  // Codex's questions of the latest turn that no message has answered yet,
  // asked again, as Codex's terminal keeps them.
  private reask(turns: { id: string; status: string; items: Item[] }[]): void {
    const last = turns.at(-1);
    if (!last || last.status === "failed" || last.status === "interrupted") return;
    const answered = new Set<string>();
    for (const item of last.items ?? []) {
      if (item.type !== "userMessage") continue;
      for (const r of repliesOf(this.userContent(item.content).text) ?? []) answered.add(`${r.itemId} ${r.n}`);
    }
    for (const item of last.items ?? []) {
      if (item.type !== "agentMessage" || !Array.isArray(item.questions) || !item.questions.length) continue;
      const open = (item.questions as Item[]).map((_, n) => n).filter((n) => !answered.has(`${item.id} ${n}`));
      if (open.length) this.asked(String(item.id), item.questions as Item[], last.id, open);
    }
    // A plan the latest turn ended on, not yet carried out.
    const plan = last.status === "completed" ? (last.items ?? []).filter((i) => i.type === "plan").at(-1) : undefined;
    if (plan?.text && String(plan.text).trim()) this.offerPlan(last.id, String(plan.text).trim());
  }

  // Codex's terminal asks whether to carry out a plan its turn wrote, unless
  // the turn left questions open.
  private offerPlan(turn: string, plan: string): void {
    if ([...this.pending.values()].some((q) => q.asked)) return;
    const id = this.id(`p.${turn}`);
    if (this.pending.has(id)) return;
    this.pending.set(id, { rpcId: "", answers: new Map(), plan: true, text: plan });
    const options = [
      opt("implement", "Yes, implement this plan", 1, { description: "Switch to Default and start coding" }),
      opt("fresh", "Yes, clear context and implement", 1, { description: "Start a fresh chat with the plan" }),
      opt("stay", "No, stay in Plan mode", 4, { description: "Continue planning with the model" }),
    ];
    this.model.request({ id, title: "Implement this plan?", blocking: true, kind: { case: "planReview", value: { plan: cutText(plan)[0], takesReply: true, options } } });
    this.notify(5, "Codex's plan is ready");
  }

  private history(turns: { id: string; status: string; items: Item[] }[]): void {
    const out: MessageInitShape<typeof EntrySchema>[] = [];
    let n = 0;
    for (const t of turns) {
      const turnId = `h.${t.id}`;
      for (const item of t.items ?? []) {
        const id = () => this.id(`h${n++}`);
        // When it began, as Codex keeps it.
        const at = BigInt(Math.max(0, Math.floor(Number(item.startedAtMs ?? item.completedAtMs ?? 0)) || 0));
        if (item.type === "userMessage") {
          let { text, attachments } = this.userContent(item.content);
          const replies = repliesOf(text);
          if (replies) text = shownReply(replies);
          if (text || attachments.length) out.push({ id: id(), turnId, at, ...this.cut(text, (x) => ({ kind: { case: "user" as const, value: { text: x, attachments } } })) });
        } else if (item.type === "agentMessage" || item.type === "plan") {
          if (item.text) out.push({ id: id(), turnId, at, ...this.cut(item.text, (x) => ({ kind: { case: "agent" as const, value: { blocks: [{ kind: 1, text: x }], stopReason: 1 } } })) });
        } else if (item.type === "reasoning") {
          const text = reasoningText(item);
          if (text) out.push({ id: id(), turnId, at, ...this.cut(text, (x) => ({ kind: { case: "agent" as const, value: { blocks: [{ kind: 2, text: x }], stopReason: 2 } } })) });
        } else if (item.type === "contextCompaction") {
          out.push({ id: id(), turnId: "", at, title: "Compacted", kind: { case: "compacted", value: { trigger: 1 } } });
        } else {
          const call = toolOf(item);
          if (!call) continue;
          const callId = id();
          out.push(this.callEntry(callId, call, turnId, at));
          if (item.status !== "inProgress") out.push(this.resultEntry(callId, item, turnId, BigInt(Math.max(0, Math.floor(Number(item.completedAtMs ?? 0)) || 0)) || at));
        }
      }
      // A turn that failed ends on Codex's words for it, as the terminal
      // shows it: on its last reply when it ends on one, else on its own.
      if (t.status === "failed") {
        const error = turnError(t);
        const last = out.at(-1);
        if (last?.turnId === turnId && last.kind?.case === "agent" && !last.cut && last.kind.value.blocks?.every((b) => b.kind === 1)) last.kind.value = { ...last.kind.value, stopReason: 5, error };
        else out.push({ id: this.id(`h${n++}`), turnId, at: BigInt(Math.max(0, Number((t as Item).completedAt ?? 0) * 1000) || 0) || (last?.at as bigint | undefined) || 0n, kind: { case: "agent", value: { blocks: [], stopReason: 5, error } } });
      }
    }
    this.model.write(out);
  }

  // --- what the app server says -----------------------------------------------

  /** A notification of the app server's, for this session's threads. */
  onNotification(method: string, p: Item): void {
    if (method === "thread/started" && p.thread?.parentThreadId && this.family.has(p.thread.parentThreadId)) this.family.add(p.thread.id);
    if (p.item?.type === "collabAgentToolCall") for (const t of (p.item.receiverThreadIds ?? []) as string[]) this.family.add(t);
    if (method === "serverRequest/resolved") return this.resolved(String(p.requestId));
    if (method === "thread/started" && p.thread?.parentThreadId && this.family.has(p.thread.parentThreadId)) this.kidStarted(p.thread);
    // A subagent's thread: a task of the session's, with its own log.
    if (p.threadId != null && p.threadId !== this.thread) {
      if (method === "item/started" && p.item?.type === "fileChange") this.changing.set(p.item.id, p.item.changes ?? []);
      return this.kidNotification(String(p.threadId), method, p);
    }
    switch (method) {
      case "turn/started":
        this.turn = String(p.turn?.id ?? "");
        this.turns++;
        // Codex's questions belong to their turn: a later one leaves them,
        // once its first message has said whether it answers them.
        for (const q of this.pending.values()) if (q.asked && q.asked.turn !== this.turn) q.asked.stale = true;
        // A plan's question is answered by whatever starts the next turn.
        this.planned = "";
        this.closePlans();
        this.stopped = false;
        this.failed = "";
        return this.setWorking(true);
      case "turn/completed":
        this.retried();
        return this.turnEnded(p.turn ?? {});
      case "error":
        return this.errorSaid(p);
      case "warning":
      case "guardianWarning":
        return this.warn(String(p.message ?? ""));
      case "thread/queue/changed":
        return void this.showQueue();
      case "thread/settings/updated":
        return this.settingsSaid(p.threadSettings ?? {});
      case "configWarning":
      case "deprecationNotice":
        return this.warn([String(p.summary ?? ""), p.path ? `In ${p.path}.` : "", String(p.details ?? "")].filter((x) => x.trim()).join("\n\n"));
      case "mcpServer/startupStatus/updated":
        if (p.status === "failed") return this.warn(`MCP server ${p.name} did not start${p.error ? `: ${p.error}` : ""}`);
        return;
      case "model/rerouted":
        return this.warn(`This turn moved from ${p.fromModel} to ${p.toModel}${p.reason === "highRiskCyberActivity" ? ": Codex judged it high-risk cyber activity" : ""}.`);
      case "item/started":
        this.retried();
        return this.itemStarted(p.item ?? {});
      case "item/completed":
        this.retried();
        return this.itemCompleted(p.item ?? {});
      case "item/agentMessage/delta":
        this.retried();
        return this.delta(String(p.itemId), 1, String(p.delta ?? ""));
      case "item/plan/delta":
        this.retried();
        return this.delta(String(p.itemId), 1, String(p.delta ?? ""));
      case "item/reasoning/summaryTextDelta":
        this.retried();
        return this.delta(String(p.itemId), 2, String(p.delta ?? ""));
      case "item/commandExecution/outputDelta": {
        const id = this.callId(String(p.itemId));
        if (!this.model.state.live?.tools[id]) return;
        const all = (this.output.get(id) ?? "") + String(p.delta ?? "");
        this.output.set(id, all.length > 64 * 1024 ? all.slice(-32 * 1024) : all);
        const [out, cut] = tailText(all, 8 * 1024);
        return this.model.setTool(id, { status: 2, cancellable: true, turnId: this.turnId(), output: out, outputCut: cut });
      }
      case "thread/tokenUsage/updated":
        return this.usage(p.tokenUsage ?? {});
      case "turn/plan/updated": {
        // Codex's checklist (update_plan), as it stands.
        const steps = ((p.plan ?? []) as Item[]).map((x) => ({ text: String(x.step ?? ""), status: x.status === "completed" ? 3 : x.status === "inProgress" ? 2 : 1 }));
        return this.model.setPlans(steps.length ? [{ planId: "codex", steps }] : []);
      }
      case "thread/name/updated": {
        const name = String(p.threadName ?? "");
        if (name && name !== this.name) {
          this.name = name;
          this.model.infoChange({ name });
        }
        return;
      }
    }
    if (THREAD_GONE.has(method)) this.model.ended(1);
  }

  /** One of the app server's requests: an approval or a question. */
  onRequest(rpcId: number | string, method: string, p: Item): void {
    if (p.threadId !== undefined && !this.family.has(p.threadId)) return;
    const id = String(rpcId);
    const who = p.threadId && p.threadId !== this.thread ? "A subagent of Codex" : "Codex";
    switch (method) {
      case "item/commandExecution/requestApproval":
        return this.commandApproval(id, rpcId, p, who);
      case "item/fileChange/requestApproval":
        return this.fileApproval(id, rpcId, p, who);
      case "item/permissions/requestApproval":
        return this.permissions(id, rpcId, p, who);
      case "item/tool/requestUserInput":
        return this.form(id, rpcId, p, who);
      case "mcpServer/elicitation/request": {
        // An MCP server's form: shown, and answered at the computer.
        const what = p.message ?? p.request?.message ?? "asks for input";
        this.pending.set(id, { rpcId, answers: new Map() });
        this.model.request({ id, title: `MCP server ${p.serverName}: ${what}`, blocking: true, atComputer: true });
        this.notify(3, `MCP server ${p.serverName}: ${what}`);
        return this.state();
      }
    }
  }

  // Codex took an answer, from here or elsewhere: the request closes.
  private resolved(id: string): void {
    const p = this.pending.get(id);
    if (!p) return;
    this.pending.delete(id);
    if (p.answered !== undefined) this.model.closeRequest(id, p.answered === "" ? DISMISSED : ANSWERED, p.answered);
    else this.model.closeRequest(id, this.stopping ? WITHDRAWN : ANSWERED_OUTSIDE);
    this.state();
  }

  private turnEnded(t: Item): void {
    const status = String(t.status ?? "completed");
    this.stopped = status === "interrupted";
    this.failed = status === "failed" ? turnError(t) : "";
    this.stopping = false;
    // A turn stopped or failed takes its questions with it.
    if (this.stopped || this.failed) this.withdrawAsked((a) => a.turn === String(t.id ?? this.turn));
    // A call still going ends cancelled, a reply still streaming stopped.
    const tools = this.model.state.live?.tools ?? {};
    const open = Object.keys(tools).filter((id) => this.model.entry(id) && !this.model.entry(`${id}:r`));
    const at = BigInt(this.now());
    if (open.length) this.model.write(open.map((callId) => ({ id: `${callId}:r`, turnId: tools[callId].turnId, at, kind: { case: "result" as const, value: { callId, status: 5 } } })), { endTools: open });
    for (const id of Object.keys(this.model.state.live?.tools ?? {})) this.model.setTool(id, undefined);
    let told = false;
    for (const r of [...(this.model.state.live?.replies ?? [])]) told = this.closeReply(r.id, this.failed ? 5 : 3, this.failed) || told;
    // Codex's words for a failure are in the conversation, as the terminal
    // shows them: on the reply it cut, else on their own.
    if (this.failed && !told) this.model.write([{ id: this.id(`f.${t.id ?? this.turns}`), turnId: this.turnId(), at, kind: { case: "agent", value: { blocks: [], stopReason: 5, error: this.failed } } }]);
    if (this.failed) this.notify(2, `The turn failed: ${this.failed}`);
    else if (!this.stopped && this.lastReply && !this.model.state.queue?.entries.length) this.notify(1, this.lastReply);
    this.lastReply = "";
    // A plan written, as Codex's terminal asks: carry it out?
    if (status === "completed" && this.planned) this.offerPlan(String(t.id ?? this.turns), this.planned);
    this.planned = "";
    this.turn = "";
    this.setWorking(false);
  }

  private itemStarted(item: Item): void {
    if (item.type === "collabAgentToolCall") this.kidsOf(item);
    if (item.type === "fileChange") this.changing.set(item.id, item.changes ?? []);
    const call = toolOf(item);
    if (!call) return;
    const id = this.callId(item.id);
    if (this.model.entry(id)) return;
    this.model.write([this.callEntry(id, call, this.turnId(), BigInt(this.now()))]);
    this.model.setTool(id, { status: 2, cancellable: true, turnId: this.turnId() });
  }

  private itemCompleted(item: Item): void {
    if (item.type === "collabAgentToolCall") this.kidsOf(item);
    if (item.type === "subAgentActivity") this.kidActivity(item);
    switch (item.type) {
      case "userMessage":
        return this.userMessage(item);
      case "agentMessage":
        this.replyDone(item.id, item.text ? [{ kind: 1, text: String(item.text) }] : [], 1);
        if (Array.isArray(item.questions) && item.questions.length) this.asked(String(item.id), item.questions as Item[], this.turn);
        return;
      case "reasoning": {
        const text = reasoningText(item);
        return this.replyDone(item.id, text ? [{ kind: 2, text }] : [], 2);
      }
      case "plan": {
        // The plan of Codex's plan mode: a reply of its own, offered to
        // carry out when the turn ends.
        const text = String(item.text ?? "").trim();
        if (text) this.planned = text;
        return this.replyDone(item.id, text ? [{ kind: 1, text }] : [], 1);
      }
      case "contextCompaction":
        this.model.write([{ id: this.id(`k.${item.id}`), at: BigInt(this.now()), title: "Compacted", kind: { case: "compacted", value: { trigger: 1 } } }]);
        return;
      default: {
        const call = toolOf(item);
        if (!call) return;
        const id = this.callId(item.id);
        if (!this.model.entry(id)) this.model.write([this.callEntry(id, call, this.turnId(), BigInt(this.now()))]);
        this.output.delete(id);
        this.changing.delete(item.id);
        if (!this.model.entry(`${id}:r`)) this.model.write([this.resultEntry(id, item, this.turnId(), BigInt(this.now()))], { endTools: [id] });
        else this.model.setTool(id, undefined);
      }
    }
  }

  private callId(itemId: string): string {
    return this.id(`c.${itemId}`);
  }

  private replyId(itemId: string): string {
    return this.id(`a.${itemId}`);
  }

  private delta(itemId: string, kind: number, text: string): void {
    if (!text) return;
    const id = this.replyId(itemId);
    if (this.model.entry(id)) return;
    if (!this.model.reply(id)) this.model.setReply(id, { turnId: this.turnId(), at: BigInt(this.now()), kind: { case: "agent", value: { model: this.current?.id ?? "" } } });
    this.model.replyText(id, 0, text, kind);
  }

  // A message or a reasoning summary, whole: written, leaving Live.
  private replyDone(itemId: string, blocks: { kind: number; text: string }[], stopReason: number): void {
    const id = this.replyId(itemId);
    if (this.model.entry(id)) return;
    this.model.release(id);
    const live = this.model.reply(id);
    if (!blocks.length && live?.kind.case === "agent") blocks = live.kind.value.blocks.map((b) => ({ kind: b.kind, text: b.text }));
    if (!blocks.length) {
      if (live) this.model.setReply(id, undefined);
      return;
    }
    const cut = blocks.some((b) => cutText(b.text)[1]);
    const shown = blocks.map((b) => ({ kind: b.kind, text: cutText(b.text)[0] }));
    this.model.write([{ id, turnId: this.turnId(), at: live?.at ?? BigInt(this.now()), cut, kind: { case: "agent", value: { blocks: shown, model: this.current?.id ?? "", stopReason } } }], { endReply: id });
    const said = shown.filter((b) => b.kind === 1).map((b) => b.text).join("\n");
    if (said) {
      this.lastReply = said;
      this.model.infoChange({ latest: { from: 0, text: said.slice(0, 300), at: BigInt(this.now()) } });
    }
  }

  // A live reply that will not end on its own, written as it stands.
  // Whether it wrote one with the error.
  private closeReply(id: string, stopReason: number, error = ""): boolean {
    this.model.release(id);
    const r = this.model.reply(id);
    if (r?.kind.case === "agent" && r.kind.value.blocks.length) {
      const text = r.kind.value.blocks.some((b) => b.kind === 1);
      this.model.write([{ id: r.id, turnId: r.turnId, at: r.at, cut: r.cut, kind: { case: "agent", value: { blocks: r.kind.value.blocks.map((b) => ({ kind: b.kind, text: b.text })), model: r.kind.value.model, stopReason, error: text ? error : "" } } }], { endReply: r.id });
      return text && !!error;
    }
    if (r) this.model.setReply(r.id, undefined);
    return false;
  }

  // Codex's error: one it tries again after shows until the turn moves on;
  // one that ends the turn comes with the turn's end (turnEnded).
  private errorSaid(p: Item): void {
    const message = String(p.error?.message ?? "").trim();
    if (!message) return;
    if (p.willRetry) {
      if (message === this.retrying) return;
      this.retrying = message;
      return this.model.panels({ statuses: [{ key: "codex", text: `Codex: ${message}` }] });
    }
    if (!this.working) this.warn(message, "Codex error");
  }

  private retried(): void {
    if (!this.retrying) return;
    this.retrying = "";
    this.model.panels({});
  }

  // A warning of Codex's, in the conversation where the terminal prints it,
  // once a run.
  private warn(text: string, label = "Codex warning"): void {
    const said = text.trim();
    if (!said || this.warned.has(said) || !this.model) return;
    this.warned.add(said);
    this.model.write([{ id: this.id(`w${this.warnN++}`), turnId: this.working ? this.turnId() : "", at: BigInt(this.now()), ...this.cut(said, (x) => ({ kind: { case: "custom" as const, value: { label, markdown: x } } })) }]);
  }

  // A message to Codex: one sent from here carries who sent it.
  private userMessage(item: Item): void {
    let { text, attachments } = this.userContent(item.content);
    const replies = repliesOf(text);
    if (replies) {
      this.answeredAsked(replies);
      text = shownReply(replies);
    }
    this.withdrawAsked((a) => !!a.stale);
    if (!text && !attachments.length) return;
    const cid = String(item.clientId ?? "");
    const mine = this.queued.get(cid) ?? this.sent.shift();
    this.queued.delete(cid);
    const id = this.id(`u${this.userN++}`);
    const shown = mine?.attachments.length ? mine.attachments : attachments;
    this.model.write([{ id, turnId: this.turnId(), at: BigInt(this.now()), ...this.cut(text, (x) => ({ kind: { case: "user" as const, value: { text: x, attachments: shown, from: mine ? 2 : 1, client: mine?.client ?? "", idempotencyKey: mine?.key ?? "" } } })) }]);
    this.model.infoChange({ latest: { from: mine ? 2 : 1, text: previewText(text, shown), at: BigInt(this.now()) } });
  }

  // A user message's text, without the lines naming files, and what it sent.
  private userContent(content: Item[] = []): { text: string; attachments: Attachment[] } {
    const said = content.filter((c) => c.type === "text").map((c) => String(c.text ?? "")).join("\n");
    const { text, attachments: files } = splitAttachments(said);
    const paths = content.filter((c) => c.type === "localImage" && typeof c.path === "string").map((c) => String(c.path));
    const found = paths.map((p) => this.o.readPhoto?.(p));
    const photos = images(paths.map((p, i) => ({ mimeType: photoType(p), data: found[i] ?? new Uint8Array() })), (i) => (found[i] ? this.photoRef(paths[i]!) : ""));
    return { text: text.trim(), attachments: [...photos, ...files.map((f) => fileShown({ name: f.name, mimeType: f.mimeType, size: Number(f.size) }))] };
  }

  private photoRef(path: string): string {
    const ref = `photo:${path.slice(path.lastIndexOf("/") + 1)}`;
    this.photos.set(ref, path);
    return ref;
  }

  private cut<T>(text: string, make: (t: string) => T): T & { cut: boolean } {
    const [t, cut] = cutText(text);
    return { ...make(t), cut };
  }

  private callEntry(id: string, call: Call, turnId: string, at = 0n): MessageInitShape<typeof EntrySchema> {
    const input = JSON.stringify(call.input);
    const [i, inputCut] = cutText(input);
    return { id, turnId, at, kind: { case: "call", value: { name: call.name, kind: call.kind, summary: call.summary, input: i, inputCut, paths: call.paths } } };
  }

  private resultEntry(callId: string, item: Item, turnId: string, at = 0n): MessageInitShape<typeof EntrySchema> {
    const r = resultOf(item);
    const [output, outputCut] = cutText(r.text);
    return {
      id: `${callId}:r`, turnId, at,
      kind: { case: "result", value: { callId, status: r.status, output, outputCut, changes: r.changes, ...(r.exitCode !== undefined ? { exitCode: r.exitCode } : {}), ...(r.durationMs !== undefined ? { durationMs: BigInt(r.durationMs) } : {}) } },
    };
  }

  private usage(u: Item): void {
    const last = u.last ?? {};
    const total = u.total ?? {};
    this.tokens = {
      inputTokens: BigInt(total.inputTokens ?? 0),
      outputTokens: BigInt(total.outputTokens ?? 0),
      cacheReadTokens: BigInt(total.cachedInputTokens ?? 0),
      cacheWriteTokens: 0n,
    };
    const tokens = Number(last.inputTokens ?? 0) + Number(last.outputTokens ?? 0);
    const window = Number(u.modelContextWindow ?? this.current?.contextWindow ?? 0);
    this.model.usage({ contextTokens: BigInt(tokens), contextWindow: BigInt(window), wholeSession: true, ...this.tokens });
    this.model.infoChange({ contextPercent: window ? Math.min(100, Math.round((tokens / window) * 100)) : 0 });
  }

  private setWorking(on: boolean): void {
    this.working = on;
    this.state();
    this.actions();
  }

  private state(): void {
    const open = this.model.state.requests.filter((r) => r.blocking);
    const state = open.length
      ? { status: 3, waitingFor: open[0].atComputer ? 2 : 1, waitingText: open[0].title, turn: this.working }
      : this.working
        ? { status: 2 }
        : { status: 1, stopReason: this.turns ? (this.stopped ? 2 : this.failed ? 3 : 1) : 0, error: this.failed };
    this.model.infoChange({ state, openRequests: this.model.state.requests.length });
  }

  private settings(): void {
    const efforts = this.current?.efforts?.length ? this.current.efforts : EFFORTS;
    this.model.settings({
      settings: [
        {
          id: "model", name: "Model", category: 1, scope: 1, kind: 1, known: !!this.current, current: this.current?.id ?? "",
          values: this.models.map((m) => ({ id: m.id, label: m.name, reasoning: m.reasoning, contextWindow: BigInt(m.contextWindow), images: m.input.includes("image") })),
        },
        { id: "effort", name: "Effort", category: 2, scope: 1, kind: 1, known: this.effort !== "", current: this.effort, values: efforts.map((id) => ({ id, label: id })) },
        { id: "mode", name: "Mode", category: 3, scope: 1, kind: 1, known: this.mode !== "", current: this.mode, values: [{ id: "default", label: "Default" }, { id: "plan", label: "Plan" }] },
      ],
    });
  }

  private actions(): void {
    const info = this.model.state.info;
    this.model.actions({
      actions: [
        { id: "stop", label: "Stop", available: this.working, unavailableReason: this.working ? "" : "nothing is running" },
        { id: "compact", label: "Compact", available: !this.working, unavailableReason: this.working ? "stop the turn first" : "" },
        { id: "clear", label: "New chat", available: !this.working, unavailableReason: this.working ? "stop the turn first" : "" },
        { id: "quit", label: "Quit Codex", available: !this.working, unavailableReason: this.working ? "stop the turn first" : "" },
        { id: "rename", label: "Rename", available: true, takes: [2] },
        { id: "copy", label: "Copy last reply", available: true },
        // Codex's thread/revert: back to before a prompt. Files stay as they are.
        { id: "rewind", label: "Rewind", available: !this.working, unavailableReason: this.working ? "stop the turn first" : "", takes: [1] },
        { id: "mute", label: "Mute", available: !info?.muted },
        { id: "unmute", label: "Unmute", available: !!info?.muted },
        { id: "pin", label: "Pin", available: true },
        { id: "unpin", label: "Unpin", available: !!info?.pinned },
        { id: "hide", label: "Hide", available: !info?.hidden },
        { id: "unhide", label: "Unhide", available: !!info?.hidden },
      ],
    });
  }

  private mark(change: Marks): void {
    const i = this.model.state.info;
    try {
      this.o.marks?.write(this.model.sessionId, { muted: !!i?.muted, pinned: i?.pinned ?? 0, hidden: !!i?.hidden, ...change });
    } catch (e) {
      throw new Refused(FAILED, `could not keep it: ${e instanceof Error ? e.message : String(e)}`);
    }
    this.model.infoChange(change);
    this.actions();
  }

  private notify(kind: number, text: string): void {
    this.noticeNumber = nextNumber(this.noticeNumber, this.now());
    this.model.infoChange({ notice: { number: this.noticeNumber, kind, text: noticeText(plainText(text)) } });
  }

  // --- Codex's requests --------------------------------------------------------

  private ask(id: string, rpcId: number | string, title: string, notice: string, kind: MessageInitShape<typeof RequestSchema>["kind"], answers: Map<string, unknown>, text = ""): void {
    this.pending.set(id, { rpcId, answers });
    this.model.request({ id, title, text, blocking: true, kind });
    this.notify(kind?.case === "form" ? 3 : 4, notice);
    this.state();
  }

  private commandApproval(id: string, rpcId: number | string, p: Item, who: string): void {
    const decide = (decision: unknown) => ({ decision });
    const kind = p.kind ?? "command";
    const net = p.networkApprovalContext;
    const command = String(p.command ?? (kind === "writeStdin" ? "a running command" : "a command"));
    const answers = new Map<string, unknown>([["yes", decide("accept")]]);
    const options = [opt("yes", "Yes", 1)];
    if (kind !== "humanCommand") {
      answers.set("session", decide("acceptForSession"));
      options.push(opt("session", "Yes, for this session", 2));
      const rule = p.proposedExecpolicyAmendment as string[] | undefined;
      if (rule?.length) {
        answers.set("rule", decide({ acceptWithExecpolicyAmendment: { execpolicy_amendment: rule } }));
        options.push(opt("rule", `Yes, and don't ask again for commands that start with: ${rule.join(" ")}`, 3, { rule: rule.join(" ") }));
      }
      ((p.proposedNetworkPolicyAmendments ?? []) as { action: string; host: string }[]).forEach((a, i) => {
        answers.set(`net${i}`, decide({ applyNetworkPolicyAmendment: { network_policy_amendment: a } }));
        options.push(opt(`net${i}`, `${a.action === "deny" ? "Always block" : "Always allow"} ${a.host}`, a.action === "deny" ? 5 : 3, { rule: a.host }));
      });
    }
    answers.set("no", decide("decline"));
    answers.set("stop", decide("cancel"));
    options.push(opt("no", "No, carry on", 4), opt("stop", "No, and stop", 6));
    const title = kind === "writeStdin" ? `Allow ${who} to type into a command?` : net ? `Allow ${who} to reach ${net.host}?` : `Allow ${who} to run a command?`;
    this.ask(id, rpcId, title, `${title} ${command}`, { case: "permission", value: { subject: net ? 3 : 1, target: net ? `${net.host} (${net.protocol})` : command, folder: String(p.cwd ?? ""), reason: String(p.reason ?? ""), options } }, answers);
  }

  private fileApproval(id: string, rpcId: number | string, p: Item, who: string): void {
    const decide = (decision: unknown) => ({ decision });
    const changes = (this.changing.get(p.itemId) ?? []).map(changeOf);
    const paths = changes.map((c) => c.path);
    const answers = new Map<string, unknown>([["yes", decide("accept")], ["session", decide("acceptForSession")], ["no", decide("decline")], ["stop", decide("cancel")]]);
    const options = [opt("yes", "Yes", 1), opt("session", "Yes, for this session", 2), opt("no", "No, carry on", 4), opt("stop", "No, and stop", 6)];
    const title = `Allow ${who} to change ${paths.length === 1 ? "a file" : paths.length ? `${paths.length} files` : "files"}?`;
    this.ask(id, rpcId, title, `${title} ${paths.join(", ")}`, { case: "permission", value: { subject: 2, target: paths.join(", "), reason: String(p.reason ?? ""), changes, options } }, answers);
  }

  private permissions(id: string, rpcId: number | string, p: Item, who: string): void {
    const asked = p.permissions ?? {};
    const what = [
      ...((asked.fileSystem?.write ?? asked.fileSystem?.writableRoots ?? []) as string[]).map((r) => `write ${r}`),
      ...((asked.fileSystem?.read ?? asked.fileSystem?.readableRoots ?? []) as string[]).map((r) => `read ${r}`),
      ...(asked.network ? ["network access"] : []),
    ];
    const answers = new Map<string, unknown>([["turn", { permissions: asked, scope: "turn" }], ["session", { permissions: asked, scope: "session" }], ["no", { permissions: {} }]]);
    const options = [opt("turn", "Allow for this turn", 1), opt("session", "Allow for this session", 2), opt("no", "No", 4)];
    const title = `${who} asks for more access`;
    this.ask(id, rpcId, title, `${title}: ${what.join(", ")}`, { case: "permission", value: { subject: 4, target: what.join(", "), reason: String(p.reason ?? ""), options } }, answers);
  }

  // Codex's questions to the person (request_user_input), asked together.
  private form(id: string, rpcId: number | string, p: Item, who: string): void {
    const qs = (p.questions ?? []) as Q[];
    this.pending.set(id, { rpcId, answers: new Map(), questions: qs });
    const first = qs[0]?.question ?? `${who} has a question`;
    this.model.request({
      id, title: first, blocking: true,
      kind: {
        case: "form",
        value: { questions: formQuestions(qs) },
      },
    });
    this.notify(3, first);
    this.state();
  }

  // Questions Codex asked in its reply (request_user_input_async): open
  // until a message answers them, from here or from its terminal.
  private asked(itemId: string, all: Item[], turn: string, open = all.map((_, n) => n)): void {
    const questions: Q[] = open.map((n) => {
      const q = all[n] ?? {};
      const options = Array.isArray(q.options) ? (q.options as unknown[]).map((o) => ({ label: String(o), description: "" })) : null;
      return { id: String(n), header: "", question: String(q.title ?? q.question ?? ""), isOther: true, options };
    });
    const id = this.id(`q.${itemId}.${open.join("-")}`);
    if (this.pending.has(id)) return;
    this.pending.set(id, { rpcId: "", answers: new Map(), questions, asked: { itemId, turn, open, all } });
    const first = questions[0]?.question || "Codex has a question";
    this.model.request({ id, title: first, blocking: true, kind: { case: "form", value: { questions: formQuestions(questions) } } });
    this.notify(3, first);
    this.state();
  }

  // Answers in a message, from here or from Codex's terminal: the questions
  // they answer close; those of the same reply left unanswered stay open.
  private answeredAsked(replies: { itemId: string; n: number }[]): void {
    for (const [id, p] of [...this.pending]) {
      const a = p.asked;
      if (!a) continue;
      const left = a.open.filter((n) => !replies.some((r) => r.itemId === a.itemId && r.n === n));
      if (left.length === a.open.length) continue;
      this.pending.delete(id);
      this.model.closeRequest(id, p.answered !== undefined ? ANSWERED : ANSWERED_OUTSIDE, p.answered);
      if (left.length) this.asked(a.itemId, a.all, a.turn, left);
    }
    this.state();
  }

  private closePlans(): void {
    for (const [id, p] of [...this.pending]) {
      if (!p.plan) continue;
      this.pending.delete(id);
      this.model.closeRequest(id, ANSWERED_OUTSIDE);
    }
  }

  private withdrawAsked(which: (a: Asked) => boolean): void {
    let any = false;
    for (const [id, p] of [...this.pending]) {
      if (!p.asked || !which(p.asked)) continue;
      this.pending.delete(id);
      this.model.closeRequest(id, WITHDRAWN);
      any = true;
    }
    if (any) this.state();
  }

  // The answer Codex takes for a client's.
  private decide(r: Request, a: { optionId: string; reply: string; fields: { questionId: string; optionIds: string[]; text: string; note: string }[]; dismiss: boolean }): { pending: Pending; result: unknown; stop: boolean } {
    const p = this.pending.get(r.id);
    if (!p) throw new Refused(GONE, "that question is no longer open");
    if (p.questions) {
      if (a.dismiss) return { pending: p, result: { answers: {} }, stop: !p.asked };
      const answers: Record<string, { answers: string[] }> = {};
      p.questions.forEach((q, i) => {
        const f = a.fields.find((x) => x.questionId === `q${i}`);
        const labels = (f?.optionIds ?? []).map((o) => (/^o(0|[1-9]\d*)$/.test(o) ? q.options?.[Number(o.slice(1))]?.label : undefined));
        if (labels.some((l) => l === undefined)) throw new Refused(INVALID, `no such choice for "${q.question}"`);
        if (labels.length + (f?.text.trim() ? 1 : 0) > 1) throw new Refused(INVALID, `"${q.question}" takes one answer`);
        const answer = labels[0] ?? f?.text.trim() ?? "";
        if (!answer) throw new Refused(INVALID, `"${q.question}" has no answer`);
        answers[q.id] = { answers: [answer] };
      });
      return { pending: p, result: { answers }, stop: false };
    }
    if (a.dismiss) {
      const stop = p.answers.get("stop") ?? p.answers.get("no");
      if (stop === undefined) throw new Refused(NOT_OFFERED, "this is answered at the computer");
      return { pending: p, result: stop, stop: p.answers.has("stop") };
    }
    const result = p.answers.get(a.optionId);
    if (result === undefined) throw new Refused(INVALID, "no such choice");
    return { pending: p, result, stop: a.optionId === "stop" };
  }

  /** The model, effort and mode a resume of the thread answered with. */
  resumedWith(r: Item): void {
    this.settingsSaid({ model: r.model, effort: r.reasoningEffort, collaborationMode: r.collaborationMode });
  }

  // The thread's model, effort and mode as Codex now has them, whoever set them.
  private settingsSaid(t: Item): void {
    const model = this.models.find((m) => m.id === t.model);
    const effort = EFFORTS.includes(t.effort) ? String(t.effort) : this.effort;
    const mode = modeOf(t.collaborationMode) || this.mode;
    if (model === undefined && effort === this.effort && mode === this.mode) return;
    if (model && model !== this.current) {
      this.current = model;
      this.model.infoChange({ modelLabel: model.name });
    }
    this.effort = effort;
    this.mode = mode;
    this.settings();
  }

  // --- turns, the queue and commands -------------------------------------------

  // A turn/start's params: the model, effort and mode set from here.
  private startParams(input: Item[]): Item {
    return {
      threadId: this.thread,
      input,
      ...(this.current ? { model: this.current.id } : {}),
      ...(this.effort ? { effort: this.effort } : {}),
      ...(this.mode ? { collaborationMode: { mode: this.mode, settings: { model: this.current?.id ?? "", reasoning_effort: this.effort || null, developer_instructions: null } } } : {}),
    };
  }

  // Codex's queue for the thread, from whichever client queued each.
  private async showQueue(): Promise<void> {
    let page: Item;
    try {
      page = await this.o.rpc("thread/queue/list", { threadId: this.thread });
    } catch {
      return;
    }
    const entries = ((page.data ?? []) as Item[]).map((q) => {
      const mine = this.queued.get(String(q.clientUserMessageId ?? ""));
      const text = ((q.input ?? []) as Item[]).filter((x) => x.type === "text").map((x) => String(x.text ?? "")).join("\n");
      return { id: String(q.id), text: this.userContent(q.input).text || text, delivery: 3, editable: false, client: mine?.client ?? "" };
    });
    this.model.queue({ entries, complete: !page.nextCursor });
  }

  /** Codex's commands as PiRC offers them: its own, then the folder's skills. */
  listCommands(): void {
    if (!this.model) return;
    this.model.commands({
      commands: [...ownCommands(), ...this.skills].map((c) => ({ name: c.name, description: c.description, kind: c.kind, argumentHint: c.argumentHint ?? "", atComputer: !!c.atComputer, action: c.action ?? "", setting: c.setting ?? "" })),
    });
  }

  /** The skills Codex's app server has for the session's folder. */
  async refreshSkills(): Promise<void> {
    const folder = this.model?.state.info?.folder ?? "";
    try {
      this.skills = skillCommands(await this.o.rpc("skills/list", folder ? { cwds: [folder] } : {}));
    } catch {
      // None, then: the commands are listed without.
    }
    this.listCommands();
  }

  private async runCommand(name: string, text: string, files: boolean, client: string, key: string): Promise<void> {
    if (files) throw new Refused(INVALID, "a command takes no files");
    const c = ownCommands().find((x) => x.name === name) ?? this.skills.find((x) => x.name === name);
    if (!c) throw new Refused(INVALID, `Codex has no /${name} command`);
    if (c.atComputer || c.action || c.setting) throw new Refused(NOT_OFFERED, `/${name} runs in Codex's terminal: use it there`);
    const arg = text.trim();
    if (this.working) throw new Refused(BUSY, `Codex is working: /${name} once the turn ends`);
    const mine = { client, key, attachments: [] as Attachment[] };
    let input: Item[];
    if (name === "review") {
      await this.o.rpc("review/start", { threadId: this.thread, target: arg ? { type: "custom", instructions: arg } : { type: "uncommittedChanges" } });
      return;
    }
    if (name === "plan") {
      this.mode = "plan";
      this.settings();
      if (!arg) return;
      input = [{ type: "text", text: arg, text_elements: [] }];
    } else if (c.kind === 3 && c.path) {
      // A skill, as Codex's terminal sends one: named in the text, and its file.
      input = [{ type: "text", text: `$${name}${arg ? ` ${arg}` : ""}`, text_elements: [] }, { type: "skill", name, path: c.path }];
    } else throw new Refused(NOT_OFFERED, `/${name} runs in Codex's terminal: use it there`);
    this.sent.push(mine);
    try {
      await this.o.rpc("turn/start", this.startParams(input));
    } catch (e) {
      this.sent = this.sent.filter((x) => x !== mine);
      throw e;
    }
  }

  // --- Codex's terminal ----------------------------------------------------------

  // Types /new or /exit into the terminal that shows the session, as the
  // person would: only while no turn runs and nothing is typed there.
  private async typeCommand(what: "clear" | "quit"): Promise<void> {
    if (this.working) throw new Refused(BUSY, "Codex is working: stop the turn first");
    const t = await this.o.terminal?.();
    if (typeof t === "string") throw new Refused(NOT_OFFERED, t);
    if (!t) {
      // No terminal shows it: the session runs in Codex's server alone,
      // and quitting it is ending it here.
      // A new chat is started there, as the terminal's /new would.
      if (what === "quit") return this.o.end?.(1);
      return this.startChat();
    }
    const screen = await t.screen();
    if (screen === undefined) throw new Refused(GONE, "Codex's terminal has gone");
    const empty = composerEmpty(screen);
    if (empty === false) throw new Refused(BUSY, "something is typed in Codex's terminal and not sent: send or clear it there first");
    if (empty === undefined) throw new Refused(BUSY, "Codex's terminal shows a menu or a dialog: close it there first");
    this.typed = { what, at: this.now() };
    await t.type(what === "quit" ? "/exit" : "/new");
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    if (what === "quit") {
      for (let i = 0; i < 50 && t.alive(); i++) await sleep(100);
      this.typed = undefined;
      if (t.alive()) throw new Refused(FAILED, "Codex's terminal did not exit: quit it there");
      return this.o.end?.(1);
    }
    // In a git repository Codex asks where the new chat runs: here, as a
    // new chat in the same session's place.
    for (let i = 0; i < 30 && this.typed; i++) {
      const s = await t.screen();
      if (s && /Where should the new conversation run\?/.test(s)) {
        if (/›\s*1\.\s*Use current/.test(s)) await t.key("enter");
        else throw new Refused(FAILED, "Codex asks where the new chat runs: answer it there");
        return;
      }
      await sleep(100);
    }
  }

  // Chooses "Yes, clear context and implement" in the plan question Codex's
  // terminal shows: Codex starts a new chat with the plan, which then takes
  // this session's place (newChat).
  // With no terminal, Codex's server starts it, with the plan.
  private async freshFromPlan(plan: string): Promise<void> {
    if (this.working) throw new Refused(BUSY, "Codex is working");
    const t = await this.o.terminal?.();
    if (typeof t === "string") throw new Refused(NOT_OFFERED, t);
    if (!t) return this.startChat(plan, "default");
    const screen = (await t.screen()) ?? "";
    const n = /(\d)\.\s+Yes, clear context and implement/.exec(screen)?.[1];
    if (!n) throw new Refused(NOT_OFFERED, "Codex's terminal does not show its plan question: answer it there");
    this.typed = { what: "clear", at: this.now() };
    await t.type(n, false);
    await new Promise((r) => setTimeout(r, 400));
    if (/Yes, clear context and implement/.test((await t.screen()) ?? "")) await t.key("enter");
  }

  /**
   * The terminal's "Implement this plan?", while it shows it: a choice is
   * typed as its number there, and Codex carries it out as when chosen in
   * the terminal; none (a prompt with words instead, or put aside) closes
   * it with Esc. Whether the terminal took the choice.
   */
  private async planAnsweredThere(choice: "implement" | "stay" | undefined): Promise<boolean> {
    const t = await this.o.terminal?.();
    if (!t || typeof t === "string") return false;
    const screen = (await t.screen()) ?? "";
    if (!/Implement this plan\?/.test(screen)) return false;
    const label = choice === "implement" ? "Yes, implement this plan" : choice === "stay" ? "No, stay in Plan mode" : undefined;
    const n = label ? new RegExp(`(\\d)\\.\\s+${label}`).exec(screen)?.[1] : undefined;
    if (n) {
      await t.type(n, false);
      await new Promise((r) => setTimeout(r, 400));
      if (/Implement this plan\?/.test((await t.screen()) ?? "")) await t.key("enter");
    } else {
      await t.key("escape");
    }
    await new Promise((r) => setTimeout(r, 300));
    return !!n && !/Implement this plan\?/.test((await t.screen()) ?? "");
  }

  // A new chat in Codex's server, with this session's model, effort and
  // mode (or the one given), to take its place once started (newChat).
  private async startChat(plan?: string, mode = this.mode): Promise<void> {
    if (!this.o.startChat) throw new Refused(NOT_OFFERED, "no Codex terminal shows this session: start a new chat in one");
    this.typed = { what: "clear", at: this.now() };
    try {
      await this.o.startChat({
        ...(this.current ? { model: this.current.id } : {}),
        ...(this.effort ? { effort: this.effort } : {}),
        ...(mode ? { collaborationMode: { mode, settings: { model: this.current?.id ?? "", reasoning_effort: this.effort || null, developer_instructions: null } } } : {}),
        ...(plan ? { plan } : {}),
      });
    } catch (e) {
      this.typed = undefined;
      throw new Refused(FAILED, `Codex did not start the new chat: ${(e as Error).message}`);
    }
  }

  /**
   * A new thread of Codex's started: whether it is the new chat typed from
   * here (/new), in this session's folder, which then takes its place.
   */
  newChat(cwd: string): boolean {
    const t = this.typed;
    if (t?.what !== "clear" || this.now() - t.at > 30_000 || cwd !== (this.model.state.info?.folder ?? "")) return false;
    this.typed = undefined;
    return true;
  }

  // --- background terminals -----------------------------------------------------

  /**
   * Codex's background terminals of the session and its subagents, as
   * tasks: the bridge asks every few seconds while a turn runs or any are
   * known (Codex says nothing when one starts or ends).
   */
  async lookAtTerminals(): Promise<void> {
    if (this.looking || !this.model) return;
    if (this.lookedOnce && !this.working && !this.terminals.size && ![...this.kids.values()].some((k) => !k.endedAt)) return;
    this.looking = true;
    this.lookedOnce = true;
    try {
      const seen = new Set<string>();
      for (const thread of [this.thread, ...this.kids.keys()]) {
        let page: Item;
        try {
          page = await this.o.rpc("thread/backgroundTerminals/list", { threadId: thread });
        } catch {
          continue;
        }
        for (const t of (page.data ?? []) as Item[]) {
          const id = `bg.${thread}.${t.processId}`;
          seen.add(id);
          if (this.terminals.has(id)) continue;
          this.terminals.set(id, { thread, process: String(t.processId), command: String(t.command ?? ""), cwd: String(t.cwd ?? ""), startedAt: this.now(), stopping: false });
          this.writeTerminal(id);
        }
      }
      for (const [id, t] of this.terminals) {
        if (seen.has(id)) continue;
        this.terminals.delete(id);
        this.writeTerminal(id, t, t.stopping ? 2 : 1);
      }
    } finally {
      this.looking = false;
    }
  }

  private writeTerminal(id: string, t = this.terminals.get(id)!, stopReason = 0): void {
    const [cut] = cutText(t.command);
    this.model.child({
      id,
      parentId: t.thread === this.thread ? "" : t.thread,
      kind: 3,
      title: cut.split("\n")[0]!.slice(0, 200),
      detail: t.cwd,
      task: cut,
      state: stopReason ? { status: 1, stopReason } : { status: 2 },
      canStop: !stopReason,
      startedAt: BigInt(t.startedAt),
      endedAt: stopReason ? BigInt(this.now()) : 0n,
    });
  }

  private async stopTerminal(id: string): Promise<void> {
    const t = this.terminals.get(id);
    if (!t) throw new Refused(GONE, "that command has ended");
    t.stopping = true;
    let r: Item;
    try {
      r = await this.o.rpc("thread/backgroundTerminals/terminate", { threadId: t.thread, processId: t.process });
    } catch (e) {
      t.stopping = false;
      throw e;
    }
    if (!r?.terminated) {
      t.stopping = false;
      throw new Refused(GONE, "Codex no longer runs that command");
    }
    await this.lookAtTerminals();
  }

  // --- subagents -----------------------------------------------------------------

  // Codex's spawn calls name the subagents' threads, with what each was
  // asked and how each stands.
  private kidsOf(item: Item): void {
    for (const id of (item.receiverThreadIds ?? []) as string[]) {
      this.family.add(id);
      let k = this.kids.get(id);
      if (!k && item.tool !== "spawnAgent") continue;
      if (!k) {
        k = { title: "Subagent", detail: "", task: String(item.prompt ?? ""), model: String(item.model ?? ""), turn: "", startedAt: this.now(), endedAt: 0, stopReason: 0, error: "", stopping: false };
        this.kids.set(id, k);
      }
      const st = (item.agentsStates ?? {})[id] as Item | undefined;
      if (st?.status && !["pendingInit", "running"].includes(st.status) && !k.endedAt) {
        k.endedAt = this.now();
        k.stopReason = st.status === "completed" ? 1 : st.status === "interrupted" || st.status === "shutdown" ? 2 : 3;
        k.error = st.status === "errored" ? String(st.message ?? "") : "";
      } else if (st?.status === "running" && k.endedAt) {
        k.endedAt = 0;
        k.stopReason = 0;
      }
      this.writeKid(id);
    }
  }

  // Codex's own account of a subagent (multi-agent v2): started, and how it
  // ended; its path ("/root/<task name>") names it.
  private kidActivity(item: Item): void {
    const id = String(item.agentThreadId ?? "");
    if (!id) return;
    this.family.add(id);
    let k = this.kids.get(id);
    if (!k) {
      k = { title: "Subagent", detail: "", task: "", model: String(item.model ?? ""), turn: "", startedAt: this.now(), endedAt: 0, stopReason: 0, error: "", stopping: false };
      this.kids.set(id, k);
    }
    const name = String(item.agentPath ?? "").split("/").filter(Boolean).at(-1);
    if (name && k.title === "Subagent") k.title = name.replace(/_/g, " ");
    if (item.kind === "completed" || item.kind === "interrupted") {
      k.endedAt ||= this.now();
      k.stopReason ||= item.kind === "completed" ? 1 : 2;
      k.turn = "";
    }
    this.writeKid(id);
  }

  private kidStarted(t: Item): void {
    const id = String(t.id ?? "");
    if (!id) return;
    this.family.add(id);
    const k = this.kids.get(id) ?? { title: "Subagent", detail: "", task: "", model: String(t.model ?? ""), turn: "", startedAt: this.now(), endedAt: 0, stopReason: 0, error: "", stopping: false };
    const name = String(t.agentNickname ?? "") || String(t.agentRole ?? "");
    if (name) k.title = name;
    if (t.agentRole) k.detail = String(t.agentRole);
    this.kids.set(id, k);
    this.writeKid(id);
  }

  private kidNotification(id: string, method: string, p: Item): void {
    const k = this.kids.get(id);
    if (!k) return;
    switch (method) {
      case "turn/started":
        k.turn = String(p.turn?.id ?? "");
        k.endedAt = 0;
        k.stopReason = 0;
        k.error = "";
        return this.writeKid(id);
      case "turn/completed": {
        const st = String(p.turn?.status ?? "completed");
        k.turn = "";
        k.endedAt = this.now();
        k.stopReason = st === "interrupted" || k.stopping ? 2 : st === "failed" ? 3 : 1;
        k.error = st === "failed" ? turnError(p.turn ?? {}) : "";
        k.stopping = false;
        return this.writeKid(id);
      }
      case "item/completed":
        return this.kidItem(id, p.item ?? {});
    }
  }

  // A subagent's item, in its own log once done.
  private kidItem(kid: string, item: Item): void {
    const base = this.id(`k.${kid}.${item.id}`);
    if (this.model.entry(base) || this.model.entry(`${base}:r`)) return;
    const at = BigInt(this.now());
    const out: MessageInitShape<typeof EntrySchema>[] = [];
    if (item.type === "userMessage") {
      const { text } = this.userContent(item.content);
      const [t, cut] = cutText(text);
      out.push({ id: base, at, cut, kind: { case: "user", value: { text: t, from: 4 } } });
    } else if (item.type === "agentMessage") {
      const [t] = cutText(String(item.text ?? ""));
      if (t) out.push({ id: base, at, kind: { case: "agent", value: { blocks: [{ kind: 1, text: t }], stopReason: 1 } } });
    } else if (item.type === "reasoning") {
      const text = reasoningText(item);
      if (text) out.push({ id: base, at, kind: { case: "agent", value: { blocks: [{ kind: 2, text: cutText(text)[0] }], stopReason: 1 } } });
    } else {
      const call = toolOf(item);
      if (!call) return;
      out.push(this.callEntry(base, call, "", at), this.resultEntry(base, item, "", at));
    }
    if (out.length) this.model.write(out, { childId: kid });
  }

  private writeKid(id: string): void {
    const k = this.kids.get(id)!;
    this.model.child({
      id,
      kind: 1,
      title: k.title,
      detail: k.detail,
      task: k.task.slice(0, 16 * 1024),
      model: k.model,
      state: k.endedAt ? { status: 1, stopReason: k.stopReason, error: k.error } : { status: 2 },
      canStop: !k.endedAt && !!k.turn,
      hasEntries: true,
      startedAt: BigInt(k.startedAt),
      endedAt: BigInt(k.endedAt),
    });
  }

  // Stops a subagent's turn, as Codex's own interruptAgent does.
  private async stopKid(id: string): Promise<void> {
    const k = this.kids.get(id);
    if (!k) throw new Refused(GONE, "that task has ended");
    if (k.endedAt || !k.turn) throw new Refused(GONE, "that subagent is not working");
    k.stopping = true;
    try {
      await this.o.rpc("turn/interrupt", { threadId: id, turnId: k.turn });
    } catch (e) {
      k.stopping = false;
      throw e;
    }
  }

  // --- clients' commands --------------------------------------------------------

  private handler(): Handler {
    const rpc = (method: string, params: object) => this.o.rpc(method, params);
    return {
      other: async (c) => {
        if (c.body.case === "child") {
          const { childId, change } = c.body.value;
          if (change !== 1) throw new Refused(NOT_OFFERED, "a Codex subagent is told things by Codex, not from here");
          return childId.startsWith("bg.") ? this.stopTerminal(childId) : this.stopKid(childId);
        }
        const { ref, offset } = bytesAsked(c);
        const path = this.photos.get(ref);
        return bytesReply(path ? this.o.readPhoto?.(path) : undefined, path ? photoType(path) : "", offset);
      },
      prompt: async (p, client, key) => {
        // One of Codex's commands that runs here (an action's or a
        // setting's is run as that by the session).
        if (p.command) return this.runCommand(p.command, p.text, p.attachments.length > 0, client, key);
        const photos = p.attachments.filter((at) => at.mediaType.startsWith("image/") && !at.path);
        const others = p.attachments.filter((at) => !at.mediaType.startsWith("image/") || at.path);
        if (others.length && !this.o.saveFile) throw new Refused(NOT_OFFERED, "Codex takes photos only here");
        if (!p.text.trim() && !p.attachments.length) throw new Refused(INVALID, "an empty prompt");
        if (p.delivery > 3) throw new Refused(NOT_OFFERED, "Codex takes a prompt now, into the turn under way, or after it");
        const steer = p.delivery === 2;
        const later = p.delivery === 3 && this.working;
        if (this.working && !steer && !later) throw new Refused(BUSY, "Codex is working: steer, queue it for after the turn, or wait for the turn to end");
        let files: Saved[];
        try {
          files = others.map((at) => this.o.saveFile!(this.model.sessionId, client, at));
        } catch (e) {
          throw new Refused(INVALID, e instanceof Error ? e.message : String(e));
        }
        const paths = photos.map((at) => this.o.savePhoto(this.model.sessionId, at.inline, at.mediaType));
        const text = withAttachments(p.text.trim(), files);
        const input = [...(text ? [{ type: "text", text, text_elements: [] }] : []), ...paths.map((path) => ({ type: "localImage", path }))];
        const shown = [...images(photos.map((a) => ({ mimeType: a.mediaType, data: a.inline })), (i) => this.photoRef(paths[i]!)), ...files.map(fileShown)];
        const mine = { client, key, attachments: shown };
        if (later) {
          // Held here, and sent as the turn ends, as Codex's terminal queues one.
          // Into Codex's own queue, which runs it once the turn ends, as
          // its terminal's queue does.
          const cid = `pirc-${this.o.version}-${this.now()}-${this.queueN++}`;
          this.queued.set(cid, mine);
          try {
            await rpc("thread/queue/add", { threadId: this.thread, clientUserMessageId: cid, input });
          } catch (e) {
            this.queued.delete(cid);
            throw e;
          }
          return void this.showQueue();
        }
        this.sent.push(mine);
        try {
          if (this.working && this.turn) await rpc("turn/steer", { threadId: this.thread, expectedTurnId: this.turn, input });
          else await rpc("turn/start", this.startParams(input));
        } catch (e) {
          this.sent = this.sent.filter((x) => x !== mine);
          throw e;
        }
      },
      answer: async (a, r, client) => {
        const plan = this.pending.get(r.id);
        if (plan?.plan) {
          // Carried out as Codex's terminal does: "Implement the plan." in
          // Default mode; words go as a prompt, still planning.
          if (!a.dismiss && a.optionId === "fresh") {
            await this.freshFromPlan(plan.text ?? "");
            this.pending.delete(r.id);
            this.model.closeRequest(r.id, ANSWERED, client);
            this.state();
            return;
          }
          const go = !a.dismiss && a.optionId === "implement";
          const said = !a.dismiss && !a.optionId ? a.reply.trim() : "";
          if (!a.dismiss && !go && a.optionId !== "stay" && !said) throw new Refused(INVALID, "no such choice");
          if (this.working) throw new Refused(BUSY, "Codex is working");
          this.pending.delete(r.id);
          this.model.closeRequest(r.id, a.dismiss ? DISMISSED : ANSWERED, a.dismiss ? "" : client);
          this.state();
          const mine = { client, key: "", attachments: [] };
          if (go) this.sent.push(mine);
          // The terminal's own question, answered there when it shows it.
          // Put aside here, it stays open there. Should typing fail, the
          // app server carries the choice out, as with no terminal.
          const there = !a.dismiss && await this.planAnsweredThere(go ? "implement" : said ? undefined : "stay").catch(() => false);
          if (go && this.mode) {
            this.mode = "default";
            this.settings();
          }
          if (there && go) return;
          if (go) this.sent = this.sent.filter((x) => x !== mine);
          if (!go && !said) return;
          this.sent.push(mine);
          const mode = go ? { collaborationMode: { mode: "default", settings: { model: this.current?.id ?? "", reasoning_effort: this.effort || null, developer_instructions: null } } } : {};
          try {
            await rpc("turn/start", { threadId: this.thread, input: [{ type: "text", text: go ? "Implement the plan." : said, text_elements: [] }], ...(this.current ? { model: this.current.id } : {}), ...(this.effort ? { effort: this.effort } : {}), ...mode });
          } catch (e) {
            this.sent = this.sent.filter((x) => x !== mine);
            throw e;
          }
          return;
        }
        const { pending, result, stop } = this.decide(r, a);
        if (pending.answered !== undefined) throw new Refused(BUSY, "an answer to that is already on its way");
        const asked = pending.asked;
        if (asked) {
          // Put aside here: Codex is told nothing, as its terminal's skip.
          if (a.dismiss) {
            this.pending.delete(r.id);
            this.model.closeRequest(r.id, DISMISSED, "");
            return this.state();
          }
          const answers = (result as { answers: Record<string, { answers: string[] }> }).answers;
          const text = questionReply(pending.questions!.map((q) => ({ itemId: asked.itemId, n: Number(q.id), question: q.question, answer: answers[q.id]!.answers[0]! })));
          const input = [{ type: "text", text, text_elements: [] }];
          const mine = { client, key: "", attachments: [] };
          pending.answered = client;
          this.sent.push(mine);
          try {
            if (this.working && this.turn) await rpc("turn/steer", { threadId: this.thread, expectedTurnId: this.turn, input });
            else await rpc("turn/start", this.startParams(input));
          } catch (e) {
            pending.answered = undefined;
            this.sent = this.sent.filter((x) => x !== mine);
            throw e;
          }
          return;
        }
        pending.answered = a.dismiss ? "" : client;
        if (stop) this.stopping = true;
        this.o.respond(pending.rpcId, result);
      },
      setSetting: async (id, value) => {
        // Codex takes them with the next turn.
        if (id === "model") {
          this.current = this.models.find((m) => m.id === value) ?? this.current;
          this.model.infoChange({ modelLabel: this.current?.name ?? value });
        } else if (id === "mode") {
          if (value !== "default" && value !== "plan") throw new Refused(INVALID, "no such mode");
          this.mode = value;
        } else {
          this.effort = value;
          this.model.infoChange({ effortLabel: value });
        }
        this.settings();
      },
      action: async (a) => {
        switch (a.id) {
          case "stop":
            if (!this.turn) throw new Refused(NOT_OFFERED, "nothing is running");
            this.stopping = true;
            await rpc("turn/interrupt", { threadId: this.thread, turnId: this.turn }).catch((e) => {
              this.stopping = false;
              throw e;
            });
            return;
          case "compact":
            await rpc("thread/compact/start", { threadId: this.thread });
            return;
          case "clear":
            return this.typeCommand("clear");
          case "quit":
            return this.typeCommand("quit");
          case "copy": {
            // A client copies the reply it shows; one that asks gets its text.
            const text = latestReply(conversation(this.model.state).entries);
            if (!text) throw new Refused(GONE, "there is no reply to copy");
            return text;
          }
          case "rewind": {
            const e = this.model.entry(a.entryId);
            // Codex's turn, from the entry's: "t.<id>" live, "h.<id>" resumed.
            const turn = e?.kind.case === "user" ? /^[th]\.(.+)$/.exec(e.turnId)?.[1] : undefined;
            if (!e || !turn) throw new Refused(INVALID, "a message you sent, please");
            if (!conversation(this.model.state).entries.some((x) => x.id === e.id)) throw new Refused(GONE, "that message is not in the conversation now");
            if (this.working) throw new Refused(NOT_OFFERED, "stop the turn first");
            await rpc("thread/revert", { threadId: this.thread, beforeTurnId: turn });
            this.model.move(e.parent, { composerText: e.kind.case === "user" ? e.kind.value.text : "" });
            return;
          }
          case "rename": {
            const name = a.text.trim();
            if (!name) throw new Refused(INVALID, "a name, please");
            await rpc("thread/name/set", { threadId: this.thread, name });
            this.name = name;
            this.model.infoChange({ name });
            return;
          }
          case "mute":
          case "unmute":
            return this.mark({ muted: a.id === "mute" });
          case "pin":
          case "unpin":
            return this.mark({ pinned: a.id === "pin" ? pinPlace(a.pinned, () => this.now()) : 0 });
          case "hide":
          case "unhide":
            return this.mark({ hidden: a.id === "hide" });
        }
      },
    };
  }
}

// --- Codex's items ---------------------------------------------------------------

type Call = { name: string; kind: number; summary: string; input: unknown; paths: string[] };

/** A tool call as the model shows one, or undefined for an item that is none. */
/**
 * A page of Codex's past sessions from its `thread/list` answer (newest
 * change first), without the session skip, which runs here.
 */
export function pastOf(r: Item, skip?: string): MessageInitShape<typeof PastSessionsSchema> {
  const ms = (s: unknown) => BigInt(Math.max(0, Math.floor(Number(s) * 1000) || 0));
  return {
    agent: "codex",
    next: typeof r.nextCursor === "string" ? r.nextCursor : "",
    sessions: ((Array.isArray(r.data) ? r.data : []) as Item[])
      .filter((t) => typeof t.id === "string" && t.id !== skip && !t.ephemeral)
      .map((t) => ({
        id: t.id,
        title: typeof t.name === "string" ? t.name : "",
        folder: typeof t.cwd === "string" ? t.cwd : "",
        firstPrompt: (typeof t.preview === "string" ? t.preview : "").trim().split("\n")[0]!.slice(0, 200),
        createdAt: ms(t.createdAt),
        modifiedAt: ms(t.updatedAt ?? t.createdAt),
      })),
  };
}

export function toolOf(item: Item): Call | undefined {
  switch (item.type) {
    case "commandExecution":
      return { name: "shell", kind: 6, summary: String(item.command ?? ""), input: { command: item.command, cwd: item.cwd }, paths: [] };
    case "fileChange": {
      const paths = ((item.changes ?? []) as Item[]).map((c) => String(c.path));
      return { name: "apply_patch", kind: 2, summary: paths.join(", "), input: { changes: ((item.changes ?? []) as Item[]).map((c) => ({ path: c.path, kind: kindName(c.kind) })) }, paths };
    }
    case "mcpToolCall":
      return { name: `${item.server}.${item.tool}`, kind: 10, summary: `${item.server}: ${item.tool}`, input: item.arguments ?? {}, paths: [] };
    case "dynamicToolCall": {
      const name = item.namespace ? `${item.namespace}.${item.tool}` : String(item.tool);
      return { name, kind: 10, summary: name, input: item.arguments ?? {}, paths: [] };
    }
    case "webSearch":
      return { name: "web_search", kind: 8, summary: String(item.query ?? ""), input: { query: item.query }, paths: [] };
    case "imageView":
      return { name: "view_image", kind: 1, summary: String(item.path ?? ""), input: { path: item.path }, paths: item.path ? [String(item.path)] : [] };
    case "collabAgentToolCall":
      return { name: "agent", kind: 12, summary: String(item.prompt ?? item.tool ?? "").slice(0, 200), input: { tool: item.tool, prompt: item.prompt }, paths: [] };
    default:
      return undefined;
  }
}

function resultOf(item: Item): { status: number; text: string; changes: FileChange[]; exitCode?: number; durationMs?: number } {
  const failed = item.status === "failed" || item.status === "declined";
  const status = item.status === "declined" ? 5 : failed ? 4 : 3;
  switch (item.type) {
    case "commandExecution": {
      const exit = typeof item.exitCode === "number" ? item.exitCode : undefined;
      return { status: exit !== undefined && exit !== 0 ? 4 : status, text: String(item.aggregatedOutput ?? (item.status === "declined" ? "Declined." : "")), changes: [], exitCode: exit, durationMs: typeof item.durationMs === "number" ? item.durationMs : undefined };
    }
    case "fileChange":
      return { status, text: "", changes: ((item.changes ?? []) as Item[]).map(changeOf) };
    case "mcpToolCall":
      return { status: item.error ? 4 : status, text: item.error?.message ?? textOfContent(item.result?.content) ?? JSON.stringify(item.result ?? ""), changes: [] };
    case "dynamicToolCall":
      return { status: item.success === false ? 4 : status, text: ((item.contentItems ?? []) as Item[]).map((c) => c.text ?? "").join("\n"), changes: [] };
    case "webSearch":
      return { status, text: "", changes: [] };
    default:
      return { status, text: "", changes: [] };
  }
}

function textOfContent(content: unknown): string | undefined {
  if (!Array.isArray(content)) return undefined;
  return content.map((c: Item) => (c.type === "text" ? String(c.text ?? "") : `[${c.type}]`)).join("\n");
}

function kindName(k: unknown): string {
  return typeof k === "string" ? k : String((k as Item)?.type ?? "update");
}

const CHANGE_KIND: Record<string, number> = { add: 1, delete: 2, update: 3 };

/** A fileChange item's change as the model's FileChange. */
export function changeOf(c: Item): FileChange {
  const diff = String(c.diff ?? "");
  const [patch, patchCut] = cutText(diff, 16 * 1024);
  const move = typeof c.kind === "object" && c.kind?.move_path ? String(c.kind.move_path) : "";
  const { added, removed } = diffCounts(diff);
  return { $typeName: "pirc.v2alpha1.FileChange", path: String(c.path ?? ""), kind: move ? 4 : (CHANGE_KIND[kindName(c.kind)] ?? 3), movePath: move, added, removed, patch, patchCut } as FileChange;
}

function reasoningText(item: Item): string {
  return ((item.summary ?? []) as string[]).join("\n\n").trim();
}

function opt(id: string, label: string, kind: number, more: Partial<Omit<Option, "$typeName">> = {}): Option {
  return create(OptionSchema, { id, label, kind, ...more });
}

function fileShown(f: Pick<Saved, "name" | "mimeType" | "size">): Attachment {
  return create(AttachmentSchema, { name: f.name, mediaType: f.mimeType, size: BigInt(f.size) });
}

/** A saved photo's media type, from its name. */
export function photoType(path: string): string {
  const ext = /\.([a-z0-9]+)$/.exec(path)?.[1] ?? "png";
  return `image/${ext === "jpg" ? "jpeg" : ext}`;
}

function previewText(text: string, attachments: Attachment[]): string {
  if (text) return text.slice(0, 300);
  const photos = attachments.filter((a) => a.mediaType.startsWith("image/")).length;
  const files = attachments.length - photos;
  if (files) return files > 1 ? `${files} files` : `A file: ${attachments.find((a) => !a.mediaType.startsWith("image/"))!.name}`;
  return photos > 1 ? `${photos} images` : photos ? "An image" : "";
}

// Codex's words for a failed turn, as its terminal shows them.
function turnError(t: Item): string {
  const e = t.error ?? {};
  const message = String(e.message ?? "").trim() || "the turn failed";
  return e.additionalDetails ? `${message}\n\n${String(e.additionalDetails).trim()}` : message;
}
