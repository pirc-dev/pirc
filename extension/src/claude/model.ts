// One Claude Code session on the session model (pirc.v2alpha1): the
// plugin's lines (claude-code/plugin/hooks/register.ts) as ModelSession
// calls, and clients' commands as the plugin's own commands. Pure of any
// link or process: bridge.ts feeds it lines and carries its commands, and
// tests do the same.
import { create } from "@bufbuild/protobuf";
import type { MessageInitShape } from "@bufbuild/protobuf";
import type { Place } from "@pirc/protocol";
import { agent } from "@pirc/protocol/agents";
import type { Attachment, EntrySchema, FileChange, Option, Prompt, Request } from "@pirc/protocol/session";
import { AttachmentSchema, conversation, latestReply, OptionSchema, PromptSchema } from "@pirc/protocol/session";

import { cutText, fileChange, images } from "../pi/items.ts";
import { placeInfo } from "../place.ts";
import { splitAttachments, withAttachments, type Saved } from "../attachments.ts";
import { bytesAsked, bytesReply } from "../model/detail.ts";
import { nextNumber, noticeText, plainText } from "../notice.ts";
import { ANSWERED, ANSWERED_OUTSIDE, BUSY, CONFLICT, FAILED, INVALID, DISMISSED, GONE, ModelSession, NOT_OFFERED, pinPlace, Refused, TIMED_OUT, WITHDRAWN, type Handler } from "../model/session.ts";

// How long an answer waits for the plugin to say whether the ask took it.

// This agent, as protocol/agents.json lists it.
const SELF = agent("claude-code");
export const ANSWER_WAIT_MS = 30_000;
// How long a permission prompt Claude Code says is open may go without the
// plugin's ask before PiRC says the plugin was kept from it.
export const UNASKED_MS = 2_000;
// What a session waits on when Claude Code keeps its permission prompts from
// PiRC's plugin: its security plugin (cc-plugin-sec-default), seated where
// the computer has managed settings, skips the plugin's permission hook, and
// a session that ran under them keeps it until it restarts.
export const UNASKED_TEXT = "a permission prompt Claude Code keeps from PiRC: answer it at the computer, and restart the session for PiRC to answer the next";
/**
 * How long a message steered into a running turn may take to enter it
 * before the client hears it is queued: Claude Code takes it after the
 * tool calls under way, which can run for minutes.
 */
export const STEER_ACK_MS = 3_000;
// How long after that an answer still unheard of keeps the ask from another.
export const LATE_GIVE_UP_MS = 120_000;

export type Model = { provider: string; id: string; name: string; reasoning: boolean; contextWindow: number; input: string[] };

export const EFFORTS = ["low", "medium", "high", "xhigh", "max"];

// Claude Code's stop reasons as AgentMessage.stop_reason.
const STOP: Record<string, number> = { end_turn: 1, stop_sequence: 1, pause_turn: 1, tool_use: 2, max_tokens: 4, model_context_window_exceeded: 4, refusal: 5 };

// Claude Code's tools as ToolCall.kind.
const TOOL_KIND: Record<string, number> = {
  Read: 1, Edit: 2, Write: 2, MultiEdit: 2, NotebookEdit: 2, Glob: 5, Grep: 5, Bash: 6, BashOutput: 6, KillShell: 6,
  WebFetch: 8, WebSearch: 8, ExitPlanMode: 9, EnterPlanMode: 9, AskUserQuestion: 11, Agent: 12, Task: 12,
};

const WHERE: Record<string, string> = { session: "for this session", localSettings: "in this project, for you", projectSettings: "in this project", userSettings: "everywhere", cliArg: "for this session" };
const MODE: Record<string, string> = { acceptEdits: "accept edits", default: "ask before edits", plan: "plan", auto: "auto", dontAsk: "don't ask", bypassPermissions: "bypass permissions" };

type Suggestion = { type: string; destination?: string; rules?: { toolName: string; ruleContent?: string }[]; behavior?: string; mode?: string; directories?: string[] };
type Decision = { behavior: "allow" | "deny"; message?: string; interrupt?: boolean; answers?: Record<string, string>; updatedPermissions?: Suggestion[] };
type Q = { question: string; header?: string; multiSelect?: boolean; options: { label: string; description?: string }[] };

/** What the session asks of the plugin: its commands, answered with a reply line. */
export type PluginCommand = (c: Record<string, unknown>) => Promise<{ ok: boolean; text: string }>;

/** What the person set on a session, which every client shares. */
export type Marks = { muted?: boolean; pinned?: number; hidden?: boolean };

export interface MarkStore {
  read(sessionId: string): Marks | undefined;
  write(sessionId: string, marks: Marks): void;
}

export interface ClaudeOptions {
  version: string;
  models: Model[];
  command: PluginCommand;
  emit: ConstructorParameters<typeof ModelSession>[0]["emit"];
  /** Saves a client's photo where Claude Code can read it; its path. */
  savePhoto: (sessionId: string, data: Uint8Array, mediaType: string) => string;
  /** A photo savePhoto saved, read back for the history; undefined when gone. */
  readPhoto?: (path: string) => Uint8Array | undefined;
  /**
   * Keeps a client's other file where Claude Code can read it, from the
   * path pircd saved it to (Attachment.path) or its bytes: the file's place
   * (attachments.ts takeFile and saveWhole).
   */
  saveFile?: (sessionId: string, client: string, a: { name: string; mediaType: string; inline: Uint8Array; path: string }) => Saved;
  /**
   * An image Claude sent the person (SendUserFile), kept beside the photos:
   * the copy's path, which readPhoto reads; undefined when it is no image
   * or cannot be read.
   */
  keepSent?: (sessionId: string, path: string) => string | undefined;
  /** The session's name from its transcript, as Claude Code titles it. */
  title: (transcript: string) => string | undefined;
  /** A plan file's text; undefined when it cannot be read. */
  readPlan?: (path: string) => string | undefined;
  /** The session this one took the place of in the process (a /clear, a resume). */
  replaces?: string;
  /** The launch that started Claude Code (PIRC_LAUNCH), for its first session. */
  launchId?: string;
  /** When each message of the transcript was written, by uuid. */
  stamps?: (transcript: string) => Map<string, number>;
  /** The uuids of the summaries compactions left in the transcript. */
  summaries?: (transcript: string) => Map<string, { tokensBefore: number; tokensAfter: number; auto: boolean }>;
  /** The model's message each assistant row is a part of, by uuid (stepsOf). */
  steps?: (transcript: string) => { steps: Map<string, string>; results: Map<string, number> };
  /** The messages sent while a turn ran, oldest first, from the transcript. */
  queued?: (transcript: string) => { at: number; text: string }[];
  /** Where Claude Code's terminal is (place.ts), if known. */
  place?: () => Place | undefined;
  /** What the person set on each session, kept across restarts, by session ID. */
  marks?: MarkStore;
  now?: () => number;
  /** UNASKED_MS, shorter in tests. */
  unaskedMs?: number;
}

// A permission's choices, kept to give the plugin its decision.
// An answer on its way: how the plugin closed its ask meanwhile, and
// whether the client was told it timed out.
type Answering = { closed?: number; late?: boolean };
type Pending = { tool: string; decisions: Map<string, Decision>; questions?: Q[] };

export class ClaudeSession {
  model!: ModelSession;
  private o: ClaudeOptions;
  private transcript = "";
  // The folder Claude Code runs in, from its hello.
  private folder = "";
  private current: Model;
  private effort = "";
  private working = false;
  // Prompts to send once the turn under way ends, as the terminal's queue.
  private later: { p: Prompt; client: string; key: string; id: string }[] = [];
  // Messages steered into the turn under way that Claude Code has not taken
  // in yet, shown in the queue until it does.
  private steering: { text: string; client: string; id: string }[] = [];
  private laterN = 0;
  private promptNow?: (p: Prompt, client: string, key: string) => Promise<string | void>;
  private aborted = false;
  // A stop asked for and taken, until the turn ends: asks given up on
  // meanwhile are withdrawn.
  private stopping = false;
  private waitingOn = "";
  // Each prompt's words as Claude Code keeps them, by entry: how the plugin
  // finds it to rewind or fork there.
  private raws = new Map<string, string>();
  // A permission prompt open with no ask from the plugin (UNASKED_TEXT).
  private unasked = false;
  private unaskedTimer: ReturnType<typeof setTimeout> | undefined;
  // The plugin said Claude Code's security plugin is seated here.
  private keptOut = false;
  private turn = 0;
  private step = 0;
  private agentItem = "";
  private stepModel = "";
  // The step's content blocks by Claude's index, as our block numbers.
  private blocks = new Map<number, number>();
  private nextBlock = 0;
  // Replies of the step after the first, when a call came between.
  private part = 0;
  private calls = new Map<string, string>();
  private noticeNumber: bigint | undefined;
  private compactions = 0;
  // Claude Code's slash commands, as the plugin's hello names them.
  private commandNames: Set<string> | undefined;
  private lastReply = "";
  private pending = new Map<string, Pending>();
  // Each client photo's file, by its ref (photoRef).
  private photos = new Map<string, string>();
  // Asks a client's answer is on its way to: the plugin's close of one
  // waits for the answer's reply, which says who answered it.
  private answering = new Map<string, Answering>();
  private costSoFar = 0;
  private spent = 0;
  // Tokens of the steps seen, as the cost is counted.
  private tokens = { inputTokens: 0n, outputTokens: 0n, cacheReadTokens: 0n, cacheWriteTokens: 0n };
  private name = "";
  // A name a client gave that Claude Code has not applied yet (it waits
  // for the turn to end): shown meanwhile, over the transcript's.
  private naming = "";
  private namingTurn = 0;
  private userN = 0;
  // Ids are this run's, so that a resumed session's never name another
  // entry the same: Claude Code's lines carry no ids of their own, and its
  // tool ids come again when a resumed session's history is read.
  private readonly runTag = Math.random().toString(36).slice(2, 10);

