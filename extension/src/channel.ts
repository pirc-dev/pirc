// A computer's channels with clients (docs/e2e.md, section 4): Noise IK
// with the computer as responder, the client's list first, then the
// sessions' frames (channel.proto), cut into pieces and sent no faster
// than the client takes them. A pi connected directly sends every
// session's messages to every channel, in the order sent; pircd, the host
// endpoint, sends the sessions' frames in turn, a whole frame at a time,
// and a session's broadcasts only to channels watching it, each session's
// held to a cap past which they are dropped and the client told to
// resync.
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import type { Handshake, Noise, StaticKey, Transport } from "@pirc/e2e/noise";
import { ErrorCode } from "@pirc/protocol";
import { ChannelFrameSchema, FrameSchema, ResyncSchema, SessionFrameSchema, type ChannelFrame, type Device, type Frame, type SessionFrame } from "@pirc/protocol/v1alpha2";
import { ClientFrameSchema, HostFrameSchema, type ClientFrame, type HostFrame } from "@pirc/protocol/v2";
import { ACK_BYTES, ACK_MESSAGES, COUNT, countOf, countPiece, FRAME_MAX, Joiner, LAST, pieces, QUEUE_BYTES, WINDOW_BYTES, WINDOW_MESSAGES } from "@pirc/relay-client/channel";

import { clientByChannelKey, type HeldList, type Offered } from "./account.ts";

// The pieces, their flow and the joiner are shared with the client's end
// (relay-client/channel.ts).
export { ACK_BYTES, ACK_MESSAGES, FRAME_MAX, Joiner, PIECE_DATA_MAX, pieces, QUEUE_BYTES, WINDOW_BYTES, WINDOW_MESSAGES } from "@pirc/relay-client/channel";

// Responder states: those still waiting for the client's list, and all.
export const MAX_WAITING = 16;
export const MAX_CHANNELS = 128;
export const WAIT_MS = 30_000;
export const IK_MESSAGE_1_BYTES = 96;

/** What the channels need of the process. */
export interface ChannelHost {
  readonly accountId: Uint8Array;
  readonly staticKey: StaticKey;
  readonly noise: Noise;
  /**
   * The computer's host endpoint, pircd, carrying every pi of the
   * computer: watches, instance IDs in session frames, and channels
   * scoped to one pi for older clients (channel.proto). A pi connected
   * directly is not one.
   */
  readonly hostEndpoint?: boolean;
  /** How many sessions it carries, which the cap on channels waiting grows with. */
  carried?(): number;
  /** Reads the list folder again for a version another process stored. */
  refreshList(): void;
  /** The newest version held, after any refresh. */
  newestList(): HeldList | undefined;
  /** A client's list, checked, stored if newer and acted on (removals). */
  offerList(bytes: Uint8Array): Offered;
  /** Whether this computer is on the list it holds. */
  listed(): boolean;
  sendFrame(f: Frame): boolean;
  ready(ch: Channel): void;
  /**
   * A client's request; instanceId is the pi it names, else the channel's
   * scope, else "" (a pi's own channel, or none named on a host
   * endpoint's own).
   */
  session(ch: Channel, s: SessionFrame, instanceId: string): void;
  log(msg: string): void;
  /**
   * The session protocols served besides today's (ListState.models): [2]
   * when the host endpoint serves the session model (pirc.v2alpha1).
   */
  readonly models?: number[];
  /** A client's v2 frame (ChannelFrame.v2), decoded: its first is its hello. */
  v2?(ch: Channel, f: ClientFrame): void;
  /**
   * A v2 channel's session whose changes were dropped (a slow client, or
   * events of a later minor held back): the frames that bring it up to
   * date, made when its turn comes, so they hold everything until then.
   */
  v2Stale?(ch: Channel, instanceId: string, sessionId: string, reason: number): HostFrame[];
}

