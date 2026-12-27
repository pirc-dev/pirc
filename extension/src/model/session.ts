// One agent session as an adapter keeps it on the agent-neutral model
// (pirc.v2alpha1, session.proto): the adapter says what happens in its
// agent's own terms through these calls, and the session turns them into
// SessionEvents, keeps the state they give (protocol/session.ts, the reducer
// every holder shares), and carries out clients' commands through `Handler`
// after the checks session.proto asks of every adapter.
//
// What the rules ask, done here once for every agent:
// - The log: an entry is sent once, as it is; one sent again is not. What
//   is not finished is in Live, and an entry that ends a live reply or tool
//   takes it out of Live in the same event.
// - Request revisions rising on every change, and answers to an earlier
//   one refused.
// - Idempotency keys kept, with their replies, for a day, only for commands
//   carried out.
// - Refusing what is at the computer, not listed or not available, and
//   prompt text the agent would run as a command.
// - A command typed as "/name text", or sent as one, run as the session's
//   list says: as itself, as its action, or setting its setting.
// - Secret answers taken out of every entry sent after them.
import { clone, create, equals, toBinary, type MessageInitShape } from "@bufbuild/protobuf";
import {
  findEntry,
  AcceptedSchema,
  ActionsSchema,
  type Answer,
  applyEvent,
  ChildSchema,
  CommandsSchema,
  conversation,
  type Entry,
  EntrySchema,
  type Live,
  LiveSchema,
  LiveToolSchema,
  PanelsSchema,
  PlanSchema,
  type Prompt,
  PromptSchema,
  QueueSchema,
  type Request,
  RequestSchema,
  type RunAction,
  RunActionSchema,
  type SessionCommand,
  type SessionEvent,
  SessionEventSchema,
  SessionInfoSchema,
  type SessionReply,
  SessionReplySchema,
  type SessionState,
  SessionStateSchema,
  SettingsSchema,
  UsageSchema,
  emptyState,
} from "@pirc/protocol/session";

// Rejection.code values (session.proto).
export const INVALID = 1;
export const BUSY = 2;
export const TIMED_OUT = 3;
export const GONE = 4;
export const FAILED = 5;
export const CONFLICT = 6;
export const RATE_LIMITED = 7;
export const NOT_OFFERED = 8;

// RequestClosed.outcome values.
export const ANSWERED = 1;
export const ANSWERED_OUTSIDE = 2;
export const EXPIRED = 3;
export const WITHDRAWN = 4;
export const REFUSED = 5;
export const DISMISSED = 6;

export const KEY_MS = 24 * 60 * 60 * 1000;
const MASK = "••••••";

export class Refused extends Error {
  constructor(readonly code: number, message: string) {
    super(message);
  }
}

/** What the agent does for PiRC's clients; each throws Refused to refuse. */
export interface Handler {
  /** Resolves with the id of the entry the prompt made, when it made one. */
  prompt(p: Prompt, client: string, idempotencyKey: string): Promise<string | void>;
  /** The request and option are the session's own copies, checked. */
  answer(a: Answer, request: Request, client: string): Promise<void>;
  setSetting(id: string, value: string): Promise<void>;
  /** Resolves with what the action says back to the person who ran it (Accepted.text), if anything. */
  action(c: Extract<SessionCommand["body"], { case: "action" }>["value"]): Promise<string | void>;
  /** Any other command: queue edits, children, detail, branches. */
  other?(c: SessionCommand, client: string): Promise<SessionReply | void>;
  /** Whether the agent would run this prompt text as a command of its own. */
  isCommandText?(text: string): boolean;
  /** A command typed as text and run as an action or setting: the person's line, if the adapter keeps one; its entry's id. */
  typed?(text: string, client: string, idempotencyKey: string): string | void;
}

export interface Options {
  sessionId: string;
  /** Batches of events, in order. */
  emit: (events: SessionEvent[]) => void;
  handler: Handler;
  now?: () => number;
}

