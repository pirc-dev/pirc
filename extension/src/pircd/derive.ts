// Today's protocol (pirc.v1alpha1 session messages) from the session model,
// for clients that send no v2 hello (cases/v2alpha1/derive/README.md): a
// session's announcement from its state and the computer, its events from
// the model's, numbered here, its history from pircd's copy, and old
// clients' requests as model commands, computer requests, or answered here.
import { create, toBinary, type MessageInitShape } from "@bufbuild/protobuf";
import { timestampFromMs } from "@bufbuild/protobuf/wkt";
import {
  accepted,
  ConversationItemSchema,
  ErrorCode,
  errorReply,
  QuestionKind,
  QuestionnaireItemSchema,
  QuestionSchema,
  SessionAnnouncementSchema,
  SessionEventSchema,
  SessionMessageSchema,
  SessionOrigin,
  StopReason,
  ThinkingLevel,
  NoticeKind,
  requestName,
  type ConversationItem,
  type Question,
  type SessionAnnouncement,
  type SessionMessage,
} from "@pirc/protocol";
import { clip, fitItem, fitting } from "../fit.ts";
import {
  ComputerRequestSchema,
  SessionCommandSchema,
  type Computer,
  type ComputerRequest,
  type Item,
  type Request,
  type SessionCommand,
  type SessionEvent,
  type SessionReply,
  type SessionState,
  type Setting,
} from "@pirc/protocol/v2";

// Rejection codes (session.proto) as today's error codes.
const ERROR_OF: Record<number, ErrorCode> = { 1: ErrorCode.INVALID, 2: ErrorCode.BUSY, 3: ErrorCode.PI_FAILED, 4: ErrorCode.SESSION_GONE, 5: ErrorCode.PERMISSION_DENIED, 6: ErrorCode.CONFLICT, 7: ErrorCode.RATE_LIMITED, 8: ErrorCode.INVALID };

const LEVELS: Record<string, ThinkingLevel> = { off: ThinkingLevel.OFF, minimal: ThinkingLevel.MINIMAL, low: ThinkingLevel.LOW, medium: ThinkingLevel.MEDIUM, high: ThinkingLevel.HIGH, xhigh: ThinkingLevel.XHIGH, max: ThinkingLevel.MAX };
const LEVEL_NAMES = Object.fromEntries(Object.entries(LEVELS).map(([k, v]) => [v, k])) as Record<number, string>;
const STOP: Record<number, StopReason> = { 1: StopReason.STOP, 2: StopReason.TOOL_USE, 3: StopReason.ABORTED, 4: StopReason.LENGTH, 5: StopReason.ERROR };
const NOTICE: Record<number, NoticeKind> = { 1: NoticeKind.FINISHED, 2: NoticeKind.FAILED, 3: NoticeKind.QUESTION, 4: NoticeKind.QUESTION, 5: NoticeKind.QUESTION };
// Today's SELECT holds at most this many options.
const SELECT_MAX = 64;
// A tool result's text, at most, as today's pis cut it.
const RESULT_MAX = 64 * 1024;
/**
 * The smallest frame v2 is served over: an item of 512 KiB (session.proto)
 * with room for its frame. A relay whose frames are smaller gets today's
 * protocol only.
 */
export const V2_FRAME_MIN = 640 * 1024;
// Old clients' prompts carry this before their request ID as the
// command's idempotency key, so the user message names the request.
export const V1_KEY = "v1:";

/** What a derivation needs of pircd. */
export interface DeriveContext {
  computer(): Computer;
  /** The most bytes a message to a client may take. */
  budget(): number;
}

/** An old client's request, as pircd carries it out. */
export type Translated =
  | { kind: "command"; command: SessionCommand }
  | { kind: "reply"; reply: SessionMessage }
  | { kind: "computer"; request: ComputerRequest; launchId?: string }
  | { kind: "none" };

const ms = (v: bigint | number) => timestampFromMs(Number(v));

function setting(s: SessionState, category: number): Setting | undefined {
  return s.settings?.settings.find((x) => x.category === category && x.scope === 1);
}

function action(s: SessionState, id: string) {
  return s.actions?.actions.find((a) => a.id === id);
}

/** A request's question id for today's clients: its id and revision. */
export const questionId = (r: Request) => `${r.id}#${r.revision}`;

