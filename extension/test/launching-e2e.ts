// End to end, launching with pircd on (docs/design.md, section 4,
// "Launching"): real pis with PiRC installed as a package, in one hosted
// account, against the Go relay, and a test client.
//
//   1. A client asks a pi's session for a new agent: pircd launches it, in
//      a new window beside that pi in its tmux session, from the pi's
//      report, and the new pi announces the request's ID. Folder checks
//      are pircd's.
//   2. A command of your own: pircd runs it with the request as JSON; its
//      refusal comes back as it said it.
//   3. The launcher on: pircd as its service runs it (PIRC_PIRCD_SERVICE),
//      asks the pi-started pircd to stand down, announces its own
//      starts_agents session, never idles out, and with no pi running
//      lists past sessions through pi's package and launches in the
//      background tmux session pirc, also for an older client, which names
//      no pi. With pircd turned off it runs on, only to launch. Turning the
//      launcher off stops it.
//   4. With PIRC_E2E_SERVICE=1 on Linux: the real systemd user units. The
//      launcher from before pircd is installed and moved into pircd by its
//      own pi; pircd's unit then starts agents with no pi running; both
//      units are removed at the end.
//
//   node --experimental-transform-types --no-warnings extension/test/launching-e2e.ts
//
// Needs go, tmux and pi on PATH. Every tmux server it uses is its own (the
// person's default server is one in its folder, through TMUX_TMPDIR).
// Leaves nothing running.
import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { create } from "@bufbuild/protobuf";
import { load as loadNoise } from "@pirc/e2e/noise";
import { SessionMessageSchema, type SessionAnnouncement, type SessionMessage } from "@pirc/protocol";
import { FrameSchema, type SessionEntry } from "@pirc/protocol/v1alpha2";

import { Harness, noRex, repo, sleep, startHostedRelay, startPi, step as say, type Pi } from "../../test/harness.ts";
import { pircdSettings, updateConfig } from "../src/config.ts";
import { onPath } from "../src/launch.ts";
import { disable as disableOld, enable as enableOld, serviceFile as oldServiceFile } from "../src/launcher.ts";
import { PID_FILE, pircdPaths, readRecord } from "../src/pircd/files.ts";
import { cleanEnv, pircdCommand } from "../src/pircd/link.ts";
import * as service from "../src/service.ts";
import { accountFolder, alice, computer, phone, v1, version } from "./account-fixture.ts";
import { channel, device, signUp, until } from "./hosted-kit.ts";

const h = new Harness();
const children: ChildProcess[] = [];
const stops: { stop(): void }[] = [];
const cleanups: (() => Promise<void> | void)[] = [];
const done = async (code: number) => {
  for (const s of stops) s.stop();
  for (const c of cleanups.reverse()) {
    try {
      await c();
    } catch (e) {
      console.error("cleanup:", e);
      code ||= 1;
    }
  }
  for (const c of children) if (c.exitCode === null) c.kill("SIGKILL");
  // The harness ends the pis' tmux servers, found through TMUX_TMPDIR.
  await h.close();
  rmSync(tmuxDir, { recursive: true, force: true });
  // systemd keeps a removed unit known while its cgroup held the agents'
  // tmux server, which has gone now.
  if (realService) execFileSync("systemctl", ["--user", "daemon-reload"]);
  process.exit(code);
};
process.once("SIGINT", () => void done(130));

const realService = process.env.PIRC_E2E_SERVICE === "1" && process.platform === "linux";
// Every pi here leaves the service manager alone, but in the step that
// tests it for real.
const noService = { PIRC_SERVICE_MANAGER: "none" };
const noise = await loadNoise();
const v2 = version(2n, [phone, computer, alice]);