export class ModelSession {
  readonly sessionId: string;
  readonly state: SessionState;
  private pending: SessionEvent[] = [];
  private flushing = false;
  private revisions = new Map<string, number>();
  private keys = new Map<string, { at: number; reply: SessionReply }>();
  private inFlight = new Map<string, Promise<SessionReply>>();
  private secrets = new Set<string>();
  private longest = 0;
  // Streamed text held back while it may begin a secret, by live reply and
  // block; `open` once holders have the block.
  private holds = new Map<string, { replyId: string; block: number; kind: number; text: string; open: boolean }>();
  private readonly now: () => number;
  /**
   * Brings in the entries before `upto` that the log does not hold yet,
   * where the adapter keeps less than the whole (a child's log read from a
   * file): true when it wrote some.
   */
  older?: (upto: string) => Promise<boolean>;

  constructor(private readonly o: Options) {
    this.sessionId = o.sessionId;
    this.now = o.now ?? Date.now;
    this.state = emptyState();
    this.state.live = create(LiveSchema);
  }

  /** The session whole, as a Snapshot carries it. */
  snapshot(): SessionState {
    return clone(SessionStateSchema, this.state);
  }

  // `e` applied here; `wire`, when given, what goes to pircd instead (the
  // latest of many entries only). A Live after a Live still waiting takes
  // its place.
  private send(e: SessionEvent, wire: SessionEvent = e): void {
    applyEvent(this.state, e);
    if (wire.body.case === "live" && this.pending.at(-1)?.body.case === "live") this.pending[this.pending.length - 1] = wire;
    else this.pending.push(wire);
    if (this.flushing) return;
    this.flushing = true;
    queueMicrotask(() => this.flush());
  }

  /** Sends the events so far now, rather than at the end of this task. */
  flush(): void {
    this.flushing = false;
    if (!this.pending.length) return;
    const batch = this.pending;
    this.pending = [];
    this.o.emit(batch);
  }

  private ev(body: SessionEvent["body"]): void {
    this.send(create(SessionEventSchema, { body }));
  }

  // --- what the agent says ------------------------------------------------

  info(i: MessageInitShape<typeof SessionInfoSchema>): void {
    const v = create(SessionInfoSchema, { ...i, sessionId: this.sessionId });
    if (v.latest) v.latest.text = this.mask(v.latest.text);
    v.name = this.mask(v.name);
    v.title = this.mask(v.title);
    v.firstPrompt = this.mask(v.firstPrompt);
    // What a notification shows, and what the state says.
    if (v.notice) v.notice.text = this.mask(v.notice.text);
    if (v.state) {
      v.state.waitingText = this.mask(v.state.waitingText);
      v.state.error = this.mask(v.state.error);
    }
    if (this.state.info && equals(SessionInfoSchema, this.state.info, v)) return;
    this.ev({ case: "info", value: v });
  }

  /** The info so far with these fields changed. */
  infoChange(ch: Partial<MessageInitShape<typeof SessionInfoSchema>>): void {
    const base = this.state.info ? clone(SessionInfoSchema, this.state.info) : create(SessionInfoSchema);
    const changed = create(SessionInfoSchema, ch as MessageInitShape<typeof SessionInfoSchema>) as unknown as Record<string, unknown>;
    for (const k of Object.keys(ch)) (base as unknown as Record<string, unknown>)[k] = changed[k];
    this.info(base);
  }

  /** The entry of `id`, held here. */
  entry(id: string): Entry | undefined {
    return findEntry(this.state, id);
  }

  /** The log's leaf: the session's, or a child's. */
  leaf(childId = ""): string {
    return childId ? (this.state.childLeaves[childId] ?? "") : this.state.leaf;
  }

