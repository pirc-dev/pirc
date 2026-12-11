// One agent session as an adapter keeps it on the agent-neutral model
// (pirc.v2alpha1, session.proto): the adapter says what happens in its
// agent's own terms through these calls, and the session turns them into
// SessionEvents, keeps the state they give (protocol/session.ts, the reducer
// every holder shares), and carries out clients' commands through `Handler`
// after the checks session.proto asks of every adapter.
//
// What the rules ask, done here once for every agent:
// - Item order: one space per session, below 2^53, a new item at least its
//   list's last order plus one ("Item order").
// - Request revisions rising on every change, and answers to an earlier
//   one refused.
// - Idempotency keys kept, with their replies, for a day, only for commands
//   carried out.
// - Refusing what is at the computer, not listed or not available, and
//   prompt text the agent would run as a command.
// - Secret answers taken out of every item sent after them.
import { clone, create, equals, toBinary, type MessageInitShape } from "@bufbuild/protobuf";
import { randomBytes } from "node:crypto";
import {
  findItem,
  AcceptedSchema,
  ActionsSchema,
  type Answer,
  applyEvent,
  ChildSchema,
  CommandsSchema,
  type Item,
  ItemSchema,
  PanelsSchema,
  type Prompt,
  QueueSchema,
  type Request,
  RequestSchema,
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
  /** Resolves with the id of the item the prompt made, when it made one. */
  prompt(p: Prompt, client: string, idempotencyKey: string): Promise<string | void>;
  /** The request and option are the session's own copies, checked. */
  answer(a: Answer, request: Request, client: string): Promise<void>;
  setSetting(id: string, value: string): Promise<void>;
  action(c: Extract<SessionCommand["body"], { case: "action" }>["value"]): Promise<void>;
  /** Any other command: queue edits, children, detail, branches. */
  other?(c: SessionCommand, client: string): Promise<SessionReply | void>;
  /** Whether the agent would run this prompt text as a command of its own. */
  isCommandText?(text: string): boolean;
}

export interface Options {
  sessionId: string;
  /** Batches of events, in order. */
  emit: (events: SessionEvent[]) => void;
  handler: Handler;
  now?: () => number;
  run?: string;
}

export class ModelSession {
  readonly sessionId: string;
  readonly run: string;
  readonly state: SessionState;
  private pending: SessionEvent[] = [];
  private flushing = false;
  private revisions = new Map<string, number>();
  private keys = new Map<string, { at: number; reply: SessionReply }>();
  private inFlight = new Map<string, Promise<SessionReply>>();
  private secrets = new Set<string>();
  private longest = 0;
  // Streamed text held back while it may begin a secret, by item and
  // block; `open` once holders have the block.
  private holds = new Map<string, { itemId: string; block: number; kind: number; text: string; open: boolean }>();
  private readonly now: () => number;

  constructor(private readonly o: Options) {
    this.sessionId = o.sessionId;
    this.run = o.run ?? randomBytes(8).toString("hex");
    this.now = o.now ?? Date.now;
    this.state = emptyState();
    this.state.run = this.run;
  }

  /** The session whole, as a Snapshot carries it. */
  snapshot(): SessionState {
    return clone(SessionStateSchema, this.state);
  }

