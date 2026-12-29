// Today's protocol (pirc.v1alpha1 session messages) from the session model,
// for clients that send no v2 hello (cases/v2alpha1/derive/README.md): a
// session's announcement from its state and the computer, its events from
// the model's, numbered here, its history from pircd's copy, and old
// clients' requests as model commands, computer requests, or answered here.
import { clone, create, toBinary, type MessageInitShape } from "@bufbuild/protobuf";
import { timestampFromMs, timestampMs } from "@bufbuild/protobuf/wkt";
import {
  accepted,
  ErrorCode,
  errorReply,
  QuestionKind,
  QuestionnaireItemSchema,
  QuestionSchema,
  SessionAnnouncementSchema,
  SessionEventSchema,
  SessionMessageSchema,
  SessionOrigin,
  ThinkingLevel,
  NoticeKind,
  requestName,
  type Question,
  type SessionAnnouncement,
  type SessionMessage,
} from "@pirc/protocol";
import {
  applyEvent,
  ComputerRequestSchema,
  LiveSchema,
  path,
  SessionCommandSchema,
  SessionStateSchema,
  type Computer,
  type ComputerRequest,
  type Entry,
  type Request,
  type SessionCommand,
  type SessionEvent,
  type SessionReply,
  type SessionState,
  type State,
  type Setting,
} from "@pirc/protocol/v2";
import { eventsOf, historyOf, noticeItem, splitModel, V1_KEY } from "./logderive.ts";

// Rejection codes (session.proto) as today's error codes.
const ERROR_OF: Record<number, ErrorCode> = { 1: ErrorCode.INVALID, 2: ErrorCode.BUSY, 3: ErrorCode.TIMEOUT, 4: ErrorCode.SESSION_GONE, 5: ErrorCode.PI_FAILED, 6: ErrorCode.CONFLICT, 7: ErrorCode.RATE_LIMITED, 8: ErrorCode.INVALID };

const LEVELS: Record<string, ThinkingLevel> = { off: ThinkingLevel.OFF, minimal: ThinkingLevel.MINIMAL, low: ThinkingLevel.LOW, medium: ThinkingLevel.MEDIUM, high: ThinkingLevel.HIGH, xhigh: ThinkingLevel.XHIGH, max: ThinkingLevel.MAX };
const LEVEL_NAMES = Object.fromEntries(Object.entries(LEVELS).map(([k, v]) => [v, k])) as Record<number, string>;
const NOTICE: Record<number, NoticeKind> = { 1: NoticeKind.FINISHED, 2: NoticeKind.FAILED, 3: NoticeKind.QUESTION, 4: NoticeKind.QUESTION, 5: NoticeKind.QUESTION };
// Today's SELECT holds at most this many options.
const SELECT_MAX = 64;
// Each agent's own reload, today's Reload.
const RELOADS = ["pi/reload", "claude-code/reload"];
/**
 * The smallest frame v2 is served over: an entry of 512 KiB (session.proto)
 * with room for its frame. A relay whose frames are smaller gets today's
 * protocol only.
 */
export const V2_FRAME_MIN = 640 * 1024;
export { splitModel, V1_KEY };

/** What a derivation needs of pircd. */
export interface DeriveContext {
  computer(): Computer;
  /** The most bytes a message to a client may take. */
  budget(): number;
  /** Whether v2 is offered on this relay (not on a self-hosted one): yes if not given. */
  v2?(): boolean;
}

/** An old client's request, as pircd carries it out. */
export type Translated =
  | { kind: "command"; command: SessionCommand }
  | { kind: "reply"; reply: SessionMessage }
  | { kind: "computer"; request: ComputerRequest; launchId?: string }
  | { kind: "none" };

const ms = (v: bigint | number) => timestampFromMs(Number(v));

// Today's working: a turn runs, waiting on the person or not. A command's
// dialog (pi's /mcp) waits with no turn, and dismissing it stops nothing.
function turning(st: State | undefined): boolean {
  return st?.status === 2 || (st?.status === 3 && st.turn);
}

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

export class Derivation {
  /** The seq of the last event sent: raised by one per event. */
  seq: bigint;
  // Live as it stood after the last event derived: what a delta and a
  // tool's progress are told against.
  private live = create(SessionStateSchema);
  private announced?: Uint8Array;
  private working = false;
  // The session's leaf as today's clients last heard it.
  private leaf = "";
  // The notices given already, by id: each goes as a notification once.
  private notices = new Set<string>();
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

