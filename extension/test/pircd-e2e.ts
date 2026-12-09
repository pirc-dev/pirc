// End to end, pircd: two real pis (in tmux, with the extension and a fake
// model) in one hosted account with pircd on, against the Go relay, and a
// test client. pircd carries both pis on one connection; the client's one
// channel shows both sessions, streams the one it watches, and prompts
// each pi through it; an older client's channel by a pi's instance still
// works; pircd restarting keeps the sessions listed; a pi quitting ends
// its session; the last one quitting logs pircd out. Then a relay that
// takes no host endpoints (built from before them): the pis connect
// directly, beside pircd, which stays to launch.
//
//   node --experimental-transform-types --no-warnings extension/test/pircd-e2e.ts
//
// Needs go, git, tmux and pi on PATH. Leaves nothing running.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { create } from "@bufbuild/protobuf";
import { load as loadNoise } from "@pirc/e2e/noise";
import { SessionMessageSchema } from "@pirc/protocol";
import { FrameSchema, type SessionEntry } from "@pirc/protocol/v1alpha2";

import { Harness, repo, sleep, startHostedRelay, startPi, step as say, type Pi } from "../../test/harness.ts";
import { pircdSettings } from "../src/config.ts";
import { PID_FILE, pircdPaths, readRecord } from "../src/pircd/files.ts";
import { accountFolder, alice, computer, phone, v1, version } from "./account-fixture.ts";
import type { ChannelClient } from "./channel-client.ts";
import { channel, device, signUp, until } from "./hosted-kit.ts";

const h = new Harness();
const stops: { stop(): void }[] = [];
const done = async (code: number) => {
  for (const s of stops) s.stop();
  await h.close();
  process.exit(code);
};
process.once("SIGINT", () => void done(130));

const noise = await loadNoise();
// The last relay before host endpoints.
const OLD_RELAY = "91c623d";
const v2 = version(2n, [phone, computer, alice]);

// pis in an account whose folder they share, pircd on.
async function computerAt(origin: string, tag: string) {
  const { config: folder } = accountFolder([{ counter: 1n, bytes: v1 }, { counter: 2n, bytes: v2 }], origin);
  const config = join(folder, "host.json");
  writeFileSync(config, JSON.stringify({ pircd: true, pircdIdleSeconds: 3, pircdSocketDir: join(folder, "run"), pircdStateDir: join(folder, "state"), label: `pircd-${tag}` }));
  const paths = pircdPaths(config, pircdSettings(config));
  const pircdPid = () => readRecord(join(paths.stateDir, PID_FILE))?.pid;
  const log = () => {
    try {
      return readFileSync(join(paths.stateDir, "pircd.log"), "utf8");
    } catch {
      return "";
    }
  };
  return { config, paths, pircdPid, log };
}

async function step(name: string, fn: () => Promise<void>): Promise<void> {
  say(name);
  await fn();
}

const events = (c: ChannelClient) => c.sessions().filter((s) => "message" in s && s.message.body.case === "event");

async function quit(pi: Pi): Promise<void> {
  pi.keys("C-c");
  await sleep(200);
  pi.keys("C-d");
}

