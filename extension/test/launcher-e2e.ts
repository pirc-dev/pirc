// End to end, the launcher (launcher.ts): the Go relay, the built package
// installed in a pi agent folder of its own, the launcher's pi kept by
// ensureLauncher on a tmux server of its own, and a test client that sees
// only a way to start agents, checks a folder, and starts one.
//
//   node --experimental-transform-types extension/test/launcher-e2e.ts
//
// Needs go, tmux and pi on PATH. Leaves nothing running; with
// PIRC_E2E_KEEP=1 it keeps its temporary directory and prints it.
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { ErrorCode, FrameSchema, SessionAnnouncementSchema, SessionMessageSchema, type Frame, type SessionAnnouncement, type SessionMessage, type SessionRef } from "@pirc/protocol";
import { loadOrCreateKey, RelayConnection } from "@pirc/relay-client";

import { Harness, repo, sleep, startRelay, step, withoutRex } from "../../test/harness.ts";
import { ensureLauncher, LAUNCHER_WINDOW, TMUX_SESSION, type LauncherSettings } from "../src/launcher.ts";

const h = new Harness();
const T = h.dir;
const pkg = join(T, "extension");
if (process.env.PIRC_E2E_EXTENSION) cpSync(process.env.PIRC_E2E_EXTENSION, pkg, { recursive: true });
else execFileSync(join(repo, "sh/build.sh"), ["extension", pkg], { cwd: repo, stdio: ["ignore", "ignore", "inherit"] });
assert.ok(existsSync(join(pkg, "launcher.js")), "the package ships launcher.js");

const relay = await startRelay(h);
const hostToken = relay.cmd("add-host", "--label", "e2e-launcher");
const clientToken = relay.cmd("add-client", "--label", "e2e-client");

// pi with PiRC installed as a package, as a person has it, so that the
// agents the launcher starts load it too.
const agentDir = join(T, "agent");
mkdirSync(agentDir);
writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ packages: [pkg], radiusIntroShown: true }));
const config = join(T, "host.json");
// The launcher pi is pircd off's launcher: with pircd on, pircd's own
// session starts agents (docs/design.md, section 4).
writeFileSync(config, JSON.stringify({ relay: relay.url, label: "e2e-launcher", keyFile: join(T, "host.key"), pircd: false }));
const work = join(T, "work");
mkdirSync(work);

// The person's "default" tmux server, here one in this test's folder.
const tmuxDir = join(T, "tmux");
mkdirSync(tmuxDir, { mode: 0o700 });
const socket = join(tmuxDir, `tmux-${process.getuid!()}`, "default");
const tmux = (...args: string[]) => execFileSync("tmux", ["-S", socket, ...args], { encoding: "utf8" });
h.onCleanup(() => {
  if (existsSync(socket)) {
    let running = true;
    try {
      tmux("has-session");
    } catch {
      running = false;
    }
    if (running) tmux("kill-server");
  }
});

const settings: LauncherSettings = {
  pi: ["pi"],
  path: process.env.PATH ?? "/usr/bin:/bin",
  env: { PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1", PIRC_CONFIG: config, PIRC_LOG: join(T, "extension.log") },
  source: pkg,
  autoUpdate: false,
};
const env = { ...withoutRex(process.env), HOME: process.env.HOME, TMUX_TMPDIR: tmuxDir, PIRC_TOKEN: hostToken };

const frames: Frame[] = [];
const client = new RelayConnection({
  url: relay.url,
  role: "client",
  key: loadOrCreateKey(join(T, "client.key")),
  token: clientToken,
  label: "e2e-client",
  software: "pirc-e2e",
  onFrame: (f) => void frames.push(f),
});
h.onCleanup(() => client.stop());

const screen = () => {
  try {
    return tmux("capture-pane", "-p", "-t", `=${TMUX_SESSION}:=${LAUNCHER_WINDOW}`);
  } catch (e) {
    return String(e);
  }
};

// The announcements seen, by session.
const seen = new Map<string, { ref: SessionRef; ann: SessionAnnouncement }>();
function drain(): void {
  for (const f of frames.splice(0)) {
    const entries = f.body.case === "sessionList" ? f.body.value.sessions : f.body.case === "sessionUpdated" ? [f.body.value.entry!] : [];
    for (const e of entries) seen.set(e.session!.sessionId, { ref: e.session!, ann: fromBinary(SessionAnnouncementSchema, e.payload) });
    if (f.body.case === "routed") replies.push(fromBinary(SessionMessageSchema, f.body.value.payload));
  }
}
const replies: SessionMessage[] = [];

async function until<T>(what: string, pick: () => T | undefined, ms = 30_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    drain();
    const v = pick();
    if (v !== undefined) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}\n--- launcher's screen ---\n${screen()}`);
    await sleep(100);
  }
}