// Options a client may choose: those not answered at the computer.
const shown = <T extends { atComputer: boolean }>(options: T[]) => options.filter((o) => !o.atComputer);

/** A model request as today's Question. */
export function questionOf(r: Request): Question {
  const base = { id: questionId(r), title: r.title, message: r.text, answerable: false };
  const custom = (message = r.text) => ({ ...base, kind: QuestionKind.CUSTOM, message, answerable: false });
  let q: MessageInitShape<typeof QuestionSchema>;
  const k = r.kind;
  if (r.atComputer) q = custom();
  else if (k.case === "permission") {
    const opts = shown(k.value.options);
    q = { ...base, kind: QuestionKind.SELECT, options: opts.map((o) => o.label), answerable: opts.length > 0 };
  } else if (k.case === "planReview") {
    const opts = shown(k.value.options);
    if (opts.length) q = { ...base, kind: QuestionKind.SELECT, options: opts.map((o) => o.label), answerable: true };
    else if (k.value.takesReply) q = { ...base, kind: QuestionKind.INPUT, answerable: true };
    else q = custom();
  } else if (k.case === "form") {
    const qs = k.value.questions;
    if (qs.length === 1 && qs[0]!.kind === 3) q = { ...base, kind: QuestionKind.CONFIRM, message: qs[0]!.text || r.text, answerable: true };
    else if (qs.length === 1 && (qs[0]!.kind === 1 || qs[0]!.kind === 2)) q = { ...base, kind: QuestionKind.INPUT, message: qs[0]!.text || r.text, answerable: !qs[0]!.secret };
    else {
      const expressible = qs.every((x) => x.kind === 4 || x.kind === 5);
      q = {
        ...base,
        kind: QuestionKind.QUESTIONNAIRE,
        items: qs.map((x) => create(QuestionnaireItemSchema, { header: x.header, question: x.text, options: x.options.map((o) => ({ label: o.label, description: o.description })), multiSelect: x.kind === 5 })),
        answerable: expressible,
      };
    }
  } else if (k.case === "picker") {
    const opts = k.value.entries;
    q = { ...base, kind: QuestionKind.SELECT, options: opts.map((o) => o.label), answerable: opts.length > 0 && opts.length <= SELECT_MAX };
  } else if (k.case === "url") q = custom([r.text, k.value.url].filter(Boolean).join("\n"));
  else q = custom();
  return create(QuestionSchema, q);
}

// Running tools pircd no longer holds that a derivation remembers.
const RUNNING_KEPT = 256;
const ended = (status: number) => status === 3 || status === 4 || status === 5;

export class Derivation {
  /** The seq of the last event sent: raised by one per event. */
  seq: bigint;
  // Agent messages sent whole, and each tool call's status and output sent.
  private readonly finished = new Set<string>();
  private readonly tools = new Map<string, { status: number; output: string }>();
  private announced?: Uint8Array;
  private working = false;
  // The ID of today's request that sent each prompt, by its key.
  origin = SessionOrigin.UNSPECIFIED;

  constructor(
    readonly instance: string,
    readonly session: string,
    private readonly ctx: DeriveContext,
    startSeq: bigint,
  ) {
    this.seq = startSeq;
  }

  /** The session whole, as the adapter sent it: what was sent before is taken as sent. */
  start(s: SessionState): void {
    this.finished.clear();
    // A tool still running is kept, though the list no longer has it (an
    // adapter's latest items, a rewind): when it ends, its call is not
    // sent again.
    for (const [id, t] of this.tools) if (ended(t.status)) this.tools.delete(id);
    for (const it of s.items) this.track(it);
    this.working = s.info?.state?.status === 2;
  }

  private track(it: Item): void {
    if (it.kind.case === "agent" && it.kind.value.stopReason) this.finished.add(it.id);
    if (it.kind.case === "tool") this.seen(it.id, it.kind.value.status, it.kind.value.output);
  }

  // A tool's status, and its output while it runs (to tell new progress):
  // an ended one's is not needed again.
  private seen(id: string, status: number, output: string): void {
    this.tools.set(id, { status, output: ended(status) ? "" : output });
  }