  constructor(o: ClaudeOptions) {
    this.o = o;
    this.current = o.models[0];
  }

  private id(local: string): string {
    return `${this.runTag}.${local}`;
  }

  /** A tool call's entry id, from Claude's tool id. */
  private callId(toolUseId: string): string {
    return this.id(`c.${toolUseId}`);
  }

  /** An entry's text cut to the cap, its `cut` set when it was. */
  private cut<T>(text: string, make: (t: string) => T): T & { cut: boolean } {
    const [t, cut] = cutText(text);
    return { ...make(t), cut };
  }

  private now(): number {
    return (this.o.now ?? Date.now)();
  }

  private turnId(): string {
    return `t${this.turn}`;
  }

  // --- the plugin's lines ---------------------------------------------------

  onLine(e: Record<string, any>): void {
    switch (e.t) {
      case "hello":
        return this.hello(e);
      case "user": {
        const text = String(e.text ?? "");
        const told = noPerson(text);
        this.user(told ?? text, told !== undefined ? 3 : fromOrigin(String(e.origin ?? "composer")));
        return;
      }
      case "turn_start":
        // Claude Code writes a session's name with its first message: one
        // started a moment ago has it now.
        this.rename();
        this.turn++;
        this.aborted = false;
        this.failed = false;
        return this.setWorking(true);
      case "step_start":
        return this.stepStart(typeof e.model === "string" ? e.model : this.current.id);
      case "delta":
        return this.delta(e.kind === "thinking" ? 2 : 1, Number(e.block), String(e.text ?? ""));
      case "step_end":
        return this.stepEnd(e);
      case "tool_block":
        if (typeof e.id === "string" && e.id) this.stepTools.push(e.id);
        return;
      case "tool_start": {
        const id = String(e.id);
        if (!id || id === "undefined") return;
        this.calls.set(String(e.key), id);
        const input = JSON.stringify(e.input ?? {});
        // Its call is written at the step's end, but Claude Code may run a
        // call while its step still streams, and a step may end unsaid: then
        // here, after the reply that came before it.
        if (!this.model.entry(this.callId(id))) {
          const reply = this.replyNow();
          this.writeCalls([{ id, name: String(e.name), input }], reply.length ? reply[0]!.id : undefined, reply);
        }
        this.inputs.set(id, input);
        return this.model.setTool(this.callId(id), { status: 2, cancellable: true, turnId: this.turnId() });
      }
      case "tool_end": {
        // Matched by the plugin's short key: Claude Code may scrub the id
        // from a line that carries a tool's output.
        const id = this.calls.get(String(e.key));
        this.calls.delete(String(e.key));
        if (id !== undefined) this.toolEnd(id, String(e.name), e.isError === true, String(e.text ?? ""));
        return;
      }
      case "usage":
        return this.usage(e);
      case "state":
        this.waitingOn = e.status === "waiting" ? String(e.waitingFor ?? "you") : "";
        this.watchUnasked();
        return this.state();
      case "kept":
        // Claude Code's security plugin is seated in this process: none of
        // its permission prompts will reach the plugin.
        if (!this.keptOut) {
          this.keptOut = true;
          this.notify(2, "Claude Code keeps this session's permission prompts from PiRC: restart the session for PiRC to answer them");
        }
        this.watchUnasked();
        return this.state();
      case "compacted": {
        const [summary] = cutText(String(e.summary ?? ""));
        this.model.write([{
          id: this.id(`k${++this.compactions}`), at: BigInt(this.now()), title: "Compacted",
          kind: { case: "compacted", value: { summary, tokensBefore: BigInt(Number(e.tokensBefore) || 0), tokensAfter: BigInt(Number(e.tokensAfter) || 0), trigger: e.auto ? 2 : 1 } },
        }]);
        return;
      }
      case "turn_end":
        // A step stopped without its step_end still gives what it held.
        if (this.agentItem) this.model.release(this.agentItem);
        this.aborted = e.aborted === true;
        this.stopping = false;
        this.failed = e.aborted !== true && (e.reason === "error" || e.reason === "refusal");
        this.turnLeft(this.failed);
        // A turn that ended, not stopped, is worth a notification: a
        // failed one as failed; one that said nothing, none.
        if (e.aborted !== true) {
          if (e.reason === "error" || e.reason === "refusal") this.notify(2, this.lastReply || (e.reason === "refusal" ? "Claude declined" : "The turn failed"));
          else if (this.lastReply && !this.later.length) this.notify(1, this.lastReply);
        }
        this.lastReply = "";
        this.rename();
        return this.setWorking(false);
      case "ask":
        this.clearUnasked();
        return this.ask(e);
      case "commands":
        if (Array.isArray(e.commands)) this.listCommands(e.commands);
        return;
      case "effort": {
        // Chosen at the terminal: a level we know, or not known.
        const level = String(e.level ?? "");
        this.effort = (EFFORTS as readonly string[]).includes(level) ? level : "";
        this.model.infoChange({ effortLabel: this.effort });
        return this.settings();
      }
      case "ask_closed":
      {
        const id = String(e.id);
        // Given up on as the turn was stopped: withdrawn; else the
        // terminal answered it (a background agent's may close after the
        // turn ended).
        const outcome = this.stopping ? WITHDRAWN : ANSWERED_OUTSIDE;
        const a = this.answering.get(id);
        if (a) {
          a.closed = outcome;
          // The client was told it timed out: its reply, which comes
          // before this close, is lost if it is not here soon.
          if (a.late)
            setTimeout(() => {
              if (this.answering.get(id) !== a) return;
              this.answering.delete(id);
              this.pending.delete(id);
              this.model.closeRequest(id, outcome);
              this.state();
            }, 2000).unref?.();
          return;
        }
        this.pending.delete(id);
        this.model.closeRequest(id, outcome);
        return this.state();
      }
      case "task":
        return this.task(e);
      case "task_end":
        return this.model.childRemoved(String(e.id));
      case "end":
        return this.model.ended(1);
    }
  }

  // A background task the session runs, for clients to see and stop.
  private task(t: Record<string, any>): void {
    if (typeof t.id !== "string" || !t.id) return;
    this.model.child({
      id: t.id,
      kind: [1, 3, 4, 5].includes(Number(t.kind)) ? Number(t.kind) : 4,
      title: String(t.title ?? "") || "Background task",
      detail: String(t.detail ?? ""),
      model: typeof t.model === "string" ? t.model : "",
      state: { status: 2 },
      canStop: true,
      startedAt: BigInt(Math.max(0, Math.floor(Number(t.startedAt) || 0))),
    });
  }

  /** The terminal's place changed: the info says the new one. */
  placeChanged(): void {
    if (this.model) this.model.infoChange({ place: placeInfo(this.o.place?.()) });
  }

