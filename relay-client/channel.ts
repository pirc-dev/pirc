// A channel between a client and a computer, a pi process connected
// directly or the computer's host endpoint (docs/e2e.md, section 4;
// channel.proto): frames cut into Noise-sized pieces and joined again, the
// flow both ends keep, and the client's end: Noise IK as the initiator,
// knowing the computer's channel key from the list; the client's newest
// list first, then the computer's ListState, then the session's frames
// both ways, sent no faster than the computer takes them. The computer's
// end is extension/src/channel.ts; the app's client end is
// app/lib/hosted/channel.dart. Nothing in it is Node's.
//
// Any fault ends the channel: a piece that does not decrypt, a bad piece,
// a frame out of place, a count that is not one. The owner opens a new one.
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import type { Handshake, Noise, StaticKey, Transport } from "@pirc/e2e/noise";
import { ErrorCode } from "@pirc/protocol";
import { ChannelFrameSchema, FrameSchema, type ChannelFrame, type Frame, type SessionFrame } from "@pirc/protocol/v1alpha2";

// A Noise message's plaintext is at most 65,519 bytes; one goes to the piece's flag.
export const PIECE_DATA_MAX = 65_518;
export const FRAME_MAX = (1 << 20) + 4096;
/** The flag of a frame's last piece. */
export const LAST = 1;
const MORE = 0;
/** The flag of a count apart from the frames (channel.proto, counts_apart). */
export const COUNT = 2;

/** A count of `n` messages taken, as one piece flagged COUNT. */
export function countPiece(n: bigint): Uint8Array {
  const f = toBinary(ChannelFrameSchema, create(ChannelFrameSchema, { body: { case: "received", value: n } }));
  const p = new Uint8Array(1 + f.length);
  p[0] = COUNT;
  p.set(f, 1);
  return p;
}

/** A piece flagged COUNT: the count it holds, or undefined when it is not one. */
export function countOf(piece: Uint8Array): bigint | undefined {
  try {
    const f = fromBinary(ChannelFrameSchema, piece.subarray(1));
    return f.body.case === "received" ? f.body.value : undefined;
  } catch {
    return undefined;
  }
}

// Flow, the same both ways (channel.proto): each side keeps at most 16 Noise
// messages and 256 KiB in flight beyond what the other has counted with
// `received`, and counts once it has taken 8 messages or 128 KiB since its
// last count. `received` itself is sent outside the window and not counted.
// The relay closes a channel past 64 frames or 1 MiB queued toward one end,
// and a connection past 256 frames or 4 MiB: a client holds its counts back
// to keep the sum over its channels under that.
export const WINDOW_MESSAGES = 16;
export const WINDOW_BYTES = 256 * 1024;
export const ACK_MESSAGES = 8;
export const ACK_BYTES = 128 * 1024;
// What one channel may hold back before it gives up on a slow reader.
export const QUEUE_BYTES = 4 << 20;

/** A frame's pieces, each a Noise message's plaintext. */
export function pieces(frame: Uint8Array): Uint8Array[] {
  const out: Uint8Array[] = [];
  for (let at = 0; ; at += PIECE_DATA_MAX) {
    const data = frame.subarray(at, at + PIECE_DATA_MAX);
    const last = at + PIECE_DATA_MAX >= frame.length;
    const p = new Uint8Array(1 + data.length);
    p[0] = last ? LAST : MORE;
    p.set(data, 1);
    out.push(p);
    if (last) return out;
  }
}

/** Joins pieces into frames: a frame when one ends, undefined for more, "invalid" past the cap or for a bad flag. */
export class Joiner {
  private parts: Uint8Array[] = [];
  private size = 0;

  /** Whether no frame is part way. */
  get empty(): boolean {
    return this.parts.length === 0;
  }

  push(piece: Uint8Array): Uint8Array | undefined | "invalid" {
    if (piece.length < 1 || (piece[0] !== LAST && piece[0] !== MORE)) return "invalid";
    const data = piece.subarray(1);
    this.size += data.length;
    if (this.size > FRAME_MAX) return "invalid";
    this.parts.push(data);
    if (piece[0] === MORE) return undefined;
    const frame = new Uint8Array(this.size);
    let at = 0;
    for (const p of this.parts) {
      frame.set(p, at);
      at += p.length;
    }
    this.parts = [];
    this.size = 0;
    return frame;
  }
}