/** The most sessions a channel to a host endpoint watches at once. */
export const MAX_WATCHES = 8;
/** What one session's broadcasts may hold in a channel: four of the largest frames. */
export const BROADCAST_BYTES = 4 * FRAME_MAX;
/** Requests from one channel waiting for room for their answers. */
export const MAX_HELD_REQUESTS = 64;
// A session resynced again within this waits longer each time, from the
// first to the last of these.
export const RESYNC_WINDOW_MS = 60_000;
export const RESYNC_FIRST_WAIT_MS = 1_000;
export const RESYNC_MAX_WAIT_MS = 60_000;

type State = "handshake" | "waiting" | "ready" | "closed";

// A frame waiting its turn, encoded, and whether it is a broadcast; or,
// on a v2 channel, frames made only when their turn comes (make).
interface Item {
  bytes: Uint8Array;
  broadcast: boolean;
  make?: () => Uint8Array[];
  // A snapshot's part with more to come: the next goes straight after it,
  // no other session's frame between (channel.proto Snapshot.more).
  glued?: boolean;
  // A part of a snapshot made: counted apart from the cap (madeBytes),
  // its size bound by the session's.
  made?: boolean;
}

// One session's frames in a channel (key "" for the channel's own).
interface Queue {
  items: Item[];
  broadcastBytes: number;
  // Dropped broadcasts: the Resync is due at this time, and broadcasts
  // are dropped until it is sent.
  resyncTimer?: ReturnType<typeof setTimeout>;
  resyncing: boolean;
  lastResync: number;
  wait: number;
}

const keyOf = (instanceId: string, sessionId: string) => `${instanceId}\n${sessionId}`;

export class Channel {
  state: State = "handshake";
  /** The client, once its list checked out. */
  client: Device | undefined;
  /** The session protocol the client speaks: 2 from its hello, 1 from a frame of today's; undefined before either. */
  speaks: 1 | 2 | undefined;
  // Watches, once the client sent a Watch or an Unwatch (a host endpoint's).
  private watching = false;
  private readonly watches = new Set<string>();
  private handshake: Handshake | undefined;
  private transport: Transport | undefined;
  private joiner = new Joiner();
  // In order: incoming Noise messages wait for the handshake.
  private chain: Promise<void> = Promise.resolve();
  private timer: ReturnType<typeof setTimeout> | undefined;
  // Each session's frames, and the sessions with frames, in turn; the
  // pieces of the frame being sent, which no other frame's interleave.
  private queues = new Map<string, Queue>();
  private turns: string[] = [];
  private current: Uint8Array[] = [];
  private queued = 0;
  // A pi's channel: one queue of pieces, in the order sent, as before
  // pircd.
  private pieces: Uint8Array[] = [];
  private otherBytes = 0;
  private madeBytes = 0;
  // Requests waiting for room for their answers.
  private held: [SessionFrame, string][] = [];
  // Every message sent and not yet counted by the client, with its size,
  // 0 for a count of ours.
  private inFlight: number[] = [];
  private inFlightBytes = 0;
  private inFlightMessages = 0;
  private sent = 0n;
  private acked = 0n;
  // The client's messages taken, and those since our last count.
  private taken = 0n;
  private sinceMessages = 0;
  private sinceBytes = 0;
  // Counts flagged COUNT both ways (channel.proto): offered in the list
  // state, and the client said so.
  private apart = false;
  // Whether the client sent a frame after the list state.
  private said = false;

  constructor(
    readonly id: bigint,
    private readonly host: ChannelHost,
    private readonly onClosed: (ch: Channel) => void,
    /** On a host endpoint, the one pi an older client opened this channel to. */
    readonly scope?: string,
  ) {}

  private get endpoint(): boolean {
    return this.host.hostEndpoint === true;
  }

  // Whether each session's frames are capped on their own (a watching
  // client's, or a v2 client's), rather than the channel's all together.
  private get perSession(): boolean {
    return this.watching || this.speaks === 2;
  }

