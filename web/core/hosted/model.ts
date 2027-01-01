// A computer's sessions over the session protocol v2 (pirc.v2alpha1,
// channel.proto), on a channel to its host endpoint once its ListState
// says it serves v2: the hello, the computer, every session's info, the
// watched sessions subscribed and held as the model's state
// (protocol/session.ts), and what the Client asks carried out as v2
// commands. The Client (core/client.ts) still reads today's protocol, so
// each session is also given to it as today's frames, derived from the
// state as pircd derives them for clients that send no hello
// (extension/src/pircd/derive.ts); what today's protocol cannot say is
// read from the state itself (`state`). Nothing in it is Node's or the DOM's.
import { create, fromBinary, toBinary, type MessageInitShape } from "@bufbuild/protobuf";
import { timestampFromMs } from "@bufbuild/protobuf/wkt";
import { accepted, ConversationItemSchema, ErrorCode, errorReply, messageRequestId, SessionAnnouncementSchema, SessionMessageSchema, type ConversationItem, type SessionMessage } from "@pirc/protocol";
import { SessionFrameSchema, type SessionFrame } from "@pirc/protocol/v1alpha2";
import { COMPUTER_DROPPED } from "../pending.ts";
import {
  ClientFrameSchema,
  ComputerReplySchema,
  ComputerSchema,
  HostFrameSchema,
  SessionReplySchema,
  SessionStateSchema,
  applyChildLog,
  applyPage,
  applySnapshot,
  conversation,
  dropChildLog,
  emptyState,
  findEntry,
  reduce,
  type Computer,
  type ComputerReply,
  type ComputerRequest,
  type Entry,
  type HostFrame,
  type Rejection,
  type Reply,
  type SessionCommand,
  type SessionInfo,
  type SessionReply,
  type SessionState,
} from "@pirc/protocol/v2";
import { SendSchema } from "@pirc/protocol/v2";
import { FRAME_MAX, type ClientChannel } from "@pirc/relay-client/channel";

import { Derivation } from "../../../extension/src/pircd/derive.ts";
import { itemOf } from "../../../extension/src/pircd/logderive.ts";
import { UPLOADED } from "../api.ts";
import { UPLOAD_PART } from "../upload.ts";

/** The model version this client speaks, and its minor (ClientHello). */
export const MODEL = 2;
export const MINOR = 7;
/**
 * The most a derived message to the Client may take. Derived here, it is
 * handed to the Client in the page and crosses no channel, so it is not a
 * frame's size: a history of long tool output would stop at a few dozen
 * items, and the Client has no way to ask for those before it.
 */
export const BUDGET = 64 << 20;
export { UPLOAD_PART };

/** Why a request got no reply: the channel to the computer ended first. */
export const DROPPED = COMPUTER_DROPPED;
/** Why a request was not sent: one frame cannot carry it (the computer would end the channel). */
export const TOO_LARGE = "too large to send in one message";
// What a Send may come to, less room for the channel frame around it.
const SEND_MAX = FRAME_MAX - 4096;
/** Pages of earlier entries fetched for one history, at most, and their size. */
export const HISTORY_PAGES = 8;
export const HISTORY_PAGE = 200;
/** How long a history waits for pages of earlier entries, in all: well within the Client's wait for it. */
export const HISTORY_MS = 30_000;
/** Files of today's prompts in pieces, all sessions together, and how long they wait. */
export const PIECES_MAX = 64 << 20;
export const PIECES_MS = 10 * 60_000;

const key = (instance: string, session: string) => `${instance} ${session}`;
/** Replacements told before their session came, at most. */
export const REPLACING_KEPT = 64;

/** A random key of 128 bits, in hex: idempotency keys and upload refs. */
export function randomKey(): string {
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}

/** A session as this client holds it. */
// Rejection.code: the session is not on the computer (channel.proto).
const REJECTED_GONE = 4;