  // What is kept of items pircd no longer holds (its copy keeps only the
  // latest) goes, once it outnumbers what is held.
  private prune(s: SessionState): void {
    let held = s.items.length;
    for (const l of Object.values(s.childItems)) held += l.items.length;
    if (this.tools.size + this.finished.size <= 2 * held + 64) return;
    const ids = new Set(s.items.map((it) => it.id));
    for (const l of Object.values(s.childItems)) for (const it of l.items) ids.add(it.id);
    // A tool still running is kept: when it ends, its call is not sent
    // again. Up to RUNNING_KEPT of them, the oldest going first.
    let over = -RUNNING_KEPT;
    for (const [id, t] of this.tools) if (!ids.has(id) && !ended(t.status)) over++;
    for (const [id, t] of this.tools) if (!ids.has(id) && (ended(t.status) || over-- > 0)) this.tools.delete(id);
    for (const id of this.finished) if (!ids.has(id)) this.finished.delete(id);
  }

  // --- The announcement -------------------------------------------------------

  announcement(s: SessionState): SessionAnnouncement {
    const info = s.info;
    const c = this.ctx.computer();
    const model = setting(s, 1);
    const value = model?.values.find((v) => v.id === model.current);
    const effort = setting(s, 2);
    const level = effort ? LEVELS[effort.current] : undefined;
    const usage = s.usage;
    const status = info?.state?.status ?? 0;
    const part = c.parts.find((p) => info?.agent && p.name === `${info.agent.name} adapter`);
    const launcher = c.launchers.find((l) => l.id === c.launcher);
    const notice = info?.notice;
    const latest = info?.latest;
    return create(SessionAnnouncementSchema, {
      name: info?.name ?? "",
      cwd: info?.folder ?? "",
      hostname: c.hostname,
      model: model ? splitModel(model.current, value?.label ?? "") : undefined,
      thinkingLevel: level ?? ThinkingLevel.UNSPECIFIED,
      working: status === 2,
      compacting: status === 4,
      startedAt: info?.startedAt ? ms(info.startedAt) : undefined,
      replacesSessionId: info?.replaces ?? "",
      origin: this.origin,
      piVersion: info?.agent?.version ?? "",
      extensionVersion: info?.agent?.adapterVersion ?? "",
      place: info?.place ? { kind: info.place.kind, group: info.place.group, groupNumber: info.place.groupNumber, window: info.place.window, windowNumber: info.place.windowNumber, pane: info.place.pane, display: info.place.display } : undefined,
      firstPrompt: info?.firstPrompt ?? "",
      requests: this.requests(s),
      launcher: launcher?.id ?? "",
      launcherLabel: launcher?.name ?? "",
      launchId: info?.launchId ?? "",
      questions: s.requests.map(questionOf),
      notice: notice && NOTICE[notice.kind] ? { number: notice.number, kind: NOTICE[notice.kind], text: notice.text } : undefined,
      cost: usage?.cost !== undefined && (usage.currency === "USD" || usage.currency === "") ? usage.cost : undefined,
      contextTokens: usage?.contextTokens,
      contextWindow: usage?.contextWindow ?? 0n,
      updateAvailable: part && (part.status === 2 || part.status === 3) ? c.pircdVersion : "",
      notificationsMuted: info?.muted ?? false,
      latestMessage: latest?.text ? { fromUser: latest.from !== 0, text: latest.text, at: latest.at ? ms(latest.at) : undefined } : undefined,
      // v2 only where its frames fit: a self-hosted relay with small ones
      // carries today's protocol alone.
      models: this.ctx.budget() >= V2_FRAME_MIN ? [2] : [],
    });
  }

  // Today's requests this session takes through pircd.
  private requests(s: SessionState): string[] {
    const out = ["prompt", "history_request", "answer", "stats_request", "list_commands", "set_muted", "check_folder", "list_tree", "attachment_chunk"];
    const has = (id: string) => action(s, id)?.available === true;
    if (has("stop")) out.push("abort");
    if (has("compact")) out.push("compact");
    if (has("clear")) out.push("new_session");
    if (has("rename")) out.push("rename");
    if (has("fork")) out.push("fork");
    if (has("clone")) out.push("clone");
    if (has("resume")) out.push("resume");
    if (has("pi/reload")) out.push("reload");
    if (has("navigate")) out.push("navigate_tree");
    if (has("quit")) out.push("stop");
    if (setting(s, 1)) out.push("list_models", "set_model");
    if (setting(s, 2)) out.push("set_thinking_level");
    const agent = this.ctx.computer().agents.find((a) => a.agent?.id === s.info?.agent?.id);
    if (agent?.launch) out.push("launch");
    if (agent?.pastSessions) out.push("list_past_sessions");
    return out.map((n) => requestName(n));
  }