  /** Whether the session's announcements go to this channel. */
  shows(instanceId: string): boolean {
    return !this.endpoint || this.scope === undefined || this.scope === instanceId;
  }

  /** Whether the session's broadcasts go to this channel. */
  wants(instanceId: string, sessionId: string): boolean {
    if (!this.endpoint) return true;
    if (this.watching) return this.watches.has(keyOf(instanceId, sessionId)) && this.shows(instanceId);
    return this.scope !== undefined && this.scope === instanceId;
  }

  /** The sessions watched, for status and tests. */
  get watched(): number {
    return this.watches.size;
  }

  start(message1: Uint8Array): void {
    this.timer = setTimeout(() => this.close(ErrorCode.TIMEOUT), WAIT_MS);
    this.timer.unref?.();
    this.run(async () => {
      if (message1.length !== IK_MESSAGE_1_BYTES) return this.close(ErrorCode.INVALID);
      this.host.refreshList();
      this.handshake = this.host.noise.ikResponder({ staticKey: this.host.staticKey, accountId: this.host.accountId });
      const hs = this.handshake;
      const r1 = await hs.readMessage(message1);
      if ((this.state as State) === "closed") return;
      if (!r1.ok) return this.close(ErrorCode.PERMISSION_DENIED);
      const r2 = await hs.writeMessage();
      if ((this.state as State) === "closed") return r2.ok ? r2.transport?.close() : undefined;
      if (!r2.ok || !r2.transport) return this.close(ErrorCode.INTERNAL);
      this.transport = r2.transport;
      this.handshake = undefined;
      this.state = "waiting";
      this.host.sendFrame(create(FrameSchema, { body: { case: "channelMessage", value: { channelId: this.id, message: r2.message } } }));
    });
  }

  private run(step: () => Promise<void> | void): void {
    this.chain = this.chain.then(step).catch((e) => {
      this.host.log(`channel ${this.id}: ${(e as Error).message}`);
      this.close(ErrorCode.INTERNAL);
    });
  }

  /** A Noise message from the client. */
  message(m: Uint8Array): void {
    this.run(() => {
      if (this.state === "closed") return;
      const t = this.transport;
      if (!t) return this.close(ErrorCode.INVALID);
      const r = t.receive(m);
      if (!r.ok) return this.close(ErrorCode.PERMISSION_DENIED);
      this.taken++;
      // A count apart from the frames: not joined, and not counted back.
      if (r.plaintext[0] === COUNT) {
        const n = this.apart ? countOf(r.plaintext) : undefined;
        if (n === undefined) return this.close(ErrorCode.INVALID);
        return this.ack(n);
      }
      const whole = this.joiner.empty && r.plaintext[0] === LAST;
      const frame = this.joiner.push(r.plaintext);
      if (frame === "invalid") return this.close(ErrorCode.INVALID);
      const count = frame ? this.frame(frame) || !whole : true;
      // A count of the client's is not counted back.
      if (count && this.state === "ready") {
        this.sinceMessages++;
        this.sinceBytes += m.length;
        if (this.sinceMessages >= ACK_MESSAGES || this.sinceBytes >= ACK_BYTES) this.count();
      }
    });
  }

  // Tells the client how many of its messages were taken.
  private count(): void {
    this.sinceMessages = 0;
    this.sinceBytes = 0;
    const [p] = this.apart ? [countPiece(this.taken)] : pieces(toBinary(ChannelFrameSchema, create(ChannelFrameSchema, { body: { case: "received", value: this.taken } })));
    this.transmit(p!, false);
  }