/**
 * The channels a client keeps at once. Each computer may have a window in
 * flight toward it (16 messages, 256 KiB), so 8 keep the relay's queue
 * toward one connection (256 frames, 4 MiB) at half its caps.
 */
export const MAX_CLIENT_CHANNELS = 8;
/** How long the computer has to answer the handshake and the list. */
export const OPEN_MS = 30_000;

export type ClientChannelPhase = "opening" | "handshake" | "waiting" | "ready" | "closed";

/** What a client's channel tells its owner. */
export interface ClientChannelEvents {
  /**
   * The computer answered the list: its counter, its newer list if it had
   * one, unchecked, and the session protocol versions it serves.
   */
  listState(ch: ClientChannel, counter: bigint, newer: Uint8Array | undefined, models: number[]): void;
  /** A session's frame from the computer. */
  session(ch: ClientChannel, s: SessionFrame): void;
  /** A session protocol v2 frame (v2alpha1 HostFrame), once the client said hello. */
  v2?(ch: ClientChannel, frame: Uint8Array): void;
  /** The channel is over, with why, for the log. */
  closed(ch: ClientChannel, why: string): void;
}

export interface ClientChannelOptions {
  noise: Noise;
  staticKey: StaticKey;
  /** The computer's signing and channel keys, from the list. */
  hostKey: Uint8Array;
  hostChannelKey: Uint8Array;
  instanceId: string;
  accountId: Uint8Array;
  /** The client's newest list, sent first. */
  list: Uint8Array;
  /** Sends a frame to the relay; false when it could not. */
  send(f: Frame): boolean;
  events: ClientChannelEvents;
  openMs?: number;
}

let opens = 0;

export class ClientChannel {
  readonly requestId = `c${++opens}`;
  id: bigint | undefined;
  phase: ClientChannelPhase = "opening";
  /** The computer's list counter, once it answered. */
  hostCounter: bigint | undefined;
  /** Whether OpenChannel went to the relay. */
  sentOpen = false;
  /** The versions of the session protocol the computer serves (ListState.models). */
  models: number[] = [];
  /** Whether this channel carries the session protocol v2 only: the client sent a v2 frame. */
  speaksV2 = false;
  // The computer's first v2 frame came: it took the hello.
  private handshake: Handshake | undefined;
  private transport: Transport | undefined;
  private readonly joiner = new Joiner();
  private readonly timer: ReturnType<typeof setTimeout>;
  // Messages from the relay, taken one at a time: the handshake's are async.
  private chain: Promise<void> = Promise.resolve();
  // Pieces waiting for the window, and each message sent and not yet
  // counted, with its size, 0 for a count of ours.
  private queue: Uint8Array[] = [];
  private queued = 0;
  private inFlight: number[] = [];
  private inFlightBytes = 0;
  private inFlightMessages = 0;
  private sent = 0n;
  private acked = 0n;
  private taken = 0n;
  private sinceMessages = 0;
  private sinceBytes = 0;
  // Counts flagged COUNT both ways (channel.proto): the computer offered
  // it and this side said so.
  private apart = false;

  constructor(private readonly o: ClientChannelOptions) {
    this.handshake = o.noise.ikInitiator({ staticKey: o.staticKey, responderKey: o.hostChannelKey, accountId: o.accountId });
    this.timer = setTimeout(() => this.close(ErrorCode.TIMEOUT, "the computer did not answer in time"), o.openMs ?? OPEN_MS);
  }

  get hostKey(): Uint8Array {
    return this.o.hostKey;
  }

  get instanceId(): string {
    return this.o.instanceId;
  }

  get ready(): boolean {
    return this.phase === "ready";
  }

  get over(): boolean {
    return this.phase === "closed";
  }

  /** The bytes queued for the window. */
  get backlog(): number {
    return this.queued;
  }

  /** Sends OpenChannel with IK's first message. */
  async open(): Promise<boolean> {
    const r = await this.handshake!.writeMessage();
    if (this.over) return false;
    if (!r.ok) {
      this.close(ErrorCode.INTERNAL, `the handshake failed: ${r.reason}`, false);
      return false;
    }
    const f = create(FrameSchema, { body: { case: "openChannel", value: { requestId: this.requestId, hostKey: this.o.hostKey, instanceId: this.o.instanceId, message: r.message } } });
    if (!this.o.send(f)) {
      this.close(ErrorCode.SESSION_GONE, "not connected", false);
      return false;
    }
    this.sentOpen = true;
    return true;
  }

