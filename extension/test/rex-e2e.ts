// End to end, Rex (docs/design.md, section 4): real pis with PiRC installed
// as a package, in one hosted account, against the Go relay, a test client,
// and a Rex server of the test's own.
//
//   1. A pi in Rex: its place is its Rex session and tab, it offers new Rex
//      tabs, and a client's new agent opens, through pircd, as a tab in its
//      Rex session, by the block's ID.
//   2. The order: a pi in Rex whose environment also names a tmux pane is
//      in Rex; a pi in tmux started inside Rex, which inherits Rex's
//      variables, is in tmux, and opens beside itself there.
//   3. "launch": "rex": a pi in tmux opens new agents in the background
//      Rex session pirc.
//   4. auto with no pi running: the launcher's pircd opens them in the
//      background Rex session pirc, as Rex answers.
//   5. pircd off: a pi in Rex opens a new tab beside itself, by itself.
//
//   node --experimental-transform-types --no-warnings extension/test/rex-e2e.ts
//
// Needs go, rex, tmux and pi on PATH. Every Rex and tmux server it uses is
// its own; no Rex variable of the one it runs in reaches anything. Leaves
// nothing running.
import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { create } from "@bufbuild/protobuf";
import { load as loadNoise } from "@pirc/e2e/noise";
import { SessionMessageSchema, type SessionAnnouncement, type SessionMessage } from "@pirc/protocol";
import { FrameSchema, type SessionEntry } from "@pirc/protocol/v1alpha2";

import { Harness, repo, rexReady, rexServerAt, sleep, startHostedRelay, startPi, step as say, withoutRex, type Pi } from "../../test/harness.ts";
import { pircdSettings, updateConfig } from "../src/config.ts";
import { onPath } from "../src/launch.ts";
import { PID_FILE, pircdPaths, readRecord } from "../src/pircd/files.ts";
import * as service from "../src/service.ts";
import { accountFolder, alice, computer, phone, v1, version } from "./account-fixture.ts";
import { channel, device, signUp, until } from "./hosted-kit.ts";

const h = new Harness();
const children: ChildProcess[] = [];
const stops: { stop(): void }[] = [];
// Short, under /tmp: a socket's path has a small limit.
const dir = mkdtempSync("/tmp/pirc-rx-");
const done = async (code: number) => {
  for (const s of stops) s.stop();
  for (const c of children) if (c.exitCode === null) c.kill("SIGKILL");
  // The harness ends the pis' sessions, then Rex's server and tmux's.
  await h.close();
  rmSync(dir, { recursive: true, force: true });
  process.exit(code);
};
process.once("SIGINT", () => void done(130));

// Nothing here reaches the Rex or tmux this runs in.
for (const k of Object.keys(process.env)) if (k.startsWith("REX_")) delete process.env[k];
delete process.env.TMUX;
delete process.env.TMUX_PANE;
process.env.TMUX_TMPDIR = dir;
const rx = rexServerAt(dir, h);
await rexReady(rx);
const noService = { PIRC_SERVICE_MANAGER: "none" };
const noise = await loadNoise();
const v2 = version(2n, [phone, computer, alice]);

const relay = await startHostedRelay(h);
const phoneDev = await signUp(relay.origin, v2);
stops.push(phoneDev.conn);
const { config: folder } = accountFolder([{ counter: 1n, bytes: v1 }, { counter: 2n, bytes: v2 }], relay.origin);
const config = join(folder, "host.json");
writeFileSync(config, JSON.stringify({ pircd: true, pircdIdleSeconds: 3, pircdSocketDir: join(folder, "run"), pircdStateDir: join(folder, "state"), label: "rex" }));
const paths = pircdPaths(config, pircdSettings(config));
const pircdPid = () => readRecord(join(paths.stateDir, PID_FILE))?.pid;
const pircdLog = () => {
  try {
    return readFileSync(join(paths.stateDir, "pircd.log"), "utf8");
  } catch {
    return "";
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
    if ((b.case === "accepted" || b.case === "error") && b.value.requestId === id) return s.message;
  }
  return undefined;
};
async function ask(ch: Ch, at: { sessionId: string; instanceId: string }, body: SessionMessage["body"] | object): Promise<SessionMessage> {
  const id = (body as { value: { requestId: string } }).value.requestId;
  ch.client.request(at.sessionId, create(SessionMessageSchema, { requestId: id, body: body as never }), at.instanceId);
  return ch.wait(`the answer to ${id}`, () => answer(ch, id), 40_000) as Promise<SessionMessage>;
}
const launchOf = (requestId: string) => (ch: Ch) => announcements(ch).find((x) => x.a.launchId === requestId);
const mineOf = (pi: Pi) => (ch: Ch) => announcements(ch).find((x) => x.a.cwd === pi.work && !x.a.launchId && !x.a.startsAgents);