  // Acts on a whole frame; false for a count of the client's.
  private frame(bytes: Uint8Array): boolean {
    let f: ChannelFrame;
    try {
      f = fromBinary(ChannelFrameSchema, bytes);
    } catch {
      this.close(ErrorCode.INVALID);
      return true;
    }
    const b = f.body;
    if (this.state === "waiting") {
      // The list first; nothing is sent before it checks out.
      const deny = () => (this.close(ErrorCode.PERMISSION_DENIED), true);
      if (b.case !== "list") return deny();
      const offered = this.host.offerList(b.value);
      if (offered.result === "refused" || offered.result === "conflict" || offered.result === "gone") return deny();
      const newest = this.host.newestList();
      if (!newest || !this.host.listed()) return deny();
      const client = clientByChannelKey(newest.body, this.transport!.remoteStatic ?? new Uint8Array(0));
      if (!client) return deny();
      const clientCounter = offered.result === "newer" ? offered.list.counter : offered.counter;
      this.client = client;
      this.state = "ready";
      clearTimeout(this.timer);
      this.send(create(ChannelFrameSchema, { body: { case: "listState", value: { counter: newest.counter, list: newest.counter > clientCounter ? newest.bytes : new Uint8Array(0), models: this.endpoint ? (this.host.models ?? []) : [], countsApart: true } } }));
      this.host.ready(this);
      return true;
    }
    if (this.state !== "ready") return true;
    // The client's first frame after the list state, or none.
    const first = !this.said;
    this.said = true;
    switch (b.case) {
      case "received":
        this.ack(b.value);
        return false;
      case "countsApart":
        if (!first || !b.value) break;
        this.apart = true;
        return true;
      case "session":
        if (!b.value.sessionId || this.speaks === 2) break;
        this.speaks = 1;
        this.request(b.value);
        return true;
      case "watch":
      case "unwatch":
        if (!this.endpoint || this.speaks === 2) break;
        this.speaks = 1;
        this.watch(b.case === "watch", b.value.instanceId, b.value.sessionId);
        return true;
      case "v2": {
        // One protocol a channel: a hello first, and only once.
        if (!this.endpoint || !this.host.v2 || !this.host.models?.includes(2) || this.speaks === 1) break;
        let f: ClientFrame;
        try {
          f = fromBinary(ClientFrameSchema, b.value);
        } catch {
          break;
        }
        const hello = f.body.case === "hello";
        if (hello === (this.speaks === 2)) break;
        if (hello) this.dropToday();
        this.speaks = 2;
        this.host.v2(this, f);
        return true;
      }
    }
    this.close(ErrorCode.INVALID);
    return true;
  }

  private watch(on: boolean, instanceId: string, sessionId: string): void {
    if (!instanceId || !sessionId) return this.close(ErrorCode.INVALID);
    this.watching = true;
    const key = keyOf(instanceId, sessionId);
    if (on) {
      if (this.watches.has(key)) return;
      if (this.watches.size >= MAX_WATCHES) {
        this.host.log(`channel ${this.id}: a ninth watch`);
        return this.close(ErrorCode.INVALID);
      }
      this.watches.add(key);
      return;
    }
    if (!this.watches.delete(key)) return;
    // Its broadcasts not yet started go, and any resync with them.
    const q = this.queues.get(key);
    if (q) {
      this.dropBroadcasts(key, q);
      clearTimeout(q.resyncTimer);
      q.resyncing = false;
    }
  }

  // A client's request: on a pi's channel passed on at once, as before
  // pircd; on a host endpoint's, once there is room for its answer. One
  // naming no pi is for the channel's scope, else for the host endpoint's
  // own session (an older client's, which never names one).
  private request(s: SessionFrame): void {
    if (!this.endpoint) return this.host.session(this, s, "");
    const instanceId = s.instanceId || (this.scope ?? "");
    this.held.push([s, instanceId]);
    if (this.held.length > MAX_HELD_REQUESTS) return this.close(ErrorCode.RATE_LIMITED);
    this.release();
  }

  // Whether an answer of the largest size still fits the channel's queue.
  private room(): boolean {
    return (this.perSession ? this.otherBytes : this.queued) <= QUEUE_BYTES - FRAME_MAX;
  }