try {
  await step("pircd carries two pis on one connection, one channel per client", async () => {
    const relay = await startHostedRelay(h);
    const phoneDev = await signUp(relay.origin, v2);
    stops.push(phoneDev.conn);
    const c = await computerAt(relay.origin, "new");
    const pi1 = await startPi(h, undefined, "", "pi1", [], { config: c.config });
    const pi2 = await startPi(h, undefined, "", "pi2", [], { config: c.config });

    const a = device(relay.origin, "alice");
    stops.push(a.conn);
    await a.ready();
    a.conn.send(create(FrameSchema, { body: { case: "subscribeSessions", value: {} } }));
    const entries = () => {
      const live = new Map<string, SessionEntry>();
      for (const f of a.frames) {
        if (f.body.case === "sessionList") for (const e of f.body.value.sessions) live.set(e.session!.sessionId, e);
        if (f.body.case === "sessionUpdated" && f.body.value.entry) live.set(f.body.value.entry.session!.sessionId, f.body.value.entry);
        if (f.body.case === "sessionEnded") live.delete(f.body.value.session!.sessionId);
      }
      return [...live.values()];
    };
    const two = await until("both pis' sessions listed by pircd", () => {
      const e = entries();
      return e.length === 2 && e.every((x) => x.hostInstanceId) && e;
    }, 30_000).catch((err) => {
      console.error(c.log(), pi1.screen(), readFileSync(pi1.logFile, "utf8"));
      throw err;
    });
    const host = two[0].hostInstanceId;
    assert.equal(two[1].hostInstanceId, host, "one host endpoint");
    assert.notEqual(two[0].session!.instanceId, two[1].session!.instanceId, "each session under its own pi");
    assert.ok(c.log().includes("pis are carried"));

    // One channel: both announcements; watch one, prompt both.
    const ch = await channel(noise, a, host, v2);
    await ch.wait("both announcements", () => new Set(ch.client.sessions().filter((s) => "announcement" in s).map((s) => s.instanceId)).size === 2);
    // Each pi's session by its instance, as pircd logs where it runs: the
    // list's order is the order the two announced in, which varies.
    const where = (pi: typeof pi1) => new RegExp(`pi ([0-9a-f]+) reports tmux session ${pi.tmuxSession}\\b`).exec(c.log())?.[1];
    await until("pircd logged where each pi runs", () => where(pi1) && where(pi2), 15_000);
    const instanceOf = (pi: typeof pi1) => where(pi)!;
    const [s1, s2] = [pi1, pi2].map((pi) => {
      const e = two.find((x) => x.session!.instanceId === instanceOf(pi));
      assert.ok(e, `${pi.tmuxSession}'s session listed`);
      return { sessionId: e.session!.sessionId, instanceId: e.session!.instanceId };
    });
    ch.client.watch(s1.instanceId, s1.sessionId);
    const prompt = (s: typeof s1, id: string) =>
      ch.client.request(s.sessionId, create(SessionMessageSchema, { requestId: id, body: { case: "prompt", value: { requestId: id, text: `hello ${id}` } } }), s.instanceId);
    prompt(s1, "p1");
    await ch.wait("the watched session's events", () => events(ch.client).some((e) => e.sessionId === s1.sessionId && "message" in e && e.message.body.case === "event" && e.message.body.value.body.case === "workingChanged" && !e.message.body.value.body.value.working), 30_000);
    prompt(s2, "p2");
    await ch.wait("p2 accepted", () => ch.client.sessions().some((m) => "message" in m && m.message.body.case === "accepted" && m.message.body.value.requestId === "p2"), 30_000);
    await until("pi2 replied", () => pi2.modelRequests.length > 0, 30_000);
    await sleep(1500);
    await ch.pump();
    assert.ok(events(ch.client).every((e) => e.sessionId === s1.sessionId), "no events of the unwatched session");
    ch.client.watch(s1.instanceId, s1.sessionId, false);
    ch.client.watch(s2.instanceId, s2.sessionId);
    const before = events(ch.client).length;
    prompt(s2, "p3");
    await ch.wait("the newly watched session's events", () => events(ch.client).slice(before).some((e) => e.sessionId === s2.sessionId), 30_000);
    // History through the channel, from the pi that runs it.
    ch.client.request(s1.sessionId, create(SessionMessageSchema, { requestId: "h1", body: { case: "historyRequest", value: { requestId: "h1" } } }), s1.instanceId);
    await ch.wait("pi1's history", () => ch.client.sessions().some((m) => "message" in m && m.message.body.case === "history" && m.message.body.value.items.length > 0));

    // An older client opens by pi1's instance: routed to pircd, scoped to pi1.
    const old = await channel(noise, a, s1.instanceId, v2);
    await old.wait("pi1's announcement", () => old.client.sessions().some((s) => "announcement" in s));
    old.client.request(s1.sessionId, create(SessionMessageSchema, { requestId: "h2", body: { case: "historyRequest", value: { requestId: "h2" } } }));
    await old.wait("history on the scoped channel", () => old.client.sessions().some((m) => "message" in m && m.message.body.case === "history"));
    assert.ok(old.client.sessions().every((s) => s.instanceId === s1.instanceId));

    // pircd restarts (an update, a crash): neither session leaves the list.
    const endedCount = () => a.frames.filter((f) => f.body.case === "sessionEnded").length;
    const first = c.pircdPid()!;
    process.kill(first, "SIGTERM");
    await until("a new pircd", () => c.pircdPid() && c.pircdPid() !== first, 20_000);
    const mark = a.frames.length;
    await until("both re-announced", () => new Set(a.frames.slice(mark).flatMap((f) => (f.body.case === "sessionUpdated" ? [f.body.value.entry!.session!.sessionId] : []))).size === 2, 20_000);
    await sleep(11_000);
    assert.equal(endedCount(), 0, "no session ended across pircd's restart");
    assert.equal(entries().length, 2);

    // The client reopens and carries on.
    const again = await channel(noise, a, host, v2);
    again.client.watch(s2.instanceId, s2.sessionId);
    again.client.request(s2.sessionId, create(SessionMessageSchema, { requestId: "p4", body: { case: "prompt", value: { requestId: "p4", text: "after the restart" } } }), s2.instanceId);
    await again.wait("events after the restart", () => events(again.client).some((e) => e.sessionId === s2.sessionId), 30_000);

    // pi2 quits: its session ends; pi1's stays.
    await quit(pi2);
    await until("pi2's session ended", () => a.frames.some((f) => f.body.case === "sessionEnded" && f.body.value.session!.sessionId === s2.sessionId), 15_000);
    assert.equal(entries().length, 1);
    // pi1 quits too: pircd idles out and logs out.
    const last = c.pircdPid()!;
    await quit(pi1);
    await until("pi1's session ended", () => entries().length === 0, 15_000);
    await until("pircd exited", () => {
      try {
        process.kill(last, 0);
        return false;
      } catch {
        return true;
      }
    }, 15_000);
    assert.ok(/stopping: no pi is left/.test(c.log()));
  });

  await step("a relay without host endpoints: the pis connect directly beside pircd", async () => {
    // The relay as it was before host endpoints, built from that commit.
    const old = join(h.dir, "old-relay");
    mkdirSync(old);
    execFileSync("sh", ["-c", `git archive ${OLD_RELAY} relay proto buf.yaml buf.gen.yaml sh | tar -x -C "${old}"`], { cwd: repo });
    // Its protocol generated with this tree's tools.
    symlinkSync(join(repo, "node_modules"), join(old, "node_modules"));
    execFileSync(join(repo, "node_modules/.bin/buf"), ["generate"], { cwd: old, stdio: "inherit" });
    const bin = join(h.dir, "old-relay-bin");
    execFileSync("go", ["build", "-tags", "hosted", "-o", bin, "./cmd/pirc-relay"], { cwd: join(old, "relay"), stdio: "inherit" });
    const relay = await startHostedRelay(h, bin);
    const phoneDev = await signUp(relay.origin, v2);
    stops.push(phoneDev.conn);
    const c = await computerAt(relay.origin, "old");
    // The launcher on, which pircd stays for; no item of it installed here.
    writeFileSync(c.config, JSON.stringify({ ...JSON.parse(readFileSync(c.config, "utf8")), launcher: true }));
    const pi1 = await startPi(h, undefined, "", "pi3", [], { config: c.config, env: { PIRC_SERVICE_MANAGER: "none" } });
    const a = device(relay.origin, "alice");
    stops.push(a.conn);
    await a.ready();
    a.conn.send(create(FrameSchema, { body: { case: "subscribeSessions", value: {} } }));
    const listed = () => a.frames.flatMap((f) => (f.body.case === "sessionList" ? f.body.value.sessions : f.body.case === "sessionUpdated" && f.body.value.entry ? [f.body.value.entry] : []));
    const entry = await until("pi3's session, announced by pi3 itself", () => listed().find((e) => !e.session!.sessionId.startsWith("pircd-")), 30_000);
    assert.equal(entry.hostInstanceId, "", "no host endpoint");
    await until("pircd said direct", () => c.log().includes("pis connect directly"), 10_000);
    const ch = await channel(noise, a, entry.session!.instanceId, v2);
    ch.client.request(entry.session!.sessionId, create(SessionMessageSchema, { requestId: "h", body: { case: "historyRequest", value: { requestId: "h" } } }));
    await ch.wait("history from the pi directly", () => ch.client.sessions().some((m) => "message" in m && m.message.body.case === "history"));
    // pircd stays to launch: its starts_agents session, which a client
    // that names no pi asks.
    const own = await until("pircd's own session", () => listed().find((e) => e.session!.sessionId.startsWith("pircd-")), 30_000);
    const och = await channel(noise, a, own.session!.instanceId, v2);
    och.client.request(own.session!.sessionId, create(SessionMessageSchema, { requestId: "c", body: { case: "checkFolder", value: { requestId: "c", path: h.dir } } }));
    await och.wait("the folder checked by pircd", () => och.client.sessions().some((m) => "message" in m && m.message.body.case === "accepted" && m.message.body.value.requestId === "c"));
    await quit(pi1);
  });
  await done(0);
} catch (e) {
  console.error(e);
  await done(1);
}