// The test's Rex, as its sessions and tabs are now.
type RexSession = { session_id: string; label: string; windows: { window_id: string; label: string; layers: { blocks: { block_id: string }[] }[] }[] };
const rexSessions = (): { session_id: string; label: string }[] => JSON.parse(rx.rex("ls", "--json")).sessions ?? [];
const rexTabs = (session: string): string[] => (JSON.parse(rx.rex("session", "inspect", session, "--json")) as RexSession).windows.map((w) => w.label);
const tmuxDefault = join(dir, `tmux-${process.getuid!()}`, "default");

async function quit(pi: Pi): Promise<void> {
  pi.keys("C-c");
  await sleep(200);
  pi.keys("C-d");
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

const piBin = onPath("pi", process.env.PATH)!;
assert.ok(piBin, "pi on PATH");

try {
  let pi1!: Pi;
  let pi3!: Pi;
  let host = "";
  await step("a pi in Rex: its Rex session and tab, new Rex tabs, and a client's new agent beside it, through pircd", async () => {
    pi1 = await startPi(h, undefined, "", "pi1", [], { config, asPackage: true, env: noService, rex: rx });
    const first = await until("pi1's session, carried", () => entries().find((e) => e.hostInstanceId), 40_000);
    host = first.hostInstanceId;
    const ch = await channel(noise, a, host, v2);
    const mine = await ch.wait("pi1 placed in Rex", () => {
      const m = mineOf(pi1)(ch);
      return m?.a.place?.kind === "rex" && m.a.launcher === "rex" ? m : undefined;
    }, 30_000);
    assert.equal(mine.a.place?.group, pi1.rex!.session);
    assert.equal(mine.a.place?.window, "pi1-window");
    assert.equal(mine.a.place?.windowNumber, 1);
    assert.equal(mine.a.launcherLabel, "Rex");
    await until("pircd has pi1's Rex report", () => pircdLog().includes(` reports Rex session ${pi1.rex!.sessionId}`), 15_000);
    const at = { sessionId: mine.sessionId, instanceId: mine.instanceId };
    const r = await ask(ch, at, { case: "launch", value: { requestId: "L1", cwd: pi1.work, name: "beside #1" } });
    assert.equal(r.body.case, "accepted", JSON.stringify(r.body));
    assert.ok(pircdLog().includes("launched L1"), "pircd launched it, not the pi");
    const born = await ch.wait("the new pi announces L1", () => {
      const x = launchOf("L1")(ch);
      return x?.a.place?.kind === "rex" ? x : undefined;
    }, 60_000);
    assert.equal(born.a.place?.group, pi1.rex!.session);
    assert.equal(born.a.place?.window, "beside #1");
    assert.deepEqual(rexTabs(pi1.rex!.sessionId), ["pi1-window", "beside #1"]);
    // Renamed in Rex: found by ID, the next launch goes there all the same.
    rx.rex("session", "rename", pi1.rex!.sessionId, "pirc-test-renamed");
    const r2 = await ask(ch, at, { case: "launch", value: { requestId: "L1b", cwd: pi1.work, name: "after rename" } });
    assert.equal(r2.body.case, "accepted", JSON.stringify(r2.body));
    await ch.wait("the new pi announces L1b", () => launchOf("L1b")(ch), 60_000);
    assert.deepEqual(rexTabs(pi1.rex!.sessionId), ["pi1-window", "beside #1", "after rename"]);
  });

  await step("the order: Rex first when pi runs in it, even with a tmux pane named; a pi in a tmux started in Rex is in tmux", async () => {
    // A real tmux pane, whose variables pi2 is given beside Rex's own.
    mkdirSync(join(dir, `tmux-${process.getuid!()}`), { recursive: true, mode: 0o700 });
    execFileSync("tmux", ["-S", tmuxDefault, "-f", "/dev/null", "new-session", "-d", "-s", "pirc-test-other", "sleep", "600"], { env: withoutRex(process.env) });
    h.onCleanup(() => void execFileSync("tmux", ["-S", tmuxDefault, "kill-server"]));
    const pane = execFileSync("tmux", ["-S", tmuxDefault, "display-message", "-p", "-t", "=pirc-test-other:", "#{pane_id}"], { encoding: "utf8" }).trim();
    const pi2 = await startPi(h, undefined, "", "pi2", [], { config, asPackage: true, env: { ...noService, TMUX: `${tmuxDefault},1,0`, TMUX_PANE: pane }, rex: rx });
    // pi3: in tmux, with the Rex variables a tmux server started inside
    // Rex passes on: pi1's block, on this Rex server.
    pi3 = await startPi(h, undefined, "", "pi3", [], { config, asPackage: true, env: { ...noService, REX_BLOCK: pi1.rex!.block, REX_SERVER: rx.address } });
    const ch = await channel(noise, a, host, v2);
    const two = await ch.wait("pi2 in Rex", () => (mineOf(pi2)(ch)?.a.place?.kind === "rex" ? mineOf(pi2)(ch) : undefined), 40_000);
    // Each announcement names the computer's launcher, beside its newest
    // agent; a launch beside pi3 below shows where pi3's own open.
    assert.equal(two.a.place?.group, pi2.rex!.session);
    const three = await ch.wait("pi3 in tmux", () => (mineOf(pi3)(ch)?.a.place?.kind === "tmux" ? mineOf(pi3)(ch) : undefined), 40_000);
    assert.equal(three.a.place?.group, pi3.tmuxSession);
    // Beside pi3 once pircd has its report: before, beside the newest pi.
    await until("pircd has pi3's tmux report", () => pircdLog().includes(` reports tmux session ${pi3.tmuxSession}`), 15_000);
    const r = await ask(ch, three, { case: "launch", value: { requestId: "L2", cwd: pi3.work, name: "in tmux" } });
    assert.equal(r.body.case, "accepted", JSON.stringify(r.body));
    await ch.wait("the new pi announces L2", () => launchOf("L2")(ch), 60_000);
    const socket = join(dir, `tmux-${process.getuid!()}`, pi3.tmuxSession);
    assert.deepEqual(execFileSync("tmux", ["-S", socket, "list-windows", "-t", `=${pi3.tmuxSession}`, "-F", "#{window_name}"], { encoding: "utf8" }).trim().split("\n"), ["pi3-window", "in tmux"]);
    assert.ok(!rexSessions().some((s) => s.label === "pirc"), "nothing opened in Rex");
    await quit(pi2);
  });

  await step('"launch": "rex": a pi in tmux opens new agents in the background Rex session pirc', async () => {
    updateConfig((f) => ({ ...f, launch: "rex" }), config);
    const ch = await channel(noise, a, host, v2);
    const three = await ch.wait("pi3's announcement", () => mineOf(pi3)(ch), 20_000);
    const r = await ask(ch, three, { case: "launch", value: { requestId: "L3", cwd: pi3.work, name: "to Rex" } });
    assert.equal(r.body.case, "accepted", JSON.stringify(r.body));
    const born = await ch.wait("the new pi announces L3, in Rex", () => (launchOf("L3")(ch)?.a.place?.kind === "rex" ? launchOf("L3")(ch) : undefined), 60_000);
    assert.equal(born.a.place?.group, "pirc");
    const pirc = rexSessions().filter((s) => s.label === "pirc");
    assert.equal(pirc.length, 1);
    assert.deepEqual(rexTabs(pirc[0]!.session_id), ["to Rex"]);
    updateConfig(({ launch: _, ...f }) => f, config);
  });

  await step("auto with no pi running: the launcher's pircd opens new agents in the background Rex session pirc", async () => {
    await quit(pi3);
    await quit(pi1);
    // The agents opened: in pi3's tmux server, the test's own, and in Rex.
    execFileSync("tmux", ["-S", join(dir, `tmux-${process.getuid!()}`, pi3.tmuxSession), "kill-server"]);
    for (const s of rexSessions()) rx.rex("kill", s.session_id);
    await until("no pi left", () => entries().length === 0, 40_000);
    await until("pircd idled out", () => !pircdPid(), 20_000);
    const agent = join(h.dir, "pi1-agent");
    updateConfig((f) => ({ ...f, launcher: true, pircdIdleSeconds: 600, launcherService: { pi: [realpathSync(piBin)], path: process.env.PATH!, env: { ...noService, PI_CODING_AGENT_DIR: agent, PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1", PIRC_CONFIG: config, PIRC_LOG: join(h.dir, "launched.log"), TMUX_TMPDIR: dir, REX_SERVER: rx.address }, source: "", autoUpdate: false } }), config);
    const s = pircdSettings(config).service!;
    const env = { ...service.serviceEnv({ config, service: s }), HOME: process.env.HOME!, USER: process.env.USER ?? "" };
    const [cmd, ...args] = service.serviceCommand(join(repo, "extension", "src"));
    const svc = spawn(cmd!, args, { env, stdio: "ignore", detached: true, cwd: process.env.HOME });
    children.push(svc);
    await until("the service's pircd, its own session listed", () => pircdPid() === svc.pid && entries().some((e) => e.session!.sessionId.startsWith("pircd-")), 40_000);
    const ch = await channel(noise, a, host, v2);
    const own = await ch.wait("pircd's own session, opening in Rex", () => announcements(ch).find((x) => x.a.startsAgents && x.a.launcher === "rex"), 40_000);
    assert.equal(own.a.launcherLabel, "new Rex session");
    assert.equal(own.a.launcherDescription, "a tab in Rex session pirc");
    const r = await ask(ch, own, { case: "launch", value: { requestId: "L4", cwd: h.dir, name: "from nothing" } });
    assert.equal(r.body.case, "accepted", JSON.stringify(r.body));
    await ch.wait("the new pi announces L4", () => launchOf("L4")(ch), 60_000);
    const pirc = rexSessions().filter((x) => x.label === "pirc");
    assert.deepEqual(rexTabs(pirc[0]!.session_id), ["from nothing"]);
    assert.ok(!existsSync(tmuxDefault) || !execFileSync("tmux", ["-S", tmuxDefault, "list-sessions", "-F", "#{session_name}"], { encoding: "utf8" }).includes("pirc\n"), "no tmux session pirc");
    rx.rex("kill", pirc[0]!.session_id);
    updateConfig((f) => ({ ...f, launcher: false }), config);
    await new Promise<void>((resolve) => (svc.exitCode !== null ? resolve() : svc.once("exit", () => resolve())));
    await until("pircd's own session ended", () => !entries().some((e) => e.session!.sessionId === own.sessionId), 15_000);
  });

  await step("pircd off: a pi in Rex opens a new tab beside itself, by itself", async () => {
    updateConfig((f) => ({ ...f, pircd: false, launcher: false }), config);
    const pi4 = await startPi(h, undefined, "", "pi4", [], { config, asPackage: true, env: noService, rex: rx });
    const entry = await until("pi4's session, announced by itself", () => entries().find((e) => !e.hostInstanceId), 40_000);
    const ch = await channel(noise, a, entry.session!.instanceId, v2);
    const mine = await ch.wait("pi4 placed in Rex", () => (mineOf(pi4)(ch)?.a.launcher === "rex" ? mineOf(pi4)(ch) : undefined), 40_000);
    const r = await ask(ch, mine, { case: "launch", value: { requestId: "L5", cwd: pi4.work, name: "by itself" } });
    assert.equal(r.body.case, "accepted", JSON.stringify(r.body));
    // Connected directly too: a process of its own on the relay.
    const born = await until("the new pi, connected by itself", () => entries().find((e) => !e.hostInstanceId && e.session!.instanceId !== entry.session!.instanceId), 60_000);
    const ch5 = await channel(noise, a, born.session!.instanceId, v2);
    const five = await ch5.wait("the new pi announces L5", () => launchOf("L5")(ch5), 30_000);
    assert.equal(five.a.place?.kind, "rex");
    assert.deepEqual(rexTabs(pi4.rex!.sessionId), ["pi4-window", "by itself"]);
    assert.ok(!pircdPid(), "no pircd");
  });
  console.log("ok: Rex end to end");
  await done(0);
} catch (e) {
  console.error(e);
  await done(1);
}
