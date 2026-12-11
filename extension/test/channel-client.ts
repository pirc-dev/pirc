// A client's end of a channel, for tests: Noise IK's initiator, the list
// first, frames cut into pieces and joined again, and `received` sent as
// channel.proto asks. No client is written in TypeScript yet; the app's is
// Dart (part 8).
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import type { Handshake, Noise, Transport } from "@pirc/e2e/noise";
import { SessionAnnouncementSchema, SessionMessageSchema, type SessionAnnouncement, type SessionMessage } from "@pirc/protocol";
import { ChannelFrameSchema, type ChannelFrame } from "@pirc/protocol/v1alpha2";

import { COUNT, countOf, countPiece } from "@pirc/relay-client/channel";

import { ACK_BYTES, ACK_MESSAGES, Joiner, pieces } from "../src/channel.ts";

type Received = { sessionId: string; instanceId: string } & ({ message: SessionMessage } | { announcement: SessionAnnouncement } | { resync: true });

export class ChannelClient {
  private handshake: Handshake;
  private transport: Transport | undefined;
  private joiner = new Joiner();
  private taken = 0n;
  private since = 0;
  private sinceBytes = 0;
  private apart = false;
  readonly frames: ChannelFrame[] = [];
  /** The computer's counts of this client's messages. */
  readonly counted: bigint[] = [];

  constructor(
    noise: Noise,
    channelSecret: Uint8Array,
    computerChannelKey: Uint8Array,
    accountId: Uint8Array,
    /** Sends one Noise message toward the computer. */
    private readonly out: (message: Uint8Array) => void,
    /** False to never count, for tests of the window. */
    public counts = true,
    /** Whether it takes counts apart from the frames when offered (channel.proto, counts_apart). */
    private readonly offersApart = false,
  ) {
    this.handshake = noise.ikInitiator({ staticKey: noise.staticKey(channelSecret), responderKey: computerChannelKey, accountId });
  }

  async message1(): Promise<Uint8Array> {
    const r = await this.handshake.writeMessage();
    if (!r.ok) throw new Error(`IK message 1: ${r.reason}`);
    return r.message;
  }

  /** A Noise message from the computer: message 2, then the transport's. */
  async take(m: Uint8Array): Promise<void> {
    if (!this.transport) {
      const r = await this.handshake.readMessage(m);
      if (!r.ok || !r.transport) throw new Error(`IK message 2: ${r.ok ? "no transport" : r.reason}`);
      this.transport = r.transport;
      return;
    }
    const r = this.transport.receive(m);
    if (!r.ok) throw new Error(`receive: ${r.reason}`);
    this.taken++;
    if (r.plaintext[0] === COUNT) {
      const n = this.apart ? countOf(r.plaintext) : undefined;
      if (n === undefined) throw new Error("a bad piece");
      this.counted.push(n);
      return;
    }
    const whole = r.plaintext[0] === 1;
    const f = this.joiner.push(r.plaintext);
    if (f === "invalid") throw new Error("a bad piece");
    const frame = f ? fromBinary(ChannelFrameSchema, f) : undefined;
    if (frame && frame.body.case === "received" && whole) {
      this.counted.push(frame.body.value);
      return;
    }
    if (frame) this.frames.push(frame);
    if (frame?.body.case === "listState" && frame.body.value.countsApart && this.offersApart) {
      this.send(create(ChannelFrameSchema, { body: { case: "countsApart", value: true } }));
      this.apart = true;
    }
    this.since++;
    this.sinceBytes += m.length;
    if (this.counts && (this.since >= ACK_MESSAGES || this.sinceBytes >= ACK_BYTES)) {
      this.since = this.sinceBytes = 0;
      if (this.apart) this.raw(countPiece(this.taken));
      else this.send(create(ChannelFrameSchema, { body: { case: "received", value: this.taken } }));
    }
  }

  get received(): bigint {
    return this.taken;
  }

  send(f: ChannelFrame): void {
    for (const p of pieces(toBinary(ChannelFrameSchema, f))) this.raw(p);
  }

  /** One plaintext as it is, for tests of bad pieces. */
  raw(plaintext: Uint8Array): void {
    const r = this.transport!.send(plaintext);
    if (!r.ok) throw new Error(`send: ${r.reason}`);
    this.out(r.message);
  }

  sendList(list: Uint8Array): void {
    this.send(create(ChannelFrameSchema, { body: { case: "list", value: list } }));
  }

  request(sessionId: string, m: SessionMessage, instanceId = ""): void {
    this.send(create(ChannelFrameSchema, { body: { case: "session", value: { sessionId, instanceId, body: { case: "message", value: toBinary(SessionMessageSchema, m) } } } }));
  }

  /** Watches a host endpoint's session, or stops (channel.proto). */
  watch(instanceId: string, sessionId: string, on = true): void {
    this.send(create(ChannelFrameSchema, { body: { case: on ? "watch" : "unwatch", value: { instanceId, sessionId } } }));
  }

  /** The session messages and announcements received, decoded. */
  sessions(): Received[] {
    return this.frames.flatMap((f): Received[] => {
      if (f.body.case !== "session") return [];
      const s = f.body.value;
      const at = { sessionId: s.sessionId, instanceId: s.instanceId };
      if (s.body.case === "message") return [{ ...at, message: fromBinary(SessionMessageSchema, s.body.value) }];
      if (s.body.case === "announcement") return [{ ...at, announcement: fromBinary(SessionAnnouncementSchema, s.body.value) }];
      if (s.body.case === "resync") return [{ ...at, resync: true }];
      return [];
    });
  }
}
