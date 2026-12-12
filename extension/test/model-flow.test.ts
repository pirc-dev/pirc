// A v2 client's channel under load (channel.ts with pircd/model.ts): a
// session larger than the queue's cap opens while events stream, a
// snapshot waiting its turn is made when the replies behind it fill the
// queue, a snapshot waiting for a session that ended and came back is
// the new session's, and with counts apart from the frames a count may
// come between a frame's pieces.
/* eslint-disable @typescript-eslint/no-explicit-any */
import assert from "node:assert/strict";
import { test } from "node:test";

import { create, fromBinary, fromJson, toBinary, type JsonValue } from "@bufbuild/protobuf";
import { load as loadE2e } from "@pirc/e2e";
import { load as loadNoise } from "@pirc/e2e/noise";
import { ErrorCode } from "@pirc/protocol";
import { PiFrameSchema } from "@pirc/protocol/local";
import { ChannelFrameSchema, FrameSchema, type Frame } from "@pirc/protocol/v1alpha2";
import { ClientFrameSchema, ComputerSchema, HostFrameSchema, type HostFrame } from "@pirc/protocol/v2";
import { keysOf, ListFolder, listsSelf, selfDevice } from "../src/account.ts";
import { Channels } from "../src/channel.ts";
import { ModelHost } from "../src/pircd/model.ts";
import * as fx from "./account-fixture.ts";
import { ChannelClient } from "./channel-client.ts";
const pi = (j: JsonValue) => fromJson(PiFrameSchema, j);
async function make(apart = false) {
  const noise = await loadNoise();
  const e2e = await loadE2e();
  const keys = keysOf(fx.computerSecrets, (s: Uint8Array) => noise.staticKey(s).publicKey);
  const list = fx.version(2n, [fx.phone, fx.computer, fx.alice, fx.bob]);
  const { dir } = fx.accountFolder([{ counter: 2n, bytes: list }]);
  const folder = new ListFolder(dir, e2e, fx.info(), () => {});
  folder.scan();
  const self = selfDevice(keys);
  const sent: Frame[] = [];
  const toAdapter: any[] = [];
  const model = new ModelHost({ pircdVersion: "dev", computer: () => create(ComputerSchema), log: () => {}, epoch: "E", invalidCode: ErrorCode.INVALID });
  const logs: string[] = [];
  const host = {
    accountId: fx.accountId, staticKey: noise.staticKey(fx.computerSecrets.channel), noise, hostEndpoint: true, carried: () => 0,
    refreshList: () => void folder.scan(), newestList: () => folder.newest, offerList: (b: Uint8Array) => folder.offer(b),
    listed: () => !!folder.newest && listsSelf(folder.newest.body, self), sendFrame: (f: Frame) => (sent.push(f), true), ready: () => {}, session: () => {},
    log: (m: string) => void logs.push(m), models: [2], v2: (ch: any, f: any) => model.clientFrame(ch, f), v2Stale: (ch: any, i: string, s: string, r: number) => model.stale(ch, i, s, r),
  };
  const channels = new Channels(host as never);
  const id = 1n;
  const client = new ChannelClient(noise, fx.channelSecret("alice"), fx.computer.channelKey, fx.accountId, (m: Uint8Array) => channels.onFrame(create(FrameSchema, { body: { case: "channelMessage", value: { channelId: id, message: m } } })), true, apart);
  let delivered = 0;
  const settle = async () => { for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r)); };
  const deliver = async () => {
    for (let round = 0; round < 2000; round++) {
      await settle();
      const msgs = sent.filter((f) => f.body.case === "channelMessage");
      if (delivered >= msgs.length) return;
      for (; delivered < msgs.length; delivered++) await client.take((msgs[delivered]!.body.value as any).message);
    }
  };
  channels.onFrame(create(FrameSchema, { body: { case: "openChannel", value: { channelId: id, message: await client.message1(), requestedInstanceId: "" } } }));
  await deliver();
  client.sendList(list);
  await deliver();
  const a = { instance: "i", send: (k: unknown) => void toAdapter.push(k) };
  model.adapterConnected(a);
  const v2 = (j: JsonValue) => client.send(create(ChannelFrameSchema, { body: { case: "v2", value: toBinary(ClientFrameSchema, fromJson(ClientFrameSchema, j)) } }));
  const frames = (): HostFrame[] => client.frames.filter((f: any) => f.body.case === "v2").map((f: any) => fromBinary(HostFrameSchema, f.body.value));
  const closed = () => { const f = sent.find((f) => f.body.case === "closeChannel"); return f?.body.case === "closeChannel" ? ErrorCode[f.body.value.code] : null; };
  const ack = () => client.send(create(ChannelFrameSchema, { body: { case: "received", value: client.received } }));
  return { model, a, toAdapter, client, v2, frames, deliver, closed, ack, logs, channels };
}