interface Held {
  instance: string;
  session: string;
  // Its info from SessionEntry, and once subscribed its state whole.
  info: SessionInfo | undefined;
  state: SessionState | undefined;
  // Where the state stands (Snapshot, Changes).
  epoch: string;
  seq: bigint;
  d: Derivation;
  watched: boolean;
  // A snapshot in parts, until its last.
  parts?: { epoch: string; seq: bigint; reason: number; state: SessionState };
  // Today's history requests waiting for the session's first snapshot.
  waiting: { m: SessionMessage; deliver: (m: SessionMessage) => void }[];
  // The requests closed lately, newest last (the state keeps only open ones).
  closed: Closed[];
  // The state is the session's now: a snapshot came since the last watch.
  // Until then it is not shown, read or used for history.
  current: boolean;
  // Unsubscribes not answered yet: frames of the subscription before them
  // may still be on their way, and are dropped.
  draining: number;
  // Subscribes sent, so that a refusal undoes only its own.
  watches: number;
  // Watched, and refused because the computer does not have it yet (a
  // pircd just started, its agents not back): watched once it comes.
  awaited?: boolean;
  // Today's events have been started for the Client (Derivation.start).
  started: boolean;
  // The agent instance of the session this one took the place of (a
  // SessionGone's replaced_by), so that a client showing that one follows.
  replaces?: string;
  // Children whose log was let go and not answered yet: what of it is on
  // its way is ignored (channel.proto, Expand).
  dropping?: Map<string, number>;
  // Children whose earlier entries are being asked for.
  paging?: Set<string>;
  // Carried from the link of an earlier channel (ModelLink.carry): its state
  // is shown as it stands from its watch, and only what came after it is
  // sent, or the session whole when pircd no longer can.
  resumed?: boolean;
}

/** What a closed link held of its sessions, for the next channel's (ModelLink.carry). */
export type Carried = ReadonlyMap<string, Held>;

/** A request that no longer waits, with what it asked and how it ended (session.proto, RequestClosed). */
export interface Closed {
  requestId: string;
  title: string;
  outcome: number;
  answeredBy: string;
  reason: string;
  at: number;
}

const CLOSED_KEPT = 5;

export interface ModelLinkOptions {
  channel: ClientChannel;
  /** A session's frame of today's protocol, as the channel would give it. */
  frame(f: SessionFrame): void;
  /** The computer or a session's state changed: the page may redraw what it reads of them. */
  changed?(instance: string | undefined, session: string | undefined): void;
  /** A session ended (SessionGone): its row goes, as for the relay's SessionEnded. */
  gone?(instance: string, session: string): void;
  log?(m: string): void;
  /**
   * What the link of this computer's last channel held, so that a session
   * subscribes from where its copy stands and takes only what it missed
   * (channel.proto, Subscribe), not the session whole.
   */
  from?: Carried;
}

type SendBody = MessageInitShape<typeof SendSchema>["body"];
type Waiter = (r: Reply["result"]) => void;

export class ModelLink {
  computer: Computer | undefined;
  epoch = "";
  /** This client as pircd names it (HostWelcome.client). */
  client = "";
  /** Every session has been sent once since the welcome. */
  listed = false;
  private readonly held = new Map<string, Held>();
  // A replacing session told before it came: its key to the instance it replaces.
  private readonly replacing = new Map<string, string>();
  private seq = 0n;
  private readonly replies = new Map<bigint, Waiter>();
  // Today's attachment pieces, by session, then the file's ID.
  private readonly pieces = new Map<string, { parts: Uint8Array[]; size: number; at: number; failed?: string }>();
  private closed = false;
  // The earlier link's copies, until pircd lists the session again, or has
  // listed every one (HostFrame.listed) and the rest are gone.
  private readonly carried: Map<string, Held>;

  constructor(private readonly o: ModelLinkOptions) {
    this.carried = new Map(o.from);
  }

  /** What this link holds of each session, at the position it stands, for the link of the computer's next channel. */
  carry(): Carried {
    const out = new Map<string, Held>();
    for (const [k, h] of this.held) {
      if (!h.state || !h.epoch || h.parts) continue;
      out.set(k, { instance: h.instance, session: h.session, info: h.info, state: h.state, epoch: h.epoch, seq: h.seq, d: h.d, watched: false, waiting: [], closed: h.closed, current: false, draining: 0, watches: 0, started: h.started, replaces: h.replaces, resumed: true });
    }
    return out;
  }

  /** Says hello; false when the channel does not take v2. */
  start(): boolean {
    return this.sendFrame({ case: "hello", value: { models: [MODEL], minor: MINOR } });
  }

