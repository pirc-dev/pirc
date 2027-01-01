// A computer's host endpoint as the browser sees it (web/core/hosted/sessions.ts;
// channel.proto): one channel for every pi it carries, requests naming
// their pi, the viewed session and the ones viewed before it watched, at
// most WATCH_MAX, a newly watched one and one the computer resynced asked
// for again, and pis connected directly reached as before. The channel is
// played at its plaintext frames.
import assert from "node:assert/strict";
import { test } from "node:test";

import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { load as loadE2e } from "@pirc/e2e";
import { load as loadNoise } from "@pirc/e2e/noise";
import { ErrorCode, FrameSchema as V1FrameSchema, hex, SessionAnnouncementSchema, type Frame as V1Frame } from "@pirc/protocol";
import { ChannelFrameSchema, FrameSchema, WelcomeSchema, type ChannelFrame, type Frame } from "@pirc/protocol/v1alpha2";
import { ClientChannel } from "@pirc/relay-client/channel";

import { boxSecrets } from "../../e2e/test/make.ts";
import { accountId, alice, computer, computerSecrets, phone, version } from "../../extension/test/account-fixture.ts";
import { HostedSessions, WATCH_MAX } from "../core/hosted/sessions.ts";
import { MODEL } from "../core/hosted/model.ts";
import { ClientFrameSchema, HostFrameSchema } from "@pirc/protocol/v2";

const utf8 = new TextEncoder();
const tick = () => new Promise((res) => setTimeout(res, 5));
const viewOf = (instanceId: string) => `${hex(computer.signingKey).slice(0, 16)}-${instanceId}`;

// A channel at its plaintext frames: what the browser sends is kept, and the
// computer's frames are given to it.
class PlainChannel extends ClientChannel {
  readonly frames: ChannelFrame[] = [];

  override async open(): Promise<boolean> {
    this.sentOpen = true;
    this.phase = "waiting";
    return true;
  }

  protected override sendFrame(f: ChannelFrame): boolean {
    if (!this.ready) return false;
    this.frames.push(f);
    return true;
  }

  give(f: ChannelFrame["body"]): void {
    this.receiveFrame(create(ChannelFrameSchema, { body: f }));
  }

  answer(): void {
    this.give({ case: "listState", value: { $typeName: "pirc.v1alpha2.ListState", counter: 2n, list: new Uint8Array(), models: [], countsApart: false } });
  }

  // What it sent since the last look, in short.
  drain(): string[] {
    const out = this.frames.map((f) => {
      const b = f.body;
      if (b.case === "watch" || b.case === "unwatch") return `${b.case} ${b.value.instanceId}/${b.value.sessionId}`;
      if (b.case === "session") return `session ${b.value.instanceId || "-"}/${b.value.sessionId}`;
      return b.case ?? "";
    });
    this.frames.length = 0;
    return out;
  }
}

async function setUp() {
  const e2e = await loadE2e();
  const noise = await loadNoise();
  const bytes = version(2n, [phone, computer, alice]);
  const r = e2e.checkList({ bytes, phoneKey: phone.signingKey, mode: "later", accountId, highest: 0n });
  assert.equal(r.result, "accepted");
  const body = r.result === "accepted" ? r.list : undefined!;
  const secrets = boxSecrets("alice");
  const sent: Frame[] = [];
  const resynced: string[] = [];
  const toClient: V1Frame[] = [];
  const channels: PlainChannel[] = [];
  const sessions = new HostedSessions({
    e2e,
    noise,
    list: { accountId, phoneKey: phone.signingKey, newest: () => ({ counter: 2n, bytes, body }), listed: () => true, take: async () => "old" },
    channelKey: noise.staticKey(secrets.channel),
    boxSecret: secrets.box,
    sendRelay: (f) => (sent.push(f), true),
    toClient: (f: V1Frame) => toClient.push(f),
    relayState: () => {},
    resync: (ref) => resynced.push(`${ref.instanceId}/${ref.sessionId}`),
    channel: (o) => {
      const ch = new PlainChannel(o);
      channels.push(ch);
      return ch;
    },
  });
  sessions.onState({ kind: "ready", welcome: create(WelcomeSchema, { listCounter: 2n }) });
  await tick();
  let ordering = 0n;
  // The relay's entries for sessions, each reached through `host` ("" for a pi connected directly).
  const list = (items: { instanceId: string; sessionId: string; host: string; launcher?: boolean }[], updated = false) => {
    for (const it of items) {
      const sealed = e2e.seal({
        list: { counter: 2n, devices: body.devices },
        boxSecretKey: computerSecrets.box,
        slot: { accountId, computerKey: computer.signingKey, sessionId: utf8.encode(it.sessionId), kind: "announcement" },
        ordering: ++ordering,
        body: { sessionName: it.sessionId, folder: "/f", model: "M", computerName: "c", notice: "", details: toBinary(SessionAnnouncementSchema, create(SessionAnnouncementSchema, { startsAgents: it.launcher === true })) },
      });
      const copy = sealed.copies.find((c) => hex(c.recipientKey) === hex(alice.boxKey))!;
      const entry = { session: { hostKey: computer.signingKey, sessionId: it.sessionId, instanceId: it.instanceId }, sealed: copy.sealed, hostInstanceId: it.host };
      sessions.onFrame(create(FrameSchema, updated ? { body: { case: "sessionUpdated", value: { entry } } } : { body: { case: "sessionList", value: { sessions: [entry] } } }));
    }
  };
  const request = (instanceId: string, sessionId: string) =>
    sessions.fromClient(create(V1FrameSchema, { body: { case: "routed", value: { session: { hostKey: computer.signingKey, sessionId, instanceId }, payload: new Uint8Array([1]) } } }));
  const opens = () => channels.map((c) => c.instanceId);
  return { sessions, sent, resynced, toClient, channels, list, request, opens };
}