  /**
   * Entries written, in order. With `linked`, each keeps the parent it
   * gives; otherwise each follows the one before, the first the log's leaf.
   * One held already is not sent again. Then the leaf is `leaf`, else the
   * last entry's. `endReply` and `endTools` leave Live in the same event:
   * the reply and the calls these entries finish.
   */
  write(
    entries: MessageInitShape<typeof EntrySchema>[],
    o: { childId?: string; linked?: boolean; leaf?: string; endReply?: string; endTools?: string[] } = {},
  ): Entry[] {
    const childId = o.childId ?? "";
    let parent = this.leaf(childId);
    const out: Entry[] = [];
    const seen = new Set<string>();
    for (const i of entries) {
      const e = create(EntrySchema, i);
      e.childId = childId;
      if (!o.linked) e.parent = parent;
      parent = e.id;
      if (!e.id || this.entry(e.id) || seen.has(e.id)) continue;
      seen.add(e.id);
      this.redact(e);
      out.push(e);
    }
    const leaf = o.leaf ?? (entries.length ? parent : this.leaf(childId));
    let live: Live | undefined;
    if (o.endReply || o.endTools?.length) {
      live = clone(LiveSchema, this.state.live ?? create(LiveSchema));
      if (o.endReply) {
        const id = o.endReply;
        this.drop((r) => r === id);
        live.replies = live.replies.filter((r) => r.id !== id);
      }
      for (const t of o.endTools ?? []) delete live.tools[t];
      if (this.state.live && equals(LiveSchema, this.state.live, live)) live = undefined;
    }
    if (!out.length && leaf === this.leaf(childId)) {
      if (live) this.ev({ case: "live", value: live });
      return out;
    }
    // Nothing new: the leaf moved to an entry written before, or to none,
    // which only a Moved can say.
    if (!out.length) {
      this.move(leaf, { childId });
      if (live) this.ev({ case: "live", value: live });
      return out;
    }
    const whole = create(SessionEventSchema, { body: { case: "appended", value: { entries: out, leaf, childId, live } } });
    // Holders get the latest of many: the rest they ask for (Older).
    const t = tail(out, WINDOW, WINDOW_BYTES);
    if (!t.more) this.send(whole);
    else this.send(whole, create(SessionEventSchema, { body: { case: "appended", value: { entries: t.entries, leaf, childId, live } } }));
    return out;
  }

  /** The log's leaf moved to an entry written before. */
  move(leaf: string, o: { childId?: string; composerText?: string } = {}): void {
    const childId = o.childId ?? "";
    if (leaf === this.leaf(childId)) return;
    this.ev({ case: "moved", value: { $typeName: "pirc.v2alpha1.Moved", leaf, childId, composerText: this.mask(o.composerText ?? "") } });
  }

  private live(change: (l: Live) => void): void {
    const l = clone(LiveSchema, this.state.live ?? create(LiveSchema));
    change(l);
    if (this.state.live && equals(LiveSchema, this.state.live, l)) return;
    this.ev({ case: "live", value: l });
  }

  /** The live reply of `id`, if any. */
  reply(id: string): Entry | undefined {
    return this.state.live?.replies.find((r) => r.id === id);
  }

  /**
   * A reply being written, whole (its blocks so far), in place of any live
   * reply of its log; undefined takes the reply of `id` out of Live.
   */
  setReply(id: string, init: MessageInitShape<typeof EntrySchema> | undefined, childId = ""): void {
    if (!init) {
      this.drop((r) => r === id);
      return this.live((l) => (l.replies = l.replies.filter((r) => r.id !== id)));
    }
    const r = create(EntrySchema, { ...init, id, childId });
    this.redact(r);
    this.drop((x) => x === id);
    this.live((l) => {
      l.replies = l.replies.filter((x) => x.id !== id && x.childId !== childId);
      l.replies.push(r);
    });
  }

  /** A tool running, whole; undefined takes it out of Live. */
  setTool(callId: string, init: MessageInitShape<typeof LiveToolSchema> | undefined): void {
    this.live((l) => {
      if (!init) delete l.tools[callId];
      else {
        const t = create(LiveToolSchema, init);
        t.output = this.mask(t.output);
        l.tools[callId] = t;
      }
    });
  }