  /** The channel ended: every reply waiting fails, and nothing more is sent. */
  close(): void {
    this.closed = true;
    for (const w of this.replies.values()) w({ case: "rejected", value: { $typeName: "pirc.v2alpha1.Rejection", code: 4, message: DROPPED } as Rejection });
    this.replies.clear();
  }

  /** The computer's launches waiting for their session (computer.proto, PendingLaunch); none once the link closed. */
  pending(): Computer["pending"] {
    return this.closed ? [] : (this.computer?.pending ?? []);
  }

  /** A session's state while subscribed; its info alone else; nothing once the link closed. */
  state(instance: string, session: string): SessionState | undefined {
    if (this.closed) return undefined;
    const h = this.held.get(key(instance, session));
    return h && this.shown(h);
  }

  // What is shown of a session: its state when current, else its info.
  // A session only listed shows the list's actions (listed), so its row's
  // menu offers what an opened one's does.
  private shown(h: Held): SessionState | undefined {
    return h.current && h.state ? h.state : h.info ? listed(h.info) : undefined;
  }

  /** The requests of a session closed lately, newest last. */
  closings(instance: string, session: string): Closed[] {
    return this.held.get(key(instance, session))?.closed ?? [];
  }

  /** The sessions this computer runs, by instance and ID. */
  /** The agent instance of the session a held one took the place of, if any (SessionGone.replaced_by). */
  replaces(instance: string, session: string): string | undefined {
    return this.held.get(key(instance, session))?.replaces;
  }

  sessions(): { instance: string; session: string; info: SessionInfo | undefined }[] {
    return [...this.held.values()].map((h) => ({ instance: h.instance, session: h.session, info: h.info }));
  }

  // --- From the computer -----------------------------------------------------

  /** A HostFrame's bytes from the channel. */
  receive(bytes: Uint8Array): void {
    let f: HostFrame;
    try {
      f = fromBinary(HostFrameSchema, bytes);
    } catch {
      return this.o.channel.close(ErrorCode.INVALID, "a v2 frame did not parse");
    }
    const b = f.body;
    switch (b.case) {
      case "welcome":
        this.epoch = b.value.epoch;
        this.client = b.value.client;
        return;
      case "computer": {
        this.computer = b.value;
        // What a session's announcement shows of its computer (its name,
        // launcher, updates) may have changed.
        for (const h of this.held.values()) this.announce(h);
        return this.o.changed?.(undefined, undefined);
      }
      case "session": {
        const ref = b.value.ref;
        if (!ref?.instance || !ref.session) return;
        const h = this.hold(ref.instance, ref.session);
        h.info = b.value.info;
        if (h.state) h.state.info = b.value.info;
        if (h.awaited) {
          h.awaited = false;
          this.watch(h.instance, h.session);
        }
        this.announce(h);
        return this.o.changed?.(h.instance, h.session);
      }
      case "gone": {
        const ref = b.value.ref;
        if (!ref) return;
        const k = key(ref.instance, ref.session);
        const h = this.held.get(k);
        this.held.delete(k);
        this.carried.delete(k);
        for (const w of h?.waiting ?? []) w.deliver(errorReply(messageRequestId(w.m), ErrorCode.SESSION_GONE, "the session has ended"));
        this.o.changed?.(ref.instance, ref.session);
        this.o.gone?.(ref.instance, ref.session);
        // The session that took its place: told now when held, else once it comes.
        const by = b.value.replacedBy;
        if (by?.instance && by.session && by.instance !== ref.instance) {
          const nk = key(by.instance, by.session);
          const n = this.held.get(nk);
          if (n) {
            n.replaces = ref.instance;
            this.o.changed?.(n.instance, n.session);
          } else {
            this.replacing.delete(nk);
            this.replacing.set(nk, ref.instance);
            if (this.replacing.size > REPLACING_KEPT) this.replacing.delete(this.replacing.keys().next().value!);
          }
        }
        return;
      }
      case "listed":
        this.listed = true;
        this.carried.clear();
        return;
      case "reply": {
        const w = this.replies.get(b.value.clientSeq);
        this.replies.delete(b.value.clientSeq);
        return w?.(b.value.result);
      }
      case "snapshot": {
        const ref = b.value.ref;
        if (!ref) return;
        const h = this.held.get(key(ref.instance, ref.session));
        if (!h?.watched || h.draining) return;
        const s = b.value;
        if (!h.parts) h.parts = { epoch: s.epoch, seq: s.seq, reason: s.reason, state: s.state ?? emptyState() };
        else {
          const more = s.state ?? emptyState();
          h.parts.state.entries.push(...more.entries);
        }
        if (s.more) return;
        const p = h.parts;
        h.parts = undefined;
        return this.snapshot(h, p.epoch, p.seq, p.state);
      }
      case "childLog": {
        const c = b.value;
        if (!c.ref) return;
        const h = this.held.get(key(c.ref.instance, c.ref.session));
        if (!h?.state || !h.watched || !h.current || h.draining || h.dropping?.has(c.childId)) return;
        applyChildLog(h.state, c.childId, c.entries, c.leaf);
        return this.o.changed?.(h.instance, h.session);
      }
      case "changes": {
        const ref = b.value.ref;
        if (!ref) return;
        const h = this.held.get(key(ref.instance, ref.session));
        if (!h?.state || !h.watched || !h.current || h.draining) return;
        const events = b.value.events;
        for (const e of events) {
          if (e.body.case !== "requestClosed") continue;
          const c = e.body.value;
          const r = h.state.requests.find((x) => x.id === c.requestId);
          h.closed = [...h.closed, { requestId: c.requestId, title: r?.title ?? "", outcome: c.outcome, answeredBy: c.answeredBy, reason: c.reason, at: Date.now() }].slice(-CLOSED_KEPT);
        }
        // Entries sent again that were held already: today's clients have them.
        let repeated: Set<Entry> | undefined;
        for (const e of events) {
          if (e.body.case !== "appended") continue;
          for (const x of e.body.value.entries) if (findEntry(h.state, x.id)) (repeated ??= new Set()).add(x);
        }
        h.state = reduce(h.state, events, { allChildren: false });
        h.seq = b.value.seq;
        if (h.state.info) h.info = h.state.info;
        const out = h.d.derive(h.state, events, repeated);
        this.give(h, out);
        return this.o.changed?.(h.instance, h.session);
      }
    }
  }