  /** The relay's answer to the open. */
  opened(channelId: bigint): void {
    if (this.phase !== "opening") return;
    this.id = channelId;
    this.phase = "handshake";
  }

  /** The relay refused the open. */
  refused(why: string): void {
    this.close(ErrorCode.SESSION_GONE, why, false);
  }

  /** A Noise message from the computer. */
  message(m: Uint8Array): void {
    // A throw, here or in the owner's handlers, ends the channel, which the
    // owner then opens again, rather than stalling every message after it.
    this.chain = this.chain.then(() => this.take(m)).catch((e: unknown) => this.close(ErrorCode.INTERNAL, `a message failed: ${(e as Error).message}`));
  }

  private async take(m: Uint8Array): Promise<void> {
    if (this.over) return;
    if (this.phase === "handshake") {
      const r = await this.handshake!.readMessage(m);
      if (this.over) {
        if (r.ok) r.transport?.close();
        return;
      }
      if (!r.ok || !r.transport) return this.close(ErrorCode.PERMISSION_DENIED, "the computer's answer did not check out");
      this.transport = r.transport;
      this.handshake = undefined;
      this.phase = "waiting";
      this.queuePieces(create(ChannelFrameSchema, { body: { case: "list", value: this.o.list } }));
      this.pump();
      return;
    }
    const t = this.transport;
    if (!t) return this.close(ErrorCode.INVALID, "a message before the handshake");
    const r = t.receive(m);
    if (!r.ok) return this.close(ErrorCode.PERMISSION_DENIED, "a message did not decrypt");
    const plain = r.plaintext;
    this.taken += 1n;
    // A count apart from the frames: not joined, and not counted back.
    if (plain[0] === COUNT) {
      const n = this.apart ? countOf(plain) : undefined;
      if (n === undefined) return this.close(ErrorCode.INVALID, "a bad piece");
      return this.ack(n);
    }
    const whole = this.joiner.empty && plain.length > 0 && plain[0] === LAST;
    const frame = this.joiner.push(plain);
    if (frame === "invalid") return this.close(ErrorCode.INVALID, "a bad piece");
    // A count of the computer's is not counted back.
    const counts = frame === undefined ? true : this.frame(frame) || !whole;
    if (this.over) return;
    if (counts) {
      this.sinceMessages++;
      this.sinceBytes += m.length;
      if (this.sinceMessages >= ACK_MESSAGES || this.sinceBytes >= ACK_BYTES) this.count();
    }
  }

  // Acts on a whole frame; false for a count of the computer's.
  private frame(bytes: Uint8Array): boolean {
    let f: ChannelFrame;
    try {
      f = fromBinary(ChannelFrameSchema, bytes);
    } catch {
      this.close(ErrorCode.INVALID, "a frame did not parse");
      return true;
    }
    return this.receiveFrame(f);
  }

  /** Acts on a parsed frame; false for a count of the computer's. */
  protected receiveFrame(f: ChannelFrame): boolean {
    if (f.body.case === "received") {
      this.ack(f.body.value);
      return false;
    }
    if (this.phase === "waiting") {
      if (f.body.case !== "listState") {
        this.close(ErrorCode.INVALID, "the computer sent something before its list state");
        return true;
      }
      this.phase = "ready";
      clearTimeout(this.timer);
      // Counts apart from the frames, said before anything else is sent.
      if (f.body.value.countsApart) {
        this.transmit(pieces(toBinary(ChannelFrameSchema, create(ChannelFrameSchema, { body: { case: "countsApart", value: true } })))[0], true);
        this.apart = true;
      }
      this.hostCounter = f.body.value.counter;
      this.models = [...f.body.value.models];
      this.o.events.listState(this, f.body.value.counter, f.body.value.list.length ? f.body.value.list.slice() : undefined, this.models);
      return true;
    }
    if (this.phase !== "ready") return true;
    if (this.speaksV2) {
      if (f.body.case === "v2") {
        this.o.events.v2?.(this, f.body.value);
      } else if (f.body.case !== "session") this.close(ErrorCode.INVALID, "a frame of today's protocol on a v2 channel");
      // Today's session frames the computer queued before it took the hello
      // are dropped, after its welcome too: an older pircd sends them in each
      // session's turn, which can come after the welcome's.
      return true;
    }
    if (f.body.case === "session" && f.body.value.sessionId) this.o.events.session(this, f.body.value);
    else this.close(ErrorCode.INVALID, "a frame out of place");
    return true;
  }