  private release(): void {
    while (this.state === "ready" && this.held.length && this.room()) {
      const [s, instanceId] = this.held.shift()!;
      this.host.session(this, s, instanceId);
    }
  }

  private ack(n: bigint): void {
    if (n < this.acked || n > this.sent) return this.close(ErrorCode.INVALID);
    for (; this.acked < n; this.acked++) {
      const size = this.inFlight.shift()!;
      if (size > 0) {
        this.inFlightBytes -= size;
        this.inFlightMessages--;
      }
    }
    this.pump();
    this.release();
  }

  // At the hello: every frame queued is of today's protocol (a session's
  // announcement, message or resync, queued before it), which a channel
  // that speaks v2 must not carry, so all go. The frame being sent ends
  // first, before any of v2's.
  private dropToday(): void {
    for (const q of this.queues.values()) clearTimeout(q.resyncTimer);
    this.queues.clear();
    this.turns = [];
    this.queued = 0;
    this.otherBytes = 0;
    this.madeBytes = 0;
  }

  private queue(key: string): Queue {
    let q = this.queues.get(key);
    if (!q) this.queues.set(key, (q = { items: [], broadcastBytes: 0, resyncing: false, lastResync: -Infinity, wait: 0 }));
    return q;
  }

  // Puts a frame in its session's queue; false if the channel ended for it.
  private enqueue(key: string, bytes: Uint8Array, broadcast: boolean): boolean {
    if (this.state !== "ready") return false;
    if (!this.endpoint) return this.enqueuePieces(bytes);
    const q = this.queue(key);
    if (!q.items.length) this.turns.push(key);
    q.items.push({ bytes, broadcast });
    this.queued += bytes.length;
    if (broadcast) q.broadcastBytes += bytes.length;
    else this.otherBytes += bytes.length;
    if (!this.perSession) {
      // An older client's scoped channel: as one slow channel always was.
      if (this.queued > QUEUE_BYTES) {
        this.close(ErrorCode.RATE_LIMITED);
        return false;
      }
    } else if (broadcast && q.broadcastBytes > BROADCAST_BYTES) {
      this.resync(key, q);
    } else if (this.otherBytes > 2 * QUEUE_BYTES) {
      this.close(ErrorCode.RATE_LIMITED);
      return false;
    }
    this.pump();
    return this.state === "ready";
  }

  // A pi's channel: every frame in the order sent, closed past the cap.
  private enqueuePieces(bytes: Uint8Array): boolean {
    for (const p of pieces(bytes)) {
      this.pieces.push(p);
      this.queued += p.length;
    }
    if (this.queued > QUEUE_BYTES) {
      this.close(ErrorCode.RATE_LIMITED);
      return false;
    }
    this.pump();
    return this.state === "ready";
  }

  private dropBroadcasts(key: string, q: Queue): void {
    const kept = q.items.filter((i) => !i.broadcast);
    for (const i of q.items) if (i.broadcast) this.queued -= i.bytes.length;
    q.items = kept;
    q.broadcastBytes = 0;
    if (!kept.length) this.turns = this.turns.filter((k) => k !== key);
  }

  // The session's broadcasts not yet started are dropped, and the client
  // told to resync it, at once, or after a wait that grows while it keeps
  // happening.
  private resync(key: string, q: Queue): void {
    this.dropBroadcasts(key, q);
    const now = Date.now();
    q.wait = now - q.lastResync < RESYNC_WINDOW_MS ? Math.min(RESYNC_MAX_WAIT_MS, Math.max(RESYNC_FIRST_WAIT_MS, q.wait * 2)) : 0;
    q.lastResync = now;
    q.resyncing = true;
    const [instanceId, sessionId] = key.split("\n") as [string, string];
    this.host.log(`channel ${this.id}: session ${sessionId} dropped for a slow client; resync${q.wait ? ` in ${q.wait} ms` : ""}`);
    const send = () => {
      q.resyncTimer = undefined;
      if (this.state !== "ready" || !q.resyncing) return;
      q.lastResync = Date.now();
      if (this.speaks === 2) return this.stale(key, 4);
      q.resyncing = false;
      this.enqueue(key, this.encode(instanceId, sessionId, { case: "resync", value: create(ResyncSchema) }), false);
    };
    clearTimeout(q.resyncTimer);
    if (q.wait === 0) return send();
    q.resyncTimer = setTimeout(send, q.wait);
    q.resyncTimer.unref?.();
  }