  // --- Children ---------------------------------------------------------------

  /**
   * Asks for a child's log (on), which comes as ChildLog and then with the
   * session's changes, or lets it go (channel.proto, Expand). False when
   * refused or not answered.
   */
  async expand(instance: string, session: string, childId: string, on: boolean): Promise<boolean> {
    const h = this.held.get(key(instance, session));
    if (!h) return false;
    if (!on) {
      // Let go as it is asked, and what of it is on its way ignored until
      // pircd answers.
      if (h.state) dropChildLog(h.state, childId);
      (h.dropping ??= new Map()).set(childId, (h.dropping.get(childId) ?? 0) + 1);
      this.o.changed?.(instance, session);
    }
    try {
      const r = await this.ask(instance, session, { case: "expand", value: { childId, on } });
      return !!r && r.case !== "rejected";
    } finally {
      if (!on) {
        const n = (h.dropping?.get(childId) ?? 1) - 1;
        if (n > 0) h.dropping!.set(childId, n);
        else h.dropping?.delete(childId);
      }
    }
  }

  /**
   * A child's log as held (once expanded), as today's items, oldest
   * first; `earlier` when it has entries before them, to page in (older).
   */
  childItems(instance: string, session: string, childId: string): { items: ConversationItem[]; earlier: boolean } | undefined {
    const h = this.held.get(key(instance, session));
    const s = h?.current ? h.state : undefined;
    if (!s || !(childId in s.childLeaves)) return undefined;
    const p = conversation(s, childId);
    const items = p.entries.flatMap((e) => {
      // As a session's own: today's items have no child.
      const it = itemOf({ ...e, childId: "" });
      return it ? [create(ConversationItemSchema, it)] : [];
    });
    return { items, earlier: p.missing !== "" };
  }

