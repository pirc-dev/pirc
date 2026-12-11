// End to end, pircd on a self-hosted relay beside the pis (docs/design.md,
// section 4, "On a self-hosted relay"): the Go relay, pircd run as the
// launcher's service runs it, and two real pis (in tmux, with the
// extension and a fake model) of the same computer, pircd's setting left
// at its default. The pis keep their own connections; a test client lists
// the three sessions, prompts a pi and gets its reply, opens a new pi
// beside it, and starts an agent through pircd's starts_agents session. A
// pi quitting ends only its session; pircd restarting ends and brings
// back only its own, and launches again.
//
//   node --experimental-transform-types --no-warnings extension/test/selfhosted-pircd-e2e.ts
//
// Needs go, tmux and pi on PATH. The background tmux server is its own
// (the person's default one is in its folder, through TMUX_TMPDIR).
// Leaves nothing running.
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { FrameSchema, SessionAnnouncementSchema, SessionMessageSchema, type Frame, type SessionAnnouncement, type SessionMessage, type SessionRef } from "@pirc/protocol";
import { loadOrCreateKey, RelayConnection } from "@pirc/relay-client";

import { Harness, repo, sleep, startPi, startRelay, step, type Pi } from "../../test/harness.ts";
import { onPath } from "../src/launch.ts";
import * as service from "../src/service.ts";

const h = new Harness();
const T = h.dir;
const relay = await startRelay(h);
const hostToken = relay.cmd("add-host", "--label", "e2e-selfhosted-pircd");
const clientToken = relay.cmd("add-client", "--label", "e2e-client");

// The person's default tmux server: one in this test's folder, under /tmp
// for a socket path short enough.
const tmuxDir = mkdtempSync("/tmp/pirc-shp-");
const socket = join(tmuxDir, `tmux-${process.getuid!()}`, "default");
const tmux = (...args: string[]) => execFileSync("tmux", ["-S", socket, ...args], { encoding: "utf8" });
h.onCleanup(() => {
  if (existsSync(socket)) {
    let running = true;
    try {
      execFileSync("tmux", ["-S", socket, "has-session"], { stdio: "ignore" });
    } catch {
      running = false;
    }
    if (running) tmux("kill-server");
  }
  rmSync(tmuxDir, { recursive: true, force: true });
});