  /** The plans as they stand. */
  setPlans(plans: MessageInitShape<typeof PlanSchema>[]): void {
    this.live((l) => {
      l.plans = plans.map((p) => {
        const v = create(PlanSchema, p);
        for (const st of v.steps) st.text = this.mask(st.text);
        v.document = this.mask(v.document);
        return v;
      });
    });
  }

  /** Text streamed into a live reply's block. */
  replyText(replyId: string, block: number, text: string, kind = 1): void {
    if (!text) return;
    if (this.secrets.size) {
      // A secret may be split across appends: each block's end that may
      // begin one waits for the next append to that block, or for the
      // reply's end. A block that waits whole is opened for holders empty,
      // so that the blocks after it are taken.
      const key = `${replyId}\u0000${block}`;
      const h = this.holds.get(key) ?? { replyId, block, kind, text: "", open: false };
      const all = h.text + text;
      const cut = this.safeCut(all);
      h.text = all.slice(cut);
      this.holds.set(key, h);
      if (!cut && h.open) return;
      h.open = true;
      text = all.slice(0, cut);
    }
    this.ev({ case: "replyText", value: { $typeName: "pirc.v2alpha1.ReplyText", replyId, block, kind, text: this.mask(text) } });
  }

  /**
   * Sends what streamed text of `replyId` still waits (masked), so that its
   * live reply here is whole: before reading it back to write its entry.
   */
  release(replyId: string): void {
    for (const [key, h] of [...this.holds].sort((x, y) => x[1].block - y[1].block)) {
      if (h.replyId !== replyId) continue;
      this.holds.delete(key);
      if (h.text) this.ev({ case: "replyText", value: { $typeName: "pirc.v2alpha1.ReplyText", replyId, block: h.block, kind: h.kind, text: this.mask(h.text) } });
    }
  }

  // Holds of replies ended, or given whole, wait no more.
  private drop(which: (replyId: string) => boolean): void {
    for (const [key, h] of this.holds) if (which(h.replyId)) this.holds.delete(key);
  }

  // Where `all` may be sent up to: before any secret it holds part of, and
  // before any end of it that may begin one; never inside a UTF-16 pair.
  private safeCut(all: string): number {
    let cut = Math.max(0, all.length - (this.longest - 1));
    for (let moved = true; moved; ) {
      moved = false;
      for (const sec of this.secrets) {
        for (let at = all.indexOf(sec); at >= 0; at = all.indexOf(sec, at + 1)) {
          if (at < cut && at + sec.length > cut) {
            cut = at;
            moved = true;
          }
        }
      }
      const c = all.charCodeAt(cut - 1);
      if (cut > 0 && cut < all.length && c >= 0xd800 && c <= 0xdbff) {
        cut--;
        moved = true;
      }
    }
    return cut;
  }

  /** A request opened, or changed (its revision rises when it changes). */
  request(i: MessageInitShape<typeof RequestSchema>): Request {
    const r = create(RequestSchema, i);
    r.title = this.mask(r.title);
    r.text = this.mask(r.text);
    const k = r.kind;
    if (k.case === "planReview") k.value.plan = this.mask(k.value.plan);
    if (k.case === "permission") {
      k.value.target = this.mask(k.value.target);
      k.value.folder = this.mask(k.value.folder);
    }
    if (k.case === "form") {
      for (const q of k.value.questions) {
        q.header = this.mask(q.header);
        q.text = this.mask(q.text);
      }
    }
    const opts =
      k.case === "permission" || k.case === "planReview" ? k.value.options
      : k.case === "picker" ? k.value.entries
      : k.case === "form" ? k.value.questions.flatMap((q) => q.options)
      : [];
    for (const o of opts) {
      o.label = this.mask(o.label);
      o.description = this.mask(o.description);
      o.rule = this.mask(o.rule);
      o.effect = this.mask(o.effect);
    }
    const held = this.state.requests.find((x) => x.id === r.id);
    if (held) {
      const same = equals(RequestSchema, { ...held, revision: 0 } as Request, { ...r, revision: 0 } as Request);
      if (same) return held;
      r.revision = held.revision + 1;
    } else r.revision = Math.max(1, (this.revisions.get(r.id) ?? 0) + 1);
    this.revisions.delete(r.id);
    this.revisions.set(r.id, r.revision);
    // Closed long ago, one is not reopened: the last few are enough.
    if (this.revisions.size > 512) {
      const open = new Set(this.state.requests.map((x) => x.id));
      for (const id of this.revisions.keys()) {
        if (this.revisions.size <= 256) break;
        if (!open.has(id) && id !== r.id) this.revisions.delete(id);
      }
    }
    this.ev({ case: "request", value: r });
    return r;
  }

