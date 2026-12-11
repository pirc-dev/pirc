// End to end, the session model on a self-hosted relay (v2alpha1
// channel.proto): the Go relay, two real pis (in tmux, with the extension
// and a fake model) of one computer with "model": true, and the pircd they
// start. pircd holds a relay connection per pi and one for the computer.
// A client of today's protocol lists the computer's session and both pis',
// prompts one and gets its reply derived from the model; a v2 client says
// hello to the computer's session and gets the welcome, the computer, both
// sessions and `listed`, subscribes to one and gets its snapshot, then its
// changes as the pi works. A pi quitting ends its session for both.
//
//   node --experimental-transform-types --no-warnings extension/test/selfhosted-model-e2e.ts
//
// Needs go, tmux and pi on PATH. Leaves nothing running.
import { create, fromBinary, fromJson, toBinary, type JsonValue } from "@bufbuild/protobuf";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { FrameSchema, SessionAnnouncementSchema, SessionMessageSchema, type Frame, type SessionAnnouncement, type SessionMessage, type SessionRef } from "@pirc/protocol";
import { ClientFrameSchema, HostFrameSchema, type HostFrame } from "@pirc/protocol/v2";
import { loadOrCreateKey, RelayConnection } from "@pirc/relay-client";

import { Harness, sleep, startPi, startRelay, step } from "../../test/harness.ts";

const h = new Harness();
const T = h.dir;
const relay = await startRelay(h);
const hostToken = relay.cmd("add-host", "--label", "e2e-selfhosted-model");
const clientToken = relay.cmd("add-client", "--label", "e2e-client");
const config = join(T, "host.json");
// One computer: one host key, shared by pircd and the pis.
writeFileSync(config, JSON.stringify({ relay: relay.url, label: "e2e-selfhosted-model", keyFile: join(T, "host.key"), model: true, pircdIdleSeconds: 3, pircdStateDir: join(T, "state"), pircdSocketDir: join(T, "run") }));
const pircdLog = () => {
  try {
    const d = join(T, "state");
    return readdirSync(d).map((x) => (existsSync(join(d, x, "pircd.log")) ? readFileSync(join(d, x, "pircd.log"), "utf8") : "")).join("");
  } catch {
    return "";
  }
};

const frames: Frame[] = [];
const client = new RelayConnection({ url: relay.url, role: "client", key: loadOrCreateKey(join(T, "client.key")), token: clientToken, label: "e2e-client", software: "pirc-e2e", onFrame: (f) => void frames.push(f) });
h.onCleanup(() => client.stop());

const seen = new Map<string, { ref: SessionRef; ann: SessionAnnouncement }>();
const ended = new Set<string>();
const replies: SessionMessage[] = [];
const v2: { on: SessionRef; f: HostFrame }[] = [];
function drain(): void {
  for (const f of frames.splice(0)) {
    const entries = f.body.case === "sessionList" ? f.body.value.sessions : f.body.case === "sessionUpdated" ? [f.body.value.entry!] : [];
    for (const e of entries) {
      seen.set(key(e.session!), { ref: e.session!, ann: fromBinary(SessionAnnouncementSchema, e.payload) });
      ended.delete(key(e.session!));
    }
    if (f.body.case === "sessionEnded") ended.add(key(f.body.value.session!));
    if (f.body.case !== "routed") continue;
    const m = fromBinary(SessionMessageSchema, f.body.value.payload);
    if (m.body.case === "v2") v2.push({ on: f.body.value.session!, f: fromBinary(HostFrameSchema, m.body.value) });
    else replies.push(m);
  }
}
const key = (r: SessionRef) => `${r.instanceId}/${r.sessionId}`;
const live = () => [...seen.values()].filter((x) => !ended.has(key(x.ref)));
async function until<V>(what: string, pick: () => V | undefined | false, ms = 30_000): Promise<V> {
  const deadline = Date.now() + ms;
  for (;;) {
    drain();
    const v = pick();
    if (v !== undefined && v !== false) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}\n--- pircd's log ---\n${pircdLog()}`);
    await sleep(100);
  }
}
const send = (ref: SessionRef, m: SessionMessage) => assert.ok(client.send(create(FrameSchema, { body: { case: "routed", value: { session: ref, payload: toBinary(SessionMessageSchema, m) } } })));
const sendV2 = (ref: SessionRef, requestId: string, f: JsonValue) => send(ref, create(SessionMessageSchema, { requestId, body: { case: "v2", value: toBinary(ClientFrameSchema, fromJson(ClientFrameSchema, f)) } }));
const attach = (ref: SessionRef) => assert.ok(client.send(create(FrameSchema, { body: { case: "attach", value: { session: ref } } })));
const reply = (id: string, ms?: number) => until(`the reply to ${id}`, () => replies.find((r) => (r.body.value as { requestId?: string } | undefined)?.requestId === id), ms);
const json = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? String(x) : x));