  /** Whether the announcement differs from the one last given: then it is given. */
  changed(s: SessionState): SessionAnnouncement | undefined {
    const a = this.announcement(s);
    const b = toBinary(SessionAnnouncementSchema, a);
    const was = this.announced;
    if (was && b.length === was.length && b.every((x, i) => x === was[i])) return undefined;
    this.announced = b;
    return a;
  }

  // --- Events -------------------------------------------------------------------

  private event(body: MessageInitShape<typeof SessionEventSchema>["body"], at?: number): SessionMessage {
    return create(SessionMessageSchema, { body: { case: "event", value: { seq: ++this.seq, at: ms(at ?? Date.now()), body } } });
  }

  /**
   * Today's events for a batch of the model's, with the state after it:
   * each item as today's conversation items, appends as deltas, a tool's
   * progress and result, a rewind as a branch change, and the
   * announcement again when what it shows changed.
   */
  events(s: SessionState, events: SessionEvent[]): SessionMessage[] {
    const out: SessionMessage[] = [];
    let branch = false;
    for (const e of events) {
      const b = e.body;
      switch (b.case) {
        case "item": {
          const it = b.value;
          if (it.childId) break;
          // Below the floor of pircd's copy and not known here: today's
          // clients had it once, long ago, and would get it whole again.
          if (s.moreBefore && it.order < s.floorOrder && !this.tools.has(it.id) && !this.finished.has(it.id)) break;
          // Each fits a frame: images left out, then texts cut.
          for (const ci of this.items(it, true)) out.push(this.event({ case: "item", value: fitItem(create(ConversationItemSchema, ci), this.ctx.budget() - 1280) }, Number(it.at) || undefined));
          // A running tool's output so far, in its place among the events,
          // cut as today's pis cut it.
          for (const p of this.progress.splice(0)) out.push(this.event({ case: "toolProgress", value: { toolCallId: p.id, turnId: p.turnId, text: clip(p.text, Math.floor(this.ctx.budget() / 4)) } }));
          break;
        }
        case "append": {
          const it = findItem(s, b.value.itemId);
          if (!it || it.kind.case !== "agent" || it.childId || this.finished.has(it.id)) break;
          const block = b.value.block;
          const kind = it.kind.case === "agent" ? (it.kind.value.blocks[block]?.kind ?? b.value.kind) : b.value.kind;
          out.push(this.event({ case: "assistantDelta", value: { messageId: it.id, turnId: it.turnId, blockIndex: block, body: kind === 2 ? { case: "thinking", value: b.value.text } : { case: "text", value: b.value.text } } }));
          break;
        }
        case "truncate":
        case "replace":
          branch = true;
          break;
        case "panels":
          out.push(this.event({ case: "extensionUi", value: { widgets: b.value.widgets.map((w) => ({ key: w.key, lines: w.lines, belowEditor: w.placement === 2 })), statuses: b.value.statuses.map((x) => ({ key: x.key, text: x.text })) } }));
          break;
      }
    }
    if (branch) {
      this.start(s);
      out.push(this.event({ case: "branchChanged", value: { leafId: s.items.at(-1)?.id ?? "" } }));
    }
    const working = s.info?.state?.status === 2;
    if (working !== this.working) {
      this.working = working;
      out.push(this.event({ case: "workingChanged", value: { working } }));
    }
    const a = this.changed(s);
    if (a) out.push(this.event({ case: "announcement", value: a }));
    return out;
  }

  /** The adapter sent the session whole again: clients fetch the history again. */
  resynced(s: SessionState): SessionMessage[] {
    this.start(s);
    const out = [this.event({ case: "branchChanged", value: { leafId: s.items.at(-1)?.id ?? "" } })];
    const a = this.changed(s);
    if (a) out.push(this.event({ case: "announcement", value: a }));
    return out;
  }