test("one channel to a host endpoint carries its pis: requests name their pi, the viewed session is watched", async () => {
  const t = await setUp();
  try {
    t.list([
      { instanceId: "pi-a", sessionId: "s1", host: "hd" },
      { instanceId: "pi-b", sessionId: "s2", host: "hd" },
    ]);
    assert.deepEqual(t.opens(), [], "the list opens no channel");

    // Viewed before its channel is ready: one channel, to the host
    // endpoint's instance; the watch goes first once ready, then the
    // requests held, each naming its pi.
    t.sessions.view(viewOf("pi-a"));
    t.request("pi-a", "s1");
    t.request("pi-b", "s2");
    await tick();
    assert.deepEqual(t.opens(), ["hd"]);
    const ch = t.channels[0]!;
    ch.answer();
    assert.deepEqual(ch.drain(), ["watch pi-a/s1", "session pi-a/s1", "session pi-b/s2"]);
    assert.deepEqual(t.resynced, [], "the history asked covers a session watched before its channel was ready");

    // The computer's frames, under each pi.
    ch.give({ case: "session", value: { $typeName: "pirc.v1alpha2.SessionFrame", sessionId: "s2", instanceId: "pi-b", body: { case: "message", value: new Uint8Array([2]) } } });
    const routed = t.toClient.at(-1)!;
    assert.ok(routed.body.case === "routed");
    assert.equal(routed.body.value.session?.instanceId, "pi-b");

    // Another session viewed is watched, and asks its history again.
    t.sessions.view(viewOf("pi-b"));
    assert.deepEqual(ch.drain(), ["watch pi-b/s2"]);
    assert.deepEqual(t.resynced, ["pi-b/s2"]);
    // Viewed again, nothing is sent.
    t.sessions.view(viewOf("pi-a"));
    assert.deepEqual(ch.drain(), []);

    // The computer dropped events of one: its history is asked again.
    ch.give({ case: "session", value: { $typeName: "pirc.v1alpha2.SessionFrame", sessionId: "s1", instanceId: "pi-a", body: { case: "resync", value: { $typeName: "pirc.v1alpha2.Resync" } } } });
    assert.deepEqual(t.resynced, ["pi-b/s2", "pi-a/s1"]);

    // A session that ends is unwatched.
    t.sessions.onFrame(create(FrameSchema, { body: { case: "sessionEnded", value: { session: { hostKey: computer.signingKey, sessionId: "s1", instanceId: "pi-a" } } } }));
    assert.deepEqual(ch.drain(), ["unwatch pi-a/s1"]);
    assert.deepEqual(t.opens(), ["hd"], "still one channel");

    // A session frame naming no pi ends the channel.
    ch.give({ case: "session", value: { $typeName: "pirc.v1alpha2.SessionFrame", sessionId: "s2", instanceId: "", body: { case: "message", value: new Uint8Array([3]) } } });
    assert.ok(ch.over);
  } finally {
    t.sessions.dispose();
  }
});