  /** Pages in the entries before those held of a child's log: true when some came. */
  async olderChild(instance: string, session: string, childId: string): Promise<boolean> {
    const h = this.held.get(key(instance, session));
    const s = h?.current ? h.state : undefined;
    if (!h || !s || h.paging?.has(childId)) return false;
    const upto = conversation(s, childId).missing;
    if (!upto) return false;
    (h.paging ??= new Set()).add(childId);
    try {
      const r = await this.ask(instance, session, { case: "older", value: { limit: HISTORY_PAGE, upto } });
      const now = h.state;
      if (r?.case !== "older" || !now || !r.value.entries.length) return false;
      applyPage(now, r.value);
      this.o.changed?.(instance, session);
      return true;
    } finally {
      h.paging.delete(childId);
    }
  }

  private hold(instance: string, session: string): Held {
    const k = key(instance, session);
    let h = this.held.get(k) ?? this.carried.get(k);
    if (h) {
      this.carried.delete(k);
      this.held.set(k, h);
    } else {
      const d = new Derivation(instance, session, { computer: () => this.computer ?? create(ComputerSchema), budget: () => BUDGET }, 0n);
      h = { instance, session, info: undefined, state: undefined, epoch: "", seq: 0n, d, watched: false, waiting: [], closed: [], current: false, draining: 0, watches: 0, started: false };
      const was = this.replacing.get(k);
      if (was !== undefined) {
        this.replacing.delete(k);
        h.replaces = was;
      }
      this.held.set(k, h);
    }
    return h;
  }

  // A session whole: the entries held stay, the rest is the snapshot's
  // (channel.proto, Snapshot).
  private snapshot(h: Held, epoch: string, seq: bigint, snap: SessionState): void {
    const fresh = !h.started;
    h.started = true;
    h.current = true;
    const s = h.state ? applySnapshot(h.state, snap) : snap;
    h.state = s;
    h.epoch = epoch;
    h.seq = seq;
    if (s.info) h.info = s.info;
    if (fresh) h.d.start(s);
    else this.give(h, h.d.resynced(s));
    this.announce(h);
    // The Client asks its history again for a session the computer resynced.
    if (!fresh) this.o.frame(create(SessionFrameSchema, { instanceId: h.instance, sessionId: h.session, body: { case: "resync", value: {} } }));
    for (const w of h.waiting.splice(0)) void this.history(h, w.m, w.deliver);
    this.o.changed?.(h.instance, h.session);
  }

  // Today's announcement of a session, when what it shows changed.
  private announce(h: Held): void {
    const s = this.shown(h);
    if (!s) return;
    const a = h.d.changed(s);
    if (a) this.o.frame(create(SessionFrameSchema, { instanceId: h.instance, sessionId: h.session, body: { case: "announcement", value: toBinary(SessionAnnouncementSchema, a) } }));
  }

  // Today's messages derived for a session, to the Client; the
  // announcement again when it changed.
  private give(h: Held, out: SessionMessage[]): void {
    for (const m of out) {
      if (m.body.case === "event" && m.body.value.body.case === "announcement") {
        this.o.frame(create(SessionFrameSchema, { instanceId: h.instance, sessionId: h.session, body: { case: "announcement", value: toBinary(SessionAnnouncementSchema, m.body.value.body.value) } }));
      }
      this.deliverTo(h.instance, h.session, m);
    }
  }

  private deliverTo(instance: string, session: string, m: SessionMessage): void {
    this.o.frame(create(SessionFrameSchema, { instanceId: instance, sessionId: session, body: { case: "message", value: toBinary(SessionMessageSchema, m) } }));
  }

  // --- From the Client -------------------------------------------------------

  /** A session's events from now on (channel.proto, Subscribe), from where the client stands. */
  watch(instance: string, session: string): boolean {
    const h = this.hold(instance, session);
    h.awaited = false;
    if (h.watched) return true;
    h.watched = true;
    // A copy carried from the last channel is shown as it stands: on this
    // channel pircd sends only what came after it, or the session whole.
    h.current = !!h.resumed && !!h.state;
    h.resumed = false;
    h.parts = undefined;
    // From where its copy stands. After an Unsubscribe the session comes
    // whole, so the state waits for that snapshot before it is current.
    const from = h.state && h.epoch ? { epoch: h.epoch, seq: h.seq } : undefined;
    // A refusal undoes this subscribe only, not one made since.
    const watches = ++h.watches;
    void this.ask(instance, session, { case: "subscribe", value: { from } }, (r) => {
      if (r?.case !== "rejected" || h.watches !== watches || !h.watched) return;
      h.watched = false;
      h.current = false;
      h.awaited = r.value.code === REJECTED_GONE;
      this.o.log?.(`hosted: subscribing to ${session} refused: ${r.value.message}`);
    });
    return true;
  }

