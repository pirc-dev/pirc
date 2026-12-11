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
import type { Item, SessionCommand, SessionReply } from "@pirc/protocol/session";
import { findItem, SessionReplySchema } from "@pirc/protocol/session";

import { ANSWERED, ANSWERED_OUTSIDE, BUSY, DISMISSED, EXPIRED, WITHDRAWN, CONFLICT, FAILED, GONE, INVALID, ModelSession, NOT_OFFERED, RATE_LIMITED, Refused, TIMED_OUT, type Handler } from "../model/session.ts";
import { BUILTIN_COMMANDS, PROMPT_ECHO_MS } from "../live.ts";
import { cutText, fileChange, modelItems } from "./items.ts";

/** What PiModel needs of Live. */
export interface LiveLike {
  /** pi's slash commands now (a /reload may bring others). */
  commandNames?(): Set<string>;
  onRequest(m: SessionMessage, respond: (reply: SessionMessage) => void, files?: Saved[]): void;
  /** The branch whole, as items. */
  branchItems(): ConversationItem[];
  announcement(): SessionAnnouncement;
  /** How a question no longer asked went, if known. */
  questionEnded?(id: string): Ended | undefined;
}

// v1 error codes as Rejection codes.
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

const AT_COMPUTER = new Set(["login", "logout", "settings", "hotkeys", "scoped-models", "share", "copy", "export", "quit", "exit"]);

export interface PiModelOptions {
  sessionId: string;
  emit: ConstructorParameters<typeof ModelSession>[0]["emit"];
  now?: () => number;
  /** Saves a client's file (not a photo) where pi can read it. */
  saveFile?: (client: string, name: string, mimeType: string, data: Uint8Array) => Saved;
}

export class PiModel {
  readonly model: ModelSession;
  private nextId = 1;
  private announced?: SessionAnnouncement;
  // A streamed reply's content blocks by pi's index, as block numbers.
  private blocks = new Map<string, Map<number, number>>();
  private running = new Set<string>();
  private commandNames = new Set<string>();
  private questions = new Map<string, Question>();
  // Requests a client's answer is being given to, and by whom.
  // The client answering each request, and whether it dismissed it.
  private answering = new Map<string, { client: string; dismiss: boolean }>();
  // A streamed reply's item id (Live's message id) to pi's entry id, once
  // pi has saved it: what navigate and fork name.
  private entryOf = new Map<string, string>();
  // Who sent each prompt seen as it came, by item: the last few thousand.
  private senders = new Map<string, { from: number; client: string; idempotencyKey: string }>();

  private remember(id: string, who: { from: number; client: string; idempotencyKey: string }): void {
    this.senders.set(id, who);
    if (this.senders.size > 4096) this.senders.delete(this.senders.keys().next().value!);
  }
  // Clients' prompts by Live's request id: who sent each, its key, its item.
  private prompts = new Map<string, { client: string; idempotencyKey: string; itemId?: string; got?: () => void; expands?: boolean }>();