  // An item as today's conversation items: live, only what is new since
  // it was last sent; for a history, whole.
  private items(it: Item, live: boolean): MessageInitShape<typeof ConversationItemSchema>[] {
    const base = { entryId: it.id, turnId: it.turnId, at: it.at ? ms(it.at) : undefined };
    const k = it.kind;
    switch (k.case) {
      case "user": {
        const key = k.value.idempotencyKey;
        // Pictures sent inline are today's images; other files, attachments.
        const picture = (x: { mediaType: string; inline: Uint8Array }) => x.mediaType.startsWith("image/") && x.inline.length > 0;
        const images = k.value.attachments.filter(picture).map((x) => ({ mimeType: x.mediaType, data: x.inline }));
        const files = k.value.attachments.filter((x) => !picture(x)).map((x) => ({ id: x.ref, name: x.name, mimeType: x.mediaType, size: x.size }));
        return [{ ...base, body: { case: "userMessage", value: { text: k.value.text, images, requestId: key.startsWith(V1_KEY) ? key.slice(V1_KEY.length) : "", attachments: files } } }];
      }
      case "agent": {
        const m = k.value;
        if (live && (!m.stopReason || this.finished.has(it.id))) return [];
        if (live) this.finished.add(it.id);
        return [
          {
            ...base,
            body: {
              case: "assistantMessage",
              value: {
                messageId: it.id,
                content: m.blocks.map((b) => ({ body: b.kind === 2 ? { case: "thinking" as const, value: b.text } : { case: "text" as const, value: b.text } })),
                usage: m.usage ? { inputTokens: m.usage.input, outputTokens: m.usage.output, cacheReadTokens: m.usage.cacheRead, cacheWriteTokens: m.usage.cacheWrite, cost: m.usage.cost ?? 0 } : undefined,
                stopReason: STOP[m.stopReason] ?? StopReason.UNSPECIFIED,
                model: m.model ? splitModel(m.model, "") : undefined,
                errorMessage: m.error,
              },
            },
          },
        ];
      }
      case "tool": {
        const t = k.value;
        const seen = live ? this.tools.get(it.id) : undefined;
        const out: MessageInitShape<typeof ConversationItemSchema>[] = [];
        if (!seen) out.push({ ...base, body: { case: "toolCall", value: { toolCallId: it.id, toolName: t.name, argumentsJson: t.input } } });
        const ended = t.status === 3 || t.status === 4 || t.status === 5;
        if (live && !ended && t.status === 2 && t.output && t.output !== seen?.output) {
          // Progress is an event of its own, not an item: sent by the caller.
          this.progress.push({ id: it.id, turnId: it.turnId, text: t.output });
        }
        if (ended && !(seen && (seen.status === 3 || seen.status === 4 || seen.status === 5))) {
          out.push({ ...base, entryId: `${it.id}:result`, body: { case: "toolResult", value: { toolCallId: it.id, isError: t.status !== 3, text: t.output.slice(0, RESULT_MAX), durationMs: t.durationMs ? Number(t.durationMs) : undefined, exitCode: t.exitCode, diff: t.changes.map((c) => c.patch).filter(Boolean).join("\n"), images: t.images.map((x) => ({ mimeType: x.mediaType, data: x.inline })) } } });
        }
        if (live) this.seen(it.id, t.status, t.output);
        return out;
      }
      case "compacted":
        return [{ ...base, body: { case: "compaction", value: { summary: k.value.summary, tokensBefore: k.value.tokensBefore } } }];
      case "branchSummary":
        return [{ ...base, body: { case: "branchSummary", value: { summary: k.value.summary } } }];
      case "custom":
        return [{ ...base, body: { case: "extensionMessage", value: { type: k.value.label, text: k.value.markdown } } }];
      case "command":
        return [{ ...base, body: { case: "extensionMessage", value: { type: k.value.name, text: k.value.output } } }];
      case "plan":
        return [{ ...base, body: { case: "extensionMessage", value: { type: "plan", text: k.value.document || k.value.steps.map((x) => `- ${x.text}`).join("\n") } } }];
    }
    return it.text ? [{ ...base, body: { case: "extensionMessage", value: { type: it.title || "item", text: it.text } } }] : [];
  }

