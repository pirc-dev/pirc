// A pi session on the session model (pirc.v2alpha1), from the Live that
// already carries it (live.ts): Live's events become the model's, and
// clients' commands become Live's requests, so that pi behaves the same
// whichever protocol a client speaks. Live does what pi allows and checks
// what pi needs; ModelSession adds the model's own checks before it.
import type { Saved } from "../attachments.ts";
import type { Ended } from "../questions.ts";
import { create } from "@bufbuild/protobuf";
import { timestampMs } from "@bufbuild/protobuf/wkt";
import {
  CommandSource,
  Delivery,
  ErrorCode,
  QuestionKind,
  SessionMessageSchema,
  thinkingLevel,
  thinkingName,
  THINKING_NAMES,
  type ConversationItem,
  type Question,
  type SessionAnnouncement,
  type SessionMessage,
} from "@pirc/protocol";
import type { SessionCommand, SessionReply } from "@pirc/protocol/session";
import { conversation, latestReply, SessionReplySchema } from "@pirc/protocol/session";
import { agent } from "@pirc/protocol/agents";

import { ANSWERED, ANSWERED_OUTSIDE, BUSY, DISMISSED, EXPIRED, WITHDRAWN, CONFLICT, FAILED, GONE, INVALID, ModelSession, NOT_OFFERED, pinPlace, RATE_LIMITED, Refused, TIMED_OUT, type Handler } from "../model/session.ts";
import { PROMPT_ECHO_MS } from "../live.ts";
import { BUILTINS, type Builtin } from "./commands.ts";
import { itemImages, modelEntries, tailText } from "./items.ts";
import { bytesAsked, bytesReply } from "../model/detail.ts";
import { ChildLog, ENDED_TAIL_BYTES, type Sent } from "./childlogs.ts";
import { Gone, outcomeOf, type Ended as AgentEnded, type Subagent } from "./subagents.ts";

/** What PiModel needs of Live. */
export interface LiveLike {
  /** pi's slash commands now (a /reload may bring others). */
  commandNames?(): Set<string>;
  onRequest(m: SessionMessage, respond: (reply: SessionMessage) => void, files?: Saved[]): void;
  /** The branch whole, as items. */
  branchItems(): ConversationItem[];
  /** A compaction's first kept entry, by the compaction's entry id. */
  compactionKept?(entryId: string): string;
  /** The data of the branch's custom entries of `customType`, oldest first. */
  customEntries?(customType: string): unknown[];
  /** The session's token totals, as its announcement last read them. */
  totals?(): { inputTokens: bigint; outputTokens: bigint; cacheReadTokens: bigint; cacheWriteTokens: bigint } | undefined;
  announcement(): SessionAnnouncement;
  /** How a question no longer asked went, if known. */
  questionEnded?(id: string): Ended | undefined;
  /** The session's file, once pi has saved it: what resumes it. */
  sessionFile?(): string | undefined;
  /** pi's /session, as text. */
  sessionInfo?(): string;
  /** pi's /export to `path` (or its default): the path written. */
  exportSession?(path: string): Promise<string>;
}

// v1 error codes as Rejection codes.
// pi, as protocol/agents.json lists it.
const PI = agent("pi");
const CODE: Partial<Record<ErrorCode, number>> = {
  [ErrorCode.INVALID]: INVALID,
  [ErrorCode.TOO_LARGE]: INVALID,
  [ErrorCode.BUSY]: BUSY,
  [ErrorCode.APPROVAL_PENDING]: BUSY,
  [ErrorCode.TIMEOUT]: TIMED_OUT,
  [ErrorCode.SESSION_GONE]: GONE,
  [ErrorCode.SESSION_NOT_FOUND]: GONE,
  [ErrorCode.CONFLICT]: CONFLICT,
  [ErrorCode.RATE_LIMITED]: RATE_LIMITED,
  [ErrorCode.PERMISSION_DENIED]: NOT_OFFERED,
};

const COMMAND_KIND: Partial<Record<CommandSource, number>> = { [CommandSource.EXTENSION]: 4, [CommandSource.PROMPT]: 6, [CommandSource.SKILL]: 3 };

// pi's commands that take over its terminal, never run from a client.
// How long a template that timed out may still claim the message pi
// echoes, should pi start it after all.
export const TEMPLATE_LATE_MS = 30_000;

/** pi-subagents' record of a top-level agent, on the session's branch. */
export const RECORD = "subagents:record";
/** The ended subagents a session shows, the newest. */
export const ENDED_SHOWN = 30;
/** The ended subagents that have their logs, the newest. */
export const ENDED_LOGGED = 10;
/** How often a running subagent's log reads what its file has gained. */
export const FOLLOW_MS = 1000;
/** Clients' messages to one subagent kept until seen in its log. */
export const STEERS_KEPT = 20;

type ChildInit = Parameters<ModelSession["child"]>[0];

const AT_COMPUTER = new Set(["login", "logout", "settings", "hotkeys", "scoped-models", "share", "copy", "export", "quit", "exit"]);

export interface PiModelOptions {
  sessionId: string;
  log?: (s: string) => void;
  emit: ConstructorParameters<typeof ModelSession>[0]["emit"];
  now?: () => number;
  /** Saves a client's file (not a photo) where pi can read it. */
  saveFile?: (client: string, name: string, mimeType: string, data: Uint8Array) => Saved;
  // A file pircd saved (Attachment.path), kept as saveFile keeps one.
  takeFile?: (client: string, name: string, mimeType: string, path: string) => Saved;
  /** What runs beside the session: pi-subagents' agents (subagents.ts) and
   * other extensions' background tasks (background.ts). */
  children?: {
    list(): Subagent[];
    /** pi-subagents' agents that ended while this process ran. */
    ended?(): AgentEnded[];
    stop(id: string): Promise<void>;
    message(id: string, text: string): Promise<void>;
  };
  /** The agent's own built-in commands; pi's by default (a stand-in's agent has others). */
  builtins?: readonly Builtin[];
}

