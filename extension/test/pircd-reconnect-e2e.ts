// End to end, pircd losing the relay as a laptop does: two real pis (in
// tmux, with the extension and a fake model) carried by a real pircd, the
// Go relay behind a proxy the test controls. The connection is cut, the
// relay refuses connections for a while, the proxy stalls (no pong), the
// relay restarts, and pircd and its pis are stopped (SIGSTOP) past the
// relay's ping, as a sleeping computer is. After each, with nothing done
// by the pis, pircd is back on the relay, carrying the same pis, their
// sessions are listed, and a client's new channel prompts both.
//
//   node --experimental-transform-types --no-warnings extension/test/pircd-reconnect-e2e.ts
//
// Needs go, tmux and pi on PATH. Leaves nothing running. About five minutes.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer, connect, type Server, type Socket } from "node:net";
import { join } from "node:path";

import { create } from "@bufbuild/protobuf";
import { load as loadNoise } from "@pirc/e2e/noise";
import { SessionMessageSchema } from "@pirc/protocol";
import { FrameSchema, type SessionEntry } from "@pirc/protocol/v1alpha2";
import type { OpenSocket } from "@pirc/relay-client/hosted";
import { wsSocket } from "@pirc/relay-client/hosted-ws";

import { freePort, Harness, sleep, startHostedRelay, startPi, step as say } from "../../test/harness.ts";
import { pircdSettings } from "../src/config.ts";
import { PID_FILE, pircdPaths, readRecord } from "../src/pircd/files.ts";
import { accountFolder, computer, phone, alice, v1, version } from "./account-fixture.ts";
import { channel, device, signUp, until } from "./hosted-kit.ts";

const h = new Harness();
const stops: { stop(): void }[] = [];
const stopped: number[] = [];
const done = async (code: number) => {
  for (const pid of stopped) {
    try {
      process.kill(pid, "SIGCONT");
    } catch {
      // Gone.
    }
  }
  for (const s of stops) s.stop();
  await h.close();
  process.exit(code);
};
process.once("SIGINT", () => void done(130));

const noise = await loadNoise();
const v2 = version(2n, [phone, computer, alice]);

// A TCP proxy in front of the relay: passes, cuts, refuses or stalls.
class Proxy {
  private server?: Server;
  private readonly pairs = new Set<[Socket, Socket]>();
  stalled = false;
  constructor(
    readonly port: number,
    private target: number,
  ) {}
  async listen(): Promise<void> {
    const server = createServer((inbound) => {
      const out = connect(this.target, "127.0.0.1");
      const pair: [Socket, Socket] = [inbound, out];
      this.pairs.add(pair);
      // While stalled, nothing passes either way, not even a close: a
      // network that went quiet.
      const end = () => {
        if (this.stalled) return;
        this.pairs.delete(pair);
        inbound.destroy();
        out.destroy();
      };
      inbound.on("data", (b) => void (this.stalled || out.write(b)));
      out.on("data", (b) => void (this.stalled || inbound.write(b)));
      for (const s of pair) {
        s.on("error", end);
        s.on("close", end);
      }
    });
    await new Promise<void>((r) => server.listen(this.port, "127.0.0.1", r));
    this.server = server;
  }
  // What the relay sends waits (TCP holds it) until held is set false: a
  // slow way down, pircd's frames still reaching the relay.
  set held(on: boolean) {
    for (const [, out] of this.pairs) {
      if (on) out.pause();
      else out.resume();
    }
  }
  cut(): void {
    for (const [a, b] of [...this.pairs]) {
      a.destroy();
      b.destroy();
    }
  }
  // Closed: every connection refused until listen().
  async close(): Promise<void> {
    const s = this.server;
    this.server = undefined;
    this.cut();
    await new Promise((r) => s?.close(r));
  }
  stop(): void {
    void this.close();
  }
}