test(`at most ${WATCH_MAX} watched: a new one takes the place of the one viewed longest ago`, async () => {
  const t = await setUp();
  try {
    const pis = Array.from({ length: WATCH_MAX + 1 }, (_, i) => ({ instanceId: `pi-${i}`, sessionId: `s${i}`, host: "hd" }));
    t.list(pis);
    t.sessions.view(viewOf("pi-0"));
    await tick();
    const ch = t.channels[0]!;
    ch.answer();
    for (const p of pis.slice(1, WATCH_MAX)) t.sessions.view(viewOf(p.instanceId));
    assert.equal(ch.drain().length, WATCH_MAX);
    // pi-0 viewed again goes to the front; pi-1 is now the oldest.
    t.sessions.view(viewOf("pi-0"));
    assert.deepEqual(ch.drain(), []);
    t.sessions.view(viewOf(`pi-${WATCH_MAX}`));
    assert.deepEqual(ch.drain(), ["unwatch pi-1/s1", `watch pi-${WATCH_MAX}/s${WATCH_MAX}`]);

    // A new channel watches them again, and the sessions watched catch up.
    t.resynced.length = 0;
    ch.close(ErrorCode.SESSION_GONE, "test", false);
    await new Promise((res) => setTimeout(res, 1100));
    assert.equal(t.channels.length, 2);
    const again = t.channels[1]!;
    again.answer();
    const watches = again.drain();
    assert.equal(watches.length, WATCH_MAX);
    assert.equal(watches[0], `watch pi-${WATCH_MAX}/s${WATCH_MAX}`);
    assert.ok(!watches.includes("watch pi-1/s1"));
    assert.equal(t.resynced.length, WATCH_MAX);
  } finally {
    t.sessions.dispose();
  }
});

test("a pi connected directly is reached by its own channel, with no watches", async () => {
  const t = await setUp();
  try {
    t.list([
      { instanceId: "pi-d", sessionId: "s1", host: "" },
      { instanceId: "pi-a", sessionId: "s2", host: "hd" },
    ]);
    t.sessions.view(viewOf("pi-d"));
    t.request("pi-a", "s2");
    await tick();
    assert.deepEqual(t.opens(), ["pi-d", "hd"]);
    const [direct, host] = t.channels;
    direct!.answer();
    host!.answer();
    assert.deepEqual(direct!.drain(), []);
    assert.deepEqual(host!.drain(), ["session pi-a/s2"]);
    t.request("pi-d", "s1");
    assert.deepEqual(direct!.drain(), ["session -/s1"]);
  } finally {
    t.sessions.dispose();
  }
});

test("a host endpoint started again: the viewed session goes to the new instance's channel", async () => {
  const t = await setUp();
  try {
    t.list([{ instanceId: "pi-a", sessionId: "s1", host: "hd" }]);
    t.sessions.view(viewOf("pi-a"));
    await tick();
    const old = t.channels[0]!;
    old.answer();
    assert.deepEqual(old.drain(), ["watch pi-a/s1"]);
    // The relay announces the session under the new host endpoint.
    t.list([{ instanceId: "pi-a", sessionId: "s1", host: "hd2" }], true);
    await tick();
    assert.deepEqual(old.drain(), ["unwatch pi-a/s1"]);
    assert.deepEqual(t.opens(), ["hd", "hd2"]);
    const now = t.channels[1]!;
    now.answer();
    assert.deepEqual(now.drain(), ["watch pi-a/s1"]);
    t.request("pi-a", "s1");
    assert.deepEqual(now.drain(), ["session pi-a/s1"]);
  } finally {
    t.sessions.dispose();
  }
});

test("a computer showing only its launcher gets a channel, for the launches waiting on it", async () => {
  // Alone: its channel opens with the list, as nothing else would open it
  // after a reload, and its launches waiting come only on it.
  const t = await setUp();
  try {
    t.list([{ instanceId: "hd", sessionId: "pircd-hd", host: "hd", launcher: true }]);
    await tick();
    assert.deepEqual(t.opens(), ["hd"]);
  } finally {
    t.sessions.dispose();
  }

  // Beside a session: nothing opens until that session ends.
  const u = await setUp();
  try {
    u.list([
      { instanceId: "hd", sessionId: "pircd-hd", host: "hd", launcher: true },
      { instanceId: "pi-a", sessionId: "s1", host: "hd" },
    ]);
    await tick();
    assert.deepEqual(u.opens(), [], "a computer with sessions waits to be viewed");
    u.sessions.onFrame(create(FrameSchema, { body: { case: "sessionEnded", value: { session: { $typeName: "pirc.v1alpha1.SessionRef", hostKey: computer.signingKey, sessionId: "s1", instanceId: "pi-a" } } } }));
    await tick();
    assert.deepEqual(u.opens(), ["hd"]);
  } finally {
    u.sessions.dispose();
  }
});