  closeRequest(requestId: string, outcome: number, answeredBy = "", reason = ""): void {
    if (!this.state.requests.some((r) => r.id === requestId)) return;
    this.ev({ case: "requestClosed", value: { $typeName: "pirc.v2alpha1.RequestClosed", requestId, outcome, answeredBy, reason } });
  }

  private whole<T extends { $typeName: string }>(c: "settings" | "queue" | "actions" | "panels" | "commands" | "usage", schema: any, v: T, held: T | undefined): void {
    if (held && equals(schema, held, v)) return;
    this.ev({ case: c, value: v } as unknown as SessionEvent["body"]);
  }

  settings(v: MessageInitShape<typeof SettingsSchema>): void {
    this.whole("settings", SettingsSchema, create(SettingsSchema, v), this.state.settings);
  }
  queue(v: MessageInitShape<typeof QueueSchema>): void {
    this.whole("queue", QueueSchema, create(QueueSchema, v), this.state.queue);
  }
  actions(v: MessageInitShape<typeof ActionsSchema>): void {
    this.whole("actions", ActionsSchema, create(ActionsSchema, v), this.state.actions);
  }
  panels(v: MessageInitShape<typeof PanelsSchema>): void {
    const p = create(PanelsSchema, v);
    for (const w of p.widgets) w.lines = w.lines.map((l) => this.mask(l));
    for (const s of p.statuses) s.text = this.mask(s.text);
    for (const n of p.notices) {
      n.title = this.mask(n.title);
      n.text = this.mask(n.text);
    }
    this.whole("panels", PanelsSchema, p, this.state.panels);
  }
  commands(v: MessageInitShape<typeof CommandsSchema>): void {
    this.whole("commands", CommandsSchema, create(CommandsSchema, v), this.state.commands);
  }
  usage(v: MessageInitShape<typeof UsageSchema>): void {
    this.whole("usage", UsageSchema, create(UsageSchema, v), this.state.usage);
  }

  child(v: MessageInitShape<typeof ChildSchema>): void {
    const c = create(ChildSchema, v);
    c.title = this.mask(c.title);
    c.detail = this.mask(c.detail);
    const held = this.state.children.find((x) => x.id === c.id);
    if (held && equals(ChildSchema, held, c)) return;
    this.ev({ case: "child", value: c });
  }

  childRemoved(childId: string): void {
    if (!this.state.children.some((c) => c.id === childId)) return;
    this.ev({ case: "childRemoved", value: { $typeName: "pirc.v2alpha1.ChildRemoved", childId } });
  }

  ended(reason: number, replacedBy = "", message = ""): void {
    for (const id of new Set([...this.holds.values()].map((h) => h.replyId))) this.release(id);
    this.ev({ case: "ended", value: { $typeName: "pirc.v2alpha1.Ended", reason, replacedBy, message } });
    this.flush();
  }

  // --- secrets ------------------------------------------------------------