  private hello(h: Record<string, any>): void {
    const id = typeof h.model === "string" ? h.model : String(h.model?.id ?? "");
    this.current = this.modelNamed(id) ?? this.current;
    if (EFFORTS.includes(String(h.effort ?? ""))) this.effort = String(h.effort);
    this.transcript = String(h.transcript ?? "");
    this.folder = String(h.cwd ?? "");
    this.model = new ModelSession({ sessionId: String(h.sessionId), emit: this.o.emit, handler: this.handler(), now: this.o.now });
    this.name = this.o.title(this.transcript) ?? "";
    // A session that took another's place in the process (a /clear, a
    // resume) keeps the marks of the one it replaces until it has its own.
    let marks = this.o.marks?.read(String(h.sessionId));
    if (!marks && this.o.replaces) {
      marks = this.o.marks?.read(this.o.replaces);
      if (marks) this.o.marks?.write(String(h.sessionId), marks);
    }
    this.model.info({
      agent: { id: SELF.id, name: SELF.name, adapterVersion: this.o.version },
      name: this.name,
      replaces: this.o.replaces ?? "",
      launchId: this.o.launchId ?? "",
      folder: this.folder,
      // Claude Code resumes a session by its ID (--resume).
      pastId: String(h.sessionId),
      runsAt: 1,
      startedAt: BigInt(this.now()),
      state: { status: 1 },
      modelLabel: this.current.name,
      effortLabel: this.effort,
      deliveries: [1, 2, 3],
      currency: "USD",
      // The plugin left the oldest rows out, or all of them.
      historyPartial: h.historyPartial === true,
      place: placeInfo(this.o.place?.()),
      muted: marks?.muted === true,
      pinned: marks?.pinned ?? 0,
      hidden: marks?.hidden === true,
    });
    this.settings();
    this.actions();
    if (Array.isArray(h.commands)) this.listCommands(h.commands);
    this.history(h.history ?? []);
    for (const t of Array.isArray(h.tasks) ? h.tasks : []) this.task(t);
  }

  private history(rows: { role: string; text: string; uuid?: string; toolUses?: { tool_use_id: string; tool: string; input: unknown; counts?: unknown; text?: string; isError?: boolean }[] }[]): void {
    let n = 0;
    // When each was written, from the transcript; a row it lacks takes the
    // time of the one before.
    const stamps = rows.length && this.o.stamps ? this.o.stamps(this.transcript) : new Map<string, number>();
    // A message's parallel calls come as a row each, a result in each: the
    // results wait for the message's last call, and come as they finished,
    // as they did live.
    const { steps, results: finished } = rows.length && this.o.steps ? this.o.steps(this.transcript) : { steps: new Map<string, string>(), results: new Map<string, number>() };
    let step = "";
    let results: { at: number; entries: MessageInitShape<typeof EntrySchema>[] }[] = [];
    const settle = () => {
      for (const r of results.sort((a, b) => a.at - b.at)) out.push(...r.entries);
      results = [];
      step = "";
    };
    let at = 0n;
    let turns = 0;
    let turnId = "";
    const out: MessageInitShape<typeof EntrySchema>[] = [];
    // A message sent while a turn ran: Claude Code keeps it beside the
    // conversation, so the rows leave it out. Placed by its time, in the turn
    // it came into; one from before the rows begin is not shown.
    const queued = rows.length && this.o.queued ? this.o.queued(this.transcript) : [];
    let q = 0;
    // A compaction's summary, which Claude Code keeps as a user message:
    // shown as the compaction, as it was live.
    const summaries = rows.length && this.o.summaries ? this.o.summaries(this.transcript) : new Map<string, { tokensBefore: number; tokensAfter: number; auto: boolean }>();
    const user = (raw: string, startsTurn: boolean) => {
      // What no person sent says so, in a line, not as Claude Code's tags.
      const told = noPerson(raw);
      // A client's photos, named in the prompt, shown as photos.
      const { text: said, paths } = photoPaths(told ?? typed(raw));
      // And its other files, named in lines of their own at the end.
      const { text, attachments: files } = splitAttachments(said);
      const found = paths.map((p) => this.o.readPhoto?.(p));
      // A photo gone from its file has no bytes to fetch either.
      const attachments = [...images(paths.map((p, i) => ({ mimeType: photoType(p), data: found[i] ?? new Uint8Array() })), (i) => (found[i] ? this.photoRef(paths[i]) : "")), ...files.map((f) => fileShown({ name: f.name, mimeType: f.mimeType, size: Number(f.size) }))];
      if (!text && !attachments.length) return;
      if (startsTurn || !turnId) turnId = `h${++turns}`;
      if (told === undefined) this.raws.set(this.id(`h${n}`), raw);
      out.push({ id: this.id(`h${n++}`), turnId, at, ...this.cut(text, (t) => ({ kind: { case: "user" as const, value: { text: t, attachments, from: told !== undefined ? 3 : 0 } } })) });
    };
    let begun = false;
    for (const r of rows) {
      const t = r.uuid ? stamps.get(r.uuid) : undefined;
      if (t) {
        if (!begun) while (q < queued.length && queued[q].at < t) q++;
        begun = true;
        for (; q < queued.length && queued[q].at < t; q++) {
          settle();
          at = BigInt(queued[q].at);
          user(queued[q].text, false);
        }
        at = BigInt(t);
      }
      const k = r.role === "user" && r.uuid ? summaries.get(r.uuid) : undefined;
      if (k) {
        settle();
        turnId = "";
        const [summary] = cutText(r.text ?? "");
        out.push({ id: this.id(`h${n++}`), at, title: "Compacted", kind: { case: "compacted", value: { summary, tokensBefore: BigInt(k.tokensBefore), tokensAfter: BigInt(k.tokensAfter), trigger: k.auto ? 2 : 1 } } });
        continue;
      }
      if (r.role === "user") {
        // Each prompt typed starts a turn of the history.
        if (r.text) settle();
        user(r.text ?? "", true);
        continue;
      }
      const s = r.uuid ? (steps.get(r.uuid) ?? "") : "";
      if (!s || s !== step) settle();
      step = s;
      const uses = r.toolUses ?? [];
      if (r.text) out.push({ id: this.id(`h${n++}`), turnId, at, ...this.cut(r.text, (t) => ({ kind: { case: "agent" as const, value: { blocks: [{ kind: 1, text: t }], stopReason: uses.length ? 2 : 1 } } })) });
      for (const u of uses) out.push(this.callEntry(u.tool_use_id, u.tool, JSON.stringify(u.input ?? {}), turnId, at));
      // A call with no result never ended.
      for (const u of uses) {
        if (u.text === undefined) continue;
        const input = JSON.stringify(u.input ?? {});
        // Counted by the plugin before it cut the input.
        const changes = changesOf(u.tool, input, u.text).map((c) => (Array.isArray(u.counts) ? { ...c, added: Number(u.counts[0]) || 0, removed: Number(u.counts[1]) || 0 } : c));
        const entries = [this.resultEntry(u.tool_use_id, u.isError === true, u.text, changes, turnId, at)];
        const sent = u.tool === "SendUserFile" && u.isError !== true ? this.sentEntry(u.tool_use_id, input, turnId, at) : undefined;
        if (sent) entries.push(sent);
        // One the transcript does not place keeps its place among the rest.
        results.push({ at: finished.get(u.tool_use_id) ?? (results.at(-1)?.at ?? -1) + 1e-6, entries });
      }
    }
    settle();
    for (; begun && q < queued.length; q++) {
      at = BigInt(queued[q].at);
      user(queued[q].text, false);
    }
    this.model.write(out);
  }

  private callEntry(toolUseId: string, name: string, input: string, turnId: string, at: bigint): MessageInitShape<typeof EntrySchema> {
    const [i, inputCut] = cutText(input);
    return {
      id: this.callId(toolUseId),
      turnId,
      at,
      kind: { case: "call", value: { name, kind: TOOL_KIND[name] ?? 10, summary: summarize(name, input), description: said(input), input: i, inputCut } },
    };
  }

  private resultEntry(toolUseId: string, isError: boolean, output: string, changes: FileChange[], turnId: string, at: bigint): MessageInitShape<typeof EntrySchema> {
    const [o, outputCut] = cutText(output);
    const callId = this.callId(toolUseId);
    return { id: `${callId}:r`, turnId, at, kind: { case: "result", value: { callId, status: isError ? 4 : 3, output: o, outputCut, changes } } };
  }

  // Calls of the step, written after its reply; each waits to start.
  private writeCalls(calls: { id: string; name: string; input: string }[], endReply?: string, before: MessageInitShape<typeof EntrySchema>[] = []): void {
    const at = BigInt(this.now());
    const fresh = calls.filter((c) => !this.model.entry(this.callId(c.id)));
    this.model.write([...before, ...fresh.map((c) => this.callEntry(c.id, c.name, c.input, this.turnId(), at))], { endReply });
    for (const c of fresh) {
      this.inputs.set(c.id, c.input);
      this.model.setTool(this.callId(c.id), { status: 1, turnId: this.turnId() });
    }
  }