  constructor(
    private readonly live: LiveLike,
    private readonly o: PiModelOptions,
  ) {
    this.model = new ModelSession({ sessionId: o.sessionId, emit: o.emit, handler: this.handler(), now: o.now });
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

  /** Reads the session whole: at the start, and after its branch changes. */
  async load(): Promise<void> {
    // The info first, so that the session's first Snapshot names it.
    this.announce(this.live.announcement());
    this.reload();
    await Promise.all([this.loadModels(), this.loadCommands()]);
  }

  private reload(): void {
    this.blocks.clear();
    // A streamed reply keeps the id it streamed under while it is on the
    // branch: clients holding it by that id still find it.
    const streamed = new Map([...this.entryOf].map(([id, entry]) => [entry, id]));
    this.entryOf.clear();
    const items = this.items(this.live.branchItems()).map((it) => {
      // Who sent a prompt, as seen when it came: the branch does not say.
      const sent = it.kind.case === "user" ? this.senders.get(it.id) : undefined;
      if (sent && it.kind.case === "user") Object.assign(it.kind.value, sent);
      const id = streamed.get(it.id);
      if (!id) return it;
      this.entryOf.set(id, it.id);
      return { ...it, id };
    });
    this.model.replace(items);
  }

  private items(conv: ConversationItem[]): Item[] {
    return modelItems(conv, this.running, this.announced?.working ?? false).map((it) => (it.id ? it : { ...it, id: `x${this.nextId++}` }));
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
    this.model.commands({
      commands: r.body.value.commands.map((c) => ({ name: c.name, description: c.description, kind: COMMAND_KIND[c.source] ?? 1, atComputer: AT_COMPUTER.has(c.name) })),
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
        if (!this.held(d.messageId)) this.model.item({ id: d.messageId, turnId: d.turnId, at: BigInt(Date.now()), kind: { case: "agent", value: {} } });
        let map = this.blocks.get(d.messageId);
        if (!map) this.blocks.set(d.messageId, (map = new Map()));
        let n = map.get(d.blockIndex);
        if (n === undefined) map.set(d.blockIndex, (n = map.size));
        return this.model.append(d.messageId, n, d.body.value, d.body.case === "thinking" ? 2 : 1);
      }
      case "toolProgress": {
        const p = b.value;
        this.running.add(p.toolCallId);
        const it = this.held(p.toolCallId);
        if (it?.kind.case !== "tool") return;
        const [output, outputCut] = cutText(p.text);
        return void this.model.item({ ...it, kind: { case: "tool", value: { ...it.kind.value, status: 2, cancellable: true, output, outputCut } } });
      }
      case "workingChanged":
        if (!b.value.working) {
          // A call not done when the run stopped was cut off, whether it
          // had started or not.
          for (const it of this.model.state.items) {
            if (it.kind.case === "tool" && it.kind.value.status <= 2) this.model.item({ ...it, kind: { case: "tool", value: { ...it.kind.value, status: 5, cancellable: false } } });
          }
          this.running.clear();
          // A run's echoes are in: a command still unseen made none.
          for (const p of this.prompts.values()) p.expands = false;
          // A /reload, an extension, may have brought other commands.
          void this.loadCommands();
        }
        return this.state();
      case "announcement":
        return this.announce(b.value);
      case "branchChanged":
        return this.reload();
      case "extensionUi":
        return this.model.panels({
          widgets: b.value.widgets.map((w) => ({ key: w.key, lines: w.lines, placement: w.belowEditor ? 2 : 1 })),
          statuses: b.value.statuses.map((s) => ({ key: s.key, text: s.text })),
        });
    }
  }

  private held(id: string): Item | undefined {
    return findItem(this.model.state, id);
  }

  private item(c: ConversationItem): void {
    const b = c.body;
    if (b.case === "toolResult") {
      // A tool's result finishes its call's item.
      const call = this.held(b.value.toolCallId);
      this.running.delete(b.value.toolCallId);
      if (call?.kind.case !== "tool") return;
      const [merged] = modelItems([
        { ...c, entryId: c.entryId, body: { case: "toolCall", value: { $typeName: "pirc.v1alpha1.ToolCall", toolCallId: call.id, toolName: call.kind.value.name, argumentsJson: call.kind.value.input } } } as ConversationItem,
        c,
      ]);
      // What the call said of itself stays: its input may have been cut,
      // and no longer read as what it was.
      if (merged.kind.case === "tool") {
        const was = call.kind.value;
        Object.assign(merged.kind.value, { name: was.name, kind: was.kind, summary: was.summary, input: was.input, inputCut: was.inputCut, paths: was.paths });
        const r = b.value;
        if (r.diff && was.paths[0] && !merged.kind.value.changes.length) {
          merged.kind.value.changes = [fileChange(was.paths[0], r.diff)];
        }
      }
      return void this.model.item({ ...merged, id: call.id, turnId: call.turnId, at: call.at, order: call.order });
    }
    // A streamed reply keeps the id its deltas came under.
    const id = b.case === "assistantMessage" && b.value.messageId ? b.value.messageId : c.entryId || `x${this.nextId++}`;
    for (const it of this.items([c])) {
      const own = it.kind.case === "tool" ? it.id : id;
      // A client's prompt: who sent it and its key, as session.proto asks.
      if (b.case === "userMessage" && it.kind.case === "user") {
        // Not matched: the oldest client command that expands, still unseen.
        const sent = this.prompts.get(b.value.requestId) ?? (!b.value.requestId ? [...this.prompts.values()].find((x) => x.expands && !x.itemId) : undefined);
        if (sent) {
          Object.assign(it.kind.value, { from: 2, client: sent.client, idempotencyKey: sent.idempotencyKey });
          this.remember(own, { from: 2, client: sent.client, idempotencyKey: sent.idempotencyKey });
          sent.itemId = own;
          sent.got?.();
        } else if (!b.value.requestId) {
          // Seen as it was sent, and no client's: typed at the computer.
          it.kind.value.from = 1;
          this.remember(own, { from: 1, client: "", idempotencyKey: "" });
        }
      }
      const was = this.held(own);
      // A finished call is not set back to pending by its message.
      if (it.kind.case === "tool" && was?.kind.case === "tool" && was.kind.value.status >= 2) continue;
      this.model.item({ ...it, id: own });
    }
    if (b.case === "assistantMessage") {
      this.blocks.delete(id);
      if (c.entryId && c.entryId !== id) this.entryOf.set(id, c.entryId);
    }
  }

  /** Reads pi's announcement afresh: what changed while no one was told. */
  refresh(): void {
    this.announce(this.live.announcement());
  }

  private announce(a: SessionAnnouncement): void {
    const before = this.announced;
    this.announced = a;
    this.model.infoChange({
      agent: { id: "pi", name: "pi", version: a.piVersion, adapterVersion: a.extensionVersion },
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
      launchId: a.launchId,
      deliveries: [1, 2, 3],
      // What a notification shows, and where the terminal is: as pi's.
      notice: a.notice?.number ? { number: a.notice.number, kind: a.notice.kind, text: a.notice.text } : undefined,
      place: a.place
        ? { kind: a.place.kind, group: a.place.group, groupNumber: a.place.groupNumber, window: a.place.window, windowNumber: a.place.windowNumber, pane: a.place.pane, display: a.place.display }
        : undefined,
    });
    this.model.usage({ contextTokens: a.contextTokens ?? 0n, contextWindow: a.contextWindow, cost: a.cost, currency: "USD", wholeSession: true });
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
        ? { status: 3, waitingFor: open[0].atComputer ? 2 : 1, waitingText: open[0].title }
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
    ];
    this.model.actions({
      actions: list.filter((x) => can.has(x.req)).map((x) => ({ id: x.id, label: x.label, available: x.available, unavailableReason: x.available ? "" : x.why, takes: x.takes ?? [] })),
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
        const photos = p.attachments.filter((a) => a.mediaType.startsWith("image/"));
        const others = p.attachments.filter((a) => !a.mediaType.startsWith("image/"));
        if (others.length && !this.o.saveFile) throw new Refused(NOT_OFFERED, "pi takes photos only here");
        const images = photos.map((a) => ({ $typeName: "pirc.v1alpha1.Image" as const, mimeType: a.mediaType, data: a.inline }));
        let files: Saved[];
        try {
          files = others.map((a) => this.o.saveFile!(client, a.name, a.mediaType, a.inline));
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
          // An idle pi takes a plain prompt, then saves it: its item comes
          // a moment later. A steered or queued one waits for pi to reach
          // it, and a command may make no item: those are answered now.
          const sent = this.prompts.get(requestId);
          const soon = idle && delivery === Delivery.UNSPECIFIED && !text.startsWith("/");
          if (soon && sent && !sent.itemId) await new Promise<void>((res) => ((sent.got = res), setTimeout(res, 2000).unref?.()));
          return this.prompts.get(requestId)?.itemId;
        } finally {
          // Its item, whenever pi reaches it, still says who sent it: for as
          // long as Live matches a prompt to its echo.
          setTimeout(() => this.prompts.delete(requestId), PROMPT_ECHO_MS).unref?.();
        }
      },
      // pi's tree: each branch by its last entry, as its item is named.
      other: async (c) => {
        if (c.body.case !== "listBranches") throw new Refused(NOT_OFFERED, "not offered by this agent");
        const r = await this.must({ case: "listTree", value: { requestId: this.rid() } } as never);
        if (r.body.case !== "tree") throw new Refused(FAILED, "pi gave no tree");
        const named = new Map([...this.entryOf].map(([id, entry]) => [entry, id]));
        return create(SessionReplySchema, {
          body: {
            case: "branches",
            value: {
              truncated: r.body.value.truncated,
              branches: r.body.value.branches.map((b) => ({
                leafItemId: named.get(b.leafId) ?? b.leafId, current: b.current, prompt: b.prompt, latest: b.last,
                modifiedAt: b.modifiedAt ? BigInt(timestampMs(b.modifiedAt)) : 0n, items: b.messageCount,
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
            if (!a.itemId) throw new Refused(INVALID, "fork from which message?");
            return void (await this.must({ case: "fork", value: { requestId, entryId: this.entryOf.get(a.itemId) ?? a.itemId } } as never));
          case "clone":
            return void (await this.must({ case: "clone", value: { requestId } } as never));
          case "clear":
            return void (await this.must({ case: "newSession", value: { requestId } } as never));
          case "resume":
            if (!a.ref) throw new Refused(INVALID, "resume which session?");
            return void (await this.must({ case: "resume", value: { requestId, path: a.ref } } as never));
          case "navigate":
            if (!a.itemId) throw new Refused(INVALID, "go to which message?");
            return void (await this.must({ case: "navigateTree", value: { requestId, entryId: this.entryOf.get(a.itemId) ?? a.itemId, summarize: a.summarize } } as never));
          case "pi/reload":
            return void (await this.must({ case: "reload", value: { requestId } } as never));
          case "quit":
            return void (await this.must({ case: "stop", value: { requestId } } as never));
          case "mute":
          case "unmute":
            return void (await this.must({ case: "setMuted", value: { requestId, muted: a.id === "mute" } } as never));
        }
      },
      isCommandText: (text) => {
        const m = /^\/(\S+)/.exec(text.trim());
        return !!m && ((this.live.commandNames?.() ?? this.commandNames).has(m[1]) || BUILTIN_COMMANDS.has(m[1]));
      },
    };
  }

  command(c: SessionCommand, client: string): Promise<SessionReply> {
    return this.model.command(c, client);
  }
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