  private count(): void {
    this.sinceMessages = 0;
    this.sinceBytes = 0;
    this.transmit(this.apart ? countPiece(this.taken) : pieces(toBinary(ChannelFrameSchema, create(ChannelFrameSchema, { body: { case: "received", value: this.taken } })))[0], false);
  }

  private ack(n: bigint): void {
    if (n < this.acked || n > this.sent) return this.close(ErrorCode.INVALID, "a count of messages not sent");
    for (; this.acked < n; this.acked++) {
      const size = this.inFlight.shift()!;
      if (size > 0) {
        this.inFlightBytes -= size;
        this.inFlightMessages--;
      }
    }
    this.pump();
  }

  /**
   * Sends a session's message, naming its pi on a host endpoint's own
   * channel and "" on a pi's; false if the channel is not ready, or gave up
   * on a computer not reading.
   */
  sendSession(instanceId: string, sessionId: string, message: Uint8Array): boolean {
    if (this.speaksV2) return false;
    return this.sendFrame(create(ChannelFrameSchema, { body: { case: "session", value: { sessionId, instanceId, body: { case: "message", value: message } } } }));
  }

  /**
   * Sends a session protocol v2 frame (a ClientFrame, the first its hello);
   * only when the computer serves v2 (ListState.models has 2). From then
   * on the channel carries v2 frames only, both ways.
   */
  sendV2(frame: Uint8Array): boolean {
    if (!this.ready || !this.models.includes(2)) return false;
    this.speaksV2 = true;
    return this.sendFrame(create(ChannelFrameSchema, { body: { case: "v2", value: frame } }));
  }

  /** Asks a host endpoint for a session's messages (channel.proto, Watch); only on its own channel. */
  watch(instanceId: string, sessionId: string): boolean {
    if (this.speaksV2) return false;
    return this.sendFrame(create(ChannelFrameSchema, { body: { case: "watch", value: { instanceId, sessionId } } }));
  }

  /** Stops a session's messages from a host endpoint. */
  unwatch(instanceId: string, sessionId: string): boolean {
    if (this.speaksV2) return false;
    return this.sendFrame(create(ChannelFrameSchema, { body: { case: "unwatch", value: { instanceId, sessionId } } }));
  }

  /** Sends a frame once ready; false if not ready, or gave up on a computer not reading. */
  protected sendFrame(f: ChannelFrame): boolean {
    if (!this.ready) return false;
    this.queuePieces(f);
    if (this.queued > QUEUE_BYTES) {
      this.close(ErrorCode.RATE_LIMITED, "the computer is not reading");
      return false;
    }
    this.pump();
    return this.ready;
  }

  private queuePieces(f: ChannelFrame): void {
    for (const p of pieces(toBinary(ChannelFrameSchema, f))) {
      this.queue.push(p);
      this.queued += p.length;
    }
  }

  private pump(): void {
    while ((this.phase === "ready" || this.phase === "waiting") && this.queue.length && this.inFlightMessages < WINDOW_MESSAGES && this.inFlightBytes + this.queue[0].length <= WINDOW_BYTES) {
      const p = this.queue.shift()!;
      this.queued -= p.length;
      this.transmit(p, true);
    }
  }

  private transmit(p: Uint8Array, windowed: boolean): void {
    const r = this.transport!.send(p);
    if (!r.ok) return this.close(ErrorCode.INTERNAL, `encrypting failed: ${r.reason}`);
    const size = r.message.length;
    this.inFlight.push(windowed ? size : 0);
    if (windowed) {
      this.inFlightBytes += size;
      this.inFlightMessages++;
    }
    this.sent++;
    if (!this.o.send(create(FrameSchema, { body: { case: "channelMessage", value: { channelId: this.id!, message: r.message } } }))) this.close(ErrorCode.SESSION_GONE, "not connected", false);
  }

  /** Ends the channel, telling the relay unless it was the relay that did. */
  close(code: ErrorCode, why: string, tell = true): void {
    if (this.over) return;
    const hadId = this.id !== undefined;
    this.phase = "closed";
    clearTimeout(this.timer);
    this.transport?.close();
    this.transport = undefined;
    this.handshake = undefined;
    this.queue = [];
    this.queued = 0;
    if (tell && hadId) this.o.send(create(FrameSchema, { body: { case: "closeChannel", value: { channelId: this.id!, code } } }));
    this.o.events.closed(this, why);
  }
}
