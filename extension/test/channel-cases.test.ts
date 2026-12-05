// The shared cases of a host endpoint's channel (cases/channel/, README
// "Channels"), run against the computer's end (channel.ts) as pircd uses
// it: the pis' announcements, broadcasts and answers in, the client's
// frames in, and the frames the computer sends, the requests it passes on
// and its closes checked exactly. With RECORD=1 it writes each check's
// expectation from what the code does instead, to be read before it is
// kept.
import assert from "node:assert/strict";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { create, fromBinary, fromJson, toBinary, toJson, type JsonValue } from "@bufbuild/protobuf";
import { load as loadE2e } from "@pirc/e2e";
import { load as loadNoise } from "@pirc/e2e/noise";
import { ErrorCode, SessionAnnouncementSchema, SessionMessageSchema, type SessionMessage } from "@pirc/protocol";
import { ChannelFrameSchema, FrameSchema, type ChannelFrame, type Frame } from "@pirc/protocol/v1alpha2";

import { keysOf, ListFolder, listsSelf, selfDevice } from "../src/account.ts";
import { Channels, type Channel, type ChannelHost } from "../src/channel.ts";
import { accountFolder, accountId, alice, channelSecret, computer, computerSecrets, info, phone, version } from "./account-fixture.ts";
import { ChannelClient } from "./channel-client.ts";

const DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "cases", "channel");
const RECORD = process.env.RECORD === "1";
const noise = await loadNoise();
const e2e = await loadE2e();
const keys = keysOf(computerSecrets, (s) => noise.staticKey(s).publicKey);
const list = version(2n, [phone, computer, alice]);
const settle = async () => {
  for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r));
};

// A SessionMessage's JSON, where "filler": n stands for an event's
// assistant delta of n "x"s, so that large messages fit in a case.
function messageFrom(j: Record<string, JsonValue>): SessionMessage {
  const { filler, ...rest } = j as { filler?: number } & Record<string, JsonValue>;
  const m = fromJson(SessionMessageSchema, rest);
  if (filler !== undefined && m.body.case === "event" && m.body.value.body.case === "assistantDelta") m.body.value.body.value.body = { case: "text", value: "x".repeat(filler) };
  return m;
}

function messageJson(m: SessionMessage): JsonValue {
  const j = toJson(SessionMessageSchema, m) as Record<string, JsonValue>;
  const text = m.body.case === "event" && m.body.value.body.case === "assistantDelta" && m.body.value.body.value.body.case === "text" ? m.body.value.body.value.body.value : "";
  if (text.length >= 1024 && /^x+$/.test(text)) {
    ((j.event as Record<string, JsonValue>).assistantDelta as Record<string, JsonValue>).text = "";
    delete ((j.event as Record<string, JsonValue>).assistantDelta as Record<string, JsonValue>).text;
    j.filler = text.length;
  }
  return j;
}

// A ChannelFrame's JSON, with a session frame's message and announcement decoded.
function frameJson(f: ChannelFrame): JsonValue {
  if (f.body.case !== "session") return toJson(ChannelFrameSchema, f);
  const s = f.body.value;
  const out: Record<string, JsonValue> = { sessionId: s.sessionId };
  if (s.instanceId) out.instanceId = s.instanceId;
  if (s.body.case === "message") out.message = messageJson(fromBinary(SessionMessageSchema, s.body.value));
  if (s.body.case === "announcement") out.announcement = toJson(SessionAnnouncementSchema, fromBinary(SessionAnnouncementSchema, s.body.value));
  if (s.body.case === "resync") out.resync = {};
  return { session: out };
}

function frameFrom(j: Record<string, JsonValue>): ChannelFrame {
  const s = j.session as Record<string, JsonValue> | undefined;
  if (!s) return fromJson(ChannelFrameSchema, j);
  const body = s.message
    ? { case: "message" as const, value: toBinary(SessionMessageSchema, messageFrom(s.message as Record<string, JsonValue>)) }
    : { case: "announcement" as const, value: toBinary(SessionAnnouncementSchema, fromJson(SessionAnnouncementSchema, s.announcement as JsonValue)) };
  return create(ChannelFrameSchema, { body: { case: "session", value: { sessionId: s.sessionId as string, instanceId: (s.instanceId as string) ?? "", body } } });
}

type Step = Record<string, JsonValue>;