  private encode(instanceId: string, sessionId: string, body: SessionFrame["body"]): Uint8Array {
    const s = create(SessionFrameSchema, { sessionId, instanceId: this.endpoint ? instanceId : "", body });
    return toBinary(ChannelFrameSchema, create(ChannelFrameSchema, { body: { case: "session", value: s } }));
  }

  /**
   * A v2 session's frames are dropped until the snapshot that replaces
   * them is made, when its turn comes (ChannelHost.v2Stale): reason 4, a
   * slow client; 6, events of a later minor than the client's.
   */
  stale(key: string, reason: number): void {
    const [instanceId, sessionId] = key.split("\n") as [string, string];
    this.pend(key, this.queue(key), () => this.host.v2Stale?.(this, instanceId, sessionId, reason) ?? []);
  }

  /**
   * A v2 session whole (a snapshot, its parts), made when its turn comes
   * and the queue has room: until then its changes, and anything else it
   * covers, are dropped. Already due, the one due covers it.
   */
  sendWhole(key: string, make: () => HostFrame[]): boolean {
    const q = this.queue(key);
    if (q.resyncing) return this.state === "ready";
    this.pend(key, q, make);
    return this.state === "ready";
  }

  private pend(key: string, q: Queue, make: () => HostFrame[]): void {
    this.dropBroadcasts(key, q);
    q.resyncing = true;
    const made = () => {
      q.resyncing = false;
      return make().map((f) => this.v2Bytes(f));
    };
    if (!q.items.length) this.turns.push(key);
    q.items.push({ bytes: new Uint8Array(0), broadcast: false, make: made });
    this.pump();
  }

  /** Whether a v2 session's changes are held back for a snapshot to come. */
  isStale(key: string): boolean {
    return this.queues.get(key)?.resyncing === true;
  }

  private v2Bytes(f: HostFrame): Uint8Array {
    return toBinary(ChannelFrameSchema, create(ChannelFrameSchema, { body: { case: "v2", value: toBinary(HostFrameSchema, f) } }));
  }

  /**
   * A v2 frame, in the turn of its session (key; "" for the channel's
   * own): a change, or a frame the snapshot to come covers (`covered`),
   * is dropped while the session is stale; a change counts toward the
   * cap past which the client is too slow.
   */
  sendV2(key: string, f: HostFrame, change = false, covered = false): boolean {
    if ((change || covered) && this.queues.get(key)?.resyncing) return true;
    return this.enqueue(key, this.v2Bytes(f), change);
  }

  /** A session's whole announcement, to every channel that shows its pi. */
  announce(instanceId: string, sessionId: string, announcement: Uint8Array): boolean {
    if (!this.shows(instanceId) || this.speaks === 2) return true;
    return this.enqueue(keyOf(instanceId, sessionId), this.encode(instanceId, sessionId, { case: "announcement", value: announcement }), false);
  }

  /** A session's broadcast, to a channel that wants it. */
  broadcast(instanceId: string, sessionId: string, message: Uint8Array): boolean {
    if (!this.wants(instanceId, sessionId) || this.speaks === 2) return true;
    const key = keyOf(instanceId, sessionId);
    if (this.queues.get(key)?.resyncing) return true;
    return this.enqueue(key, this.encode(instanceId, sessionId, { case: "message", value: message }), true);
  }