  // Tool progress found while deriving items, sent after them.
  private progress: { id: string; turnId: string; text: string }[] = [];

  /** Today's events for a batch of the model's (events()). */
  derive(s: SessionState, events: SessionEvent[]): SessionMessage[] {
    this.progress = [];
    const out = this.events(s, events);
    this.prune(s);
    return out;
  }

  // --- History -----------------------------------------------------------------

  /**
   * Today's History from pircd's copy, after `older` items the adapter
   * gave from before it (when pircd holds only the latest), within the
   * frame's budget: those after the client's last entry, when no more than
   * `limit` follow and they fit whole; else the latest `limit` items, which
   * replace what the client has. A reply still streaming is left out: its
   * deltas and its end come as events.
   */
  history(s: SessionState, requestId: string, limit: number, afterEntryId: string, older: Item[] = [], olderMore = s.moreBefore): SessionMessage {
    return this.historyOf(s, requestId, limit, afterEntryId, older, olderMore).m;
  }

  /** The History, and whether the budget cut it shorter than `limit`. */
  historyOf(s: SessionState, requestId: string, limit: number, afterEntryId: string, older: Item[] = [], olderMore = s.moreBefore): { m: SessionMessage; cut: boolean } {
    const budget = this.ctx.budget() - 1024;
    const all = [...older, ...s.items]
      .filter((it) => !it.childId && !(it.kind.case === "agent" && !it.kind.value.stopReason))
      .flatMap((it) => this.items(it, false))
      .map((x) => fitItem(create(ConversationItemSchema, x), budget - 256));
    const p = s.panels;
    const extensionUi = p ? { widgets: p.widgets.map((w) => ({ key: w.key, lines: w.lines, belowEditor: w.placement === 2 })), statuses: p.statuses.map((x) => ({ key: x.key, text: x.text })) } : undefined;
    const build = (items: ConversationItem[], fromEntry: boolean, truncated: boolean) =>
      create(SessionMessageSchema, { body: { case: "history", value: { requestId, items, seq: this.seq, truncated, fromEntry, extensionUi } } });
    const at = afterEntryId ? all.findLastIndex((i) => i.entryId === afterEntryId) : -1;
    if (at >= 0 && (limit === 0 || all.length - at - 1 <= limit)) {
      const after = all.slice(at + 1);
      const m = fitting(after, budget, (kept) => build(kept, true, false));
      if (m.body.case === "history" && m.body.value.items.length === after.length) return { m, cut: false };
    }
    const more = older.length ? olderMore : s.moreBefore;
    const items = limit > 0 ? all.slice(-limit) : all;
    const m = fitting(items, budget, (kept) => build(kept, false, kept.length < all.length || more));
    return { m, cut: m.body.case === "history" && m.body.value.items.length < items.length };
  }

  // --- What old clients ask --------------------------------------------------------