  private toolEnd(id: string, name: string, isError: boolean, output: string): void {
    const callId = this.callId(id);
    if (!this.model.entry(callId)) this.writeCalls([{ id, name, input: this.inputs.get(id) ?? "{}" }]);
    if (this.model.entry(`${callId}:r`)) return;
    const input = this.inputs.get(id);
    this.inputs.delete(id);
    // Made from the call's input; a write's result says whether it made
    // the file.
    const changes = input !== undefined ? changesOf(name, input, output) : [];
    const sent = name === "SendUserFile" && !isError ? this.sentEntry(id, input ?? "{}", this.turnId(), BigInt(this.now())) : undefined;
    this.model.write([this.resultEntry(id, isError, output, changes, this.turnId(), BigInt(this.now())), ...(sent ? [sent] : [])], { endTools: [callId] });
  }

  // What Claude sent the person (SendUserFile): its images, shown as
  // images; its other files by name, as their bytes stay on the computer.
  private sentEntry(toolUseId: string, input: string, turnId: string, at: bigint): MessageInitShape<typeof EntrySchema> | undefined {
    let v: { files?: unknown; caption?: unknown };
    try {
      v = JSON.parse(input);
    } catch {
      return undefined;
    }
    const files = Array.isArray(v.files) ? v.files.filter((f): f is string => typeof f === "string" && f !== "") : [];
    if (!files.length) return undefined;
    const kept = files.map((f) => (IMAGE.test(f) ? this.o.keepSent?.(this.model.sessionId, f) : undefined));
    const shown = files.flatMap((_f, i) => (kept[i] ? [kept[i]!] : []));
    const rest = files.filter((_f, i) => !kept[i]);
    const caption = typeof v.caption === "string" ? v.caption.trim() : "";
    const markdown = [caption, ...rest.map((f) => `- \`${f.slice(f.lastIndexOf("/") + 1)}\``)].filter(Boolean).join("\n");
    const attachments = images(shown.map((p) => ({ mimeType: photoType(p), data: this.o.readPhoto?.(p) ?? new Uint8Array() })), (i) => this.photoRef(shown[i]!));
    const [md] = cutText(markdown);
    return { id: `${this.callId(toolUseId)}:sent`, turnId, at, kind: { case: "custom", value: { label: SENT_LABEL, markdown: md, images: attachments } } };
  }

  /** A photo's ref, the same for the same file in every run. */
  private photoRef(path: string): string {
    const ref = `photo:${path.slice(path.lastIndexOf("/") + 1)}`;
    this.photos.set(ref, path);
    return ref;
  }

  private user(text: string, from: number, client = "", idempotencyKey = "", attachments: Attachment[] = []): string {
    if (!text && !attachments.length) return "";
    // Typed while no turn runs, it starts the next.
    const id = this.id(`u${this.userN++}`);
    if (from !== 3) this.raws.set(id, text);
    this.model.write([{ id, turnId: this.working ? this.turnId() : `t${this.turn + 1}`, at: BigInt(this.now()), ...this.cut(text, (t) => ({ kind: { case: "user" as const, value: { text: t, attachments, from, client, idempotencyKey } } })) }]);
    // Latest's 0 is the agent's reply: a prompt whose sender is not known
    // is still a person's, and previews as one.
    this.model.infoChange({ latest: { from: from || 1, text: previewText(text, attachments), at: BigInt(this.now()) } });
    return id;
  }

  // The step's reply item is made with its first text, so that a step
  // that only calls a tool leaves no empty message.
  // A model as Claude Code names it: its id, perhaps with a suffix
  // ("[1m]"), or an alias ("opus").
  private modelNamed(id: string): Model | undefined {
    return this.o.models.find((m) => m.id === id) ?? this.o.models.find((m) => id.startsWith(m.id)) ?? this.o.models.find((m) => id.includes(m.name.split(" ")[0].toLowerCase()));
  }

  // Whether the last turn failed (an error, a refusal).
  private failed = false;
  // The ids of the calls the step streams, in order.
  private stepTools: string[] = [];
  // Each call's input, by Claude's tool id, until it ends: its changes.
  private inputs = new Map<string, string>();

  private stepStart(model: string): void {
    // A step that ended unsaid keeps what it streamed.
    this.closeReply(0);
    this.step++;
    this.stepModel = model;
    // A model chosen at the terminal (/model) shows here first.
    const m = this.modelNamed(model);
    if (m && m.id !== this.current.id) {
      this.current = m;
      this.model.infoChange({ modelLabel: m.name });
      this.settings();
    }
    this.agentItem = this.id(`a${this.turn}.${this.step}`);
    this.blocks.clear();
    this.nextBlock = 0;
    this.part = 0;
    this.stepTools = [];
  }

  private delta(kind: number, index: number, text: string): void {
    if (!this.agentItem || !text) return;
    // Text after a call the step's reply was written for: a reply of its own.
    if (this.model.entry(this.agentItem)) {
      this.agentItem = this.id(`a${this.turn}.${this.step}.${++this.part}`);
      this.blocks.clear();
      this.nextBlock = 0;
    }
    if (!this.model.reply(this.agentItem)) this.model.setReply(this.agentItem, { turnId: this.turnId(), at: BigInt(this.now()), kind: { case: "agent", value: { model: this.stepModel } } });
    let b = this.blocks.get(index);
    if (b === undefined) {
      b = this.nextBlock++;
      this.blocks.set(index, b);
    }
    this.model.replyText(this.agentItem, b, text, kind);
  }

  // The step's reply as it stands, written before a call it runs before the
  // step ends; nothing when it has no text or is written already.
  private replyNow(): MessageInitShape<typeof EntrySchema>[] {
    if (!this.agentItem || this.model.entry(this.agentItem)) return [];
    this.model.release(this.agentItem);
    const r = this.model.reply(this.agentItem);
    if (r?.kind.case !== "agent" || !r.kind.value.blocks.length) return [];
    const blocks = r.kind.value.blocks.map((b) => ({ kind: b.kind, text: b.text }));
    this.said(blocks);
    return [{ id: r.id, turnId: r.turnId, at: r.at, cut: r.cut, kind: { case: "agent", value: { blocks, model: r.kind.value.model, stopReason: 2 } } }];
  }

  // The reply's text as the session's latest.
  private said(blocks: { kind: number; text: string }[]): void {
    const text = blocks.filter((b) => b.kind === 1).map((b) => b.text).join("\n");
    if (!text) return;
    this.lastReply = text;
    this.model.infoChange({ latest: { from: 0, text: text.slice(0, 300), at: BigInt(this.now()) } });
  }

  private stepCalls(e: Record<string, any>): { id: string; name: string; input: string }[] {
    return (e.toolUses ?? [])
      .map((t: Record<string, unknown>, i: number) => ({ id: typeof t.id === "string" && t.id ? t.id : this.stepTools[i], name: String(t.name), input: JSON.stringify(t.input ?? {}) }))
      .filter((c: { id?: string }) => c.id) as { id: string; name: string; input: string }[];
  }

  private stepEnd(e: Record<string, any>): void {
    if (!this.agentItem) return;
    // Written already, before a call: only the calls not yet written.
    if (this.model.entry(this.agentItem)) {
      this.writeCalls(this.stepCalls(e));
      this.agentItem = "";
      return;
    }
    // Streamed text still held back (a secret may begin there) is in it.
    this.model.release(this.agentItem);
    const it = this.model.reply(this.agentItem);
    const blocks = it?.kind.case === "agent" ? it.kind.value.blocks.map((b) => ({ kind: b.kind, text: b.text })) : [];
    // A step that streamed nothing still says what it answered.
    let cut = it?.cut ?? false;
    if (!blocks.length && typeof e.answer === "string" && e.answer) {
      const [text, c] = cutText(e.answer);
      cut ||= c;
      blocks.push({ kind: 1, text });
    }
    const u = (e.usage ?? {}) as Record<string, number>;
    this.tokens.inputTokens += BigInt(u.input_tokens ?? 0);
    this.tokens.outputTokens += BigInt(u.output_tokens ?? 0);
    this.tokens.cacheReadTokens += BigInt(u.cache_read_input_tokens ?? 0);
    this.tokens.cacheWriteTokens += BigInt(u.cache_creation_input_tokens ?? 0);
    const stopReason = e.stopReason === null ? 3 : (STOP[e.stopReason ?? ""] ?? 1);
    const reply: MessageInitShape<typeof EntrySchema>[] = [];
    if (blocks.length) {
      reply.push({
        id: this.agentItem,
        turnId: this.turnId(),
        at: it?.at ?? BigInt(this.now()),
        cut,
        kind: {
          case: "agent",
          value: {
            blocks,
            model: this.stepModel,
            stopReason,
            usage: { input: BigInt(u.input_tokens ?? 0), output: BigInt(u.output_tokens ?? 0), cacheRead: BigInt(u.cache_read_input_tokens ?? 0), cacheWrite: BigInt(u.cache_creation_input_tokens ?? 0) },
          },
        },
      });
      this.said(blocks);
    }
    // The step's result names its calls by place only: each is the call
    // streamed in that place. The reply and its calls go in one event, the
    // reply leaving Live.
    this.writeCalls(this.stepCalls(e), this.agentItem, reply);
    this.agentItem = "";
  }