  /** An answer to this client's own request, watching or not. */
  answer(instanceId: string, sessionId: string, message: Uint8Array): boolean {
    if (this.speaks === 2) return true;
    return this.enqueue(keyOf(instanceId, sessionId), this.encode(instanceId, sessionId, { case: "message", value: message }), false);
  }

  /** Sends a frame to the client, when ready; false if the channel is over. */
  send(f: ChannelFrame): boolean {
    return this.enqueue("", toBinary(ChannelFrameSchema, f), false);
  }

  /** A session's frame, as an answer is sent: in its session's turn, never dropped. */
  sendSession(s: SessionFrame): boolean {
    if (this.speaks === 2) return true;
    return this.enqueue(keyOf(s.instanceId, s.sessionId), toBinary(ChannelFrameSchema, create(ChannelFrameSchema, { body: { case: "session", value: s } })), false);
  }

  // The next frame, from the sessions in turn.
  private next(): Uint8Array | undefined {
    let key: string | undefined;
    let q: Queue | undefined;
    // Sessions whose turn holds only a snapshot to make while there is no
    // room for it: passed over while another session has a frame to go;
    // when none has, the first is made all the same, as what fills the
    // queue may be behind it.
    let passed = 0;
    for (;;) {
      key = this.turns.shift();
      if (key === undefined) return undefined;
      q = this.queues.get(key);
      // A session whose broadcasts were dropped may have nothing left.
      if (!q?.items.length) continue;
      if (!q.items[0]!.make || this.room() || passed >= this.turns.length + 1) break;
      this.turns.push(key);
      passed++;
    }
    let item = q.items.shift()!;
    if (item.make) {
      // Made now: the frames go first in the session's queue, in order.
      const made = item.make();
      if (!made.length) {
        if (q.items.length) this.turns.push(key);
        return this.next();
      }
      const rest = made.slice(1).map((bytes, i) => ({ bytes, broadcast: false, glued: i < made.length - 2, made: true }));
      q.items.unshift(...rest);
      for (const r of rest) {
        this.queued += r.bytes.length;
        this.madeBytes += r.bytes.length;
      }
      item = { bytes: made[0]!, broadcast: false, glued: made.length > 1, made: true };
      this.queued += item.bytes.length;
      this.madeBytes += item.bytes.length;
    }
    if (item.broadcast) q.broadcastBytes -= item.bytes.length;
    else if (item.made) this.madeBytes -= item.bytes.length;
    else this.otherBytes -= item.bytes.length;
    this.queued -= item.bytes.length;
    if (item.glued && q.items.length) this.turns.unshift(key);
    else if (q.items.length) this.turns.push(key);
    // Kept while a resync is due or recent, for its wait to grow.
    else if (!q.resyncing && Date.now() - q.lastResync > RESYNC_WINDOW_MS) this.queues.delete(key);
    return item.bytes;
  }

  private pump(): void {
    if (!this.endpoint) {
      while (this.state === "ready" && this.pieces.length && this.inFlightMessages < WINDOW_MESSAGES && this.inFlightBytes + this.pieces[0]!.length <= WINDOW_BYTES) {
        const p = this.pieces.shift()!;
        this.queued -= p.length;
        this.transmit(p, true);
      }
      return;
    }
    while (this.state === "ready") {
      if (!this.current.length) {
        const f = this.next();
        if (!f) return;
        this.current = pieces(f);
      }
      const p = this.current[0];
      if (this.inFlightMessages >= WINDOW_MESSAGES || this.inFlightBytes + p.length > WINDOW_BYTES) return;
      this.current.shift();
      this.transmit(p, true);
    }
  }

  // Encrypts and sends one piece; windowed unless it is a count of ours.
  private transmit(p: Uint8Array, windowed: boolean): void {
    const r = this.transport!.send(p);
    if (!r.ok) return this.close(ErrorCode.INTERNAL);
    this.inFlight.push(windowed ? r.message.length : 0);
    if (windowed) {
      this.inFlightBytes += r.message.length;
      this.inFlightMessages++;
    }
    this.sent++;
    if (!this.host.sendFrame(create(FrameSchema, { body: { case: "channelMessage", value: { channelId: this.id, message: r.message } } }))) {
      this.close(ErrorCode.SESSION_GONE, false);
    }
  }