const agentDir = join(T, "agent");
mkdirSync(agentDir);
// PiRC from source as a package, so the agent pircd starts loads it.
writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ packages: [join(repo, "extension")], defaultProvider: "fake", defaultModel: "fake-1", radiusIntroShown: true }));
const work = join(T, "work");
mkdirSync(work);
const config = join(T, "host.json");
const piCmd = [realpathSync(onPath("pi", process.env.PATH)!)];
const noRex = `unix://${T}/no-rex.sock`;
// One computer: one host key, shared by pircd and the pis. "pircd" is not
// set: its default.
writeFileSync(
  config,
  JSON.stringify({
    relay: relay.url,
    label: "e2e-selfhosted-pircd",
    keyFile: join(T, "host.key"),
    launcher: true,
    pircdStateDir: join(T, "state"),
    pircdSocketDir: join(T, "run"),
    launcherService: {
      pi: piCmd,
      path: process.env.PATH,
      env: { PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1", PIRC_CONFIG: config, PIRC_LOG: join(T, "agent.log"), PIRC_SERVICE_MANAGER: "none", TMUX_TMPDIR: tmuxDir, REX_SERVER: noRex },
      source: "",
      autoUpdate: false,
    },
  }),
);

// pircd as the launcher's service runs it.
function startPircd(): { proc: ChildProcess; exited: Promise<number | null> } {
  const s = JSON.parse(readFileSync(config, "utf8")).launcherService;
  const [cmd, ...args] = service.serviceCommand(join(repo, "extension", "src"));
  const proc = spawn(cmd!, args, {
    env: { ...service.serviceEnv({ config, service: s }), HOME: process.env.HOME!, PIRC_TOKEN: hostToken },
    stdio: ["ignore", "ignore", "ignore"],
    detached: true,
    cwd: process.env.HOME,
  });
  h.onCleanup(() => {
    if (proc.exitCode === null) proc.kill("SIGKILL");
  });
  return { proc, exited: new Promise((res) => proc.once("exit", (c) => res(c))) };
}
const pircdLog = () => {
  try {
    const d = join(T, "state");
    return readdirSync(d).map((x) => readFileSync(join(d, x, "pircd.log"), "utf8")).join("");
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
function drain(): void {
  for (const f of frames.splice(0)) {
    const entries = f.body.case === "sessionList" ? f.body.value.sessions : f.body.case === "sessionUpdated" ? [f.body.value.entry!] : [];
    for (const e of entries) {
      seen.set(`${e.session!.instanceId}/${e.session!.sessionId}`, { ref: e.session!, ann: fromBinary(SessionAnnouncementSchema, e.payload) });
      ended.delete(`${e.session!.instanceId}/${e.session!.sessionId}`);
    }
    if (f.body.case === "sessionEnded") ended.add(`${f.body.value.session!.instanceId}/${f.body.value.session!.sessionId}`);
    if (f.body.case === "routed") replies.push(fromBinary(SessionMessageSchema, f.body.value.payload));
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
const attach = (ref: SessionRef) => assert.ok(client.send(create(FrameSchema, { body: { case: "attach", value: { session: ref } } })));
const reply = (id: string, ms?: number) => until(`the reply to ${id}`, () => replies.find((r) => (r.body.value as { requestId?: string } | undefined)?.requestId === id), ms);
const windows = (pi: Pi) => execFileSync("tmux", ["-L", pi.tmuxSession, "list-windows", "-a", "-F", "#{window_name}"], { encoding: "utf8" }).trim().split("\n");

let code = 1;
try {
  step("pircd, as the launcher's service, beside two pis of the same computer");
  let pircd = startPircd();
  client.start();
  await until("the client ready", () => client.current.kind === "ready");
  assert.ok(client.send(create(FrameSchema, { body: { case: "subscribeSessions", value: {} } })));
  const own = await until("pircd's session", () => live().find((x) => x.ann.startsAgents), 30_000);
  const env = { PIRC_SERVICE_MANAGER: "none", TMUX_TMPDIR: tmuxDir };
  const pi1 = await startPi(h, undefined, "", "pi1", [], { config, env, asPackage: true });
  const pi2 = await startPi(h, undefined, "", "pi2", [], { config, env, asPackage: true });
  const pis = await until("both pis' sessions", () => {
    const l = live().filter((x) => !x.ann.startsAgents);
    return l.length === 2 && l;
  }, 60_000);
  assert.equal(new Set(pis.map((x) => x.ref.instanceId)).size, 2, "each pi its own instance");
  for (const p of pis) assert.notEqual(p.ref.instanceId, own.ref.instanceId);
  assert.ok(!existsSync(join(T, "run")) || readdirSync(join(T, "run")).every((d) => !existsSync(join(T, "run", d, "pircd.sock"))), "no pircd socket: the pis connect directly");
  // Which session is pi1's: its folder.
  const s1 = pis.find((x) => x.ann.cwd === pi1.work)!;
  const s2 = pis.find((x) => x.ann.cwd === pi2.work)!;
  assert.ok(s1 && s2, "a session per pi");
  assert.ok(s1.ann.requests.includes("launch"), "a pi launches beside itself");

  step("a client prompts a pi and gets its reply");
  attach(s1.ref);
  await sleep(200);
  send(s1.ref, create(SessionMessageSchema, { body: { case: "prompt", value: { requestId: "p1", text: "hello" } } }));
  assert.equal((await reply("p1")).body.case, "accepted");
  await until("pi1's model asked", () => pi1.modelRequests.length > 0);
  await until("the reply's text", () =>
    replies.some((r) => r.body.case === "event" && JSON.stringify(r.body.value, (_k, v) => (typeof v === "bigint" ? String(v) : v)).includes("fake model")),
  );

  step("a new pi beside pi1, in its tmux session");
  send(s1.ref, create(SessionMessageSchema, { body: { case: "launch", value: { requestId: "launch-1", cwd: work, name: "beside" } } }));
  assert.equal((await reply("launch-1", 30_000)).body.case, "accepted");
  const beside = await until("the pi beside", () => live().find((x) => x.ann.launchId === "launch-1"), 60_000).catch((e) => {
    const w = execFileSync("tmux", ["-L", pi1.tmuxSession, "list-windows", "-a", "-F", "#{session_name}:#{window_index} #{window_name} #{pane_dead} #{pane_current_command}"], { encoding: "utf8" });
    console.error(w, readFileSync(pi1.logFile, "utf8").slice(-3000));
    for (const line of w.trim().split("\n")) console.error(execFileSync("tmux", ["-L", pi1.tmuxSession, "capture-pane", "-p", "-t", line.split(" ")[0]!], { encoding: "utf8" }).slice(-1500));
    throw e;
  });
  assert.equal(beside.ann.cwd, work);
  assert.ok(windows(pi1).includes("beside"), windows(pi1).join(","));

  step("an agent through pircd's starts_agents session, in tmux session pirc");
  attach(own.ref);
  await sleep(200);
  send(own.ref, create(SessionMessageSchema, { body: { case: "launch", value: { requestId: "launch-2", cwd: work, name: "by pircd" } } }));
  assert.equal((await reply("launch-2", 30_000)).body.case, "accepted");
  await until("pircd's agent", () => live().find((x) => x.ann.launchId === "launch-2"), 60_000);
  assert.deepEqual(tmux("list-windows", "-t", "=pirc", "-F", "#{window_name}").trim().split("\n"), ["by pircd"]);

  step("pi2 quits: only its session ends");
  pi2.keys("C-c");
  await sleep(200);
  pi2.keys("C-d");
  await until("pi2's session ended", () => ended.has(key(s2.ref)), 15_000);
  assert.ok(!ended.has(key(s1.ref)) && !ended.has(key(own.ref)));

  step("pircd restarts: only its own session goes and comes back, and it launches again");
  pircd.proc.kill("SIGTERM");
  assert.equal(await Promise.race([pircd.exited, sleep(10_000).then(() => "still running")]), 0);
  await until("pircd's session ended", () => ended.has(key(own.ref)), 10_000);
  pircd = startPircd();
  const again = await until("pircd's session back", () => live().find((x) => x.ann.startsAgents), 30_000);
  assert.equal(again.ref.instanceId, own.ref.instanceId, "pircd's instance kept");
  assert.ok(!ended.has(key(s1.ref)), "pi1's session stayed");
  attach(again.ref);
  await sleep(200);
  send(again.ref, create(SessionMessageSchema, { body: { case: "launch", value: { requestId: "launch-3", cwd: work, name: "after restart" } } }));
  assert.equal((await reply("launch-3", 30_000)).body.case, "accepted");
  await until("the agent after the restart", () => live().find((x) => x.ann.launchId === "launch-3"), 60_000);
  // pi1 still answers.
  send(s1.ref, create(SessionMessageSchema, { body: { case: "prompt", value: { requestId: "p2", text: "still there?" } } }));
  assert.equal((await reply("p2")).body.case, "accepted");
  await until("pi1's model asked again", () => pi1.modelRequests.length > 1);

  step("the launcher turned off: pircd ends its session and exits 0");
  const f = JSON.parse(readFileSync(config, "utf8"));
  writeFileSync(config, JSON.stringify({ ...f, launcher: false }));
  assert.equal(await Promise.race([pircd.exited, sleep(20_000).then(() => "still running")]), 0);
  await until("pircd's session ended again", () => ended.has(key(again.ref)), 10_000);
  console.log("ok: pircd on a self-hosted relay beside its pis");
  code = 0;
} catch (e) {
  console.error(e);
} finally {
  await h.close();
  process.exit(code);
}