  private usage(e: Record<string, any>): void {
    // No cost where it is not billed by the token (the plugin sends none).
    const billed = typeof e.usd === "number";
    if (billed) {
      if (e.usd < this.costSoFar) this.costSoFar = 0; // /clear starts Claude Code's ledger over
      this.spent += e.usd - this.costSoFar;
      this.costSoFar = e.usd;
    }
    const tokens = Number(e.tokens ?? 0);
    const window = Number(e.window ?? this.current.contextWindow);
    this.model.usage({ contextTokens: BigInt(tokens), contextWindow: BigInt(window), ...(billed ? { cost: this.spent, currency: "USD" } : {}), wholeSession: true, ...this.tokens });
    this.model.infoChange({ cost: billed ? this.spent : undefined, contextPercent: window ? Math.min(100, Math.round((tokens / window) * 100)) : 0 });
  }

  private setWorking(on: boolean): void {
    this.working = on;
    if (!on) void this.sendLater();
    // A dialog stays after the turn: a background agent's permission
    // prompt, raised while the turn ran, waits on at the terminal. Claude
    // Code says when it no longer waits (session.state).
    this.state();
    this.actions();
  }

  // A permission prompt Claude Code says is open, and no ask from the
  // plugin for it: after a moment (at once where the plugin said it is
  // kept out), PiRC says why it can't put it to the person.
  private watchUnasked(): void {
    const prompt = this.waitingOn === "permission prompt" && !this.model.state.requests.some((r) => r.blocking);
    if (!prompt) return this.clearUnasked();
    if (this.unasked || this.unaskedTimer) return;
    const mark = () => {
      this.unaskedTimer = undefined;
      if (this.waitingOn !== "permission prompt" || this.model.state.requests.some((r) => r.blocking)) return;
      this.unasked = true;
      this.state();
      this.notify(4, UNASKED_TEXT[0]!.toUpperCase() + UNASKED_TEXT.slice(1));
    };
    if (this.keptOut) return mark();
    this.unaskedTimer = setTimeout(mark, this.o.unaskedMs ?? UNASKED_MS);
    this.unaskedTimer.unref?.();
  }

  private clearUnasked(): void {
    if (this.unaskedTimer) clearTimeout(this.unaskedTimer);
    this.unaskedTimer = undefined;
    this.unasked = false;
  }

  private state(): void {
    const open = this.model.state.requests.filter((r) => r.blocking);
    const state = open.length
      ? { status: 3, waitingFor: 1, waitingText: open[0].title, turn: this.working }
      : this.waitingOn
        ? { status: 3, waitingFor: 2, waitingText: this.unasked ? UNASKED_TEXT : this.waitingOn, turn: this.working }
        : this.working
          ? { status: 2 }
          : { status: 1, stopReason: this.turn ? (this.aborted ? 2 : this.failed ? 3 : 1) : 0 };
    this.model.infoChange({ state, openRequests: this.model.state.requests.length });
  }

  private rename(): void {
    const name = this.o.title(this.transcript);
    // Held until Claude Code has it, or past the turn after the one it
    // waited for (a name Claude Code dropped).
    if (this.naming) {
      if (name !== this.naming && this.turn <= this.namingTurn) return;
      this.naming = "";
    }
    if (name && name !== this.name) {
      this.name = name;
      this.model.infoChange({ name });
    }
  }

  private settings(): void {
    this.model.settings({
      settings: [
        {
          id: "model", name: "Model", category: 1, scope: 1, kind: 1, known: true, current: this.current.id,
          values: this.o.models.map((m) => ({ id: m.id, label: m.name, reasoning: m.reasoning, contextWindow: BigInt(m.contextWindow), images: m.input.includes("image") })),
        },
        { id: "effort", name: "Effort", category: 2, scope: 1, kind: 1, known: this.effort !== "", current: this.effort, values: EFFORTS.map((id) => ({ id, label: id })) },
      ],
    });
  }

  // Sets what the person set on the session, kept for its next run.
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

  private actions(): void {
    this.model.actions({
      actions: [
        { id: "stop", label: "Stop", available: this.working, unavailableReason: this.working ? "" : "nothing is running" },
        { id: "compact", label: "Compact", available: !this.working, unavailableReason: this.working ? "stop the turn first" : "", takes: [2] },
        { id: "rename", label: "Rename", available: true, takes: [2] },
        { id: "copy", label: "Copy last reply", available: true },
        // Claude Code's rewind and branch, through its plugin API: back to
        // before a prompt, or a new session from what came before it, or
        // from all of it.
        { id: "rewind", label: "Rewind", available: !this.working, unavailableReason: this.working ? "stop the turn first" : "", takes: [1] },
        { id: "fork", label: "Fork", available: !this.working, unavailableReason: this.working ? "stop the turn first" : "", takes: [1] },
        { id: "clone", label: "Clone", available: !this.working, unavailableReason: this.working ? "stop the turn first" : "" },
        // Claude Code's /reload-plugins: the plugin and its bridge, as installed now.
        { id: "claude-code/reload", label: "Reload", available: !this.working, unavailableReason: this.working ? "stop the turn first" : "" },
        // Claude Code's /clear: a new conversation, which takes this one's place.
        { id: "clear", label: "New session", available: !this.working, unavailableReason: this.working ? "stop the turn first" : "" },
        // Claude Code's /exit, once no turn runs: it would wait for the turn.
        { id: "quit", label: "Quit", available: !this.working, unavailableReason: this.working ? "stop the turn first" : "" },
        { id: "mute", label: "Mute", available: !this.model.state.info?.muted },
        { id: "unmute", label: "Unmute", available: !!this.model.state.info?.muted },
        // Pin also while pinned, to move it.
        { id: "pin", label: "Pin", available: true },
        { id: "unpin", label: "Unpin", available: !!this.model.state.info?.pinned },
        { id: "hide", label: "Hide", available: !this.model.state.info?.hidden },
        { id: "unhide", label: "Unhide", available: !!this.model.state.info?.hidden },
      ],
    });
  }

  // --- questions -----------------------------------------------------------

  private ask(a: Record<string, any>): void {
    const id = String(a.id);
    const tool = String(a.tool);
    const input = (a.input ?? {}) as Record<string, unknown>;
    if (tool === "AskUserQuestion" && Array.isArray(input.questions)) return this.form(id, input.questions as Q[]);
    if (tool === "ExitPlanMode") {
      // The plan as the call gives it, else its file.
      let text = typeof input.plan === "string" ? input.plan.trim() : "";
      if (!text && typeof a.planFile === "string" && a.planFile) text = this.o.readPlan?.(a.planFile)?.trim() ?? "";
      const plan = cutText(text)[0];
      // Claude Code takes a plugin's "change it" for a plan, never its
      // approval: that is the person's at the computer.
      this.pending.set(id, { tool, decisions: new Map([["change", { behavior: "deny" }]]) });
      this.model.request({
        id, title: "Claude's plan is ready", blocking: true,
        kind: { case: "planReview", value: { plan, path: String(a.planFile ?? ""), takesReply: true, options: [opt("approve", "Approve", 1, { atComputer: true }), opt("change", "Tell Claude what to change", 4, { takesReply: true })] } },
      });
      this.notify(5, "Claude's plan is ready");
      return this.state();
    }
    const decisions = new Map<string, Decision>([["yes", { behavior: "allow" }]]);
    const options = [opt("yes", "Yes", 1)];
    (a.suggestions ?? []).forEach((u: Suggestion, i: number) => {
      const o = offer(u);
      if (!o) return;
      decisions.set(`s${i}`, { behavior: "allow", updatedPermissions: [u] });
      options.push(opt(`s${i}`, o.label, o.kind, { rule: o.rule, effect: o.effect }));
    });
    decisions.set("no", { behavior: "deny" });
    options.push(opt("no", "No, and tell Claude what to do differently", 4, { takesReply: true }));
    this.pending.set(id, { tool, decisions });
    const target = describe(input);
    this.model.request({
      // The target is the permission's own: no text beside it, as Codex's.
      id, title: `Allow ${tool}?`, blocking: true,
      kind: { case: "permission", value: { subject: subjectOf(tool), target, folder: this.folder, reason: said(JSON.stringify(input)), options } },
    });
    this.notify(4, `Allow ${tool}? ${target}`);
    this.state();
  }