  /** Ends the channel, telling the relay unless it was the relay that ended it. */
  close(code: ErrorCode, tell = true): void {
    if (this.state === "closed") return;
    this.state = "closed";
    clearTimeout(this.timer);
    for (const q of this.queues.values()) clearTimeout(q.resyncTimer);
    this.transport?.close();
    this.transport = undefined;
    this.handshake = undefined;
    this.queues.clear();
    this.turns = [];
    this.current = [];
    this.pieces = [];
    this.held = [];
    if (tell) this.host.sendFrame(create(FrameSchema, { body: { case: "closeChannel", value: { channelId: this.id, code } } }));
    this.onClosed(this);
  }
}

const sameKey = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);

/** Every channel of one process. */
export class Channels {
  private all = new Map<bigint, Channel>();

  constructor(private readonly host: ChannelHost) {}

  get ready(): Channel[] {
    return [...this.all.values()].filter((c) => c.state === "ready");
  }

  get size(): number {
    return this.all.size;
  }

  /** A frame from the relay; false if it was not a channel's. */
  onFrame(f: Frame): boolean {
    const b = f.body;
    if (b.case === "openChannel") {
      const { channelId, message, requestedInstanceId } = b.value;
      const refuse = (code: ErrorCode) => this.host.sendFrame(create(FrameSchema, { body: { case: "closeChannel", value: { channelId, code } } }));
      if (this.all.has(channelId)) return refuse(ErrorCode.INVALID), true;
      const waiting = [...this.all.values()].filter((c) => c.state !== "ready").length;
      // A host endpoint's every client reopens at once after a restart.
      const maxWaiting = MAX_WAITING + (this.host.carried?.() ?? 0);
      if (waiting >= maxWaiting || this.all.size >= MAX_CHANNELS) return refuse(ErrorCode.RATE_LIMITED), true;
      const scope = this.host.hostEndpoint && requestedInstanceId ? requestedInstanceId : undefined;
      const ch = new Channel(channelId, this.host, (c) => this.all.delete(c.id), scope);
      this.all.set(channelId, ch);
      ch.start(message);
      return true;
    }
    if (b.case === "channelMessage") {
      const ch = this.all.get(b.value.channelId);
      if (ch) ch.message(b.value.message);
      return true;
    }
    if (b.case === "closeChannel") {
      this.all.get(b.value.channelId)?.close(b.value.code, false);
      return true;
    }
    return false;
  }

  /** The client's newest ready channel, by its signing key. */
  newestFor(signingKey: Uint8Array): Channel | undefined {
    let found: Channel | undefined;
    for (const ch of this.all.values()) if (ch.state === "ready" && ch.client && sameKey(ch.client.signingKey, signingKey) && (!found || ch.id > found.id)) found = ch;
    return found;
  }

  /** Closes the channels of clients the newest list no longer has. */
  dropUnlisted(newest: HeldList): void {
    for (const ch of this.ready) {
      const still = ch.client && clientByChannelKey(newest.body, ch.client.channelKey);
      if (!still || !sameKey(still.signingKey, ch.client!.signingKey)) ch.close(ErrorCode.PERMISSION_DENIED);
    }
  }

  /** Closes the channels an older client opened to a pi that has gone. */
  closeScoped(instanceId: string): void {
    for (const ch of [...this.all.values()]) if (ch.scope === instanceId) ch.close(ErrorCode.SESSION_GONE);
  }

  /** Every channel ends: the connection went (tell false) or the computer left. */
  closeAll(code: ErrorCode, tell: boolean): void {
    for (const ch of [...this.all.values()]) ch.close(code, tell);
  }
}