  // Every stretch any secret covers, found in the text as given, masked
  // once: overlapping secrets leave no part of either. Touching ones are
  // masked each, as they are when streamed apart.
  private mask(text: string): string {
    const spans: [number, number][] = [];
    for (const s of this.secrets) {
      if (!s) continue;
      for (let at = text.indexOf(s); at >= 0; at = text.indexOf(s, at + 1)) spans.push([at, at + s.length]);
    }
    if (!spans.length) return text;
    spans.sort((x, y) => x[0] - y[0]);
    let out = "";
    let from = 0;
    for (let i = 0; i < spans.length; ) {
      const start = spans[i][0];
      let end = spans[i][1];
      for (i++; i < spans.length && spans[i][0] < end; i++) end = Math.max(end, spans[i][1]);
      out += text.slice(from, start) + MASK;
      from = end;
    }
    return out + text.slice(from);
  }

  private redact(e: Entry): void {
    if (!this.secrets.size) return;
    e.text = this.mask(e.text);
    e.title = this.mask(e.title);
    const k = e.kind;
    if (k.case === "agent") {
      for (const b of k.value.blocks) b.text = this.mask(b.text);
      k.value.error = this.mask(k.value.error);
    } else if (k.case === "call") {
      k.value.input = this.mask(k.value.input);
      k.value.summary = this.mask(k.value.summary);
      k.value.description = this.mask(k.value.description);
      k.value.paths = k.value.paths.map((p) => this.mask(p));
    } else if (k.case === "result") {
      k.value.output = this.mask(k.value.output);
      for (const c of k.value.changes) {
        c.path = this.mask(c.path);
        c.movePath = this.mask(c.movePath);
        c.patch = this.mask(c.patch);
      }
    } else if (k.case === "user") k.value.text = this.mask(k.value.text);
    else if (k.case === "command") {
      k.value.args = this.mask(k.value.args);
      k.value.output = this.mask(k.value.output);
    } else if (k.case === "compacted") k.value.summary = this.mask(k.value.summary);
    else if (k.case === "branchSummary") k.value.summary = this.mask(k.value.summary);
    else if (k.case === "custom") {
      k.value.label = this.mask(k.value.label);
      k.value.markdown = this.mask(k.value.markdown);
    }
  }

  // --- what clients ask ---------------------------------------------------

  /** A client's command, checked, carried out at most once per key. */
  async command(c: SessionCommand, client: string): Promise<SessionReply> {
    const key = c.idempotencyKey;
    const t = this.now();
    for (const [k, v] of this.keys) if (t - v.at > KEY_MS) this.keys.delete(k);
    if (key) {
      const done = this.keys.get(key);
      if (done) return done.reply;
      const running = this.inFlight.get(key);
      if (running) return running;
    }
    const p = this.carry(c, client);
    if (key) this.inFlight.set(key, p);
    try {
      const r = await p;
      // Kept only when something ran: a refusal before acting is not.
      if (key && r.body.case !== "rejection") this.keys.set(key, { at: this.now(), reply: r });
      return r;
    } finally {
      if (key) this.inFlight.delete(key);
    }
  }