  // Claude Code's slash commands, for clients: its own built-in ones run
  // at the computer (most are interactive), but those an action or a
  // setting does; skills, the person's own, plugins' and MCP prompts run
  // from here.
  private listCommands(list: unknown[]): void {
    const all = list.map((c) => (typeof c === "string" ? { name: c, description: "", source: "builtin" } : (c as { name: string; description?: string; source?: string })));
    this.commandNames = new Set(all.map((c) => String(c.name)));
    const KIND: Record<string, number> = { builtin: 1, user: 2, plugin: 4, mcp: 5 };
    const builtin = (c: { source?: string }) => (c.source ?? "builtin") === "builtin";
    this.model.commands({
      commands: all.map((c) => {
        const name = String(c.name);
        const action = builtin(c) ? (BUILTIN_ACTION[name] ?? "") : "";
        const setting = builtin(c) ? (BUILTIN_SETTING[name] ?? "") : "";
        return {
          name,
          description: String(c.description ?? ""),
          kind: KIND[c.source ?? ""] ?? 4,
          argumentHint: action === "compact" ? "<instructions>" : action === "rename" ? "<name>" : setting ? `<${setting}>` : "",
          action,
          setting,
          // PiRC's own /pirc joins the computer: there only.
          atComputer: (builtin(c) && !action && !setting) || name === "pirc",
        };
      }),
    });
  }

  // A notice a notification may show: its number rises with each.
  private notify(kind: number, text: string): void {
    this.noticeNumber = nextNumber(this.noticeNumber, this.now());
    this.model.infoChange({ notice: { number: this.noticeNumber, kind, text: noticeText(plainText(text)) } });
  }

  // What a turn that ended leaves open: a call still going ends cancelled, a
  // reply still streaming stopped (or failed). A question stays: a
  // background agent's may outlive the turn, and the plugin closes each.
  private turnLeft(failed = false): void {
    const tools = this.model.state.live?.tools ?? {};
    const open = Object.keys(tools).filter((id) => this.model.entry(id) && !this.model.entry(`${id}:r`));
    const at = BigInt(this.now());
    if (open.length) this.model.write(open.map((callId) => ({ id: `${callId}:r`, turnId: tools[callId].turnId, at, kind: { case: "result" as const, value: { callId, status: 5 } } })), { endTools: open });
    for (const id of Object.keys(this.model.state.live?.tools ?? {})) this.model.setTool(id, undefined);
    this.inputs.clear();
    this.closeReply(failed ? 5 : 3);
  }

  // The step's live reply written as it stands, with this stop reason
  // (0: not said); one with no text leaves Live with nothing written.
  private closeReply(stopReason: number): void {
    if (!this.agentItem) return;
    this.model.release(this.agentItem);
    const r = this.model.reply(this.agentItem);
    if (r?.kind.case === "agent" && r.kind.value.blocks.length) {
      this.model.write([{ id: r.id, turnId: r.turnId, at: r.at, cut: r.cut, kind: { case: "agent", value: { blocks: r.kind.value.blocks.map((b) => ({ kind: b.kind, text: b.text })), model: r.kind.value.model, stopReason } } }], { endReply: r.id });
    } else if (r) this.model.setReply(r.id, undefined);
    this.agentItem = "";
  }

  private form(id: string, qs: Q[]): void {
    this.pending.set(id, { tool: "AskUserQuestion", decisions: new Map(), questions: qs });
    this.model.request({
      id, title: qs[0]?.question ?? "Claude has a question", blocking: true,
      kind: {
        case: "form",
        value: {
          questions: qs.map((q, i) => ({
            id: `q${i}`, header: q.header ?? "", text: q.question, kind: q.multiSelect ? 5 : 4, other: true, required: true,
            options: q.options.map((o, j) => opt(`o${j}`, o.label, 0, { description: o.description ?? "" })),
          })),
        },
      },
    });
    this.notify(3, qs[0]?.question ?? "Claude has a question");
    this.state();
  }

  private decide(r: Request, a: { optionId: string; reply: string; fields: { questionId: string; optionIds: string[]; text: string; note: string }[]; dismiss: boolean; note: string }): Decision {
    const p = this.pending.get(r.id);
    if (!p) throw new Refused(4, "that question is no longer open");
    if (a.dismiss) return { behavior: "deny", message: "Dismissed from PiRC.", interrupt: true };
    if (p.questions) {
      const answers: Record<string, string> = {};
      p.questions.forEach((q, i) => {
        const f = a.fields.find((x) => x.questionId === `q${i}`);
        // Every question is required, its choices its own, and one choice
        // only unless it takes several.
        const labels = (f?.optionIds ?? []).map((o) => (/^o(0|[1-9]\d*)$/.test(o) ? q.options[Number(o.slice(1))]?.label : undefined));
        if (labels.some((l) => l === undefined)) throw new Refused(INVALID, `no such choice for "${q.question}"`);
        if (new Set(f?.optionIds).size < labels.length) throw new Refused(INVALID, `a choice for "${q.question}" is given twice`);
        if (!q.multiSelect && labels.length + (f?.text.trim() ? 1 : 0) > 1) throw new Refused(INVALID, `"${q.question}" takes one choice`);
        if (!f || (!labels.length && !f.text.trim())) throw new Refused(INVALID, `"${q.question}" has no answer`);
        const picked = [...labels, ...(f.text.trim() ? [f.text.trim()] : [])].join(", ");
        answers[q.question] = f.note.trim() ? `${picked} (${f.note.trim()})` : picked;
      });
      if (a.note.trim() && p.questions.length) {
        const last = p.questions[p.questions.length - 1].question;
        if (answers[last] !== undefined) answers[last] += ` (${a.note.trim()})`;
      }
      return { behavior: "allow", answers };
    }
    // A written reply alone to a plan: what to change.
    const d = p.decisions.get(!a.optionId && a.reply.trim() && p.tool === "ExitPlanMode" ? "change" : a.optionId);
    if (!d) throw new Refused(INVALID, "no such choice");
    if (d.behavior === "deny") {
      const words = a.reply.trim();
      return { behavior: "deny", message: words || "Denied from PiRC.", ...(p.tool === "ExitPlanMode" ? {} : { interrupt: !words }) };
    }
    return d;
  }

  // --- clients' commands ----------------------------------------------------

  private showLater(): void {
    this.model.queue({ entries: [
      ...this.steering.map((x) => ({ id: x.id, text: x.text, delivery: 2, editable: false, client: x.client })),
      ...this.later.map((x) => ({ id: x.id, text: x.p.text.trim(), delivery: 3, editable: false, client: x.client })),
    ], complete: false });
  }

