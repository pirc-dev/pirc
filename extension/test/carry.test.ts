// pircd carrying a computer's pis (docs/design.md, section 4), as a real
// pircd process against the Go relay's hosted mode: pis over the local
// link (version 2) announce sessions, which pircd seals and announces as
// the computer's host endpoint; a client's one channel shows every pi's
// sessions, streams only those it watches, and routes requests to the pi
// that runs them; an older client's channel by a pi's instance is scoped
// to that pi; a pi that goes ends its sessions; a restart of pircd keeps
// them listed; the last pi leaving logs pircd out.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { writeFileSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

import { create, toBinary } from "@bufbuild/protobuf";
import { ErrorCode, SessionAnnouncementSchema, SessionMessageSchema } from "@pirc/protocol";
import { RelayMode, type PircdFrame } from "@pirc/protocol/local";
import { FrameSchema } from "@pirc/protocol/v1alpha2";
import { load as loadNoise } from "@pirc/e2e/noise";

import { Harness, startHostedRelay } from "../../test/harness.ts";
import { pircdSettings } from "../src/config.ts";
import { PID_FILE, pircdPaths, readRecord } from "../src/pircd/files.ts";
import { decodePircd, encodePi, readFrames, type PiFrameKind } from "../src/pircd/wire.ts";
import { accountFolder, alice, computer, phone, v1, version } from "./account-fixture.ts";
import type { ChannelClient } from "./channel-client.ts";
import { channel as kitChannel, device as kitDevice, signUp, until } from "./hosted-kit.ts";

const SRC = join(dirname(fileURLToPath(import.meta.url)), "..", "src");
const h = new Harness();
const running: { stop(): void }[] = [];
const procs: ChildProcess[] = [];
after(() => {
  for (const r of running) r.stop();
  for (const p of procs) p.kill("SIGKILL");
  return h.close();
});
const relay = await startHostedRelay(h);
const noise = await loadNoise();
const v2 = version(2n, [phone, computer, alice]);

const phoneDev = await signUp(relay.origin, v2);
running.push(phoneDev.conn);
const device = (name: string) => {
  const d = kitDevice(relay.origin, name);
  running.push(d.conn);
  return d;
};

const { config: folder } = accountFolder([{ counter: 1n, bytes: v1 }, { counter: 2n, bytes: v2 }], relay.origin);
const config = join(folder, "host.json");
writeFileSync(config, JSON.stringify({ pircd: true, pircdIdleSeconds: 2, pircdSocketDir: join(folder, "run"), pircdStateDir: join(folder, "state"), label: "build box" }));
const paths = pircdPaths(config, pircdSettings(config));

function startPircd(): ChildProcess {
  const p = spawn(process.execPath, ["--experimental-transform-types", "--no-warnings", join(SRC, "pircd-cli.ts")], { env: { PATH: process.env.PATH!, HOME: process.env.HOME!, PIRC_CONFIG: config }, stdio: "ignore" });
  procs.push(p);
  return p;
}

// A pi over the local link, at version 2, speaking frames by hand.
async function fakePi(instanceId: string) {
  const socket = await connectWhenUp();
  const got: PircdFrame[] = [];
  readFrames(socket, decodePircd, (f) => {
    got.push(f);
    if (f.kind.case === "ping") send({ case: "pong", value: { id: f.kind.value.id } });
  }, () => {});
  const send = (kind: PiFrameKind) => socket.write(encodePi(kind));
  send({ case: "hello", value: { minVersion: 1, maxVersion: 2, instanceId, extensionVersion: "test", pid: process.pid } });
  const welcome = await until(`${instanceId} welcomed`, () => got.find((f) => f.kind.case === "welcome"));
  assert.equal(welcome.kind.case === "welcome" && welcome.kind.value.version, 2);
  const announce = (sessionId: string, name: string, extra: Partial<{ notice: { number: bigint; text: string }; latestMessage: { fromUser: boolean; text: string } }> = {}, pushed = 0n) =>
    send({ case: "announce", value: { sessionId, announcement: toBinary(SessionAnnouncementSchema, create(SessionAnnouncementSchema, { name, cwd: "/work", ...extra })), pushed } });
  const broadcast = (sessionId: string, text: string) =>
    send({ case: "broadcast", value: { sessionId, message: toBinary(SessionMessageSchema, create(SessionMessageSchema, { body: { case: "event", value: { seq: 1n, body: { case: "assistantDelta", value: { body: { case: "text", value: text } } } } } })) } });
  return { socket, got, send, announce, broadcast, welcome: welcome.kind.value as { instanceId: string } };
}