export class PiModel {
  readonly model: ModelSession;
  private nextId = 1;
  private announced?: SessionAnnouncement;
  // The live reply (Live's message id) and its content blocks by pi's
  // index, as block numbers.
  private replyId = "";
  private blocks = new Map<number, number>();
  // Each call id's latest call entry, for its progress.
  private callOf = new Map<string, string>();
  // The notifications pi showed, latest last: pi does not keep them, so
  // they are beside the conversation, not in it.
  private notices: { id: string; severity: number; text: string; at: number }[] = [];
  private ui: { widgets: { key: string; lines: string[]; placement: number }[]; statuses: { key: string; text: string }[] } = { widgets: [], statuses: [] };
  private commandNames = new Set<string>();
  private questions = new Map<string, Question>();
  // The client answering each request, and whether it dismissed it.
  private answering = new Map<string, { client: string; dismiss: boolean }>();
  // A streamed reply's id (Live's message id) to pi's entry id, once pi has
  // saved it.
  private entryOf = new Map<string, string>();
  // Who sent each prompt seen as it came, by entry: the last few thousand.
  private senders = new Map<string, { from: number; client: string; idempotencyKey: string }>();

  private remember(id: string, who: { from: number; client: string; idempotencyKey: string }): void {
    this.senders.set(id, who);
    if (this.senders.size > 4096) this.senders.delete(this.senders.keys().next().value!);
  }
  // Subagents' logs, by child id, and the timer that follows the running
  // ones' files.
  private logs = new Map<string, ChildLog>();
  private follow: NodeJS.Timeout | undefined;
  private closed = false;
  // Clients' messages to subagents not seen in their logs yet, by child id.
  private steers = new Map<string, { text: string; client: string; idempotencyKey: string }[]>();
  // Clients' prompts by Live's request id: who sent each, its key, its entry.
  private prompts = new Map<string, { client: string; idempotencyKey: string; entryId?: string; got?: () => void; expands?: boolean }>();

  constructor(
    private readonly live: LiveLike,
    private readonly o: PiModelOptions,
  ) {
    this.model = new ModelSession({ sessionId: o.sessionId, emit: o.emit, handler: this.handler(), now: o.now });
    // A child's entries before those its log holds, read from its file.
    this.model.older = (upto) => {
      const at = upto.indexOf("/");
      const log = at > 0 ? this.logs.get(upto.slice(0, at)) : undefined;
      return log ? log.older() : Promise.resolve(false);
    };
  }

  private rid(): string {
    return `m${this.nextId++}`;
  }

  /** Live's request, answered: its reply. */
  private ask(body: SessionMessage["body"], files: Saved[] = []): Promise<SessionMessage> {
    return new Promise((resolve) => this.live.onRequest(create(SessionMessageSchema, { body } as never), resolve, files));
  }

  /** Live's request, carried out, or Refused with its reason. */
  private async must(body: SessionMessage["body"], files: Saved[] = []): Promise<SessionMessage> {
    const r = await this.ask(body, files);
    if (r.body.case === "error") throw new Refused(CODE[r.body.value.code] ?? FAILED, r.body.value.message);
    return r;
  }

  /** Reads the session whole: at the start. */
  async load(): Promise<void> {
    // The info first, so that the session's first Snapshot names it.
    this.announce(this.live.announcement());
    this.sync();
    this.children();
    await Promise.all([this.loadModels(), this.loadCommands()]);
  }

  /**
   * The log from pi's branch as pi has saved it: the entries not sent yet,
   * then the leaf at the branch's end. A live reply pi has saved, and the
   * calls whose results it has, leave Live with them.
   */
  private sync(): void {
    const conv = this.live.branchItems().filter((c) => c.body.case !== "notification");
    const entries = modelEntries(conv, "", (id) => this.live.compactionKept?.(id) ?? "");
    const fresh = entries.filter((e) => !this.model.entry(e.id));
    const endTools: string[] = [];
    for (const e of fresh) {
      // Who sent a prompt, as seen when it came: the branch does not say.
      const sent = e.kind.case === "user" ? this.senders.get(e.id) : undefined;
      if (sent && e.kind.case === "user") Object.assign(e.kind.value, sent);
      if (e.kind.case === "call") this.callOf.set(e.id.slice(e.id.indexOf("#") + 1), e.id);
      if (e.kind.case === "result" && this.model.state.live?.tools[e.kind.value.callId]) endTools.push(e.kind.value.callId);
    }
    const saved = this.entryOf.get(this.replyId);
    const endReply = this.replyId && saved && entries.some((e) => e.id === saved) ? this.replyId : undefined;
    if (endReply) this.endReply();
    this.model.write(fresh, { linked: true, leaf: entries.at(-1)?.id ?? "", endReply, endTools });
  }

  private endReply(): void {
    this.replyId = "";
    this.blocks.clear();
  }