  // The first prompt queued, once the turn has ended; the next after its turn.
  private async sendLater(): Promise<void> {
    await Promise.resolve();
    if (this.working || !this.later.length || !this.promptNow) return;
    const x = this.later.shift()!;
    this.showLater();
    try {
      await this.promptNow(create(PromptSchema, { ...x.p, delivery: 1 }), x.client, x.key);
    } catch (e) {
      this.notify(2, `A prompt queued for after the turn was not sent: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  private handler(): Handler {
    const plugin: PluginCommand = (c) => this.o.command(c);
    const must = async (c: Record<string, unknown>) => {
      const r = await plugin(c);
      if (!r.ok && r.text?.startsWith("conflict")) throw new Refused(CONFLICT, "that was answered first, at the computer");
      if (!r.ok) throw new Error(r.text || "Claude Code refused it");
      return r;
    };
    const h: Handler = {
      other: async (c) => {
        // A background task stopped: Claude Code's TaskStop.
        if (c.body.case === "child") {
          const { childId, change } = c.body.value;
          if (change !== 1) throw new Refused(NOT_OFFERED, "Claude Code's background tasks take no messages");
          if (!this.model.state.children.some((x) => x.id === childId)) throw new Refused(GONE, "that task has ended");
          await must({ c: "stopTask", id: childId });
          return;
        }
        // A client photo's bytes, from its file.
        const { ref, offset } = bytesAsked(c);
        const path = this.photos.get(ref);
        return bytesReply(path ? this.o.readPhoto?.(path) : undefined, path ? photoType(path) : "", offset);
      },
      prompt: async (p, client, key) => {
        // Refused before any file is saved: a refused prompt leaves none.
        // A photo pircd passes by its path (too big to see) is a file.
        const photos = p.attachments.filter((at) => at.mediaType.startsWith("image/") && !at.path);
        const others = p.attachments.filter((at) => !at.mediaType.startsWith("image/") || at.path);
        if (others.length && !this.o.saveFile) throw new Refused(NOT_OFFERED, "Claude Code takes photos only here");
        if (!p.command && !p.text.trim() && !p.attachments.length) throw new Refused(INVALID, "an empty prompt");
        if (p.delivery > 3) throw new Refused(NOT_OFFERED, "Claude Code takes a prompt now, into the turn under way, or after it");
        if (p.delivery === 3 && this.working) {
          // Held here, and sent as the turn ends.
          this.later.push({ p, client, key, id: `later${++this.laterN}` });
          return this.showLater();
        }
        const steer = p.delivery === 2;
        if (this.working && !steer) throw new Refused(BUSY, "Claude is working: steer, queue it for after the turn, or wait for the turn to end");
        // A listed command (ModelSession checked it runs from here).
        if (p.command) {
          if (p.attachments.length) throw new Refused(INVALID, "a command takes no files");
          await must({ c: "run", command: p.command, args: p.text });
          return this.user(`/${p.command}${p.text ? ` ${p.text}` : ""}`, 2, client, key);
        }
        // Text Claude Code reads as a command it did not list (one added
        // since, or none): run as one, as the terminal would; Claude Code
        // takes no such text as a prompt.
        const typed = /^\/([a-z][\w:-]*)(?:\s+([\s\S]*))?$/i.exec(p.text.trim());
        if (typed) {
          if (p.attachments.length) throw new Refused(INVALID, "a command takes no files");
          const r = await plugin({ c: "run", command: typed[1], args: (typed[2] ?? "").trim() });
          if (!r.ok) throw new Refused(NOT_OFFERED, r.text?.startsWith("blocked: ") ? r.text.slice(9) : `Claude Code has no /${typed[1]} command`);
          return this.user(p.text.trim(), 2, client, key);
        }
        // Claude reads each photo and file from its own file, named in the
        // prompt; the chat shows the photo, and the file by its name.
        let files: Saved[];
        try {
          files = others.map((at) => this.o.saveFile!(this.model.sessionId, client, at));
        } catch (e) {
          throw new Refused(INVALID, e instanceof Error ? e.message : String(e));
        }
        const paths = photos.map((at) => this.o.savePhoto(this.model.sessionId, at.inline, at.mediaType));
        const text = withAttachments([p.text, ...paths.map(photoLine)].join("\n\n").trim(), files);
        const sent = must({ c: "prompt", text, wait: steer ? false : undefined });
        // The plugin does not hear its own prompt back: the entry is ours.
        const shown = () => this.user(p.text.trim(), 2, client, key, [...images(photos.map((a) => ({ mimeType: a.mediaType, data: a.inline })), (i) => this.photoRef(paths[i])), ...files.map(fileShown)]);
        if (!steer) {
          await sent;
          return shown();
        }
        // Steered: taken when it enters the turn, after the tool calls under
        // way. Not in by then: the client hears it is queued, the queue
        // shows it, and the chat does once Claude Code takes it in; refused
        // then, the session says why.
        let timer: NodeJS.Timeout | undefined;
        const late = new Promise<"late">((res) => {
          timer = setTimeout(() => res("late"), STEER_ACK_MS);
          timer.unref?.();
        });
        try {
          if ((await Promise.race([sent, late])) !== "late") return shown();
        } finally {
          clearTimeout(timer);
        }
        const id = `steer${++this.laterN}`;
        this.steering.push({ text: p.text.trim(), client, id });
        this.showLater();
        const done = () => {
          this.steering = this.steering.filter((x) => x.id !== id);
          this.showLater();
        };
        sent.then(
          () => {
            done();
            shown();
          },
          (e: unknown) => {
            done();
            this.notify(2, `A message was not sent: ${e instanceof Error ? e.message : String(e)}`);
          },
        );
        return;
      },
      answer: async (a, r, client) => {
        const decision = this.decide(r, a);
        if (this.answering.has(r.id)) throw new Refused(BUSY, "an answer to that is already on its way");
        const held: Answering = {};
        this.answering.set(r.id, held);
        const close = (outcome: number, by = "") => {
          this.answering.delete(r.id);
          this.pending.delete(r.id);
          this.model.closeRequest(r.id, outcome, by);
          this.state();
        };
        // The reply settles the ask whenever it comes, a late one too.
        const reply = must({ c: "answer", id: r.id, decision }).then(
          () => close(a.dismiss ? DISMISSED : ANSWERED, client),
          (err) => {
            // Refused: closed as the plugin said, if it said so meanwhile.
            if (held.closed !== undefined) close(held.closed);
            else this.answering.delete(r.id);
            throw err;
          },
        );
        let timer: NodeJS.Timeout | undefined;
        const wait = new Promise<"late">((res) => {
          timer = setTimeout(() => res("late"), ANSWER_WAIT_MS);
          timer.unref?.();
        });
        try {
          if ((await Promise.race([reply, wait])) !== "late") return;
        } finally {
          clearTimeout(timer);
        }
        // No word yet: the client hears so, and the reply, if it comes,
        // still settles the ask. One the plugin closed meanwhile is closed
        // as it said, its reply lost.
        reply.catch(() => {});
        held.late = true;
        if (held.closed !== undefined) close(held.closed);
        // Nothing heard for long: the answer is taken as lost, and the ask
        // takes another.
        else
          setTimeout(() => {
            if (this.answering.get(r.id) === held) this.answering.delete(r.id);
          }, LATE_GIVE_UP_MS).unref?.();
        throw new Refused(TIMED_OUT, "Claude Code did not say whether it took the answer");
      },
      setSetting: async (id, value) => {
        if (id === "model") {
          await must({ c: "model", id: value });
          this.current = this.o.models.find((m) => m.id === value) ?? this.current;
          this.model.infoChange({ modelLabel: this.current.name });
        } else {
          await must({ c: "effort", level: value });
          this.effort = value;
          this.model.infoChange({ effortLabel: value });
        }
        this.settings();
      },
      action: async (a) => {
        switch (a.id) {
          case "stop": {
            this.stopping = true;
            await must({ c: "abort" }).catch((e) => {
              this.stopping = false;
              throw e;
            });
            return;
          }
          case "compact":
            this.model.infoChange({ state: { status: 4 } });
            try {
              await must({ c: "compact", instructions: a.text || undefined });
            } finally {
              this.state();
            }
            return;
          case "rename":
            if (!a.text.trim()) throw new Refused(INVALID, "a name, please");
            await must({ c: "rename", name: a.text.trim() });
            this.name = this.naming = a.text.trim();
            this.namingTurn = this.turn;
            this.model.infoChange({ name: this.name });
            return;
          case "copy": {
            // A client copies the reply it shows; one that asks gets its text.
            const text = latestReply(conversation(this.model.state).entries);
            if (!text) throw new Refused(GONE, "there is no reply to copy");
            return text;
          }
          case "rewind":
          case "fork": {
            const e = this.model.entry(a.entryId);
            const raw = this.raws.get(a.entryId);
            if (!e || e.kind.case !== "user" || raw === undefined) throw new Refused(INVALID, "a message you sent, please");
            const path = conversation(this.model.state).entries;
            const at = path.findIndex((x) => x.id === a.entryId);
            if (at < 0) throw new Refused(GONE, "that message is not in the conversation now");
            // The same words sent again since: counted, so the plugin finds this one.
            const nth = path.slice(at + 1).filter((x) => x.kind.case === "user" && this.raws.get(x.id) === raw).length;
            await must({ c: a.id, text: raw, nth });
            if (a.id === "rewind") this.model.move(e.parent, { composerText: e.kind.value.text });
            return;
          }
          case "clone":
            await must({ c: "clone" });
            return;
          case "claude-code/reload":
            await must({ c: "reload" });
            return;
          case "clear":
            await must({ c: "clear" });
            return;
          case "quit":
            await must({ c: "quit" });
            return;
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
      // Only a command Claude Code has: "/tmp is full" is a prompt. A
      // plugin that does not say which it has: anything shaped like one.
      // A command typed and run as an action or setting shows as typed.
      typed: (text, client, key) => this.user(text, 2, client, key),
      isCommandText: (text) => {
        const name = /^\/([a-z][\w:-]*)(\s|$)/i.exec(text.trim())?.[1];
        return !!name && (!this.commandNames || this.commandNames.has(name));
      },
    };
    this.promptNow = h.prompt;
    return h;
  }
}

// Claude Code's built-in commands a client runs as an action, or as a
// setting, from here.
const BUILTIN_ACTION: Record<string, string> = { compact: "compact", rename: "rename", "reload-plugins": "claude-code/reload", clear: "clear", exit: "quit", quit: "quit" };
const BUILTIN_SETTING: Record<string, string> = { model: "model", effort: "effort" };

function opt(id: string, label: string, kind: number, more: Partial<Omit<Option, "$typeName">> = {}): Option {
  return create(OptionSchema, { id, label, kind, ...more });
}

// A suggestion as the terminal words it, or undefined for one PiRC does not offer.
function offer(u: Suggestion): { label: string; kind: number; rule?: string; effect?: string } | undefined {
  const where = WHERE[u.destination ?? "session"] ?? "";
  const kind = u.destination === "session" || u.destination === "cliArg" || !u.destination ? 2 : 3;
  switch (u.type) {
    case "addRules":
    case "replaceRules": {
      if (u.behavior !== "allow") return undefined;
      const rule = (u.rules ?? []).map((r) => (r.ruleContent ? `${r.toolName}(${r.ruleContent})` : r.toolName)).join(", ");
      return { label: `Yes, and don't ask again for ${rule} ${where}`, kind, rule };
    }
    case "setMode":
      return { label: `Yes, and switch to ${MODE[u.mode ?? ""] ?? u.mode} mode`, kind: 1, effect: `and switch to ${MODE[u.mode ?? ""] ?? u.mode} mode` };
    case "addDirectories":
      return { label: `Yes, and allow access to ${(u.directories ?? []).join(", ")} ${where}`, kind, effect: `and allow access to ${(u.directories ?? []).join(", ")}` };
    default:
      return undefined;
  }
}

function subjectOf(tool: string): number {
  if (tool === "Bash") return 1;
  if (["Edit", "Write", "MultiEdit", "NotebookEdit"].includes(tool)) return 2;
  if (tool === "WebFetch") return 3;
  if (tool.startsWith("mcp__")) return 5;
  return 6;
}

function describe(input: Record<string, unknown>): string {
  const v = input.command ?? input.file_path ?? input.url ?? input.pattern ?? input.path;
  return typeof v === "string" ? v.slice(0, 300) : JSON.stringify(input).slice(0, 300);
}

function parsed(input: string): Record<string, unknown> {
  try {
    const i = JSON.parse(input || "{}");
    return i && typeof i === "object" ? i : {};
  } catch {
    return {};
  }
}

// Who sent a prompt, by Claude Code's origin: 1 the person at the
// terminal; 3 no person (a schedule, a background task, another agent);
// 0 not known, as a person elsewhere (Claude Code's own remote, Slack, a
// channel, an SDK host, another plugin) is neither.
const NO_PERSON = new Set(["task-notification", "scheduled-trigger", "peer", "peer-send-message", "coordinator", "observer", "observer-activity"]);
function fromOrigin(kind: string): number {
  if (kind === "composer") return 1;
  return NO_PERSON.has(kind) ? 3 : 0;
}

// What the agent says a call is for: the `description` most of Claude
// Code's tools take.
function said(input: string): string {
  const d = parsed(input).description;
  return typeof d === "string" ? cutText(d.trim(), 2048)[0] : "";
}

// The files an edit, a multi-edit or a write changes, with a diff made
// from its input.
function changesOf(name: string, input: string, output?: string): FileChange[] {
  const i = parsed(input);
  const path = typeof i.file_path === "string" ? i.file_path : "";
  if (!path) return [];
  // A last newline ends the last line; it starts none.
  const lines = (s: unknown, mark: string) => (typeof s === "string" && s !== "" ? s.replace(/\n$/, "").split("\n").map((l) => mark + l) : []);
  // Where in the file is not known: each hunk is numbered from line 1.
  const hunk = (o: unknown, n: unknown) => {
    const old = lines(o, "-");
    const now = lines(n, "+");
    return [`@@ -${old.length ? 1 : 0},${old.length} +${now.length ? 1 : 0},${now.length} @@`, ...old, ...now].join("\n");
  };
  let diff = "";
  if (name === "Edit") diff = hunk(i.old_string, i.new_string);
  else if (name === "MultiEdit" && Array.isArray(i.edits)) diff = (i.edits as Record<string, unknown>[]).map((e) => hunk(e.old_string, e.new_string)).join("\n");
  else if (name === "Write") diff = hunk("", i.content);
  else return [];
  const c = fileChange(path, `--- ${path}\n+++ ${path}\n${diff}`);
  if (name === "Write") c.kind = writeKind(output);
  return [c];
}

// A write makes the file unless its result says it was there.
function writeKind(output: string | undefined): number {
  return output !== undefined && /^\s*The file .* has been updated/i.test(output) ? 3 : 1;
}

function summarize(name: string, input: string): string {
  try {
    const i = JSON.parse(input || "{}") as Record<string, unknown>;
    const v = i.command ?? i.file_path ?? i.url ?? i.pattern ?? i.query ?? i.path ?? i.description;
    return typeof v === "string" ? v.split("\n")[0].slice(0, 200) : name;
  } catch {
    return name;
  }
}

// What a person typed, from a user row of Claude Code's history: a slash
// command is kept as they typed it (`/model opus`); its output and Claude
// Code's own notes in user rows are not theirs, and are left out.
/**
 * A prompt Claude Code made for no person, as its message: a background
 * task's notice (its summary), another session's message (who sent it, and
 * its body). Undefined for any other prompt.
 */
/** The label of what Claude sent the person, as a client's card names it. */
export const SENT_LABEL = "Sent to you";
const IMAGE = /\.(png|jpe?g|gif|webp)$/i;

export function noPerson(text: string): string | undefined {
  const tasks = [...text.matchAll(/<task-notification>([\s\S]*?)<\/task-notification>/g)];
  if (tasks.length && /^\s*<task-notification>/.test(text)) {
    return tasks.map(([, t]) => tag(t, "summary") || `Background task ${tag(t, "status") || "ended"}`).join("\n");
  }
  const peer = /<cross-session-message\b([^>]*)>\n?([\s\S]*?)\n?<\/cross-session-message>/.exec(text);
  if (peer && /^\s*(Another Claude session sent a message:\s*)?<cross-session-message\b/.test(text)) {
    const name = /\bfrom-name="([^"]*)"/.exec(peer[1])?.[1] || /\bfrom="([^"]*)"/.exec(peer[1])?.[1] || "Another session";
    return `${name}: ${peer[2].trim()}`;
  }
  return undefined;
}

// A tag's text, its XML escapes undone: Claude Code escapes a background
// command's `>` and `&` in the summary.
function tag(text: string, name: string): string {
  const t = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(text)?.[1].trim() ?? "";
  return t.replace(/&(lt|gt|quot|apos|amp);/g, (_, e: string) => ({ lt: "<", gt: ">", quot: '"', apos: "'", amp: "&" })[e]!);
}

// How a client's photo is named in the prompt Claude gets: Claude reads it
// from that file.
export function photoLine(path: string): string {
  return `[Photo from PiRC: ${path}]`;
}

const PHOTO_LINES = /\n*\[Photo from PiRC: ([^\]\n]+)\]/g;