  // `e` applied here; `wire`, when given, what goes to pircd instead (a
  // Replace's latest items only).
  private send(e: SessionEvent, wire: SessionEvent = e): void {
    applyEvent(this.state, e);
    this.pending.push(wire);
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

  // The highest order sent in this run, across every list: a new item goes
  // above it, so that within a run no two items share an order at all.
  private top = 0n;

  private find(id: string): Item | undefined {
    return findItem(this.state, id);
  }

  /**
   * An item, whole. `order` is the recipe's (orderOf) when the agent has
   * written the entry; else the time it was first seen is used. An item
   * already held keeps its order.
   */
  item(i: MessageInitShape<typeof ItemSchema>): Item {
    const it = create(ItemSchema, i);
    const held = this.find(it.id);
    if (held) it.order = held.order;
    else {
      const base = it.order || orderOf(Number(it.at) || this.now(), 0);
      const next = this.top + 1n;
      it.order = base > next ? base : next;
      this.top = it.order;
    }
    this.redact(it);
    // The same again, with nothing of its text waiting: no news to send.
    if (held && ![...this.holds.values()].some((h) => h.itemId === it.id) && equals(ItemSchema, held, it)) return held;
    // The item whole: what waited of its streamed text is in it.
    this.drop((id) => id === it.id);
    this.ev({ case: "item", value: it });
    return it;
  }

  /** Text streamed into an agent message's block. */
  append(itemId: string, block: number, text: string, kind = 1): void {
    if (!text) return;
    if (this.secrets.size) {
      // A secret may be split across appends: each block's end that may
      // begin one waits for the next append to that block, or for the
      // item's end. A block that waits whole is opened for holders empty,
      // so that the blocks after it are taken.
      const key = `${itemId}\u0000${block}`;
      const h = this.holds.get(key) ?? { itemId, block, kind, text: "", open: false };
      const all = h.text + text;
      const cut = this.safeCut(all);
      h.text = all.slice(cut);
      this.holds.set(key, h);
      if (!cut && h.open) return;
      h.open = true;
      text = all.slice(0, cut);
    }
    this.ev({ case: "append", value: { $typeName: "pirc.v2alpha1.ItemAppend", itemId, block, kind, text: this.mask(text) } });
  }

  /**
   * Sends what streamed text of `itemId` still waits (masked), so that its
   * item here is whole: when it has ended, and before reading it back.
   */
  release(itemId: string): void {
    for (const [key, h] of [...this.holds].sort((x, y) => x[1].block - y[1].block)) {
      if (h.itemId !== itemId) continue;
      this.holds.delete(key);
      if (h.text) this.ev({ case: "append", value: { $typeName: "pirc.v2alpha1.ItemAppend", itemId, block: h.block, kind: h.kind, text: this.mask(h.text) } });
    }
  }

  // Holds of items given whole, or cut away, wait no more.
  private drop(which: (itemId: string) => boolean): void {
    for (const [key, h] of this.holds) if (which(h.itemId)) this.holds.delete(key);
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


  /** Cuts every list after `afterItemId` (empty: all of it). */
  truncateAfter(afterItemId: string, composerText = ""): void {
    const order = afterItemId ? this.find(afterItemId)?.order : 0n;
    if (order === undefined) return;
    this.drop((id) => (this.find(id)?.order ?? 0n) > order);
    this.ev({ case: "truncate", value: { $typeName: "pirc.v2alpha1.Truncate", afterOrder: order, composerText } });
  }

  replace(items: MessageInitShape<typeof ItemSchema>[], composerText = ""): void {
    // Every item is given whole: nothing streamed waits any more.
    this.holds.clear();
    let last = 0n;
    const all = items.map((i) => {
      const it = create(ItemSchema, i);
      // An item held keeps its order where it still rises.
      const was = this.find(it.id)?.order;
      const base = was && was > last ? was : it.order || orderOf(Number(it.at) || this.now(), 0);
      it.order = base > last ? base : last + 1n;
      last = it.order;
      if (last > this.top) this.top = last;
      this.redact(it);
      return it;
    });
    const whole = create(SessionEventSchema, { body: { case: "replace", value: { items: all, composerText } } });
    // Holders get the latest items, as a Snapshot gives them; the earlier
    // ones they ask for (HistoryRequest), from the whole list kept here.
    const main = all.filter((it) => !it.childId);
    const t = tail(main, WINDOW, WINDOW_BYTES);
    if (!t.more) return this.send(whole);
    const kept = new Set(t.items);
    const latest = all.filter((it) => it.childId || kept.has(it));
    this.send(whole, create(SessionEventSchema, { body: { case: "replace", value: { items: latest, composerText, moreBefore: true, floorOrder: t.items[0].order } } }));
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
    for (const id of new Set([...this.holds.values()].map((h) => h.itemId))) this.release(id);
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

  private redact(it: Item): void {
    if (!this.secrets.size) return;
    it.text = this.mask(it.text);
    const k = it.kind;
    if (k.case === "agent") for (const b of k.value.blocks) b.text = this.mask(b.text);
    else if (k.case === "tool") {
      k.value.input = this.mask(k.value.input);
      k.value.output = this.mask(k.value.output);
      k.value.summary = this.mask(k.value.summary);
      k.value.description = this.mask(k.value.description);
      for (const c of k.value.changes) c.patch = this.mask(c.patch);
    } else if (k.case === "user") k.value.text = this.mask(k.value.text);
    else if (k.case === "command") k.value.output = this.mask(k.value.output);
    else if (k.case === "compacted") k.value.summary = this.mask(k.value.summary);
    else if (k.case === "branchSummary") k.value.summary = this.mask(k.value.summary);
    else if (k.case === "custom") k.value.markdown = this.mask(k.value.markdown);
    else if (k.case === "plan") {
      for (const st of k.value.steps) st.text = this.mask(st.text);
      k.value.document = this.mask(k.value.document);
    }
    if (k.case === "agent") k.value.error = this.mask(k.value.error);
    it.title = this.mask(it.title);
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
          const p = b.value;
          if (p.command) {
            const cmd = this.state.commands?.commands.find((x) => x.name === p.command);
            if (!cmd || cmd.atComputer) throw new Refused(NOT_OFFERED, `${p.command} is not offered here`);
          } else if (h.isCommandText?.(p.text)) {
            // One clients may run is sent as a command; one they may not
            // is said so, not sent to a refusal.
            const name = /^\/(\S+)/.exec(p.text.trim())?.[1] ?? "";
            const cmd = this.state.commands?.commands.find((x) => x.name === name);
            if (!cmd || cmd.atComputer) throw new Refused(NOT_OFFERED, `that text would run /${name}, which runs only at the computer`);
            throw new Refused(NOT_OFFERED, "that text would run a command; send it as a command");
          }
          if (p.attachments.some((a) => a.ref && !a.inline.length)) throw new Refused(INVALID, "an attachment did not arrive whole: send it again");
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
          const { id, value } = b.value;
          const s = this.state.settings?.settings.find((x) => x.id === id);
          if (!s || s.atComputer) throw new Refused(NOT_OFFERED, "that setting is not changed here");
          if (s.kind === 1 && !s.values.some((v) => v.id === value)) throw new Refused(NOT_OFFERED, "that value is not offered");
          await h.setSetting(id, value);
          return accepted("");
        }
        case "action": {
          const a = this.state.actions?.actions.find((x) => x.id === b.value.id);
          if (!a || a.atComputer) throw new Refused(NOT_OFFERED, "that is not offered here");
          if (!a.available) throw new Refused(NOT_OFFERED, a.unavailableReason || "not now");
          await h.action(b.value);
          return accepted("");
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

export function accepted(itemId: string): SessionReply {
  return create(SessionReplySchema, { body: { case: "accepted", value: create(AcceptedSchema, { itemId }) } });
}

export function rejection(code: number, message: string): SessionReply {
  return create(SessionReplySchema, { body: { case: "rejection", value: { $typeName: "pirc.v2alpha1.Rejection", code, message } } });
}

// What a Snapshot, or a Replace, carries of the main list; earlier items
// come by HistoryRequest.
export const WINDOW = 200;
export const WINDOW_BYTES = 4 * 1024 * 1024;

/**
 * The last of `items`, at most `n` and `bytes` encoded, widened back so as
 * not to start inside a tie of orders; `more` when earlier ones are left out.
 */
export function tail(items: Item[], n: number, bytes = Infinity): { items: Item[]; more: boolean } {
  let from = items.length;
  let size = 0;
  while (from > 0 && items.length - from < n) {
    const b = bytes === Infinity ? 0 : toBinary(ItemSchema, items[from - 1]).length;
    if (size + b > bytes && from < items.length) break;
    size += b;
    from--;
  }
  while (from > 0 && from < items.length && items[from - 1].order === items[from].order) from--;
  return { items: from ? items.slice(from) : items, more: from > 0 };
}

/** The order recipe: Unix ms times 1024 plus the position within the ms. */
export function orderOf(ms: number, position: number): bigint {
  return BigInt(Math.floor(ms)) * 1024n + BigInt(Math.min(Math.max(0, position), 1023));
}