  private async loadModels(): Promise<void> {
    const r = await this.ask({ case: "listModels", value: { requestId: this.rid() } } as never);
    if (r.body.case !== "models") return;
    const current = this.announced?.model;
    const models = r.body.value.models;
    const ref = (p: string, id: string) => `${p}/${id}`;
    const level = this.announced ? thinkingName(this.announced.thinkingLevel) : undefined;
    this.model.settings({
      settings: [
        {
          id: "model", name: "Model", category: 1, scope: 1, kind: 1, known: !!current,
          current: current ? ref(current.provider, current.id) : "",
          values: models.map((m) => ({ id: ref(m.model?.provider ?? "", m.model?.id ?? ""), label: m.model?.name || m.model?.id || "", group: m.model?.provider ?? "", reasoning: m.reasoning, contextWindow: m.contextWindow, images: m.images })),
        },
        { id: "effort", name: "Thinking", category: 2, scope: 1, kind: 1, known: level !== undefined, current: level ?? "", values: THINKING_NAMES.map((id) => ({ id, label: id })) },
      ],
    });
  }

  private async loadCommands(): Promise<void> {
    const r = await this.ask({ case: "listCommands", value: { requestId: this.rid() } } as never);
    if (r.body.case !== "commands") return;
    this.commandNames = new Set(r.body.value.commands.map((c) => c.name));
    // The built-ins first; pi runs a built-in before a command of the same name.
    const builtins = this.o.builtins ?? BUILTINS;
    const own = new Set(builtins.map((b) => b.name));
    this.model.commands({
      commands: [
        ...builtins.map((b) => ({ name: b.name, description: b.description, kind: 1, argumentHint: b.argumentHint ?? "", action: b.action ?? "", setting: b.setting ?? "", atComputer: !b.action && !b.setting })),
        ...r.body.value.commands.filter((c) => !own.has(c.name)).map((c) => ({ name: c.name, description: c.description, kind: COMMAND_KIND[c.source] ?? 1, atComputer: AT_COMPUTER.has(c.name) })),
      ],
    });
  }

  // --- Live's events --------------------------------------------------------

  /** A message Live sent its clients. */
  onLive(m: SessionMessage): void {
    if (m.body.case !== "event") return;
    const b = m.body.value.body;
    switch (b.case) {
      case "item":
        return this.item(b.value);
      case "assistantDelta": {
        const d = b.value;
        if (!d.body.case) return;
        if (this.replyId !== d.messageId || !this.model.reply(d.messageId)) {
          this.replyId = d.messageId;
          this.blocks.clear();
          this.model.setReply(d.messageId, { turnId: d.turnId, at: BigInt(Date.now()), kind: { case: "agent", value: {} } });
        }
        let n = this.blocks.get(d.blockIndex);
        if (n === undefined) this.blocks.set(d.blockIndex, (n = this.blocks.size));
        return this.model.replyText(d.messageId, n, d.body.value, d.body.case === "thinking" ? 2 : 1);
      }
      case "toolProgress": {
        const p = b.value;
        const id = this.callOf.get(p.toolCallId);
        if (!id || !this.model.entry(id) || this.hasResult(id)) return;
        const [output, outputCut] = tailText(p.text, LIVE_OUTPUT_MAX);
        return this.model.setTool(id, { status: 2, cancellable: true, output, outputCut });
      }
      case "workingChanged":
        if (!b.value.working) {
          this.sync();
          // What the run left unfinished ended with it: a call with no
          // result was cut off, a reply pi did not save is not kept.
          for (const id of Object.keys(this.model.state.live?.tools ?? {})) this.model.setTool(id, undefined);
          if (this.replyId) {
            this.model.release(this.replyId);
            this.model.setReply(this.replyId, undefined);
            this.endReply();
          }
          // A run's echoes are in: a command still unseen made none.
          for (const p of this.prompts.values()) p.expands = false;
          // A /reload, an extension, may have brought other commands.
          void this.loadCommands();
        }
        return this.state();
      case "announcement":
        return this.announce(b.value);
      case "branchChanged":
        return this.sync();
      case "extensionUi":
        this.ui = {
          widgets: b.value.widgets.map((w) => ({ key: w.key, lines: w.lines, placement: w.belowEditor ? 2 : 1 })),
          statuses: b.value.statuses.map((s) => ({ key: s.key, text: s.text })),
        };
        return this.panels();
    }
  }

  private panels(): void {
    this.model.panels({ ...this.ui, notices: this.notices.map((n) => ({ id: n.id, severity: n.severity, title: "", text: n.text, at: BigInt(n.at) })) });
  }

  private hasResult(callEntryId: string): boolean {
    return this.model.state.entries.some((e) => e.kind.case === "result" && e.kind.value.callId === callEntryId);
  }

  private item(c: ConversationItem): void {
    const b = c.body;
    if (b.case === "notification") {
      // Shown in pi's terminal and not kept by pi: the latest few, with
      // when, for clients to show in the conversation at that moment.
      const at = c.at ? timestampMs(c.at) : Date.now();
      this.notices.push({ id: b.value.id, severity: b.value.level === 3 ? 3 : b.value.level === 2 ? 2 : 1, text: b.value.text, at });
      if (this.notices.length > NOTICES_KEPT) this.notices.splice(0, this.notices.length - NOTICES_KEPT);
      return this.panels();
    }
    if (b.case === "assistantMessage" && b.value.messageId && c.entryId) {
      this.entryOf.set(b.value.messageId, c.entryId);
      if (this.entryOf.size > 4096) this.entryOf.delete(this.entryOf.keys().next().value!);
      // Streamed text still held back (a secret may begin there) goes
      // first: the entry is whole.
      this.model.release(b.value.messageId);
    }
    // A client's prompt: who sent it and its key, as session.proto asks.
    if (b.case === "userMessage" && c.entryId) {
      // Not matched: the oldest client command that expands, still unseen.
      const sent = this.prompts.get(b.value.requestId) ?? (!b.value.requestId ? [...this.prompts.values()].find((x) => x.expands && !x.entryId) : undefined);
      if (sent) {
        this.remember(c.entryId, { from: 2, client: sent.client, idempotencyKey: sent.idempotencyKey });
        sent.entryId = c.entryId;
        sent.got?.();
      } else if (!b.value.requestId) {
        // Seen as it was sent, and no client's: typed at the computer.
        this.remember(c.entryId, { from: 1, client: "", idempotencyKey: "" });
      }
    }
    // Not saved yet: its entry comes once pi has saved it.
    if (c.entryId) this.sync();
  }