  /** No more of a session's events. Its state is kept for its position on the next subscribe, not shown. */
  unwatch(instance: string, session: string): boolean {
    const h = this.held.get(key(instance, session));
    if (h) h.awaited = false;
    if (!h?.watched) return true;
    h.watched = false;
    h.current = false;
    h.parts = undefined;
    h.draining++;
    void this.ask(instance, session, { case: "unsubscribe", value: {} }, () => h.draining--);
    // Shown from its info alone now, not its state as last held.
    this.announce(h);
    this.o.changed?.(h.instance, h.session);
    return true;
  }

  /**
   * A command of the session model's own (session.proto, SessionCommand):
   * what today's protocol cannot say, as a setting, an action, a child's
   * stop, a queued message's change. Under a key of its own unless it has
   * one; its reply, or why not.
   */
  async command(instance: string, session: string, cmd: SessionCommand): Promise<SessionReply> {
    if (!cmd.idempotencyKey) cmd.idempotencyKey = randomKey();
    const r = await this.ask(instance, session, { case: "command", value: cmd });
    if (r?.case === "command") return r.value;
    return create(SessionReplySchema, { body: { case: "rejection", value: r?.case === "rejected" ? r.value : rejection(4, DROPPED) } });
  }

  /** A request to the computer itself (computer.proto): a launch of any of its agents; its reply, or why not. */
  async computerRequest(req: ComputerRequest): Promise<{ ok: true; reply: ComputerReply } | { ok: false; rejection: Rejection }> {
    if (!req.idempotencyKey) req.idempotencyKey = randomKey();
    const r = await this.ask(undefined, undefined, { case: "computer", value: req });
    if (r?.case === "computer") return { ok: true, reply: r.value };
    return { ok: false, rejection: r?.case === "rejected" ? r.value : rejection(4, DROPPED) };
  }

  /** Today's request to a session, as the Client sends it: carried out on v2, answered in today's protocol. */
  sendSession(instance: string, session: string, bytes: Uint8Array): boolean {
    if (this.closed) return false;
    let m: SessionMessage;
    try {
      m = fromBinary(SessionMessageSchema, bytes);
    } catch {
      return false;
    }
    const deliver = (r: SessionMessage) => this.deliverTo(instance, session, r);
    // Once the send has returned: a request answered here, from the state
    // held, would else be answered before the Client waits for it. Queued
    // in order, as they were sent.
    queueMicrotask(() => void this.request(instance, session, m, deliver).catch((e: unknown) => deliver(errorReply(messageRequestId(m), ErrorCode.INTERNAL, (e as Error).message))));
    return true;
  }

  private async request(instance: string, session: string, m: SessionMessage, deliver: (m: SessionMessage) => void): Promise<void> {
    const id = messageRequestId(m);
    const k = key(instance, session);
    if (m.body.case === "attachmentChunk") return this.piece(k, m.body.value);
    const h = this.held.get(k) ?? this.hold(instance, session);
    if (m.body.case === "historyRequest") {
      if (!h.current || !h.state) {
        h.waiting.push({ m, deliver });
        return;
      }
      return this.history(h, m, deliver);
    }
    const state = h.current ? (this.shown(h) ?? emptyState()) : listed(h.info);
    const t = h.d.translate(m, state);
    if (t.kind === "reply") return deliver(t.reply);
    if (t.kind === "none") return;
    if (t.kind === "computer") {
      const r = await this.ask(undefined, undefined, { case: "computer", value: t.request });
      return deliver(computerReplyV1(id, computerResult(r)));
    }
    const cmd = t.command;
    if (cmd.body.case === "prompt") {
      const why = await this.upload(instance, session, k, cmd);
      if (why) return deliver(errorReply(id, ErrorCode.INVALID, why));
    }
    const r = await this.ask(instance, session, { case: "command", value: cmd });
    const reply = r?.case === "command" ? r.value : create(SessionReplySchema, { body: { case: "rejection", value: r?.case === "rejected" ? r.value : rejection(4, DROPPED) } });
    deliver(h.d.replyOf(m, reply));
  }