test("a session over the queue's cap opens while its agent streams on", async () => {
  const t = await make();
  const item = (i: number) => ({ id: `b${i}`, parent: i ? `b${i - 1}` : "", user: { text: "x".repeat(60 * 1024) } });
  t.model.adapterFrame(t.a, pi({ snapshot: { sessionId: "s", state: { info: { sessionId: "s" } } } }));
  // The adapter's snapshots stay under 4 MiB; the session grows by events afterwards.
  for (let i = 0; i < 160; i++) t.model.adapterFrame(t.a, pi({ events: { sessionId: "s", events: [{ appended: { entries: [item(i)] } }] } }));
  t.v2({ hello: { models: [2] } });
  await t.deliver();
  t.v2({ send: { clientSeq: "1", ref: { instance: "i", session: "s" }, subscribe: {} } });
  // while the client is taking the snapshot, the agent streams on
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  for (let n = 0; n < 5 && !t.closed(); n++) {
    await new Promise((r) => setImmediate(r));
    t.model.adapterFrame(t.a, pi({ events: { sessionId: "s", events: [{ appended: { entries: [{ id: `n${n}`, user: { text: "next" } }] } }] } }));
  }
  await t.deliver();
  assert.equal(t.closed(), null);
  assert.ok(t.frames().filter((f) => f.body.case === "snapshot").length > 8);
});

test("a snapshot waiting its turn is made when the replies behind it fill the queue", async () => {
  const t = await make();
  const item = (p: string, i: number) => ({ id: `${p}${i}`, parent: i % 100 ? `${p}${i - 1}` : "", user: { text: "x".repeat(60 * 1024) } });
  t.model.adapterFrame(t.a, pi({ snapshot: { sessionId: "s", state: { info: { sessionId: "s" }, entries: [{ id: "z", parent: "y", user: { text: "hi" } }], leaf: "z" } } }));
  t.v2({ hello: { models: [2] } });
  await t.deliver();
  t.v2({ send: { clientSeq: "1", ref: { instance: "i", session: "s" }, subscribe: {} } });
  await t.deliver();
  // The client asks four pages (the list and three scrolls, or several views), then stops counting for a moment (a phone in a tunnel).
  for (let k = 0; k < 8; k++) t.v2({ send: { clientSeq: String(10 + k), ref: { instance: "i", session: "s" }, older: { upto: "y", limit: 200 } } });
  await t.deliver();
  t.client.counts = false;
  const reqs = t.toAdapter.filter((k) => k.case === "historyRequest");
  // One page first: its pieces fill the window and stay in flight.
  const page = (k: number) => t.model.adapterFrame(t.a, pi({ historyPage: { id: String(reqs[k].value.id), page: { upto: "y", more: true, entries: Array.from({ length: 15 }, (_, i) => item(`p${k}_`, 100 * k + i)) } } }));
  page(0);
  await t.deliver();
  // The adapter sends the session whole again (a reload): the snapshot waits its turn; the other pages arrive behind it.
  t.model.adapterFrame(t.a, pi({ snapshot: { sessionId: "s", state: { info: { sessionId: "s", name: "again" }, entries: [{ id: "z", parent: "y", user: { text: "hi" } }], leaf: "z" } } }));
  // A second session's Older pages too would count; here the same session's.
  page(1); page(2); page(3);
  const more = t.toAdapter.filter((k) => k.case === "historyRequest").slice(4);
  for (const [k, q] of more.entries()) t.model.adapterFrame(t.a, pi({ historyPage: { id: String(q.value.id), page: { upto: "y", more: true, entries: Array.from({ length: 15 }, (_, i) => item(`q${k}_`, 2000 + 100 * k + i)) } } }));
  await t.deliver();
  // The client is back: it counts everything it has, and keeps counting.
  t.client.counts = true;
  t.ack();
  await t.deliver();
  t.ack();
  await t.deliver();
  const fr = t.frames();
  assert.equal(t.closed(), null);
  assert.equal(fr.filter((f) => f.body.case === "reply" && f.body.value.result.case === "older").length, 8);
  assert.equal(fr.filter((f) => f.body.case === "snapshot").length, 2);
});