  /** An old client's request: a model command, a computer request, or answered here. */
  translate(m: SessionMessage, s: SessionState): Translated {
    const id = m.requestId || requestIdOf(m);
    const cmd = (body: MessageInitShape<typeof SessionCommandSchema>["body"]): Translated => ({ kind: "command", command: create(SessionCommandSchema, { idempotencyKey: `${V1_KEY}${id}`, body }) });
    const run = (actionId: string, extra: { itemId?: string; text?: string; ref?: string; summarize?: boolean } = {}): Translated => {
      const a = action(s, actionId);
      if (!a?.available) return { kind: "reply", reply: errorReply(id, ErrorCode.INVALID, a?.unavailableReason || "this session's agent does not take that request; update it") };
      return cmd({ case: "action", value: { id: actionId, ...extra } });
    };
    const b = m.body;
    switch (b.case) {
      case "prompt": {
        const attachments = [...b.value.images.map((im, i) => ({ name: `image-${i + 1}`, mediaType: im.mimeType, size: BigInt(im.data.length), inline: im.data })), ...b.value.attachments.map((a) => ({ name: a.name, mediaType: a.mimeType, size: a.size, ref: a.id }))];
        const delivery = b.value.delivery === 1 ? 2 : b.value.delivery === 2 ? 3 : 1;
        // "/name args" naming one of the session's commands runs it, with
        // the rest as its arguments, as today's pis take it.
        const slash = /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(b.value.text);
        const named = slash && (s.commands?.commands ?? []).find((c) => c.name === slash[1] && !c.atComputer);
        if (named) return cmd({ case: "prompt", value: { command: named.name, text: slash![2] ?? "", attachments, delivery } });
        return cmd({ case: "prompt", value: { text: b.value.text, attachments, delivery } });
      }
      case "abort":
        return run("stop");
      case "compact":
        return run("compact", { text: b.value.instructions });
      case "newSession":
        return run("clear");
      case "rename":
        return run("rename", { text: b.value.name });
      case "fork":
        return run("fork", { itemId: b.value.entryId });
      case "clone":
        return run("clone");
      case "resume":
        return run("resume", { ref: b.value.path });
      case "reload":
        return run("pi/reload");
      case "navigateTree":
        return run("navigate", { itemId: b.value.entryId, summarize: b.value.summarize });
      case "stop":
        return run("quit");
      case "setMuted":
        return run(b.value.muted ? "mute" : "unmute");
      case "historyRequest":
        return { kind: "reply", reply: this.history(s, id, b.value.limit, b.value.afterEntryId) };
      case "listModels": {
        const st = setting(s, 1);
        if (!st) return { kind: "reply", reply: errorReply(id, ErrorCode.INVALID, "this session has no model to choose") };
        const info = (v: (typeof st.values)[number]) => ({ model: splitModel(v.id, v.label), reasoning: v.reasoning, contextWindow: v.contextWindow, images: v.images });
        const cur = st.values.find((v) => v.id === st.current);
        return { kind: "reply", reply: create(SessionMessageSchema, { body: { case: "models", value: { requestId: id, models: st.values.map(info), current: cur ? info(cur) : undefined } } }) };
      }
      case "setModel": {
        const st = setting(s, 1);
        const want = b.value.model;
        const v = st?.values.find((x) => want && (x.id === want.id || x.id === `${want.provider}/${want.id}`));
        if (!st || !v) return { kind: "reply", reply: errorReply(id, ErrorCode.INVALID, "no such model for this session") };
        return cmd({ case: "setSetting", value: { id: st.id, value: v.id } });
      }
      case "setThinkingLevel": {
        const st = setting(s, 2);
        const name = LEVEL_NAMES[b.value.level];
        if (!st || !name || !st.values.some((v) => v.id === name)) return { kind: "reply", reply: errorReply(id, ErrorCode.INVALID, "no such thinking level for this session") };
        return cmd({ case: "setSetting", value: { id: st.id, value: name } });
      }
      case "statsRequest": {
        const u = s.usage;
        return { kind: "reply", reply: create(SessionMessageSchema, { body: { case: "stats", value: { requestId: id, total: { cost: u?.cost ?? 0 }, contextTokens: u?.contextTokens, contextWindow: u?.contextWindow ?? 0n } } }) };
      }
      case "listCommands":
        return { kind: "reply", reply: create(SessionMessageSchema, { body: { case: "commands", value: { requestId: id, commands: (s.commands?.commands ?? []).filter((c) => !c.atComputer).map((c) => ({ name: c.name, description: c.description, source: c.kind === 2 ? 2 : c.kind === 3 ? 3 : 1 })) } } }) };
      case "listTree":
        return cmd({ case: "listBranches", value: {} });
      case "answer":
        return this.answer(id, b.value, s, cmd);
      case "launch":
        return { kind: "computer", request: create(ComputerRequestSchema, { idempotencyKey: `${V1_KEY}${id}`, body: { case: "launch", value: { agent: s.info?.agent?.id ?? "", folder: b.value.cwd, name: b.value.name } } }), launchId: id };
      case "checkFolder":
        return { kind: "computer", request: create(ComputerRequestSchema, { body: { case: "checkFolder", value: { folder: b.value.path } } }) };
      case "listPastSessions":
        return { kind: "computer", request: create(ComputerRequestSchema, { body: { case: "pastSessions", value: { agent: s.info?.agent?.id ?? "", folder: b.value.allFolders ? "" : (s.info?.folder ?? ""), max: 200 } } }) };
    }
    return { kind: "reply", reply: errorReply(id, ErrorCode.INVALID, "this session's agent does not take that request; update it") };
  }