  private async carry(c: SessionCommand, client: string): Promise<SessionReply> {
    const h = this.o.handler;
    try {
      const b = c.body;
      switch (b.case) {
        case "prompt": {
          let p = b.value;
          // "/name text" typed is the command `name` where the session
          // lists one; otherwise words, unless the agent would run it.
          const typed = p.command ? { name: p.command, args: p.text.trim() } : typedCommand(p.text);
          const cmd = typed && this.state.commands?.commands.find((x) => x.name === typed.name);
          if (typed && cmd) {
            if ((cmd.action || cmd.setting) && p.attachments.length) throw new Refused(INVALID, "a command takes text only");
            if (cmd.action) {
              const a = this.state.actions?.actions.find((x) => x.id === cmd.action);
              // Those that take an entry, a past session or a folder are
              // chosen in a picker.
              if (a?.takes.some((t) => t !== 2)) throw new Refused(NOT_OFFERED, `choose it in the app: ${a.label}`);
              if (typed.args && a && !a.takes.includes(2)) throw new Refused(INVALID, `/${cmd.name} takes nothing after it`);
              const said = await this.runAction(create(RunActionSchema, { id: cmd.action, text: typed.args }));
              return accepted(this.typedLine(p, client, c.idempotencyKey), said);
            }
            if (cmd.setting) {
              const s = this.state.settings?.settings.find((x) => x.id === cmd.setting);
              if (!typed.args) throw new Refused(NOT_OFFERED, `choose it in the app: ${s?.name ?? cmd.setting}`);
              const v = s && valueNamed(s.values, typed.args);
              if (s && !v) throw new Refused(INVALID, `no ${s.name.toLowerCase()} "${typed.args}"`);
              await this.setSetting(cmd.setting, v?.id ?? typed.args);
              return accepted(this.typedLine(p, client, c.idempotencyKey));
            }
            if (cmd.atComputer) throw new Refused(NOT_OFFERED, `/${cmd.name} runs only in the terminal`);
            if (!p.command) p = create(PromptSchema, { ...p, command: cmd.name, text: typed.args });
          } else if (p.command) {
            throw new Refused(NOT_OFFERED, `${p.command} is not offered here`);
          } else if (typed && h.isCommandText?.(p.text)) {
            throw new Refused(NOT_OFFERED, `/${typed.name} runs only in the terminal`);
          }
          if (p.attachments.some((a) => a.ref && !a.inline.length && !a.path)) throw new Refused(INVALID, "an attachment did not arrive whole: send it again");
          const id = await h.prompt(p, client, c.idempotencyKey);
          return accepted(id || "");
        }
        case "answer": {
          const a = b.value;
          const r = this.state.requests.find((x) => x.id === a.requestId);
          if (!r) throw new Refused(GONE, "that question is no longer open");
          if (r.atComputer) throw new Refused(NOT_OFFERED, "this is answered at the computer");
          if (a.revision !== r.revision) throw new Refused(CONFLICT, "the question changed: look at it again");
          const choice = r.kind.case === "permission" || r.kind.case === "planReview" || r.kind.case === "picker";
          // A written reply alone, where the request takes one.
          const replyAlone = !!a.reply && ((r.kind.case === "planReview" && r.kind.value.takesReply) || (r.kind.case === "picker" && r.kind.value.other));
          if (choice && !a.optionId && !a.dismiss && !replyAlone) throw new Refused(INVALID, "pick one of the choices");
          if (a.optionId) {
            const opts = optionsOf(r);
            const o = opts.find((x) => x.id === a.optionId);
            if (!o) throw new Refused(INVALID, "no such choice");
            if (o.atComputer) throw new Refused(NOT_OFFERED, "that choice is made at the computer");
          }
          this.keepSecrets(r, a);
          await h.answer(a, r, client);
          return accepted("");
        }
        case "setSetting": {
          await this.setSetting(b.value.id, b.value.value);
          return accepted("");
        }
        case "action": {
          return accepted("", await this.runAction(b.value));
        }
        default: {
          if (!h.other) throw new Refused(NOT_OFFERED, "not offered by this agent");
          const r = await h.other(c, client);
          return r ?? accepted("");
        }
      }
    } catch (e) {
      if (e instanceof Refused) return rejection(e.code, e.message);
      return rejection(FAILED, e instanceof Error ? e.message : String(e));
    }
  }

  // A setting or an action as a client asks it, by a command or typed.
  private async setSetting(id: string, value: string): Promise<void> {
    const s = this.state.settings?.settings.find((x) => x.id === id);
    if (!s || s.atComputer) throw new Refused(NOT_OFFERED, "that setting is not changed here");
    if (s.kind === 1 && !s.values.some((v) => v.id === value)) throw new Refused(NOT_OFFERED, "that value is not offered");
    await this.o.handler.setSetting(id, value);
  }