try {
  say("pircd carries two pis through a proxy in front of the relay");
  const relayPort = await freePort();
  const proxy = new Proxy(await freePort(), relayPort);
  const origin = `ws://127.0.0.1:${proxy.port}`;
  let relay = await startHostedRelay(h, undefined, { port: relayPort, origin });
  await proxy.listen();
  stops.push(proxy);
  // The test's own devices reach the relay directly, past the proxy.
  const direct: OpenSocket = (url, on) => wsSocket(url.replace(`:${proxy.port}/`, `:${relayPort}/`), on);
  const phoneDev = await signUp(origin, v2, direct);
  stops.push(phoneDev.conn);

  const { config: folder } = accountFolder([{ counter: 1n, bytes: v1 }, { counter: 2n, bytes: v2 }], origin);
  const config = join(folder, "host.json");
  writeFileSync(config, JSON.stringify({ pircd: true, pircdIdleSeconds: 3, pircdSocketDir: join(folder, "run"), pircdStateDir: join(folder, "state"), label: "pircd-reconnect" }));
  const paths = pircdPaths(config, pircdSettings(config));
  const pircdPid = () => readRecord(join(paths.stateDir, PID_FILE))?.pid;
  const log = () => {
    try {
      return readFileSync(join(paths.stateDir, "pircd.log"), "utf8");
    } catch {
      return "";
    }
  };
  const env = { PIRC_SERVICE_MANAGER: "none" };
  const pi1 = await startPi(h, undefined, "", "pi1", [], { config, env });
  const pi2 = await startPi(h, undefined, "", "pi2", [], { config, env });
  const pis = [pi1, pi2];

  const a = device(origin, "alice", undefined, direct);
  stops.push(a.conn);
  await a.ready();
  a.conn.send(create(FrameSchema, { body: { case: "subscribeSessions", value: {} } }));
  const entries = () => {
    const live = new Map<string, SessionEntry>();
    for (const f of a.frames) {
      if (f.body.case === "sessionList") {
        live.clear();
        for (const e of f.body.value.sessions) live.set(e.session!.sessionId, e);
      }
      if (f.body.case === "sessionUpdated" && f.body.value.entry) live.set(f.body.value.entry.session!.sessionId, f.body.value.entry);
      if (f.body.case === "sessionEnded") live.delete(f.body.value.session!.sessionId);
    }
    return [...live.values()].filter((e) => e.hostInstanceId && !e.session!.sessionId.startsWith("pircd-"));
  };
  const two = await until("both pis' sessions listed by pircd", () => entries().length === 2 && entries(), 30_000).catch((err) => {
    console.error(log(), pi1.screen());
    throw err;
  });
  const host = two[0].hostInstanceId;
  const sessions = two.map((e) => ({ sessionId: e.session!.sessionId, instanceId: e.session!.instanceId }));
  const pid = pircdPid()!;
  const readies = () => log().split("\n").filter((l) => l.endsWith(" relay ready")).length;
  // pi's own processes, as pircd logged them.
  const piPids = () => [...new Set([...log().matchAll(/\(PiRC [^,]+, pid (\d+)\) connected/g)].map((m) => Number(m[1])))];

  let n = 0;
  // Back on the relay, carrying the same pis, with nothing done by them;
  // a client's new channel reaches both.
  const recovered = async (what: string, readyBefore: number) => {
    await until(`${what}: pircd ready again`, () => readies() > readyBefore, 120_000).catch((err) => {
      console.error(log());
      throw err;
    });
    await until(`${what}: both sessions listed`, () => {
      const e = entries();
      return e.length === 2 && e.every((x) => x.hostInstanceId === host);
    }, 30_000);
    assert.equal(pircdPid(), pid, `${what}: the same pircd`);
    assert.ok(!/ left \(/.test(log()), `${what}: no pi left pircd`);
    // A client connecting now (channel IDs start again with a restarted relay).
    const b = device(origin, "alice", undefined, direct);
    stops.push(b.conn);
    await b.ready();
    const ch = await channel(noise, b, host, v2);
    for (const [i, s] of sessions.entries()) {
      const id = `r${++n}`;
      // Which pi runs which session is not known here: both together.
      const asked = () => pis.reduce((t, p) => t + p.modelRequests.length, 0);
      const before = asked();
      ch.client.request(s.sessionId, create(SessionMessageSchema, { requestId: id, body: { case: "prompt", value: { requestId: id, text: `after ${what}` } } }), s.instanceId);
      await ch.wait(`${what}: ${id} accepted`, () => ch.client.sessions().some((m) => "message" in m && m.message.body.case === "accepted" && m.message.body.value.requestId === id), 30_000);
      await until(`${what}: session ${i + 1}'s pi prompted`, () => asked() > before, 30_000);
    }
    b.conn.stop();
    say(`  ${what}: recovered`);
  };

  await recovered("the start", 0);

  say("a client closes its channel as pircd streams to it");
  {
    const b = device(origin, "alice", undefined, direct);
    stops.push(b.conn);
    await b.ready();
    const ch = await channel(noise, b, host, v2);
    const [s] = sessions;
    ch.client.watch(s.instanceId, s.sessionId);
    ch.client.request(s.sessionId, create(SessionMessageSchema, { requestId: "slow", body: { case: "prompt", value: { requestId: "slow", text: "slow" } } }), s.instanceId);
    await ch.wait("the stream started", () => ch.client.sessions().some((e) => e.sessionId === s.sessionId && "message" in e && e.message.body.case === "event"), 30_000);
    // The client keeps up, counting what it gets, so pircd's window is open.
    await ch.wait("a second's stream", () => false as const, 1_000).catch(() => {});
    // The relay's close takes a while to reach pircd, which streams on.
    proxy.held = true;
    b.conn.send(create(FrameSchema, { body: { case: "closeChannel", value: { channelId: ch.id(), code: 0 } } }));
    await sleep(1_500);
    proxy.held = false;
    await until("pircd said what happened", () => /relay: \d+ messages? of ours reached a channel already closed/.test(log()), 10_000).catch((err) => {
      console.error(log());
      throw err;
    });
    assert.ok(!/relay: no such channel/.test(log()), "no bare relay error");
    b.conn.stop();
    // The slow reply ends (20 seconds) before the next prompts.
    await sleep(20_000);
  }

  say("the connection is cut");
  let r = readies();
  proxy.cut();
  await recovered("a cut", r);

  say("the relay refuses connections for 20 seconds");
  r = readies();
  await proxy.close();
  await sleep(20_000);
  assert.ok(/relay offline: .*ECONNREFUSED/.test(log()), "ECONNREFUSED logged");
  await proxy.listen();
  await recovered("refused connections", r);

  say("the network stalls: no pong, nothing closes");
  r = readies();
  proxy.stalled = true;
  await until("pircd noticed", () => /relay offline: relay stopped answering/.test(log()), 90_000).catch((err) => {
    console.error(log());
    throw err;
  });
  proxy.cut();
  proxy.stalled = false;
  await recovered("a stall", r);

  say("the relay restarts");
  r = readies();
  await relay.kill();
  await sleep(2_000);
  relay = await startHostedRelay(h, relay.bin, { port: relayPort, origin });
  // The client lost the relay too: it logs in again and asks for the list afresh.
  await until("the client back", () => a.conn.current.kind === "ready", 30_000);
  a.conn.send(create(FrameSchema, { body: { case: "subscribeSessions", value: {} } }));
  await recovered("a relay restart", r);

  say("the computer sleeps: pircd and the pis stopped past the relay's ping");
  r = readies();
  const asleep = log().length;
  // As a computer sleeps, everything stops: each pi's tmux server first,
  // which would otherwise continue its pane's stopped process.
  const tmuxes = pis.map((p) => Number(execFileSync("tmux", ["-L", p.tmuxSession, "display-message", "-p", "#{pid}"], { encoding: "utf8" }).trim()));
  const all = [...tmuxes, pid, ...piPids()];
  assert.equal(all.length, 5, "two tmux servers, pircd and two pis");
  for (const p of all) {
    process.kill(p, "SIGSTOP");
    stopped.push(p);
  }
  await sleep(1_000);
  for (const p of all) assert.match(execFileSync("ps", ["-o", "stat=", "-p", String(p)], { encoding: "utf8" }), /^T/, `pid ${p} stopped`);
  await sleep(70_000);
  // The pis before their tmux servers, as they wake.
  for (const p of [...all].reverse()) {
    try {
      process.kill(p, "SIGCONT");
    } catch (e) {
      console.error(`pid ${p} (pircd ${pid}): ${(e as Error).message}\n${log()}`);
      throw e;
    }
  }
  stopped.length = 0;
  await recovered("a sleep", r);
  assert.match(log().slice(asleep), /relay offline: /, "the relay was lost while asleep");

  for (const pi of pis) {
    pi.keys("C-c");
    await sleep(200);
    pi.keys("C-d");
  }
  await until("pircd exited", () => {
    try {
      process.kill(pid, 0);
      return false;
    } catch {
      return true;
    }
  }, 20_000);
  await done(0);
} catch (e) {
  console.error(e);
  await done(1);
}