  /** The session whole, as the adapter sent it. */
  start(s: SessionState): void {
    this.live = create(SessionStateSchema, { live: s.live ? clone(LiveSchema, s.live) : undefined });
    this.working = turning(s.info?.state);
    this.leaf = s.leaf;
    this.notices = new Set(s.panels?.notices.map((n) => n.id));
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
      working: turning(info?.state),
      compacting: status === 4,
      startedAt: info?.startedAt ? ms(info.startedAt) : undefined,
      replacesSessionId: info?.replaces ?? "",
      origin: this.origin,
      piVersion: info?.agent?.version ?? "",
      extensionVersion: info?.agent?.adapterVersion ?? "",
      place: info?.place ? { kind: info.place.kind, group: info.place.group, groupNumber: info.place.groupNumber, window: info.place.window, windowNumber: info.place.windowNumber, pane: info.place.pane, display: info.place.display } : undefined,
      firstPrompt: info?.firstPrompt ?? "",
      requests: this.requests(s),
      launcher: c.launcher,
      launcherLabel: launcher?.name ?? c.launcher,
      launchId: info?.launchId ?? "",
      questions: s.requests.map(questionOf),
      notice: notice && NOTICE[notice.kind] ? { number: notice.number, kind: NOTICE[notice.kind], text: notice.text } : undefined,
      cost: usage?.cost !== undefined && (usage.currency === "USD" || usage.currency === "") ? usage.cost : undefined,
      contextTokens: usage?.contextTokens,
      contextWindow: usage?.contextWindow ?? 0n,
      updateAvailable: part && (part.status === 2 || part.status === 3) ? c.pircdVersion : "",
      notificationsMuted: info?.muted ?? false,
      pinned: info?.pinned ?? 0,
      hidden: info?.hidden ?? false,
      readAt: info?.readAt ? ms(info.readAt) : undefined,
      doing: info?.doing ? { kind: info.doing.kind, summary: info.doing.summary } : undefined,
      latestMessage: latest?.text ? { fromUser: latest.from !== 0, text: latest.text, at: latest.at ? ms(latest.at) : undefined } : undefined,
      // v2 only where it is offered and its frames fit.
      models: (this.ctx.v2?.() ?? true) && this.ctx.budget() >= V2_FRAME_MIN ? [2] : [],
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
    if (RELOADS.some(has)) out.push("reload");
    if (has("navigate")) out.push("navigate_tree");
    if (has("quit")) out.push("stop");
    // Pinning and hiding, from an agent that offers them (either way round).
    if (action(s, "pin") || action(s, "unpin")) out.push("set_pinned");
    if (action(s, "hide") || action(s, "unhide")) out.push("set_hidden");
    // Read marks, where pircd keeps them.
    if (s.info?.readAt) out.push("set_read");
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
   * each entry as today's conversation item, streamed text as deltas, a
   * running tool's progress, a moved leaf as a branch change, and the
   * announcement again when what it shows changed. `repeated`: entries
   * appended that pircd held already.
   */
  derive(s: SessionState, events: SessionEvent[], repeated?: Set<Entry>): SessionMessage[] {
    const out: SessionMessage[] = [];
    for (const e of events) {
      const at = e.body.case === "appended" ? Number(e.body.value.entries.at(-1)?.at) || undefined : undefined;
      for (const body of eventsOf(this.live.live, e, repeated, this.ctx.budget())) out.push(this.event(body, at));
      // Live alone is kept: the reducer's own rules for it.
      const b = e.body;
      // Entries that do not go on from the leaf (a summary of the branch
      // left, written where pi went back to) moved it: today's clients
      // fetch the history again, as for a Moved.
      if (b.case === "appended" && !b.value.childId) {
        const first = b.value.entries.find((x) => !repeated?.has(x));
        // As the reducer reads it: no leaf named, the last entry.
        const leaf = b.value.leaf || b.value.entries.at(-1)?.id || this.leaf;
        if (first && first.parent !== this.leaf) out.push(this.event({ case: "branchChanged", value: { leafId: leaf } }));
        this.leaf = leaf;
      }
      if (b.case === "moved" && !b.value.childId) this.leaf = b.value.leaf;
      if (b.case === "panels") {
        for (const n of b.value.notices) {
          if (this.notices.has(n.id)) continue;
          this.notices.add(n.id);
          const it = noticeItem(n);
          if (it) out.push(this.event({ case: "item", value: it }, Number(n.at)));
        }
        this.notices = new Set(b.value.notices.map((n) => n.id));
      }
      if (b.case === "live" || b.case === "replyText") applyEvent(this.live, e);
      else if (b.case === "appended" && b.value.live) this.live.live = clone(LiveSchema, b.value.live);
    }
    const working = turning(s.info?.state);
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
    const out = [this.event({ case: "branchChanged", value: { leafId: s.leaf } })];
    const a = this.changed(s);
    if (a) out.push(this.event({ case: "announcement", value: a }));
    return out;
  }

  // --- History -----------------------------------------------------------------

  /**
   * Today's History of the session's conversation, `entries` oldest first
   * (pircd's path, after any the adapter gave from before it), `more`
   * saying earlier entries exist, within the frame's budget (historyOf).
   */
  historyOf(s: SessionState, requestId: string, limit: number, afterEntryId: string, entries: Entry[], more: boolean): { m: SessionMessage; cut: boolean } {
    return historyOf(entries, more, { requestId, limit, afterEntryId, seq: this.seq, budget: this.ctx.budget(), panels: s.panels });
  }

  /** Today's History from what pircd holds of the conversation. */
  history(s: SessionState, requestId: string, limit: number, afterEntryId: string): SessionMessage {
    const p = path(s, s.leaf);
    return this.historyOf(s, requestId, limit, afterEntryId, p.entries, p.missing !== "").m;
  }

  // --- What old clients ask --------------------------------------------------------

  /** An old client's request: a model command, a computer request, or answered here. */
  translate(m: SessionMessage, s: SessionState): Translated {
    const id = m.requestId || requestIdOf(m);
    const cmd = (body: MessageInitShape<typeof SessionCommandSchema>["body"]): Translated => ({ kind: "command", command: create(SessionCommandSchema, { idempotencyKey: `${V1_KEY}${id}`, body }) });
    const run = (actionId: string, extra: { entryId?: string; text?: string; ref?: string; summarize?: boolean; pinned?: number } = {}): Translated => {
      const a = action(s, actionId);
      if (!a) return { kind: "reply", reply: errorReply(id, ErrorCode.INVALID, "this session's agent does not take that request; update it") };
      // Not now, while the agent works: busy, as today's pi says.
      const status = s.info?.state?.status ?? 0;
      if (!a.available) return { kind: "reply", reply: errorReply(id, status === 2 || status === 4 ? ErrorCode.BUSY : ErrorCode.INVALID, a.unavailableReason || "not now") };
      return cmd({ case: "action", value: { id: actionId, ...extra } });
    };
    const b = m.body;
    switch (b.case) {
      case "prompt": {
        const attachments = [...b.value.images.map((im, i) => ({ name: `image-${i + 1}`, mediaType: im.mimeType, size: BigInt(im.data.length), inline: im.data })), ...b.value.attachments.map((a) => ({ name: a.name, mediaType: a.mimeType, size: a.size, ref: a.id }))];
        const delivery = b.value.delivery === 1 ? 2 : b.value.delivery === 2 ? 3 : 1;
        // As typed: the session resolves "/name args" against its own
        // command list, as it does for every client.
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
        return run("fork", { entryId: b.value.entryId });
      case "clone":
        return run("clone");
      case "resume":
        return run("resume", { ref: b.value.path });
      case "reload":
        return run(RELOADS.find((id) => action(s, id)) ?? "pi/reload");
      case "navigateTree":
        return run("navigate", { entryId: b.value.entryId, summarize: b.value.summarize });
      case "stop":
        return run("quit");
      case "setMuted":
        return run(b.value.muted ? "mute" : "unmute");
      case "setPinned":
        return b.value.pinned > 0 ? run("pin", { pinned: b.value.pinned }) : run("unpin");
      case "setHidden":
        return run(b.value.hidden ? "hide" : "unhide");
      case "setRead":
        return cmd({ case: "read", value: { at: BigInt(b.value.at ? timestampMs(b.value.at) : 0) } });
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
        return { kind: "reply", reply: create(SessionMessageSchema, { body: { case: "stats", value: { requestId: id, total: { cost: u?.cost ?? 0, inputTokens: u?.inputTokens ?? 0n, outputTokens: u?.outputTokens ?? 0n, cacheReadTokens: u?.cacheReadTokens ?? 0n, cacheWriteTokens: u?.cacheWriteTokens ?? 0n }, contextTokens: u?.contextTokens, contextWindow: u?.contextWindow ?? 0n } } }) };
      }
      case "listCommands": {
        // Without `all`, today's set: what runs as itself from here, as an
        // old app's picker sends it, and nothing an action, a setting or the
        // computer does (an old picker has no confirmation for /quit or /new).
        const all = b.value.all;
        const listed = (s.commands?.commands ?? []).filter((c) => all || (!c.atComputer && !c.action && !c.setting));
        const commands = listed.map((c) => ({
          name: c.name,
          description: c.description,
          source: c.kind === 2 ? 2 : c.kind === 3 ? 3 : 1,
          ...(all ? { argumentHint: c.argumentHint, atComputer: c.atComputer, action: c.action, setting: c.setting, takes: c.action ? (action(s, c.action)?.takes ?? []) : [], kind: c.kind } : {}),
        }));
        return { kind: "reply", reply: create(SessionMessageSchema, { body: { case: "commands", value: { requestId: id, commands } } }) };
      }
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
    const answer = (x: { optionId?: string; reply?: string; fields?: { questionId: string; optionIds?: string[]; text?: string; note?: string }[]; dismiss?: boolean }) =>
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
        return answer({ fields: qs.map((x, i) => ({ questionId: x.id, optionIds: (replies[i]?.options ?? []).map((n) => x.options[n]?.id ?? "").filter(Boolean), text: replies[i]?.text ?? "", note: replies[i]?.note ?? "" })) });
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
        body: { case: "tree", value: { requestId: id, truncated: b.value.truncated, branches: b.value.branches.map((x) => ({ leafId: x.leafId, current: x.current, prompt: x.prompt, last: x.latest, modifiedAt: x.modifiedAt ? ms(x.modifiedAt) : undefined, messageCount: x.entries })) } },
      });
    }
    return accepted(id, b.case === "accepted" ? b.value.text : "");
  }
}


// A request's ID from its body, for requests that carry it there.
function requestIdOf(m: SessionMessage): string {
  const v = m.body.value as { requestId?: string } | undefined;
  return v?.requestId ?? "";
}