  // Today's history from the path held, after pages of the entries before
  // it from pircd, until there are `limit` (every one for 0, up to
  // HISTORY_PAGES pages). A page is right whenever it comes, and is kept.
  private async history(h: Held, m: SessionMessage, deliver: (m: SessionMessage) => void): Promise<void> {
    if (m.body.case !== "historyRequest") return;
    const id = messageRequestId(m);
    const r = m.body.value;
    const until = Date.now() + HISTORY_MS;
    for (let i = 0; ; i++) {
      const state = h.state;
      if (!state) return deliver(errorReply(id, ErrorCode.SESSION_GONE, "the session has ended"));
      const p = conversation(state);
      const { m: page, cut } = h.d.historyOf(state, id, r.limit, r.afterEntryId, p.entries, p.missing !== "");
      const v = page.body.value as { items: unknown[]; truncated: boolean; fromEntry: boolean };
      // Earlier pages would not help: what follows the entry was found, the
      // limit is reached, the frame is full, or the path is whole.
      if (i >= HISTORY_PAGES || !v.truncated || v.fromEntry || cut || (r.limit > 0 && v.items.length >= r.limit) || !p.missing) return deliver(page);
      // A page not come in time is not waited for: the history is what there is.
      let timer: Parameters<typeof clearTimeout>[0];
      const got = await Promise.race([
        this.ask(h.instance, h.session, { case: "older", value: { limit: HISTORY_PAGE, upto: p.missing } }),
        new Promise<undefined>((r) => (timer = setTimeout(r, Math.max(0, until - Date.now())))),
      ]);
      clearTimeout(timer);
      // None came, or it brought nothing new: what there is.
      const now = h.state;
      if (got?.case !== "older" || !now || !got.value.entries.some((e) => !findEntry(now, e.id))) i = HISTORY_PAGES;
      else applyPage(now, got.value);
    }
  }

  // A piece of a file for a prompt to come, as today's pis take it.
  private piece(session: string, c: { id: string; offset: bigint; data: Uint8Array }): void {
    if (!c.id) return;
    const now = Date.now();
    for (const [x, v] of this.pieces) if (v.at < now - PIECES_MS) this.pieces.delete(x);
    const k = `${session}\n${c.id}`;
    if (c.offset === 0n) this.pieces.set(k, { parts: [], size: 0, at: now });
    const had = this.pieces.get(k);
    if (!had) return void this.pieces.set(k, { parts: [], size: 0, at: now, failed: "its file's first piece is missing" });
    if (had.failed) return;
    if (Number(c.offset) !== had.size) return void (had.failed = "its file's pieces came out of order");
    let total = 0;
    for (const v of this.pieces.values()) total += v.size;
    if (total + c.data.length > PIECES_MAX) return void (had.failed = "its files are too big");
    had.parts.push(c.data.slice());
    had.size += c.data.length;
    had.at = now;
  }

  // A prompt's files and images sent ahead of it as Upload commands, each
  // under a ref of its own: the prompt itself then fits in one frame, which
  // images inline would not. Why not, when one is missing or refused.
  private async upload(instance: string, session: string, k: string, cmd: SessionCommand): Promise<string | undefined> {
    if (cmd.body.case !== "prompt") return undefined;
    for (const a of cmd.body.value.attachments) {
      let data: Uint8Array;
      if (a.inline.length) {
        data = a.inline;
        a.inline = new Uint8Array(0);
      } else if (a.ref.startsWith(UPLOADED)) {
        // Sent ahead whole, and answered: the prompt names it.
        a.ref = a.ref.slice(UPLOADED.length);
        continue;
      } else if (a.ref) {
        const pk = `${k}\n${a.ref}`;
        const p = this.pieces.get(pk);
        if (!p) return `no file came for ${a.name}`;
        if (p.failed) return p.failed;
        if (p.size !== Number(a.size)) return `${a.name} came incomplete`;
        this.pieces.delete(pk);
        data = join(p.parts);
      } else continue;
      const ref = randomKey();
      for (let at = 0; at === 0 || at < data.length; at += UPLOAD_PART) {
        const part = data.subarray(at, at + UPLOAD_PART);
        const last = at + UPLOAD_PART >= data.length;
        const first = at === 0;
        const up = { ref, offset: BigInt(at), data: part, last, size: first ? a.size : 0n, name: first ? a.name : "", mediaType: first ? a.mediaType : "" };
        const r = await this.ask(instance, session, { case: "command", value: { idempotencyKey: randomKey(), body: { case: "upload", value: up } } });
        if (r?.case === "rejected") return r.value.message || `${a.name} was refused`;
        if (r?.case === "command" && r.value.body.case === "rejection") return r.value.body.value.message || `${a.name} was refused`;
        if (!r) return DROPPED;
      }
      a.ref = ref;
    }
    return undefined;
  }