async function connectWhenUp(): Promise<Socket> {
  const deadline = Date.now() + 15_000;
  for (;;) {
    const s = await new Promise<Socket | undefined>((resolve) => {
      const c = connect(readRecord(join(paths.stateDir, PID_FILE))?.socket || paths.socket);
      c.once("connect", () => resolve(c));
      c.once("error", () => resolve(undefined));
    });
    if (s) return s;
    if (Date.now() > deadline) throw new Error("pircd did not listen");
    await new Promise((r) => setTimeout(r, 50));
  }
}

const channel = (d: ReturnType<typeof device>, instanceId: string) => kitChannel(noise, d, instanceId, v2);

const texts = (c: ChannelClient) =>
  c.sessions().flatMap((s) => ("message" in s && s.message.body.case === "event" && s.message.body.value.body.case === "assistantDelta" ? [`${s.instanceId}/${s.sessionId} ${s.message.body.value.body.value.body.value}`] : []));

test("pircd carries several pis in one channel per client, with watches, scoped channels and the keep", async () => {
  let pircd = startPircd();
  const a = await fakePi("pi-a");
  const b = await fakePi("pi-b");
  const host = a.welcome.instanceId;
  await until("carried", () => a.got.some((f) => f.kind.case === "relay" && f.kind.value.mode === RelayMode.CARRIED && f.kind.value.state === "ready"));
  a.announce("s-a", "first", { notice: { number: 5n, text: "done" }, latestMessage: { fromUser: false, text: "done" } });
  b.announce("s-b", "second");

  // The list: both sessions, each under its pi's instance, announced by the host endpoint.
  const alicedev = device("alice");
  await alicedev.ready();
  alicedev.conn.send(create(FrameSchema, { body: { case: "subscribeSessions", value: {} } }));
  const entries = () => alicedev.frames.flatMap((f) => (f.body.case === "sessionList" ? f.body.value.sessions : f.body.case === "sessionUpdated" && f.body.value.entry ? [f.body.value.entry] : []));
  await until("both sessions listed", () => new Set(entries().map((e) => e.session?.instanceId)).size === 2);
  assert.ok(entries().every((e) => e.hostInstanceId === host), "announced by pircd");
  // The notice was pushed once, and the pi told.
  await until("pushed told", () => a.got.some((f) => f.kind.case === "pushed" && f.kind.value.number === 5n));
  // The same notice announced again is not pushed again.
  a.announce("s-a", "first", { notice: { number: 5n, text: "done" }, latestMessage: { fromUser: false, text: "done" } });
  const updates = () => alicedev.frames.filter((f) => f.body.case === "sessionUpdated" && f.body.value.entry?.session?.sessionId === "s-a").length;
  const seen = updates();
  await until("the second announcement", () => updates() > seen);
  assert.equal(a.got.filter((f) => f.kind.case === "pushed").length, 1, "pushed once");

  // One channel to pircd: both announcements, no broadcasts until watched.
  const ch = await channel(alicedev, host);
  await ch.wait("both announcements", () => ch.client.sessions().filter((s) => "announcement" in s).length >= 2);
  assert.deepEqual(new Set(ch.client.sessions().filter((s) => "announcement" in s).map((s) => `${s.instanceId}/${s.sessionId}`)), new Set(["pi-a/s-a", "pi-b/s-b"]));
  // Passed on as the pi sent it, its latest message too.
  const first = ch.client.sessions().find((s) => "announcement" in s && s.sessionId === "s-a");
  assert.equal(first && "announcement" in first ? first.announcement.latestMessage?.text : undefined, "done");
  a.broadcast("s-a", "unwatched");
  ch.client.watch("pi-a", "s-a");
  await new Promise((r) => setTimeout(r, 200));
  a.broadcast("s-a", "watched");
  b.broadcast("s-b", "not watched");
  await ch.wait("the watched broadcast", () => texts(ch.client).length > 0);
  await new Promise((r) => setTimeout(r, 200));
  await ch.pump();
  assert.deepEqual(texts(ch.client), ["pi-a/s-a watched"]);
  ch.client.watch("pi-a", "s-a", false);
  ch.client.watch("pi-b", "s-b");
  await new Promise((r) => setTimeout(r, 200));
  a.broadcast("s-a", "after unwatch");
  b.broadcast("s-b", "now watched");
  await ch.wait("b's broadcast", () => texts(ch.client).length > 1);
  await new Promise((r) => setTimeout(r, 200));
  await ch.pump();
  assert.deepEqual(texts(ch.client), ["pi-a/s-a watched", "pi-b/s-b now watched"]);

  // A request goes to the pi named, and its answer back.
  ch.client.request("s-b", create(SessionMessageSchema, { requestId: "r1", body: { case: "statsRequest", value: { requestId: "r1" } } }), "pi-b");
  const req = await until("the request at pi b", () => b.got.find((f) => f.kind.case === "request"));
  assert.ok(!a.got.some((f) => f.kind.case === "request"));
  const r = req.kind.value as { id: bigint; sessionId: string };
  assert.equal(r.sessionId, "s-b");
  b.send({ case: "reply", value: { id: r.id, message: toBinary(SessionMessageSchema, create(SessionMessageSchema, { body: { case: "accepted", value: { requestId: "r1" } } })) } });
  await ch.wait("the answer", () => ch.client.sessions().some((s) => "message" in s && s.message.body.case === "accepted"));
  // A request naming no pi on pircd's own channel is SESSION_GONE.
  ch.client.request("s-b", create(SessionMessageSchema, { requestId: "r2", body: { case: "statsRequest", value: { requestId: "r2" } } }));
  await ch.wait("SESSION_GONE", () => ch.client.sessions().some((s) => "message" in s && s.message.body.case === "error" && s.message.body.value.code === ErrorCode.SESSION_GONE));
  // A ninth watch ends the channel.
  const many = await channel(alicedev, host);
  for (let i = 0; i < 9; i++) many.client.watch("pi-a", `w${i}`);
  await until("the ninth watch refused", () => many.closed()?.code === ErrorCode.INVALID);

  // An older client opens by pi a's instance: scoped to it, streaming without a watch.
  const old = await channel(alicedev, "pi-a");
  await old.wait("a's announcement", () => old.client.sessions().some((s) => "announcement" in s));
  a.broadcast("s-a", "to the old client");
  b.broadcast("s-b", "not to the old client");
  await old.wait("a's broadcast", () => texts(old.client).length > 0);
  await new Promise((r) => setTimeout(r, 200));
  await old.pump();
  assert.ok(old.client.sessions().every((s) => s.instanceId === "pi-a"), "only pi a's sessions");
  assert.deepEqual(texts(old.client), ["pi-a/s-a to the old client"]);

  // Pi a goes: its session ends, and the older client's channel to it closes.
  a.socket.destroy();
  await until("s-a ended", () => alicedev.frames.some((f) => f.body.case === "sessionEnded" && f.body.value.session?.sessionId === "s-a"), 10_000);
  await until("the scoped channel closed", () => old.closed());

  // pircd restarts: b's session stays listed, b announces it to the new one.
  const ended = () => alicedev.frames.filter((f) => f.body.case === "sessionEnded" && f.body.value.session?.sessionId === "s-b").length;
  pircd.kill("SIGTERM");
  await until("b told to reconnect", () => b.got.some((f) => f.kind.case === "stop"));
  await until("pircd exited", () => pircd.exitCode !== null || pircd.signalCode !== null);
  pircd = startPircd();
  const b2 = await fakePi("pi-b");
  b2.announce("s-b", "second");
  const before = alicedev.frames.length;
  await until("s-b announced again", () => alicedev.frames.slice(before).some((f) => f.body.case === "sessionUpdated" && f.body.value.entry?.session?.sessionId === "s-b"));
  // The new pircd's request IDs never meet the old one's: a pi's late
  // reply to the pircd before cannot answer another request.
  const after = await channel(alicedev, host);
  after.client.request("s-b", create(SessionMessageSchema, { requestId: "r3", body: { case: "statsRequest", value: { requestId: "r3" } } }), "pi-b");
  const req2 = await until("the request at pi b, from the new pircd", () => b2.got.find((f) => f.kind.case === "request"));
  assert.ok((req2.kind.value as { id: bigint }).id > r.id, "a request ID of the pircd before is not used again");
  await new Promise((r) => setTimeout(r, 11_000));
  assert.equal(ended(), 0, "s-b never left the list");

  // The last pi leaves: pircd logs out, and s-b ends at once.
  b2.socket.destroy();
  await until("s-b ended by the logout", () => ended() > 0, 10_000);
  await until("pircd exited", () => pircd.exitCode !== null || pircd.signalCode !== null);
});