function send(ref: SessionRef, m: SessionMessage): void {
  assert.ok(client.send(create(FrameSchema, { body: { case: "routed", value: { session: ref, payload: toBinary(SessionMessageSchema, m) } } })), "send");
}
const reply = (requestId: string) => until(`the reply to ${requestId}`, () => replies.find((r) => (r.body.value as { requestId?: string } | undefined)?.requestId === requestId));

try {
  step("the launcher's window is made in tmux session pirc, once");
  assert.equal(await ensureLauncher(settings, undefined, env), "started");
  assert.equal(await ensureLauncher(settings, undefined, env), "running");

  step("a client sees a way to start agents, not a session to talk to");
  client.start();
  for (let i = 0; i < 100 && client.current.kind !== "ready"; i++) await sleep(100);
  assert.equal(client.current.kind, "ready", JSON.stringify(client.current));
  assert.ok(client.send(create(FrameSchema, { body: { case: "subscribeSessions", value: {} } })));
  const launcher = await until("the launcher's announcement", () => [...seen.values()].find((s) => s.ann.startsAgents), 60_000);
  assert.deepEqual(launcher.ann.requests, ["launch", "check_folder", "list_past_sessions"]);
  assert.equal(launcher.ann.place?.group, TMUX_SESSION);
  assert.equal(launcher.ann.launcherLabel, "new tmux window");
  assert.equal(launcher.ann.launcherDescription, `a window in tmux session ${TMUX_SESSION}`);
  assert.ok(client.send(create(FrameSchema, { body: { case: "attach", value: { session: launcher.ref } } })));
  await sleep(100);

  step("it refuses a prompt, and checks folders as Launch takes them");
  send(launcher.ref, create(SessionMessageSchema, { body: { case: "prompt", value: { requestId: "p1", text: "hello" } } }));
  const refused = await reply("p1");
  assert.equal(refused.body.case === "error" && refused.body.value.code, ErrorCode.INVALID);
  send(launcher.ref, create(SessionMessageSchema, { body: { case: "checkFolder", value: { requestId: "c1", path: work } } }));
  assert.equal((await reply("c1")).body.case, "accepted");
  send(launcher.ref, create(SessionMessageSchema, { body: { case: "checkFolder", value: { requestId: "c2", path: join(work, "missing") } } }));
  const missing = await reply("c2");
  assert.match(missing.body.case === "error" ? missing.body.value.message : "", /no such folder/);

  step("it starts an agent in the folder asked, in tmux session pirc, which announces the launch");
  send(launcher.ref, create(SessionMessageSchema, { body: { case: "launch", value: { requestId: "launch-1", cwd: work, name: "e2e agent" } } }));
  assert.equal((await reply("launch-1")).body.case, "accepted");
  const agent = await until("the new agent", () => [...seen.values()].find((s) => s.ann.launchId === "launch-1"), 60_000);
  assert.equal(agent.ann.startsAgents, false);
  assert.equal(agent.ann.cwd, work);
  assert.equal(agent.ann.place?.group, TMUX_SESSION);
  assert.equal(agent.ann.place?.window, "e2e agent");
  assert.ok(agent.ann.requests.includes("prompt"));

  step("the launcher's window gone, the next look makes it again; the agent goes on");
  tmux("kill-window", "-t", `=${TMUX_SESSION}:=${LAUNCHER_WINDOW}`);
  assert.equal(await ensureLauncher(settings, undefined, env), "started");
  assert.ok(tmux("list-windows", "-t", `=${TMUX_SESSION}`, "-F", "#{window_name}").split("\n").includes("e2e agent"));
  console.log("ok: launcher end to end");
} finally {
  await h.close();
}