  /**
   * What runs beside the session now, and the subagents it ran that have
   * ended (the newest ENDED_SHOWN, from pi-subagents' records on the
   * branch), as the session's children; each subagent with its log.
   */
  children(): void {
    const records = this.records();
    // pi-subagents names an agent's file once its session exists: in its
    // record then, in its events only once it ends.
    const kids = (this.o.children?.list() ?? []).map((k) => {
      const file = k.sessionFile || (typeof records.get(k.id)?.sessionFile === "string" ? (records.get(k.id)!.sessionFile as string) : "");
      return file ? { ...k, sessionFile: file } : k;
    });
    const ended = this.endedAgents(new Set(kids.map((k) => k.id)), records);
    const all: ChildInit[] = [];
    for (const k of kids) {
      const log = k.kind === 1 && k.sessionFile ? this.logOf(k.id, k.sessionFile, false) : undefined;
      all.push({
        id: k.id, kind: k.kind, title: k.title, detail: k.detail, state: { status: k.status }, model: k.model,
        canStop: k.canStop, canMessage: k.canMessage, cost: k.cost, startedAt: BigInt(k.startedAt),
        hasEntries: !!log, handle: k.handle ?? "", task: log?.task ?? "", toolUses: k.toolUses,
      });
    }
    ended.forEach((a, i) => {
      // The newest have their logs: each is read and sent when the session
      // starts, so not every one.
      const log = a.sessionFile && i >= ended.length - ENDED_LOGGED ? this.logOf(a.id, a.sessionFile, true) : undefined;
      all.push({
        id: a.id, kind: 1, title: a.title, detail: a.detail, state: { status: 1, stopReason: a.outcome, error: a.error }, model: a.model,
        canStop: false, canMessage: false, cost: a.cost, startedAt: BigInt(a.startedAt), endedAt: BigInt(a.endedAt),
        hasEntries: !!log, handle: a.handle, task: log?.task ?? "", toolUses: a.toolUses,
        resultEntry: a.outcome === 1 ? (log?.lastReply ?? "") : "",
      });
    });
    const now = new Set(all.map((c) => c.id));
    for (const c of [...this.model.state.children]) if (!now.has(c.id)) this.model.childRemoved(c.id);
    for (const [id, log] of this.logs) if (!now.has(id) || log.file !== (kids.find((k) => k.id === id)?.sessionFile ?? ended.find((a) => a.id === id)?.sessionFile)) this.logs.delete(id);
    for (const c of all) this.model.child(c);
    this.following(kids.some((k) => this.logs.has(k.id)));
  }

  /** The session ended: its logs are followed no more. */
  close(): void {
    this.closed = true;
    clearInterval(this.follow);
    this.follow = undefined;
  }

  // The subagents of the branch's records that have ended, newest last;
  // what this process saw them end with, where it did.
  // pi-subagents' latest record of each agent on the branch, oldest first.
  private records(): Map<string, Record<string, unknown>> {
    const latest = new Map<string, Record<string, unknown>>();
    for (const d of this.live.customEntries?.(RECORD) ?? []) {
      if (typeof d !== "object" || d === null) continue;
      const r = d as Record<string, unknown>;
      if (typeof r.id !== "string" || typeof r.status !== "string") continue;
      latest.delete(r.id);
      latest.set(r.id, r);
    }
    return latest;
  }

  private endedAgents(running: Set<string>, latest: Map<string, Record<string, unknown>>): AgentEnded[] {
    const seen = new Map((this.o.children?.ended?.() ?? []).map((a) => [a.id, a]));
    const str = (v: unknown) => (typeof v === "string" ? v : "");
    const num = (v: unknown) => Math.max(0, Math.floor(Number(v) || 0));
    const out = new Map<string, AgentEnded>();
    for (const r of latest.values()) {
      const id = r.id as string;
      const status = r.status as string;
      if (running.has(id) || status === "running" || status === "queued") continue;
      const a = seen.get(id);
      out.set(id, {
        id,
        title: str(r.description) || a?.title || str(r.type) || "Subagent",
        detail: str(r.type) || a?.detail || "",
        outcome: r.stopReason === "session_end" ? 2 : (a?.outcome ?? outcomeOf(status)),
        error: a?.error || str(r.error),
        result: a?.result || str(r.result),
        startedAt: num(r.startedAt) || a?.startedAt || 0,
        endedAt: num(r.completedAt) || a?.endedAt || 0,
        model: a?.model ?? "",
        cost: a?.cost,
        toolUses: a?.toolUses,
        sessionFile: str(r.sessionFile) || a?.sessionFile || "",
        handle: str(r.alias) || str(r.handle) || a?.handle || "",
      });
    }
    // Ended here, its last record not on the branch yet: pi-subagents says
    // an agent ended before it saves the record that says so, so the one
    // there may still say running. What this process saw stands; the file
    // from that record, if the end did not name it.
    for (const a of seen.values()) {
      if (out.has(a.id) || running.has(a.id)) continue;
      out.set(a.id, a.sessionFile ? a : { ...a, sessionFile: str(latest.get(a.id)?.sessionFile) });
    }
    return [...out.values()].sort((x, y) => (x.endedAt || x.startedAt) - (y.endedAt || y.startedAt)).slice(-ENDED_SHOWN);
  }