let code = 1;
try {
  step("two pis on the model, carried by the pircd they start");
  client.start();
  await until("the client ready", () => client.current.kind === "ready");
  assert.ok(client.send(create(FrameSchema, { body: { case: "subscribeSessions", value: {} } })));
  const env = { PIRC_SERVICE_MANAGER: "none" };
  const pi1 = await startPi(h, undefined, hostToken, "pi1", [], { config, env });
  const pi2 = await startPi(h, undefined, hostToken, "pi2", [], { config, env });
  const own = await until("the computer's session", () => live().find((x) => x.ann.startsAgents), 60_000);
  const pis = await until("both pis' sessions", () => {
    const l = live().filter((x) => !x.ann.startsAgents && x.ann.cwd);
    return l.length === 2 && l;
  }, 60_000);
  assert.match(pircdLog(), /connected at version 4/);
  assert.equal(new Set(pis.map((x) => x.ref.instanceId)).size, 2, "each pi on a connection of its own");
  const s1 = pis.find((x) => x.ann.cwd === pi1.work)!;
  const s2 = pis.find((x) => x.ann.cwd === pi2.work)!;
  assert.ok(s1 && s2, `a session per pi: ${json(pis.map((p) => p.ann.cwd))}`);
  assert.deepEqual(s1.ann.models, [2], "the session says it speaks v2");

  step("today's client prompts pi1 and gets its reply, derived from the model");
  attach(s1.ref);
  await sleep(200);
  send(s1.ref, create(SessionMessageSchema, { requestId: "p1", body: { case: "prompt", value: { requestId: "p1", text: "hello" } } }));
  assert.equal((await reply("p1")).body.case, "accepted", json(await reply("p1")));
  await until("pi1's model asked", () => pi1.modelRequests.length > 0);
  await until("the reply's text", () => replies.some((r) => r.body.case === "event" && json(r.body.value).includes("fake model")));

  step("a v2 client says hello to the computer's session");
  sendV2(own.ref, "h1", { hello: { models: [2], minor: 5 } });
  await until("listed", () => v2.some((x) => x.f.body.case === "listed"));
  const kinds = v2.map((x) => x.f.body.case);
  assert.equal(kinds[0], "welcome");
  assert.equal(kinds[1], "computer");
  const entries = v2.filter((x) => x.f.body.case === "session").map((x) => x.f.body.value as { ref: { instance: string; session: string } });
  assert.deepEqual(new Set(entries.map((e) => `${e.ref.instance}/${e.ref.session}`)), new Set(pis.map((p) => key(p.ref))));
  for (const x of v2) assert.equal(key(x.on), key(own.ref), "the computer's frames come on its session");

  step("it subscribes to pi2's session: a snapshot, then changes as pi2 works");
  v2.length = 0;
  const ref2 = { instance: s2.ref.instanceId, session: s2.ref.sessionId };
  sendV2(s2.ref, "x1", { send: { clientSeq: "1", ref: ref2, subscribe: {} } });
  const snap = await until("pi2's snapshot", () => v2.find((x) => x.f.body.case === "snapshot"));
  assert.equal(key(snap.on), key(own.ref), "on the computer's session, as every v2 frame");
  assert.ok(v2.some((x) => x.f.body.case === "reply"));
  sendV2(s2.ref, "x2", { send: { clientSeq: "2", ref: ref2, command: { idempotencyKey: "k1", prompt: { text: "hello from v2" } } } });
  await until("pi2's model asked", () => pi2.modelRequests.length > 0);
  await until("pi2's reply as changes", () => v2.some((x) => x.f.body.case === "changes" && json(x.f.body.value).includes("fake model")));

  step("pi2 quits: its session ends for both clients");
  pi2.keys("C-c");
  await sleep(200);
  pi2.keys("C-d");
  await until("pi2's session ended", () => ended.has(key(s2.ref)), 15_000);
  await until("gone, for the v2 client", () => v2.some((x) => x.f.body.case === "gone"), 15_000);
  assert.ok(!ended.has(key(s1.ref)) && !ended.has(key(own.ref)), "the others stay");
  code = 0;
  console.log("ok");
} catch (e) {
  console.error(e);
} finally {
  await h.close();
  process.exit(code);
}