// The person's default tmux server: one in this test's folder. Nothing
// here may reach a server of the person running the test.
// Short, under /tmp: a socket's path has a small limit.
const tmuxDir = mkdtempSync("/tmp/pirc-lt-");
process.env.TMUX_TMPDIR = tmuxDir;
delete process.env.TMUX;
delete process.env.TMUX_PANE;
// Nor a Rex server of the person's: Rex is named one where none runs, and
// the rex first on PATH answers for no server. pircd keeps nothing of the
// pi's but its settings and PATH (pircd/link.ts, cleanEnv), and Rex finds
// its default server without HOME (on Linux, by the user's ID): without
// this, the pircd a pi starts reaches the person's Rex.
for (const k of Object.keys(process.env)) if (k.startsWith("REX_")) delete process.env[k];
const noRexBin = join(h.dir, "no-rex-bin");
mkdirSync(noRexBin);
writeFileSync(join(noRexBin, "rex"), '#!/bin/sh\necho "no Rex server here: a test" >&2\nexit 1\n');
chmodSync(join(noRexBin, "rex"), 0o755);
process.env.PATH = `${noRexBin}:${process.env.PATH}`;
const defaultSocket = join(tmuxDir, `tmux-${process.getuid!()}`, "default");
const tmuxAt = (socket: string, ...args: string[]) => execFileSync("tmux", ["-S", socket, ...args], { encoding: "utf8" });
cleanups.push(() => {
  if (!existsSync(defaultSocket)) return;
  try {
    execFileSync("tmux", ["-S", defaultSocket, "has-session"], { stdio: "ignore" });
  } catch {
    return;
  }
  tmuxAt(defaultSocket, "kill-server");
});
const piSocket = (pi: Pi) => join(tmuxDir, `tmux-${process.getuid!()}`, pi.tmuxSession);

// No item of the launcher's may be left on this machine, whatever happens.
cleanups.push(() => {
  const left = service.serviceFile(paths.id);
  if (existsSync(left)) throw new Error(`the launcher's item was installed for real and is left at ${left}: remove it`);
});

const relay = await startHostedRelay(h);
const phoneDev = await signUp(relay.origin, v2);
stops.push(phoneDev.conn);
const { config: folder } = accountFolder([{ counter: 1n, bytes: v1 }, { counter: 2n, bytes: v2 }], relay.origin);
const config = join(folder, "host.json");
writeFileSync(config, JSON.stringify({ pircd: true, pircdIdleSeconds: 3, pircdSocketDir: join(folder, "run"), pircdStateDir: join(folder, "state"), label: "launching" }));
const paths = pircdPaths(config, pircdSettings(config));
const pircdPid = () => readRecord(join(paths.stateDir, PID_FILE))?.pid;
const pircdLog = () => {
  try {
    return readFileSync(join(paths.stateDir, "pircd.log"), "utf8");
  } catch {
    return "";
  }
};
const aliveP = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const a = device(relay.origin, "alice");
stops.push(a.conn);
await a.ready();
a.conn.send(create(FrameSchema, { body: { case: "subscribeSessions", value: {} } }));
const entries = () => {
  const live = new Map<string, SessionEntry>();
  for (const f of a.frames) {
    if (f.body.case === "sessionList") for (const e of f.body.value.sessions) live.set(`${e.session!.instanceId}/${e.session!.sessionId}`, e);
    if (f.body.case === "sessionUpdated" && f.body.value.entry) live.set(`${f.body.value.entry.session!.instanceId}/${f.body.value.entry.session!.sessionId}`, f.body.value.entry);
    if (f.body.case === "sessionEnded") live.delete(`${f.body.value.session!.instanceId}/${f.body.value.session!.sessionId}`);
  }
  return [...live.values()];
};

type Ch = Awaited<ReturnType<typeof channel>>;
const announcements = (ch: Ch) => {
  const last = new Map<string, { sessionId: string; instanceId: string; a: SessionAnnouncement }>();
  for (const s of ch.client.sessions()) if ("announcement" in s) last.set(`${s.instanceId}/${s.sessionId}`, { sessionId: s.sessionId, instanceId: s.instanceId, a: s.announcement });
  return [...last.values()];
};
const answer = (ch: Ch, id: string) => {
  for (const s of ch.client.sessions()) {
    if (!("message" in s)) continue;
    const b = s.message.body;
    if ((b.case === "accepted" || b.case === "error" || b.case === "pastSessions") && b.value.requestId === id) return s.message;
  }
  return undefined;
};
async function ask(ch: Ch, at: { sessionId: string; instanceId: string }, body: SessionMessage["body"] | object): Promise<SessionMessage> {
  const id = (body as { value: { requestId: string } }).value.requestId;
  ch.client.request(at.sessionId, create(SessionMessageSchema, { requestId: id, body: body as never }), at.instanceId);
  return ch.wait(`the answer to ${id}`, () => answer(ch, id), 40_000) as Promise<SessionMessage>;
}
const launchOf = (requestId: string) => (ch: Ch) => announcements(ch).find((x) => x.a.launchId === requestId);