  private answer(id: string, a: { questionId: string; value: SessionMessage extends never ? never : { case: string | undefined; value?: unknown }; note: string }, s: SessionState, cmd: (b: MessageInitShape<typeof SessionCommandSchema>["body"]) => Translated): Translated {
    const [rid, rev] = a.questionId.split("#");
    const r = s.requests.find((x) => x.id === rid);
    const bad = (why: string): Translated => ({ kind: "reply", reply: errorReply(id, ErrorCode.INVALID, why) });
    if (!r) return { kind: "reply", reply: errorReply(id, ErrorCode.CONFLICT, "already answered") };
    if (String(r.revision) !== rev) return bad("the question changed");
    const q = questionOf(r);
    if (!q.answerable) return bad("this question is answered at the computer");
    const v = a.value;
    const answer = (x: { optionId?: string; reply?: string; fields?: { questionId: string; optionIds?: string[]; text?: string }[]; dismiss?: boolean }) =>
      cmd({ case: "answer", value: { requestId: r.id, revision: r.revision, note: a.note, ...x } });
    if (v.case === "dismissed") return answer({ dismiss: true });
    const k = r.kind;
    if (k.case === "permission" || k.case === "planReview" || k.case === "picker") {
      const opts = k.case === "picker" ? k.value.entries : shown(k.value.options);
      if (v.case === "option") {
        const o = opts[v.value as number];
        if (!o) return bad("no such option");
        // Today's note with an option that takes a written reply is that
        // reply ("No, and tell Claude what to do differently").
        if ("takesReply" in o && o.takesReply && a.note.trim()) return cmd({ case: "answer", value: { requestId: r.id, revision: r.revision, optionId: o.id, reply: a.note } });
        return answer({ optionId: o.id });
      }
      if (v.case === "text" && k.case === "planReview" && k.value.takesReply) return answer({ reply: v.value as string });
      return bad("that answer does not fit the question");
    }
    if (k.case === "form") {
      const qs = k.value.questions;
      if (qs.length === 1 && qs[0]!.kind === 3 && v.case === "confirmed") return answer({ fields: [{ questionId: qs[0]!.id, text: v.value ? "yes" : "no" }] });
      if (qs.length === 1 && v.case === "text") return answer({ fields: [{ questionId: qs[0]!.id, text: v.value as string }] });
      if (v.case === "questionnaire") {
        const replies = (v.value as { replies: { options: number[]; text: string; note: string }[] }).replies;
        return answer({ fields: qs.map((x, i) => ({ questionId: x.id, optionIds: (replies[i]?.options ?? []).map((n) => x.options[n]?.id ?? "").filter(Boolean), text: replies[i]?.text ?? "" })) });
      }
    }
    return bad("that answer does not fit the question");
  }

  /** A model command's reply, as today's answer to the request. */
  replyOf(m: SessionMessage, r: SessionReply): SessionMessage {
    const id = m.requestId || requestIdOf(m);
    const b = r.body;
    if (b.case === "rejection") return errorReply(id, ERROR_OF[b.value.code] ?? ErrorCode.INVALID, b.value.message);
    if (b.case === "branches") {
      return create(SessionMessageSchema, {
        body: { case: "tree", value: { requestId: id, truncated: b.value.truncated, branches: b.value.branches.map((x) => ({ leafId: x.leafItemId, current: x.current, prompt: x.prompt, last: x.latest, modifiedAt: x.modifiedAt ? ms(x.modifiedAt) : undefined, messageCount: x.items })) } },
      });
    }
    return accepted(id);
  }
}


/** A model id as today's Model: "provider/id" split, else the id alone. */
export function splitModel(id: string, label: string) {
  const at = id.indexOf("/");
  return at > 0 ? { provider: id.slice(0, at), id: id.slice(at + 1), name: label } : { provider: "", id, name: label };
}

function findItem(s: SessionState, id: string): Item | undefined {
  for (const it of s.items) if (it.id === id) return it;
  for (const l of Object.values(s.childItems)) for (const it of l.items) if (it.id === id) return it;
  return undefined;
}

// A request's ID from its body, for requests that carry it there.
function requestIdOf(m: SessionMessage): string {
  const v = m.body.value as { requestId?: string } | undefined;
  return v?.requestId ?? "";
}