async function run(file: string): Promise<void> {
  const path = join(DIR, file);
  const c = JSON.parse(readFileSync(path, "utf8")) as { about: string; scope?: string; steps: Step[] };
  const { dir } = accountFolder([{ counter: 2n, bytes: list }]);
  const folder = new ListFolder(dir, e2e, info(), () => {});
  folder.scan();
  const self = selfDevice(keys);
  const sent: Frame[] = [];
  const passed: { instance: string; session: string; message: JsonValue; ch: Channel }[] = [];
  const unanswered: typeof passed = [];
  const announcements = new Map<string, { instance: string; session: string; bytes: Uint8Array }>();
  let channel: Channel | undefined;
  const host: ChannelHost = {
    accountId,
    staticKey: noise.staticKey(computerSecrets.channel),
    noise,
    hostEndpoint: true,
    carried: () => announcements.size,
    refreshList: () => void folder.scan(),
    newestList: () => folder.newest,
    offerList: (b) => folder.offer(b),
    listed: () => !!folder.newest && listsSelf(folder.newest.body, self),
    sendFrame: (f) => (sent.push(f), true),
    ready: (ch) => {
      channel = ch;
      for (const a of announcements.values()) ch.announce(a.instance, a.session, a.bytes);
    },
    session: (ch, s, instanceId) => {
      const p = { instance: instanceId, session: s.sessionId, message: messageJson(fromBinary(SessionMessageSchema, s.body.value as Uint8Array)), ch };
      passed.push(p);
      unanswered.push(p);
    },
    log: () => {},
  };
  const channels = new Channels(host);
  const client = new ChannelClient(noise, channelSecret("alice"), computer.channelKey, accountId, (m) => {
    channels.onFrame(create(FrameSchema, { body: { case: "channelMessage", value: { channelId: 1n, message: m } } }));
  });
  let delivered = 0;
  const deliver = async () => {
    for (let round = 0; round < 50; round++) {
      await settle();
      const msgs = sent.filter((f) => f.body.case === "channelMessage" && f.body.value.channelId === 1n);
      if (delivered === msgs.length) return;
      for (; delivered < msgs.length; delivered++) await client.take((msgs[delivered].body.value as { message: Uint8Array }).message);
    }
  };
  channels.onFrame(create(FrameSchema, { body: { case: "openChannel", value: { channelId: 1n, message: await client.message1(), requestedInstanceId: c.scope ?? "" } } }));
  await settle();
  await deliver();
  client.sendList(list);
  await deliver();
  let seenFrames = 0;
  let seenPassed = 0;
  const closed = () => {
    const f = sent.find((f) => f.body.case === "closeChannel");
    return f?.body.case === "closeChannel" ? ErrorCode[f.body.value.code] : null;
  };
  let changed = false;
  for (const [i, step] of c.steps.entries()) {
    const at = `${file} step ${i}`;
    if ("pi" in step) {
      const p = step.pi as Record<string, Record<string, JsonValue>>;
      if (p.announce) {
        const a = p.announce;
        const bytes = toBinary(SessionAnnouncementSchema, fromJson(SessionAnnouncementSchema, a.announcement));
        announcements.set(`${a.instance}\n${a.session}`, { instance: a.instance as string, session: a.session as string, bytes });
        channel?.announce(a.instance as string, a.session as string, bytes);
      } else if (p.broadcast) {
        const b = p.broadcast;
        channel?.broadcast(b.instance as string, b.session as string, toBinary(SessionMessageSchema, messageFrom(b.message as Record<string, JsonValue>)));
      } else if (p.answer) {
        const q = unanswered.shift();
        assert.ok(q, `${at}: no request to answer`);
        q.ch.answer(q.instance, q.session, toBinary(SessionMessageSchema, messageFrom(p.answer.message as Record<string, JsonValue>)));
      }
      await deliver();
    } else if ("client" in step) {
      client.send(frameFrom(step.client as Record<string, JsonValue>));
      await deliver();
    } else if ("hold" in step) {
      client.counts = false;
    } else if ("take" in step) {
      client.counts = true;
      client.send(create(ChannelFrameSchema, { body: { case: "received", value: client.received } }));
      await deliver();
    } else if ("computer" in step) {
      const got = client.frames.slice(seenFrames).map(frameJson);
      seenFrames = client.frames.length;
      if (RECORD) (step.computer = got), (changed = true);
      else assert.deepEqual(got, step.computer, `${at}: the frames the computer sent`);
    } else if ("requests" in step) {
      const got = passed.slice(seenPassed).map(({ instance, session, message }) => ({ instance, session, message }));
      seenPassed = passed.length;
      if (RECORD) (step.requests = got), (changed = true);
      else assert.deepEqual(got, step.requests, `${at}: the requests passed to pis`);
    } else if ("closed" in step) {
      if (RECORD) (step.closed = closed()), (changed = true);
      else assert.equal(closed(), step.closed, `${at}: how the channel ended`);
    } else if ("state" in step) {
      // The client's view, for the clients' runners.
    } else throw new Error(`${at}: an unknown step`);
  }
  if (RECORD && changed) writeFileSync(path, JSON.stringify(c, null, 2) + "\n");
  if (!RECORD) {
    assert.equal(client.frames.length, seenFrames, `${file}: frames sent that no check saw`);
    assert.equal(passed.length, seenPassed, `${file}: requests passed that no check saw`);
  }
}

for (const file of readdirSync(DIR).filter((f) => f.endsWith(".json")).sort()) test(`cases/channel/${file}`, () => run(file));
