// End to end, the launcher inside pircd on a self-hosted relay (docs/design.md,
// section 4, "pircd", "On a self-hosted relay"): the Go relay, pircd run as
// its service runs it, and a test client that sees the computer's
// starts_agents session, checks a folder, lists past sessions with no pi
// running, and starts an agent in the background tmux session pirc. The
// launcher turned off, pircd ends the session and exits 0.
//
//   node --experimental-transform-types --no-warnings extension/test/selfhosted-launcher-e2e.ts
//
// Needs go, tmux and pi on PATH. Its tmux server is its own (the person's
// default one is in its folder, through TMUX_TMPDIR). Leaves nothing running.
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { ErrorCode, FrameSchema, SessionAnnouncementSchema, SessionMessageSchema, type Frame, type SessionAnnouncement, type SessionMessage, type SessionRef } from "@pirc/protocol";
import { loadOrCreateKey, RelayConnection } from "@pirc/relay-client";

import { Harness, repo, sleep, startRelay, step } from "../../test/harness.ts";
import { onPath } from "../src/launch.ts";
import * as service from "../src/service.ts";

const h = new Harness();
const T = h.dir;
const relay = await startRelay(h);
const hostToken = relay.cmd("add-host", "--label", "e2e-selfhosted");
const clientToken = relay.cmd("add-client", "--label", "e2e-client");