test("a snapshot waiting for a session that ended and came back is the new session's", async () => {
  const t = await make();
  const snap = (name: string) => t.model.adapterFrame(t.a, pi({ snapshot: { sessionId: "s", state: { info: { sessionId: "s", name }, entries: [{ id: "z", parent: "y", user: { text: "hi" } }], leaf: "z" } } }));
  snap("one");
  t.v2({ hello: { models: [2] } });
  await t.deliver();
  t.v2({ send: { clientSeq: "1", ref: { instance: "i", session: "s" }, subscribe: {} } });
  t.v2({ send: { clientSeq: "2", ref: { instance: "i", session: "s" }, older: { upto: "y", limit: 200 } } });
  await t.deliver();
  const q = t.toAdapter.find((k) => k.case === "historyRequest");
  t.client.counts = false;
  t.model.adapterFrame(t.a, pi({ historyPage: { id: String(q.value.id), page: { upto: "y", more: true, entries: Array.from({ length: 15 }, (_, i) => ({ id: `p${i}`, user: { text: "x".repeat(60 * 1024) } })) } } }));
  await t.deliver();
  snap("two"); // the adapter's snapshot: the whole waits behind the page
  t.model.adapterFrame(t.a, pi({ events: { sessionId: "s", events: [{ ended: {} }] } }));
  snap("three"); // the session is back (its agent restarted)
  t.v2({ send: { clientSeq: "3", ref: { instance: "i", session: "s" }, subscribe: {} } }); // the client opens it again, not yet told any of this
  await t.deliver();
  t.client.counts = true; t.ack(); await t.deliver(); t.ack(); await t.deliver();
  t.model.adapterFrame(t.a, pi({ events: { sessionId: "s", events: [{ appended: { entries: [{ id: "n", user: { text: "new" } }] } }] } }));
  await t.deliver();
  const seen = t.frames().slice(2).map((f) => (f.body.case === "reply" ? `reply ${f.body.value.clientSeq} ${f.body.value.result.case}` : f.body.case === "snapshot" ? `snapshot(${f.body.value.state?.info?.name})` : f.body.case));
  assert.ok(seen.includes("snapshot(three)"));
  assert.ok(seen.indexOf("snapshot(three)") < seen.lastIndexOf("changes"));
});

test("with counts apart, a count between a frame's pieces is no part of it", async () => {
  const t = await make(true);
  t.model.adapterFrame(t.a, pi({ snapshot: { sessionId: "s", state: { info: { sessionId: "s" }, entries: [{ id: "z", parent: "y", user: { text: "hi" } }], leaf: "z" } } }));
  t.v2({ hello: { models: [2] } });
  await t.deliver();
  t.v2({ send: { clientSeq: "1", ref: { instance: "i", session: "s" }, subscribe: {} } });
  t.v2({ send: { clientSeq: "2", ref: { instance: "i", session: "s" }, older: { upto: "y", limit: 200 } } });
  await t.deliver();
  const q = t.toAdapter.find((k) => k.case === "historyRequest");
  // The page on its way, its pieces filling the window...
  t.client.counts = false;
  t.model.adapterFrame(t.a, pi({ historyPage: { id: String(q.value.id), page: { upto: "y", more: true, entries: Array.from({ length: 15 }, (_, i) => ({ id: `p${i}`, user: { text: "x".repeat(60 * 1024) } })) } } }));
  await t.deliver();
  // ...while the client uploads: the computer counts it part way through the page.
  const up = (offset: number) => t.v2({ send: { clientSeq: String(100 + offset), ref: { instance: "i", session: "s" }, command: { upload: { ref: "f1", offset: String(offset), size: String(1 << 20), data: Buffer.alloc(120 * 1024).toString("base64"), last: false, name: "f", mediaType: "x/y" } } } });
  up(0);
  up(120 * 1024);
  await t.deliver();
  t.client.counts = true;
  t.ack();
  await t.deliver();
  assert.ok(t.client.counted.length > 0);
  assert.equal(t.frames().filter((f) => f.body.case === "reply" && f.body.value.result.case === "older").length, 1);
  assert.equal(t.closed(), null);
});

test("announcements queued before the hello are dropped by it: after the first v2 frame, only v2's", async () => {
  const t = await make();
  const ch = t.channels.ready[0]!;
  // Many sessions announced while the client is not counting: most stay queued.
  t.client.counts = false;
  // Sessions are served in turn, one frame each: with three apiece, those
  // queued come round again after the hello's first reply.
  for (let n = 0; n < 3; n++) for (let i = 0; i < 100; i++) ch.announce("i", `s${i}`, new Uint8Array(2048).fill(n + 1));
  await t.deliver();
  t.model.adapterFrame(t.a, pi({ snapshot: { sessionId: "s", state: { info: { sessionId: "s" } } } }));
  t.v2({ hello: { models: [2] } });
  t.client.counts = true;
  for (let k = 0; k < 6; k++) {
    t.ack();
    await t.deliver();
  }
  assert.equal(t.closed(), null);
  const kinds = t.client.frames.map((f: any) => f.body.case as string);
  const first = kinds.indexOf("v2");
  assert.ok(first >= 0, "v2 frames came");
  assert.deepEqual([...new Set(kinds.slice(first))], ["v2"], `after the first v2 frame: ${[...new Set(kinds.slice(first))]}`);
  assert.ok(kinds.slice(0, first).filter((k) => k === "message" || k === "announce" || k === "announcement").length < 300, "some were dropped");
});