  // A subagent's log, opened at first ask.
  private logOf(id: string, file: string, ended: boolean): ChildLog {
    let log = this.logs.get(id);
    if (log && log.file === file) return log;
    log = new ChildLog(id, file, {
      ...(ended ? { tail: ENDED_TAIL_BYTES } : {}),
      write: (entries, leaf) => {
        if (!this.closed && this.logs.get(id) === log) this.model.write(entries, { childId: id, linked: true, leaf });
      },
      sent: (text) => this.steered(id, text),
      log: this.o.log,
    });
    this.logs.set(id, log);
    const opened = log;
    void log.open().then(() => {
      if (!this.closed && this.logs.get(id) === opened) this.children();
    });
    return log;
  }

  // While a subagent with a log runs, its log follows its file; once none
  // does, a last read, and the children again (its record may come after).
  private following(on: boolean): void {
    if (this.closed) return;
    if (on && !this.follow) {
      this.follow = setInterval(() => this.grow(), FOLLOW_MS);
      this.follow.unref?.();
    } else if (!on && this.follow) {
      clearInterval(this.follow);
      this.follow = undefined;
      void this.grow(true);
    }
  }

  private async grow(all = false): Promise<void> {
    const running = new Set((this.o.children?.list() ?? []).map((k) => k.id));
    const logs = [...this.logs.values()].filter((l) => all || running.has(l.childId));
    const before = logs.map((l) => [l.task, l.lastReply].join("\0"));
    await Promise.all(logs.map((l) => l.grow()));
    if (this.closed) return;
    if (all || logs.some((l, i) => [l.task, l.lastReply].join("\0") !== before[i])) this.children();
  }

  // A client's message to a subagent, matched to its user entry when it
  // shows in the log: who sent it, and its key.
  private steered(childId: string, text: string): Sent | undefined {
    const all = this.steers.get(childId);
    const i = all?.findIndex((x) => x.text.trim() === text.trim()) ?? -1;
    if (!all || i < 0) return undefined;
    const [s] = all.splice(i, 1);
    if (!all.length) this.steers.delete(childId);
    return { client: s!.client, idempotencyKey: s!.idempotencyKey };
  }

  /** Reads pi's announcement afresh: what changed while no one was told. */
  refresh(): void {
    this.announce(this.live.announcement());
  }

  private announce(a: SessionAnnouncement): void {
    const before = this.announced;
    this.announced = a;
    this.model.infoChange({
      agent: { id: PI.id, name: PI.name, version: a.piVersion, adapterVersion: a.extensionVersion },
      name: a.name,
      firstPrompt: a.firstPrompt,
      folder: a.cwd,
      runsAt: 1,
      startedAt: a.startedAt ? BigInt(timestampMs(a.startedAt)) : 0n,
      replaces: a.replacesSessionId,
      modelLabel: a.model?.name || a.model?.id || "",
      effortLabel: thinkingName(a.thinkingLevel) ?? "",
      ...(a.cost !== undefined ? { cost: a.cost, currency: "USD" } : {}),
      contextPercent: a.contextTokens !== undefined && a.contextWindow ? Math.min(100, Math.round((Number(a.contextTokens) / Number(a.contextWindow)) * 100)) : 0,
      latest: a.latestMessage ? { from: a.latestMessage.fromUser ? 1 : 0, text: a.latestMessage.text.slice(0, 300), at: a.latestMessage.at ? BigInt(timestampMs(a.latestMessage.at)) : 0n } : undefined,
      muted: a.notificationsMuted,
      pinned: a.pinned,
      hidden: a.hidden,
      launchId: a.launchId,
      pastId: this.live.sessionFile?.() ?? "",
      deliveries: [1, 2, 3],
      // What a notification shows, and where the terminal is: as pi's.
      notice: a.notice?.number ? { number: a.notice.number, kind: a.notice.kind, text: a.notice.text } : undefined,
      place: a.place
        ? { kind: a.place.kind, group: a.place.group, groupNumber: a.place.groupNumber, window: a.place.window, windowNumber: a.place.windowNumber, pane: a.place.pane, display: a.place.display }
        : undefined,
    });
    const t = this.live.totals?.();
    this.model.usage({ contextTokens: a.contextTokens ?? 0n, contextWindow: a.contextWindow, cost: a.cost, currency: "USD", wholeSession: true, ...(t && { inputTokens: t.inputTokens, outputTokens: t.outputTokens, cacheReadTokens: t.cacheReadTokens, cacheWriteTokens: t.cacheWriteTokens }) });
    this.questionsChanged(a.questions);
    this.actions(a);
    this.state();
    const changed = !before || before.model?.id !== a.model?.id || before.model?.provider !== a.model?.provider || before.thinkingLevel !== a.thinkingLevel;
    if (changed) void this.loadModels();
  }

  private state(): void {
    const a = this.announced;
    const open = this.model.state.requests;
    const working = a?.working ?? false;
    const state = a?.compacting
      ? { status: 4 }
      : open.length
        ? { status: 3, waitingFor: open[0].atComputer ? 2 : 1, waitingText: open[0].title, turn: working }
        : working
          ? { status: 2 }
          : { status: 1 };
    this.model.infoChange({ state, openRequests: open.length });
  }