// The person's default tmux server: one in this test's folder, under /tmp
// for a socket path short enough.
const tmuxDir = mkdtempSync("/tmp/pirc-sh-");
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
// PiRC from source as a package, so the agent started loads it.
writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ packages: [join(repo, "extension")], defaultProvider: "fake", defaultModel: "fake-1", radiusIntroShown: true }));
const work = join(T, "work");
mkdirSync(work);
const config = join(T, "host.json");
const piCmd = [realpathSync(onPath("pi", process.env.PATH)!)];
writeFileSync(
  config,
  JSON.stringify({
    relay: relay.url,
    label: "e2e-selfhosted",
    keyFile: join(T, "host.key"),
    pircd: true,
    launcher: true,
    pircdStateDir: join(T, "state"),
    pircdSocketDir: join(T, "run"),
    launcherService: {
      pi: piCmd,
      path: process.env.PATH,
      env: { PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1", PIRC_CONFIG: config, PIRC_TOKEN: hostToken, PIRC_LOG: join(T, "agent.log"), PIRC_SERVICE_MANAGER: "none", TMUX_TMPDIR: tmuxDir, REX_SERVER: `unix://${T}/no-rex.sock` },
      source: "",
      autoUpdate: false,
    },
  }),
);

const s = JSON.parse(readFileSync(config, "utf8")).launcherService;
const [cmd, ...args] = service.serviceCommand(join(repo, "extension", "src"));
const pircd = spawn(cmd!, args, {
  env: { ...service.serviceEnv({ config, service: s }), HOME: process.env.HOME!, PIRC_TOKEN: hostToken },
  stdio: ["ignore", "ignore", "ignore"],
  detached: true,
  cwd: process.env.HOME,
});
const exited = new Promise<number | null>((res) => pircd.once("exit", (c) => res(c)));
h.onCleanup(() => {
  if (pircd.exitCode === null) pircd.kill("SIGKILL");
});
const pircdLog = () => {
  try {
    return readFileSync(join(T, "state", readdirOne(join(T, "state")), "pircd.log"), "utf8");
  } catch {
    return "";
  }
};
function readdirOne(d: string): string {
  return execFileSync("ls", [d], { encoding: "utf8" }).trim().split("\n")[0]!;
}

const frames: Frame[] = [];
const client = new RelayConnection({ url: relay.url, role: "client", key: loadOrCreateKey(join(T, "client.key")), token: clientToken, label: "e2e-client", software: "pirc-e2e", onFrame: (f) => void frames.push(f) });
h.onCleanup(() => client.stop());

const seen = new Map<string, { ref: SessionRef; ann: SessionAnnouncement }>();
const ended = new Set<string>();
const replies: SessionMessage[] = [];
function drain(): void {
  for (const f of frames.splice(0)) {
    const entries = f.body.case === "sessionList" ? f.body.value.sessions : f.body.case === "sessionUpdated" ? [f.body.value.entry!] : [];
    for (const e of entries) seen.set(e.session!.sessionId, { ref: e.session!, ann: fromBinary(SessionAnnouncementSchema, e.payload) });
    if (f.body.case === "sessionEnded") ended.add(f.body.value.session!.sessionId);
    if (f.body.case === "routed") replies.push(fromBinary(SessionMessageSchema, f.body.value.payload));
  }
}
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
const reply = (id: string, ms?: number) => until(`the reply to ${id}`, () => replies.find((r) => (r.body.value as { requestId?: string } | undefined)?.requestId === id), ms);

let code = 1;
try {
  step("pircd, as the launcher's service, offers the computer's starts_agents session");
  client.start();
  await until("the client ready", () => client.current.kind === "ready");
  assert.ok(client.send(create(FrameSchema, { body: { case: "subscribeSessions", value: {} } })));
  const own = await until("pircd's session", () => [...seen.values()].find((x) => x.ann.startsAgents), 30_000);
  assert.match(own.ref.sessionId, /^pircd-/);
  assert.deepEqual(own.ann.requests, ["launch", "check_folder", "list_past_sessions"]);
  assert.equal(own.ann.launcher, "tmux");
  assert.equal(own.ann.launcherDescription, "a window in tmux session pirc");
  assert.ok(client.send(create(FrameSchema, { body: { case: "attach", value: { session: own.ref } } })));
  await sleep(100);

  step("it refuses a prompt, checks folders, and lists past sessions with no pi running");
  send(own.ref, create(SessionMessageSchema, { body: { case: "prompt", value: { requestId: "p1", text: "hello" } } }));
  const refused = await reply("p1");
  assert.equal(refused.body.case === "error" && refused.body.value.code, ErrorCode.INVALID);
  send(own.ref, create(SessionMessageSchema, { body: { case: "checkFolder", value: { requestId: "c1", path: join(work, "missing") } } }));
  const missing = await reply("c1");
  assert.match(missing.body.case === "error" ? missing.body.value.message : "", /no such folder/);
  send(own.ref, create(SessionMessageSchema, { body: { case: "listPastSessions", value: { requestId: "l1", allFolders: true } } }));
  assert.equal((await reply("l1", 30_000)).body.case, "pastSessions");

  step("it starts an agent in tmux session pirc, which announces the launch over its own connection");
  send(own.ref, create(SessionMessageSchema, { body: { case: "launch", value: { requestId: "launch-1", cwd: work, name: "e2e agent" } } }));
  const r = await reply("launch-1", 30_000);
  assert.equal(r.body.case, "accepted", JSON.stringify(r.body));
  const agent = await until("the new agent", () => [...seen.values()].find((x) => x.ann.launchId === "launch-1"), 60_000);
  assert.equal(agent.ann.cwd, work);
  assert.notEqual(agent.ref.instanceId, own.ref.instanceId);
  assert.deepEqual(tmux("list-windows", "-t", "=pirc", "-F", "#{window_name}").trim().split("\n"), ["e2e agent"]);

  step("the launcher turned off: pircd ends its session and exits 0");
  const f = JSON.parse(readFileSync(config, "utf8"));
  writeFileSync(config, JSON.stringify({ ...f, launcher: false }));
  assert.equal(await Promise.race([exited, sleep(20_000).then(() => "still running")]), 0);
  await until("pircd's session ended", () => ended.has(own.ref.sessionId), 10_000);
  console.log("ok: the launcher inside pircd on a self-hosted relay");
  code = 0;
} catch (e) {
  console.error(e);
} finally {
  await h.close();
  process.exit(code);
}