/** A prompt's text without its photo lines, and the photos' files. */
export function photoPaths(text: string): { text: string; paths: string[] } {
  const paths: string[] = [];
  const rest = text.replace(PHOTO_LINES, (_, path: string) => {
    paths.push(path);
    return "";
  });
  return { text: paths.length ? rest.trim() : text, paths };
}

/** A file a prompt named, as its entry shows it: by its name, with no bytes to fetch. */
function fileShown(f: Pick<Saved, "name" | "mimeType" | "size">): Attachment {
  return create(AttachmentSchema, { name: f.name, mediaType: f.mimeType, size: BigInt(f.size) });
}

/** A saved photo's media type, from its name (savePhoto's). */
export function photoType(path: string): string {
  const ext = /\.([a-z0-9]+)$/.exec(path)?.[1] ?? "png";
  return `image/${ext === "jpg" ? "jpeg" : ext}`;
}

/** A user message's preview: its text, or what it sent instead. */
function previewText(text: string, attachments: Attachment[]): string {
  if (text) return text.slice(0, 300);
  const photos = attachments.filter((a) => a.mediaType.startsWith("image/")).length;
  const files = attachments.length - photos;
  if (files) return files > 1 ? `${files} files` : `A file: ${attachments.find((a) => !a.mediaType.startsWith("image/"))!.name}`;
  return photos > 1 ? `${photos} images` : photos ? "An image" : "";
}

export function typed(text: string): string {
  const command = /<command-name>([^<]*)<\/command-name>/.exec(text);
  if (command) {
    const args = /<command-args>([^<]*)<\/command-args>/.exec(text)?.[1].trim();
    const name = command[1].trim();
    return args ? `${name} ${args}` : name;
  }
  if (/^\s*<(local-command-stdout|local-command-stderr|local-command-caveat|system-reminder|bash-stdout|bash-stderr)>/.test(text)) return "";
  return text;
}