  private actions(a: SessionAnnouncement): void {
    const can = new Set(a.requests);
    const idle = !a.working && !a.compacting;
    const busy = idle ? "" : "stop the turn first";
    const list = [
      { id: "stop", label: "Stop", req: "abort", available: a.working || a.compacting, why: "nothing is running" },
      { id: "compact", label: "Compact", req: "compact", available: idle, why: busy, takes: [2] },
      { id: "rename", label: "Rename", req: "rename", available: true, why: "", takes: [2] },
      { id: "fork", label: "Fork", req: "fork", available: idle, why: busy, takes: [1] },
      { id: "clone", label: "Clone", req: "clone", available: idle, why: busy },
      { id: "clear", label: "New session", req: "new_session", available: idle, why: busy },
      { id: "resume", label: "Resume", req: "resume", available: idle, why: busy, takes: [3] },
      { id: "navigate", label: "Go to", req: "navigate_tree", available: idle, why: busy, takes: [1] },
      { id: "pi/reload", label: "Reload", req: "reload", available: idle, why: busy },
      { id: "quit", label: "Quit", req: "stop", available: true, why: "" },
      { id: a.notificationsMuted ? "unmute" : "mute", label: a.notificationsMuted ? "Unmute" : "Mute", req: "set_muted", available: true, why: "" },
      // Pin also while pinned, to move it.
      { id: "pin", label: "Pin", req: "set_pinned", available: true, why: "" },
      ...(a.pinned ? [{ id: "unpin", label: "Unpin", req: "set_pinned", available: true, why: "" }] : []),
      { id: a.hidden ? "unhide" : "hide", label: a.hidden ? "Unhide" : "Hide", req: "set_hidden", available: true, why: "" },
    ];
    // Those of pi's commands answered here, not by a request to Live:
    // where the agent's built-ins have them (a stand-in's may not).
    const has = (id: string) => (this.o.builtins ?? BUILTINS).some((x) => x.action === id);
    const own = [
      ...(has("pi/session") && this.live.sessionInfo ? [{ id: "pi/session", label: "Session info", available: true, why: "" }] : []),
      ...(has("pi/export") && this.live.exportSession ? [{ id: "pi/export", label: "Export", available: true, why: "", takes: [2] }] : []),
      ...(has("copy") ? [{ id: "copy", label: "Copy last reply", available: true, why: "" }] : []),
    ];
    this.model.actions({
      actions: [...list.filter((x) => can.has(x.req)), ...own].map((x) => ({ id: x.id, label: x.label, available: x.available, unavailableReason: x.available ? "" : x.why, takes: x.takes ?? [] })),
    });
  }

  private questionsChanged(qs: readonly Question[]): void {
    const now = new Set(qs.map((q) => q.id));
    // Gone: as pi's dialogs say it went; a client's answer is the
    // client's answering it.
    for (const id of this.questions.keys()) {
      if (now.has(id)) continue;
      const how = this.live.questionEnded?.(id);
      const by = this.answering.get(id);
      if (how === "client") this.model.closeRequest(id, by?.dismiss ? DISMISSED : ANSWERED, by?.client ?? "");
      else if (how === "dismissed") this.model.closeRequest(id, DISMISSED);
      else if (how === "withdrawn") this.model.closeRequest(id, WITHDRAWN);
      else if (how === "expired") this.model.closeRequest(id, EXPIRED);
      else this.model.closeRequest(id, ANSWERED_OUTSIDE);
    }
    this.questions.clear();
    for (const q of qs) {
      this.questions.set(q.id, q);
      this.model.request(request(q));
    }
  }

  // --- clients' commands ----------------------------------------------------