  // One Send, and its reply; undefined when the channel closed first.
  // settled, if given, runs as the reply is read, before any frame after
  // it: what a reply changes must hold for the frames that follow.
  private ask(instance: string | undefined, session: string | undefined, body: SendBody, settled?: (r: Reply["result"] | undefined) => void): Promise<Reply["result"] | undefined> {
    if (this.closed) {
      settled?.(undefined);
      return Promise.resolve(undefined);
    }
    const clientSeq = ++this.seq;
    const ref = instance !== undefined && session !== undefined ? { instance, session } : undefined;
    const frame = toBinary(ClientFrameSchema, create(ClientFrameSchema, { body: { case: "send", value: { clientSeq, ref, body } } }));
    if (frame.length > SEND_MAX) {
      const r: Reply["result"] = { case: "rejected", value: rejection(1, TOO_LARGE) };
      settled?.(r);
      return Promise.resolve(r);
    }
    return new Promise((resolve) => {
      this.replies.set(clientSeq, (r) => {
        settled?.(r);
        resolve(r);
      });
      if (this.closed || !this.o.channel.sendV2(frame)) {
        this.replies.delete(clientSeq);
        settled?.(undefined);
        resolve(undefined);
      }
    });
  }

  private sendFrame(body: MessageInitShape<typeof ClientFrameSchema>["body"]): boolean {
    if (this.closed) return false;
    return this.o.channel.sendV2(toBinary(ClientFrameSchema, create(ClientFrameSchema, { body })));
  }
}

function join(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

const rejection = (code: number, message: string): Rejection => ({ $typeName: "pirc.v2alpha1.Rejection", code, message }) as Rejection;

/** A computer request's reply in today's protocol, as pircd gives it (extension/src/pircd/carry.ts). */
// A computer request's answer: its reply; nothing to give back (Done, as
// for CheckFolder, AnswerLaunch, ForgetLaunch) is an empty one.
export function computerResult(r: Reply["result"] | undefined): ComputerReply | Rejection {
  if (r?.case === "computer" || r?.case === "rejected") return r.value;
  if (r?.case === "done") return create(ComputerReplySchema);
  return rejection(4, DROPPED);
}

export function computerReplyV1(requestId: string, r: ComputerReply | Rejection): SessionMessage {
  if (r.$typeName === "pirc.v2alpha1.Rejection") return errorReply(requestId, r.code === 4 ? ErrorCode.SESSION_GONE : ErrorCode.INVALID, r.message);
  if (r.body.case === "pastSessions") {
    const at = (v: bigint) => (v ? timestampFromMs(Number(v)) : undefined);
    return create(SessionMessageSchema, {
      body: {
        case: "pastSessions",
        value: {
          requestId,
          sessions: r.body.value.sessions.map((p) => ({ path: p.id, sessionId: p.id, cwd: p.folder, name: p.title, firstPrompt: p.firstPrompt, createdAt: at(p.createdAt), modifiedAt: at(p.modifiedAt), messageCount: p.messages })),
          truncated: r.body.value.next !== "",
        },
      },
    });
  }
  return accepted(requestId);
}

// What the list's menu does to a session (stop its turn, quit, rename,
// mute, pin, hide), as actions taken. A session only listed, not
// subscribed, has no actions here; the list offers these only where pircd
// lists them, and the agent refuses one it does not take.
const LIST_ACTIONS = ["stop", "quit", "rename", "mute", "unmute", "pin", "unpin", "hide", "unhide"];

function listed(info: SessionInfo | undefined): SessionState {
  return create(SessionStateSchema, { info, actions: { actions: LIST_ACTIONS.map((id) => ({ id, available: true })) } });
}