// pi, as the launcher's service finds it: a full path, as runnable() wants.
const piBin = onPath("pi", process.env.PATH)!;
assert.ok(piBin, "pi on PATH");
const piCmd = [realpathSync(piBin)];
const agentDirOf = (name: string) => join(h.dir, `${name}-agent`);
const launcherEnv = (agent: string, managed = false) => ({ ...(managed ? {} : noService), PI_CODING_AGENT_DIR: agent, PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1", PIRC_CONFIG: config, PIRC_LOG: join(h.dir, "launched.log"), TMUX_TMPDIR: tmuxDir, REX_SERVER: noRex(h.dir) });

async function quit(pi: Pi): Promise<void> {
  pi.keys("C-c");
  await sleep(200);
  pi.keys("C-d");
}

// The service's pircd, run as systemd would run it: started again after a
// failed exit (Restart=on-failure, RestartSec=1), left down after exit 0.
function servicePircd(): { pid: () => number | undefined; stopped: Promise<number> } {
  const s = pircdSettings(config).service!;
  const env = { ...service.serviceEnv({ config, service: s }), HOME: process.env.HOME!, USER: process.env.USER ?? "" };
  const [cmd, ...args] = service.serviceCommand(join(repo, "extension", "src"));
  let current: ChildProcess | undefined;
  const stopped = new Promise<number>((resolve) => {
    const run = () => {
      const c = spawn(cmd!, args, { env, stdio: "ignore", detached: true, cwd: process.env.HOME });
      children.push(c);
      current = c;
      c.once("exit", (code) => {
        if (code === 0) return resolve(0);
        setTimeout(run, 1000);
      });
    };
    run();
  });
  return { pid: () => current?.pid, stopped };
}

async function step(name: string, fn: () => Promise<void>): Promise<void> {
  say(name);
  try {
    await fn();
  } catch (e) {
    console.error(pircdLog().split("\n").slice(-40).join("\n"));
    throw e;
  }
}

try {
  let pi1!: Pi;
  let host = "";
  await step("a client's new agent, through pircd, opens beside the pi it asked", async () => {
    pi1 = await startPi(h, undefined, "", "pi1", [], { config, asPackage: true, env: noService });
    const first = await until("pi1's session, carried", () => entries().find((e) => e.hostInstanceId), 40_000);
    host = first.hostInstanceId;
    const ch = await channel(noise, a, host, v2);
    // Beside it, in tmux, once pircd has its report.
    const mine = await ch.wait("pi1's announcement, launching beside it in tmux", () => announcements(ch).find((x) => x.instanceId === first.session!.instanceId && x.a.launcher === "tmux"), 20_000);
    assert.equal(mine.a.launcherLabel, "tmux");
    await until("pircd has pi1's report", () => pircdLog().includes(" reports tmux session"), 15_000);
    const at = { sessionId: mine.sessionId, instanceId: mine.instanceId };
    const bad = await ask(ch, at, { case: "checkFolder", value: { requestId: "c1", path: join(h.dir, "nowhere") } });
    assert.equal(bad.body.case, "error");
    assert.match(bad.body.case === "error" ? bad.body.value.message : "", /no such folder/);
    const r = await ask(ch, at, { case: "launch", value: { requestId: "L1", cwd: pi1.work, name: "beside #1" } });
    assert.equal(r.body.case, "accepted", JSON.stringify(r.body));
    assert.ok(pircdLog().includes("launched L1"), "pircd launched it, not the pi");
    await ch.wait("the new pi announces L1", () => launchOf("L1")(ch), 60_000);
    const windows = tmuxAt(piSocket(pi1), "list-windows", "-t", `=${pi1.tmuxSession}`, "-F", "#{window_name}").trim().split("\n");
    assert.deepEqual(windows, ["pi1-window", "beside #1"]);
    // A repeat of the request is answered, not launched again.
    ch.client.request(at.sessionId, create(SessionMessageSchema, { requestId: "L1", body: { case: "launch", value: { requestId: "L1", cwd: pi1.work, name: "again" } } }), at.instanceId);
    await sleep(3000);
    assert.equal(tmuxAt(piSocket(pi1), "list-windows", "-t", `=${pi1.tmuxSession}`, "-F", "#{window_name}").trim().split("\n").length, 2);
  });

  await step("a command of your own: the request as JSON, its refusal shown as it said it", async () => {
    const script = join(h.dir, "my-launch");
    const seen = join(h.dir, "my-launch.json");
    // Starts pi in a tmux session of its own on the test's default server.
    writeFileSync(script, `#!/usr/bin/env node
const fs = require("fs"); const { execFileSync } = require("child_process");
if (process.argv[2] !== "launch") { console.error("asked " + process.argv[2]); process.exit(2); }
const r = JSON.parse(fs.readFileSync(0, "utf8"));
fs.writeFileSync(${JSON.stringify(seen)}, JSON.stringify(r));
if (r.name === "refuse") { console.error("not here: this folder is refused"); process.exit(1); }
execFileSync("tmux", ["-S", ${JSON.stringify(defaultSocket)}, "new-session", "-d", "-s", "mine", "-c", r.cwd, "env", ...Object.entries(r.env).map(([k, v]) => k + "=" + v), ...r.command]);
`);
    chmodSync(script, 0o755);
    updateConfig((f) => ({ ...f, launch: { command: [script], label: "by my script", description: "a session of its own", timeout: 10 } }), config);
    const ch = await channel(noise, a, host, v2);
    const mine = await ch.wait("pi1's announcement", () => announcements(ch).find((x) => !x.a.launchId && !x.a.startsAgents), 20_000);
    const at = { sessionId: mine.sessionId, instanceId: mine.instanceId };
    const no = await ask(ch, at, { case: "launch", value: { requestId: "L2", cwd: pi1.work, name: "refuse" } });
    assert.equal(no.body.case === "error" && no.body.value.message, "not here: this folder is refused");
    const r = await ask(ch, at, { case: "launch", value: { requestId: "L3", cwd: pi1.work, name: "mine" } });
    assert.equal(r.body.case, "accepted", JSON.stringify(r.body));
    const j = JSON.parse(readFileSync(seen, "utf8"));
    assert.equal(j.v, 1);
    assert.equal(j.group.kind, "tmux");
    assert.equal(j.env.PIRC_LAUNCH, "L3");
    await ch.wait("the new pi announces L3", () => launchOf("L3")(ch), 60_000);
    updateConfig(({ launch: _, ...f }) => f, config);
  });

  await step("the launcher on: the service's pircd stands a pi's down, starts agents with no pi running, never idles out, and goes when turned off", async () => {
    // No pi: one would start a pircd of its own again while the item is
    // not installed (here it never is: no real service on this machine).
    await quit(pi1);
    tmuxAt(piSocket(pi1), "kill-server");
    tmuxAt(defaultSocket, "kill-session", "-t", "=mine");
    await until("no pi left", () => entries().length === 0, 30_000);
    await until("pircd idled out", () => !pircdPid(), 20_000);
    updateConfig((f) => ({ ...f, launcher: true, pircdIdleSeconds: 600, launcherService: { pi: piCmd, path: process.env.PATH!, env: launcherEnv(agentDirOf("pi1")), source: "", autoUpdate: false } }), config);
    // A pircd as a pi starts it, then the service's.
    const [node, ...args] = pircdCommand(join(repo, "extension", "src"), process.execPath);
    const piStarted = spawn(node!, args, { env: { ...cleanEnv(process.env), PIRC_CONFIG: config }, stdio: "ignore", detached: true });
    children.push(piStarted);
    await until("the pi-started pircd", () => pircdPid() === piStarted.pid, 20_000);
    // A short idle time, which the service's pircd reads as it starts.
    updateConfig((f) => ({ ...f, pircdIdleSeconds: 3 }), config);
    const svc = servicePircd();
    await until("the service's pircd took over", () => pircdPid() !== undefined && pircdPid() === svc.pid(), 30_000);
    await until("the pi-started pircd stood down", () => piStarted.exitCode !== null, 10_000);
    assert.match(pircdLog(), new RegExp(`asking pircd ${piStarted.pid} to stand down`));
    const ch = await channel(noise, a, host, v2);
    const own = await ch.wait("pircd's starts_agents session", () => announcements(ch).find((x) => x.a.startsAgents), 30_000);
    assert.equal(own.instanceId, host);
    assert.equal(own.sessionId, `pircd-${host}`);
    assert.equal(own.a.launcher, "tmux");
    assert.equal(own.a.launcherDescription, "a window in tmux session pirc");
    const first = svc.pid()!;
    await sleep(6000);
    assert.ok(aliveP(first) && svc.pid() === first, "the launcher's pircd never idles out");
    const past = await ask(ch, own, { case: "listPastSessions", value: { requestId: "P1", allFolders: true } });
    assert.equal(past.body.case, "pastSessions", JSON.stringify(past.body));
    const folderCheck = await ask(ch, own, { case: "checkFolder", value: { requestId: "C2", path: h.dir } });
    assert.equal(folderCheck.body.case, "accepted");
    const r = await ask(ch, own, { case: "launch", value: { requestId: "L4", cwd: pi1.work, name: "from nothing" } });
    assert.equal(r.body.case, "accepted", JSON.stringify(r.body));
    await ch.wait("the new pi announces L4", () => launchOf("L4")(ch), 60_000);
    assert.deepEqual(tmuxAt(defaultSocket, "list-windows", "-t", "=pirc", "-F", "#{window_name}").trim().split("\n"), ["from nothing"]);
    // An older client (no watches, no pi named in its requests) starts
    // one through the same session.
    const older = await channel(noise, a, host, v2);
    const at = { sessionId: own.sessionId, instanceId: "" };
    const oldCheck = await ask(older, at, { case: "checkFolder", value: { requestId: "C3", path: h.dir } });
    assert.equal(oldCheck.body.case, "accepted", JSON.stringify(oldCheck.body));
    const oldLaunch = await ask(older, at, { case: "launch", value: { requestId: "L6", cwd: pi1.work, name: "for an older app" } });
    assert.equal(oldLaunch.body.case, "accepted", JSON.stringify(oldLaunch.body));
    await older.wait("the new pi announces L6", () => launchOf("L6")(older), 60_000);
    // pircd turned off: the launcher's pircd runs on, only to launch.
    updateConfig((f) => ({ ...f, pircd: false }), config);
    await sleep(12_000);
    assert.ok(aliveP(first) && svc.pid() === first, "the launcher's pircd runs on with pircd off");
    assert.ok(entries().some((e) => e.session!.sessionId === own.sessionId), "its session still listed");
    const offCheck = await ask(await channel(noise, a, host, v2), own, { case: "checkFolder", value: { requestId: "C4", path: h.dir } });
    assert.equal(offCheck.body.case, "accepted");
    updateConfig((f) => ({ ...f, pircd: true }), config);
    // Off: the service's pircd stops, and stays down (exit 0).
    updateConfig((f) => ({ ...f, launcher: false }), config);
    assert.equal(await svc.stopped, 0);
    assert.match(pircdLog(), /the launcher was turned off/);
    await until("pircd's own session ended", () => !entries().some((e) => e.session!.sessionId === own.sessionId), 15_000);
    tmuxAt(defaultSocket, "kill-session", "-t", "=pirc");
  });

  if (realService) {
    await step("Linux: today's launcher moves into pircd, whose systemd unit starts agents with no pi running", async () => {
      const unit = service.unit(paths.id);
      assert.ok(!existsSync(oldServiceFile()), "no launcher of the person's own installed");
      assert.ok(!service.installed(paths.id));
      cleanups.push(async () => {
        await service.remove({ id: paths.id });
        if (existsSync(oldServiceFile())) await disableOld({ config });
      });
      // The launcher from before pircd, with its pi in tmux session pirc.
      const agent = agentDirOf("pi1");
      await enableOld({ config, root: join(repo, "extension", "src"), settings: { pi: piCmd, path: process.env.PATH!, env: launcherEnv(agent, true), source: "", autoUpdate: false } });
      updateConfig(({ launcher: _, launcherService: __, ...f }) => f, config);
      // Its pi, new code with pircd on, moves it.
      await until("moved into pircd", () => service.installed(paths.id) && !existsSync(oldServiceFile()), 90_000);
      const f = JSON.parse(readFileSync(config, "utf8"));
      assert.equal(f.launcher, true);
      assert.equal(f.launcherService.path, process.env.PATH);
      assert.equal(execFileSync("systemctl", ["--user", "is-active", unit], { encoding: "utf8" }).trim(), "active");
      await until("the old launcher's window closed", () => {
        try {
          return !tmuxAt(defaultSocket, "list-windows", "-t", "=pirc", "-F", "#{window_name}").includes("launcher");
        } catch {
          return true;
        }
      }, 20_000);
      const ch = await channel(noise, a, host, v2);
      const at = await ch.wait("pircd's own session", () => announcements(ch).find((x) => x.a.startsAgents && x.instanceId === host), 30_000);
      const r = await ask(ch, at, { case: "launch", value: { requestId: "L5", cwd: h.dir, name: "by systemd" } });
      assert.equal(r.body.case, "accepted", JSON.stringify(r.body));
      await ch.wait("the new pi announces L5", () => launchOf("L5")(ch), 60_000);
      // Off: the unit is removed by a pi; here, as /pirc launcher off would.
      updateConfig((x) => ({ ...x, launcher: false }), config);
      await service.remove({ id: paths.id });
      assert.ok(!service.installed(paths.id));
    });
  }
  await done(0);
} catch (e) {
  console.error(e);
  await done(1);
}