  private handler(): Handler {
    return {
      prompt: async (p, client, idempotencyKey) => {
        const text = p.command ? `/${p.command}${p.text ? ` ${p.text}` : ""}` : p.text;
        const delivery = p.delivery === 2 ? Delivery.STEER : p.delivery === 3 ? Delivery.FOLLOW_UP : Delivery.UNSPECIFIED;
        if (p.delivery > 3) throw new Refused(NOT_OFFERED, "pi takes a prompt now, steering, or queued after the turn");
        // Photos go to the model; other files are saved where pi reads
        // them, and named in the prompt, as Live names a client's files.
        // A photo pircd passes by its path (too big to see) is a file.
        const photos = p.attachments.filter((a) => a.mediaType.startsWith("image/") && !a.path);
        const others = p.attachments.filter((a) => !a.mediaType.startsWith("image/") || a.path);
        if (others.length && !this.o.saveFile) throw new Refused(NOT_OFFERED, "pi takes photos only here");
        const images = photos.map((a) => ({ $typeName: "pirc.v1alpha1.Image" as const, mimeType: a.mediaType, data: a.inline }));
        let files: Saved[];
        try {
          files = others.map((a) => {
            if (!a.path) return this.o.saveFile!(client, a.name, a.mediaType, a.inline);
            if (!this.o.takeFile) throw new Error("pi takes files inline only here");
            return this.o.takeFile(client, a.name, a.mediaType, a.path);
          });
        } catch (e) {
          throw new Refused(INVALID, e instanceof Error ? e.message : String(e));
        }
        const requestId = this.rid();
        // pi idle as it is sent: the prompt starts a run, and is saved. A
        // compacting pi holds it until the compaction ends.
        const idle = !this.announced?.working && !this.announced?.compacting;
        // A prompt template or a skill: pi echoes the text it expands to,
        // not the command, so its message is matched by that.
        const name = /^\/([^\s]+)/.exec(text)?.[1];
        // Only one sent to an idle pi, which starts the run with it: one
        // queued behind a run could be beaten by a message typed meanwhile.
        const expands = idle && delivery === Delivery.UNSPECIFIED && !!name && this.model.state.commands?.commands.some((c) => c.name === name && (c.kind === 3 || c.kind === 6));
        this.prompts.set(requestId, { client, idempotencyKey, expands });
        try {
          try {
            await this.must({ case: "prompt", value: { requestId, text, images, delivery } } as never, files);
          } catch (e) {
            // Timed out: pi was sent it and may start it yet, so its
            // message, matched by request id, is still the client's; but
            // most likely pi refused it, so a template claims no other.
            // Refused before it went: no message of pi's is this prompt's.
            const kept = this.prompts.get(requestId);
            if (e instanceof Refused && e.code === TIMED_OUT) {
              // Started a moment later after all: still the client's.
              if (kept?.expands) setTimeout(() => (kept.expands = false), TEMPLATE_LATE_MS).unref?.();
            } else this.prompts.delete(requestId);
            throw e;
          }
          // An idle pi takes a plain prompt, then saves it: its entry comes
          // a moment later. A steered or queued one waits for pi to reach
          // it, and a command may make no item: those are answered now.
          const sent = this.prompts.get(requestId);
          const soon = idle && delivery === Delivery.UNSPECIFIED && !text.startsWith("/");
          if (soon && sent && !sent.entryId) await new Promise<void>((res) => ((sent.got = res), setTimeout(res, 2000).unref?.()));
          return this.prompts.get(requestId)?.entryId;
        } finally {
          // Its item, whenever pi reaches it, still says who sent it: for as
          // long as Live matches a prompt to its echo.
          setTimeout(() => this.prompts.delete(requestId), PROMPT_ECHO_MS).unref?.();
        }
      },
      // pi's tree: each branch by its last entry.
      other: async (c, client) => {
        // A task beside the session stopped or sent a message.
        if (c.body.case === "child") {
          const { childId, change, text } = c.body.value;
          const children = this.o.children;
          const k = children?.list().find((x) => x.id === childId);
          if (!children || !k) throw new Refused(GONE, "that task has ended");
          if (change === 1 && !k.canStop) throw new Refused(NOT_OFFERED, "this task is stopped at the computer");
          if (change === 2 && !k.canMessage) throw new Refused(NOT_OFFERED, "this task takes no messages");
          if (change === 2 && !text.trim()) throw new Refused(INVALID, "an empty message");
          if (change !== 1 && change !== 2) throw new Refused(NOT_OFFERED, "not offered by this agent");
          if (change === 2) {
            const all = this.steers.get(childId) ?? [];
            all.push({ text, client: client ?? "", idempotencyKey: c.idempotencyKey });
            this.steers.set(childId, all.slice(-STEERS_KEPT));
          }
          try {
            await (change === 1 ? children.stop(childId) : children.message(childId, text));
          } catch (e) {
            if (change === 2) this.steered(childId, text);
            throw new Refused(e instanceof Gone ? GONE : FAILED, e instanceof Error ? e.message : String(e));
          }
          return;
        }
        if (c.body.case === "detail") {
          // An image's bytes, from the item on the branch that holds it.
          const { ref, offset } = bytesAsked(c);
          const m = /^img:(.+):(\d+)$/.exec(ref);
          const item = m ? this.live.branchItems().find((x) => x.entryId === m[1]) : undefined;
          const img = item ? itemImages(item)[Number(m![2])] : undefined;
          return bytesReply(img?.data, img?.mimeType ?? "", offset);
        }
        if (c.body.case !== "listBranches") throw new Refused(NOT_OFFERED, "not offered by this agent");
        const r = await this.must({ case: "listTree", value: { requestId: this.rid() } } as never);
        if (r.body.case !== "tree") throw new Refused(FAILED, "pi gave no tree");
        return create(SessionReplySchema, {
          body: {
            case: "branches",
            value: {
              truncated: r.body.value.truncated,
              branches: r.body.value.branches.map((b) => ({
                leafId: b.leafId, current: b.current, prompt: b.prompt, latest: b.last,
                modifiedAt: b.modifiedAt ? BigInt(timestampMs(b.modifiedAt)) : 0n, entries: b.messageCount,
              })),
            },
          },
        });
      },
      answer: async (a, r, client) => {
        const q = this.questions.get(r.id);
        if (!q) throw new Refused(GONE, "that question is no longer open");
        this.answering.set(r.id, { client, dismiss: a.dismiss });
        try {
          await this.must({ case: "answer", value: { requestId: this.rid(), questionId: q.id, note: a.note, value: answerValue(q, a) } } as never).catch((e) => {
            // Answered at pi's terminal, or closed, first.
            if (this.live.questionEnded?.(q.id) !== undefined) throw new Refused(CONFLICT, "that question was answered first");
            throw e;
          });
          this.model.closeRequest(r.id, a.dismiss ? DISMISSED : ANSWERED, client);
        } finally {
          this.answering.delete(r.id);
        }
      },
      setSetting: async (id, value) => {
        if (id === "model") {
          const at = value.indexOf("/");
          await this.must({ case: "setModel", value: { requestId: this.rid(), model: { provider: value.slice(0, at), id: value.slice(at + 1) } } } as never);
        } else {
          const level = thinkingLevel(value);
          if (level === undefined) throw new Refused(NOT_OFFERED, "no such thinking level");
          await this.must({ case: "setThinkingLevel", value: { requestId: this.rid(), level } } as never);
        }
      },
      action: async (a) => {
        const requestId = this.rid();
        switch (a.id) {
          case "stop":
            return void (await this.must({ case: "abort", value: { requestId } } as never));
          case "compact":
            return void (await this.must({ case: "compact", value: { requestId, instructions: a.text } } as never));
          case "rename":
            if (!a.text.trim()) throw new Refused(INVALID, "a name, please");
            return void (await this.must({ case: "rename", value: { requestId, name: a.text.trim() } } as never));
          case "fork":
            if (!a.entryId) throw new Refused(INVALID, "fork from which message?");
            return void (await this.must({ case: "fork", value: { requestId, entryId: piEntry(a.entryId) } } as never));
          case "clone":
            return void (await this.must({ case: "clone", value: { requestId } } as never));
          case "clear":
            return void (await this.must({ case: "newSession", value: { requestId } } as never));
          case "resume":
            if (!a.ref) throw new Refused(INVALID, "resume which session?");
            return void (await this.must({ case: "resume", value: { requestId, path: a.ref } } as never));
          case "navigate":
            if (!a.entryId) throw new Refused(INVALID, "go to which message?");
            return void (await this.must({ case: "navigateTree", value: { requestId, entryId: piEntry(a.entryId), summarize: a.summarize } } as never));
          case "pi/reload":
            return void (await this.must({ case: "reload", value: { requestId } } as never));
          case "pi/session":
            return this.live.sessionInfo?.() ?? "";
          case "pi/export":
            if (!this.live.exportSession) throw new Refused(NOT_OFFERED, "not offered by this agent");
            return `Exported to ${await this.live.exportSession(a.text)}`;
          case "copy": {
            // A client copies the reply it shows; one that asks gets its text.
            const text = latestReply(conversation(this.model.state).entries);
            if (!text) throw new Refused(GONE, "there is no reply to copy");
            return text;
          }
          case "quit":
            return void (await this.must({ case: "stop", value: { requestId } } as never));
          case "mute":
          case "unmute":
            return void (await this.must({ case: "setMuted", value: { requestId, muted: a.id === "mute" } } as never));
          case "pin":
          case "unpin":
            return void (await this.must({ case: "setPinned", value: { requestId, pinned: a.id === "pin" ? pinPlace(a.pinned, this.o.now) : 0 } } as never));
          case "hide":
          case "unhide":
            return void (await this.must({ case: "setHidden", value: { requestId, hidden: a.id === "hide" } } as never));
        }
      },
      isCommandText: (text) => {
        const m = /^\/(\S+)/.exec(text.trim());
        return !!m && ((this.live.commandNames?.() ?? this.commandNames).has(m[1]) || (this.o.builtins ?? BUILTINS).some((b) => b.name === m[1]));
      },
    };
  }

