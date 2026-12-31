// A client's channel as it ends: the relay is told once, with the channel's
// ID, and only when the relay gave one; nothing is sent before the computer
// answered the list or after the end; a connection lost while sending ends
// the channel without a word to the relay it cannot reach.
import assert from "node:assert/strict";
import { test } from "node:test";

import { ErrorCode } from "@pirc/protocol";
import type { Frame } from "@pirc/protocol/v1alpha2";

import { ClientChannel } from "../channel.ts";

function rig(connected = true) {
  const sent: Frame[] = [];
  const closed: string[] = [];
  const noise = { ikInitiator: () => ({}) } as never;
  const ch = new ClientChannel({
    noise, staticKey: {} as never, hostKey: new Uint8Array(32), hostChannelKey: new Uint8Array(32), instanceId: "i", accountId: new Uint8Array(16), list: new Uint8Array(0), openMs: 60_000,
    send: (f) => (sent.push(f), connected),
    events: { listState: () => {}, session: () => {}, closed: (_c, why) => void closed.push(why) },
  });
  return { ch, sent, closed };
}

const cases = (sent: Frame[]) => sent.map((f) => f.body.case);

test("a close tells the relay once, with the channel's ID and code; a second does nothing", () => {
  const r = rig();
  r.ch.opened(7n);
  r.ch.close(ErrorCode.INVALID, "done");
  r.ch.close(ErrorCode.INTERNAL, "again");
  assert.deepEqual(cases(r.sent), ["closeChannel"]);
  const f = r.sent[0].body;
  assert.ok(f.case === "closeChannel" && f.value.channelId === 7n && f.value.code === ErrorCode.INVALID);
  assert.deepEqual(r.closed, ["done"]);
  assert.ok(r.ch.over);
});

test("a close before the relay gave the channel an ID, or one the relay made, sends nothing", () => {
  const before = rig();
  before.ch.close(ErrorCode.INVALID, "given up");
  assert.deepEqual(before.sent, []);
  const byRelay = rig();
  byRelay.ch.opened(8n);
  byRelay.ch.close(ErrorCode.SESSION_GONE, "the relay closed it", false);
  assert.deepEqual(byRelay.sent, []);
  assert.deepEqual(byRelay.closed, ["the relay closed it"]);
});

test("nothing is sent before the computer answered the list, nor after the end", () => {
  const r = rig();
  r.ch.opened(9n);
  r.ch.phase = "waiting";
  assert.equal(r.ch.sendSession("", "s", new Uint8Array(4)), false);
  assert.equal(r.ch.watch("i", "s"), false);
  assert.deepEqual(r.sent, []);
  r.ch.close(ErrorCode.INVALID, "done");
  r.sent.length = 0;
  assert.equal(r.ch.sendSession("", "s", new Uint8Array(4)), false);
  assert.equal(r.ch.unwatch("i", "s"), false);
  assert.deepEqual(r.sent, []);
  assert.equal(r.ch.backlog, 0);
});

test("a connection lost while sending ends the channel, without a close to the relay", () => {
  const r = rig(false);
  r.ch.opened(10n);
  r.ch.phase = "ready";
  (r.ch as unknown as { transport: unknown }).transport = { send: () => ({ ok: true, message: new Uint8Array(32) }), close: () => {} };
  assert.equal(r.ch.sendSession("", "s", new Uint8Array(4)), false);
  assert.deepEqual(cases(r.sent), ["channelMessage"]);
  assert.deepEqual(r.closed, ["not connected"]);
  assert.ok(r.ch.over);
});