  private async runAction(r: RunAction): Promise<string> {
    const a = this.state.actions?.actions.find((x) => x.id === r.id);
    if (!a || a.atComputer) throw new Refused(NOT_OFFERED, "that is not offered here");
    if (!a.available) throw new Refused(NOT_OFFERED, a.unavailableReason || "not now");
    return (await this.o.handler.action(r)) || "";
  }

  private typedLine(p: Prompt, client: string, key: string): string {
    const text = p.command ? `/${p.command}${p.text.trim() ? ` ${p.text.trim()}` : ""}` : p.text.trim();
    return this.o.handler.typed?.(text, client, key) || "";
  }

  private keepSecrets(r: Request, a: Answer): void {
    if (r.kind.case !== "form") return;
    for (const q of r.kind.value.questions) {
      if (!q.secret) continue;
      const f = a.fields.find((x) => x.questionId === q.id);
      if (f?.text) {
        this.secrets.add(f.text);
        this.longest = Math.max(this.longest, f.text.length);
      }
    }
  }
}

/** The command "/name text" names, or undefined for other text ("/tmp/x is full" names none). */
export function typedCommand(text: string): { name: string; args: string } | undefined {
  const m = /^\/([^\s/]+)(?:\s+([\s\S]*))?$/.exec(text.trim());
  return m ? { name: m[1]!, args: (m[2] ?? "").trim() } : undefined;
}

// A setting's value as a person names it: its id, else its label, else
// the one id that ends "/<it>" (a model without its provider); any case.
function valueNamed<V extends { id: string; label: string }>(values: V[], named: string): V | undefined {
  const n = named.toLowerCase();
  const tail = values.filter((v) => v.id.toLowerCase().endsWith(`/${n}`));
  return values.find((v) => v.id.toLowerCase() === n) ?? values.find((v) => v.label.toLowerCase() === n) ?? (tail.length === 1 ? tail[0] : undefined);
}

function optionsOf(r: Request) {
  switch (r.kind.case) {
    case "permission":
      return r.kind.value.options;
    case "planReview":
      return r.kind.value.options;
    case "picker":
      return r.kind.value.entries;
    default:
      return [];
  }
}

export function accepted(entryId: string, text = ""): SessionReply {
  return create(SessionReplySchema, { body: { case: "accepted", value: create(AcceptedSchema, { entryId, text }) } });
}

export function rejection(code: number, message: string): SessionReply {
  return create(SessionReplySchema, { body: { case: "rejection", value: { $typeName: "pirc.v2alpha1.Rejection", code, message } } });
}

// What a Snapshot carries of each path, and an Appended of many entries;
// earlier ones come by Older (HistoryRequest).
export const WINDOW = 200;
export const WINDOW_BYTES = 4 * 1024 * 1024;

/** The last of `entries`, at most `n` and `bytes` encoded (at least one); `more` when earlier ones are left out. */
export function tail(entries: Entry[], n: number, bytes = Infinity): { entries: Entry[]; more: boolean } {
  let from = entries.length;
  let size = 0;
  while (from > 0 && entries.length - from < n) {
    const b = bytes === Infinity ? 0 : toBinary(EntrySchema, entries[from - 1]!).length;
    if (size + b > bytes && from < entries.length) break;
    size += b;
    from--;
  }
  return { entries: from ? entries.slice(from) : entries, more: from > 0 };
}

/** What a Snapshot carries: the latest of each path, all else whole. */
export function snapshotState(s: SessionState): SessionState {
  const out = clone(SessionStateSchema, s);
  out.entries = [];
  for (const childId of ["", ...Object.keys(s.childLeaves)]) out.entries.push(...tail(conversation(s, childId).entries, WINDOW, WINDOW_BYTES).entries.map((e) => clone(EntrySchema, e)));
  return out;
}

/** Where a "pin" action puts the session: the place asked for, or now in
 * Unix ms, after every earlier pin. */
export function pinPlace(asked: number | undefined, now: () => number = Date.now): number {
  return asked !== undefined && Number.isFinite(asked) && asked > 0 ? asked : now();
}
