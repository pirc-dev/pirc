// A client's channel once it speaks v2: a frame of today's protocol other
// than a session's ends it; a session's frame the computer queued before
// the hello is dropped, before the welcome and after it.
import assert from "node:assert/strict";
import { test } from "node:test";

import { create } from "@bufbuild/protobuf";
import { ChannelFrameSchema, SessionFrameSchema, type ChannelFrame } from "@pirc/protocol/v1alpha2";

import { ClientChannel } from "../channel.ts";

class Bare extends ClientChannel {
  protected override sendFrame(_f: ChannelFrame): boolean {
    return true;
  }
  feed(f: ChannelFrame): void {
    this.receiveFrame(f);
  }
}

function rig() {
  const got: string[] = [];
  let why: string | undefined;
  const noise = { ikInitiator: () => ({}) } as never;
  const ch = new Bare({
    noise, staticKey: {} as never, hostKey: new Uint8Array(32), hostChannelKey: new Uint8Array(32), instanceId: "i", accountId: new Uint8Array(16), list: new Uint8Array(0), send: () => true, openMs: 60_000,
    events: { listState: () => {}, session: (_c, s) => void got.push(`session ${s.sessionId}`), v2: () => void got.push("v2"), closed: (_c, w) => void (why = w) },
  });
  ch.phase = "waiting";
  ch.feed(create(ChannelFrameSchema, { body: { case: "listState", value: { counter: 1n, models: [2] } } }));
  assert.ok(ch.sendV2(new Uint8Array(0)));
  const announce = (id: string) => ch.feed(create(ChannelFrameSchema, { body: { case: "session", value: create(SessionFrameSchema, { sessionId: id, instanceId: "i", body: { case: "announcement", value: new Uint8Array(1) } }) } }));
  return { ch, got, why: () => why, announce };
}

test("a session's frame of today's protocol, before the welcome or after it, is dropped and the channel stays", () => {
  const r = rig();
  r.announce("a");
  r.ch.feed(create(ChannelFrameSchema, { body: { case: "v2", value: new Uint8Array(0) } }));
  r.announce("b");
  assert.deepEqual(r.got, ["v2"]);
  assert.equal(r.why(), undefined);
  assert.equal(r.ch.phase, "ready");
});

test("any other frame of today's protocol on a v2 channel ends it", () => {
  const r = rig();
  r.ch.feed(create(ChannelFrameSchema, { body: { case: "listState", value: { counter: 2n } } }));
  assert.match(r.why() ?? "", /today's protocol on a v2 channel/);
});