test("a session the computer's v2 channel alone told of goes from the list when the channel says it is gone", async () => {
  // A computer showing only its launcher: its channel opens, speaks v2,
  // and tells of a session the relay's list has not; that session ending
  // is told on the channel alone (SessionGone), and its row goes with it.
  const t = await setUp();
  try {
    t.list([{ instanceId: "hd", sessionId: "pircd-hd", host: "hd", launcher: true }]);
    await tick();
    const ch = t.channels[0]!;
    ch.give({ case: "listState", value: { $typeName: "pirc.v1alpha2.ListState", counter: 2n, list: new Uint8Array(), models: [MODEL], countsApart: false } });
    await tick();
    const host = (f: Parameters<typeof create<typeof HostFrameSchema>>[1]) => ch.give({ case: "v2", value: toBinary(HostFrameSchema, create(HostFrameSchema, f)) });
    host({ body: { case: "session", value: { ref: { instance: "pi-a", session: "s1" }, info: { title: "s1" } } } });
    await tick();
    const told = (c: string) => t.toClient.filter((f) => f.body.case === c && (f.body.case === "sessionUpdated" ? f.body.value.entry?.session?.sessionId : f.body.case === "sessionEnded" ? f.body.value.session?.sessionId : "") === "s1").length;
    assert.ok(told("sessionUpdated") > 0, "the session shown");
    host({ body: { case: "gone", value: { ref: { instance: "pi-a", session: "s1" }, reason: 1 } } });
    await tick();
    assert.equal(told("sessionEnded"), 1, "the session's row goes");
  } finally {
    t.sessions.dispose();
  }
});

test("after the relay connection comes back, a watched v2 session is subscribed from where its copy stood: only what it missed comes, not the session whole", async () => {
  const t = await setUp();
  try {
    const v2 = (ch: PlainChannel) => (f: Parameters<typeof create<typeof HostFrameSchema>>[1]) => ch.give({ case: "v2", value: toBinary(HostFrameSchema, create(HostFrameSchema, f)) });
    const subscribes = (ch: PlainChannel) =>
      ch.frames.flatMap((f) => {
        if (f.body.case !== "v2") return [];
        const c = fromBinary(ClientFrameSchema, f.body.value);
        return c.body.case === "send" && c.body.value.body.case === "subscribe" ? [c.body.value.body.value] : [];
      });
    const ready = (ch: PlainChannel) => ch.give({ case: "listState", value: { $typeName: "pirc.v1alpha2.ListState", counter: 2n, list: new Uint8Array(), models: [MODEL], countsApart: false } });
    const ref = { instance: "pi-a", session: "s1" };

    t.list([{ instanceId: "pi-a", sessionId: "s1", host: "hd" }]);
    t.sessions.view(viewOf("pi-a"));
    await tick();
    const first = t.channels[0]!;
    ready(first);
    await tick();
    const host = v2(first);
    host({ body: { case: "welcome", value: { epoch: "e1" } } });
    host({ body: { case: "session", value: { ref, info: { title: "s1" } } } });
    host({ body: { case: "listed", value: {} } });
    await tick();
    assert.equal(subscribes(first).at(-1)?.from, undefined, "nothing held: no position");
    host({ body: { case: "snapshot", value: { ref, epoch: "e1", seq: 7n, state: { leaf: "u1", entries: [{ id: "u1", kind: { case: "user", value: { text: "hi" } } }] } } } });
    await tick();

    t.sessions.onState({ kind: "connecting" });
    t.sessions.onState({ kind: "ready", welcome: create(WelcomeSchema, { listCounter: 2n }) });
    await tick();
    t.list([{ instanceId: "pi-a", sessionId: "s1", host: "hd" }]);
    t.sessions.view(viewOf("pi-a"));
    await tick();
    const second = t.channels.at(-1)!;
    assert.notEqual(second, first);
    ready(second);
    await tick();
    const from = subscribes(second).at(-1)?.from;
    assert.equal(from?.epoch, "e1");
    assert.equal(from?.seq, 7n);
  } finally {
    t.sessions.dispose();
  }
});