  command(c: SessionCommand, client: string): Promise<SessionReply> {
    return this.model.command(c, client);
  }
}

// A running tool's output in Live: its last 16 KiB (session.proto, Size).
export const LIVE_OUTPUT_MAX = 16 * 1024;

// How many of pi's notifications are kept beside the conversation.
export const NOTICES_KEPT = 5;

/** pi's entry for an entry of the log: a call's is its reply's. */
export function piEntry(entryId: string): string {
  const at = entryId.indexOf("#");
  return at < 0 ? entryId : entryId.slice(0, at);
}

/** pi's dialog (questions.ts) as a Request. */
export function request(q: Question): Parameters<ModelSession["request"]>[0] {
  const base = { id: q.id, title: q.title, text: q.message, blocking: true, atComputer: !q.answerable };
  switch (q.kind) {
    case QuestionKind.SELECT:
      return { ...base, kind: { case: "picker", value: { entries: q.options.map((label, i) => ({ id: `o${i}`, label })) } } };
    case QuestionKind.CONFIRM:
      return { ...base, kind: { case: "picker", value: { entries: [{ id: "yes", label: "Yes", kind: 1 }, { id: "no", label: "No", kind: 4 }] } } };
    case QuestionKind.INPUT:
    case QuestionKind.EDITOR:
      return { ...base, kind: { case: "form", value: { questions: [{ id: "text", text: q.title, kind: 1, required: true }] } } };
    case QuestionKind.QUESTIONNAIRE:
      return {
        ...base,
        kind: {
          case: "form",
          value: {
            questions: q.items.map((it, i) => ({
              id: `q${i}`, header: it.header, text: it.question, kind: it.multiSelect ? 5 : 4, other: true, required: true,
              options: it.options.map((o, j) => ({ id: `o${j}`, label: o.label, description: o.description })),
            })),
          },
        },
      };
    default:
      return { ...base, atComputer: true };
  }
}

/** A client's answer as pi's dialog takes it. */
export function answerValue(q: Question, a: Parameters<Handler["answer"]>[0]): unknown {
  if (a.dismiss) return { case: "dismissed", value: true };
  switch (q.kind) {
    case QuestionKind.SELECT:
      // pi's selects take a choice only, never a written reply.
      if (!/^o\d+$/.test(a.optionId)) throw new Refused(INVALID, "pick one of the choices");
      return { case: "option", value: Number(a.optionId.slice(1)) };
    case QuestionKind.CONFIRM:
      return { case: "confirmed", value: a.optionId === "yes" };
    case QuestionKind.INPUT:
    case QuestionKind.EDITOR:
      return { case: "text", value: a.fields.find((f) => f.questionId === "text")?.text ?? a.reply };
    case QuestionKind.QUESTIONNAIRE:
      return {
        case: "questionnaire",
        value: {
          replies: q.items.map((_, i) => {
            const f = a.fields.find((x) => x.questionId === `q${i}`);
            return { options: (f?.optionIds ?? []).map((o) => Number(o.slice(1))), text: f?.text ?? "", note: f?.note ?? "" };
          }),
        },
      };
    default:
      throw new Refused(NOT_OFFERED, "this is answered at the computer");
  }
}
