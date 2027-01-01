// Launching with pircd on (launching.ts, pircd/machine.ts, service.ts):
// the "launch" setting, the command's fixed interface, the background
// tmux session, pircd's answers to clients, the launcher's service files,
// the move from the launcher before pircd, and host.json under its lock.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { create } from "@bufbuild/protobuf";
import { SessionMessageSchema, type SessionMessage } from "@pirc/protocol";
import { pircdSettings, updateConfig, updateConfigAsync } from "../src/config.ts";
import { processId } from "../src/pircd/files.ts";
import { serviceFile as oldServiceFile, type Exec } from "../src/launcher.ts";
import { envReport, Launching, ownReport, parseLaunch, type Report } from "../src/launching.ts";
import type { ReportPart, Terminal } from "../src/terminals/index.ts";
import { rexPart } from "../src/terminals/rex.ts";
import { groupOf, Machine, type Reporter } from "../src/pircd/machine.ts";
import { onPath } from "../src/launch.ts";
import { paneOf } from "../src/pane.ts";
import { RexStandIn } from "./rex-stand-in.ts";
import { install, installed, launchdPlist, migrate, remove, serviceFile, start, systemdUnit } from "../src/service.ts";

const scratch = () => mkdtempSync(join(tmpdir(), "pirc-launching-"));
const report = (o: Partial<Report> = {}): Report => ({ command: ["/opt/pi/bin/pi"], path: "/usr/bin:/bin", shell: "/bin/zsh", env: { PIRC_CONFIG: "/c/host.json", PIRC_TOKEN: "secret", PI_CODING_AGENT: "1" }, ...o });

function recorder(answers: (cmd: string, args: string[]) => string | Error = () => "") {
  const calls: { cmd: string; args: string[] }[] = [];
  const run: Exec = async (cmd, args) => {
    calls.push({ cmd, args });
    const a = answers(cmd, args);
    if (a instanceof Error) throw a;
    return a;
  };
  return { calls, run };
}

function script(dir: string, name: string, body: string): string {
  const p = join(dir, name);
  writeFileSync(p, `#!/bin/sh\n${body}\n`);
  chmodSync(p, 0o755);
  return p;
}

test("the launch setting: auto by default, the built-in names, a command as a list or with its label", () => {
  assert.deepEqual(parseLaunch(undefined), { kind: "auto" });
  assert.deepEqual(parseLaunch("tmux"), { kind: "tmux" });
  assert.deepEqual(parseLaunch("rex"), { kind: "rex" });
  assert.match((parseLaunch("screen") as { problem: string }).problem, /"auto", "rex", "tmux", "herdr"/);
  assert.deepEqual(parseLaunch(["/bin/x", "-a"]), { kind: "command", command: ["/bin/x", "-a"], label: "command", description: "", timeoutMs: 5000, requests: ["launch"] });
  const c = parseLaunch({ command: ["/bin/x"], label: "in a box", description: "a container\nfor it", timeout: 2, requests: ["launch", "describe"] });
  assert.deepEqual(c, { kind: "command", command: ["/bin/x"], label: "in a box", description: "a container for it", timeoutMs: 2000, requests: ["launch", "describe"] });
  assert.ok("problem" in parseLaunch("screen"));
  assert.ok("problem" in parseLaunch({ command: [] }));
});

test("auto: beside herdr, else beside tmux, else a background session, else unavailable saying why", () => {
  const l = new Launching({ find: (n) => (n === "tmux" ? "/usr/bin/tmux" : undefined) });
  const none = new Launching({ find: () => undefined });
  const auto = { kind: "auto" } as const;
  assert.deepEqual(l.describe(auto, report({ herdr: { socket: "/h", pane: "p1", workspace: "w1" }, tmux: { socket: "/t", pane: "%1", session: "s", window: "w" } }), "work"), { name: "herdr", label: "new herdr tab", description: "a tab in herdr workspace work" });
  assert.deepEqual(l.describe(auto, report({ tmux: { socket: "/t", pane: "%1", session: "s", window: "w" } })), { name: "tmux", label: "new tmux window", description: "a window in tmux session s" });
  assert.deepEqual(l.describe(auto, report()), { name: "tmux", label: "new tmux session", description: "a window in tmux session pirc" });
  const no = none.describe(auto, report());
  assert.equal(no.name, "");
  assert.match(no.unavailable!, /tmux is not installed: install it, or set "launch" in host\.json/);
  assert.match(l.describe({ kind: "herdr" }, report()).unavailable!, /herdr/);
  assert.deepEqual(l.describe(parseLaunch({ command: ["/x"], label: "box", description: "in a box" }), report()), { name: "command", label: "box", description: "in a box" });
  assert.match(l.describe(parseLaunch({ command: ["/x"], requests: [] }), report()).unavailable!, /takes no launch request/);
});

// Rex's stand-in for the tools: Rex's calls, and tmux's answered as found.
function rexTools(rex: RexStandIn) {
  const tmux: string[][] = [];
  return {
    tmux,
    run: async (cmd: string, args: string[], env: NodeJS.ProcessEnv) => {
      if (cmd.endsWith("tmux")) return (tmux.push(args), args[0] === "display-message" && args.at(-1)?.startsWith("#{window_id}") ? "@1\n" : args.includes("-P") ? "%7\n" : "%7 0 \n");
      return rex.run(cmd, args, env);
    },
    find: (n: string) => (n === "rex" ? "/bin/rex" : n === "tmux" ? "/usr/bin/tmux" : undefined),
  };
}
const rexPane = (server: string, block: string) => ({ server, block, sessionId: "session:w", session: "work", window: "api" });
const settle = () => new Promise((r) => setTimeout(r, 0));

test("auto with Rex: beside pi's Rex session before herdr and tmux, in its words", () => {
  const rex = new RexStandIn();
  const t = rexTools(rex);
  const l = new Launching({ ...t, home: "/h" });
  const all = report({ rex: rexPane(rex.endpoint, "block:1"), herdr: { socket: "/h", pane: "p1", workspace: "w1" }, tmux: { socket: "/t", pane: "%1", session: "s", window: "w" } });
  assert.deepEqual(l.describe({ kind: "auto" }, all, "work"), { name: "rex", label: "new Rex tab", description: "a tab in Rex session work" });
  assert.deepEqual(l.describe({ kind: "auto" }, report({ rex: rexPane(rex.endpoint, "block:1") })), { name: "rex", label: "new Rex tab", description: "a tab in Rex session work" });
  assert.equal(l.describe({ kind: "rex" }, all).name, "rex");
  // The others' settings pass Rex by.
  assert.equal(l.describe({ kind: "herdr" }, all).name, "herdr");
  assert.deepEqual(l.describe({ kind: "tmux" }, all), { name: "tmux", label: "new tmux window", description: "a window in tmux session s" });
  // Nothing was asked of Rex to say so.
  assert.equal(rex.calls.length, 0);
});

test("auto with no group: a background Rex session when a Rex server answers, else tmux's; said again when that changes", async () => {
  const rex = new RexStandIn();
  const t = rexTools(rex);
  let changed = 0;
  const l = new Launching({ ...t, home: "/h", onChange: () => changed++, wait: async () => {} });
  // Not known at first: tmux's, until Rex answers.
  assert.equal(l.describe({ kind: "auto" }, report()).label, "new tmux session");
  await settle();
  assert.equal(changed, 1);
  assert.deepEqual(l.describe({ kind: "auto" }, report()), { name: "rex", label: "new Rex session", description: "a tab in Rex session pirc" });
  // "tmux" passes Rex by, answering or not, and never asks it.
  const asked = rex.calls.length;
  assert.deepEqual(new Launching({ ...t, home: "/h" }).describe({ kind: "tmux" }, report()), { name: "tmux", label: "new tmux session", description: "a window in tmux session pirc" });
  await new Promise((r) => setImmediate(r));
  assert.equal(rex.calls.length, asked);
  await l.launch({ kind: "auto" }, report({ rexServer: rex.endpoint }), { cwd: "/", name: "one", launchId: "L1" });
  const pirc = rex.sessions.find((s) => s.label === "pirc")!;
  assert.equal(pirc.windows[0]!.label, "one");
  const b = pirc.windows[0]!.blocks[0]!;
  assert.deepEqual(b.command, ["/opt/pi/bin/pi"]);
  assert.equal(b.shell, "none");
  assert.equal(b.env!.PIRC_LAUNCH, "L1");
  assert.equal(b.env!.PIRC_TOKEN, undefined);
  // Its own server, which Rex does not set.
  assert.equal(b.env!.REX_SERVER, rex.endpoint);
  assert.equal(t.tmux.length, 0);
  // Rex gone: tmux's background session at the launch, and said so; the
  // new pi keeps the Rex server named, for its own launches.
  rex.up = false;
  assert.equal(l.env(report({ rexServer: "unix:///named.sock" }), "x").REX_SERVER, "unix:///named.sock");
  await l.launch({ kind: "auto" }, report(), { cwd: "/", name: "two", launchId: "L2" });
  assert.equal(t.tmux[0]![0], "has-session");
  assert.equal(changed, 2);
  assert.equal(l.describe({ kind: "auto" }, report()).label, "new tmux session");
  // Neither: why, and what to do.
  const none = new Launching({ run: rex.run, find: (n) => (n === "rex" ? "/bin/rex" : undefined), home: "/h" });
  none.describe({ kind: "auto" }, report());
  await settle();
  assert.match(none.describe({ kind: "auto" }, report()).unavailable!, /tmux is not installed and no Rex server answers: start Rex or install tmux, or set "launch" in host\.json/);
});

test('"rex": beside pi\'s Rex session, else the background Rex session, else unavailable; never tmux', async () => {
  const rex = new RexStandIn();
  const t = rexTools(rex);
  const l = new Launching({ ...t, home: "/h", wait: async () => {} });
  rex.up = false;
  l.describe({ kind: "rex" }, report({ tmux: { socket: "/t", pane: "%1", session: "s", window: "w" } }));
  await settle();
  const no = l.describe({ kind: "rex" }, report({ tmux: { socket: "/t", pane: "%1", session: "s", window: "w" } }));
  assert.equal(no.name, "");
  assert.match(no.unavailable!, /no Rex server answers here, which host\.json "launch" names/);
  await assert.rejects(l.launch({ kind: "rex" }, report(), { cwd: "/", name: "", launchId: "x" }), /no Rex server answers/);
  assert.equal(t.tmux.length, 0);
  rex.up = true;
  await l.launch({ kind: "rex" }, report(), { cwd: "/", name: "", launchId: "y" });
  assert.ok(rex.sessions.some((s) => s.label === "pirc"));
});

test("beside pi in Rex: a tab in the session that holds its block now, run directly, with the variables, labelled", async () => {
  const rex = new RexStandIn();
  const t = rexTools(rex);
  const { session, block } = rex.session("work", "api", 500);
  const l = new Launching({ ...t, home: "/h", lang: "C.UTF-8", config: "/c/host.json", wait: async () => {} });
  await l.launch({ kind: "auto" }, report({ rex: rexPane(rex.endpoint, block.id) }), { cwd: "/", name: "n#1", launchId: "R1" });
  const w = session.windows.at(-1)!;
  assert.equal(w.label, "n#1");
  const b = w.blocks[0]!;
  assert.equal(b.cwd, "/");
  assert.deepEqual(b.command, ["/opt/pi/bin/pi"]);
  assert.deepEqual(b.env, { PATH: "/usr/bin:/bin", SHELL: "/bin/zsh", HOME: "/h", LANG: "C.UTF-8", PIRC_CONFIG: "/c/host.json", PIRC_LAUNCH: "R1", REX_SERVER: rex.endpoint });
  // To the pi's server, by its address, with autostart off.
  assert.ok(rex.calls.every((c) => c[1] === "--autostart=false" && c[2] === "-S" && c[3] === rex.endpoint));
  // A pi that closes at once.
  rex.exitsWith = 2;
  await assert.rejects(l.launch({ kind: "auto" }, report({ rex: rexPane(rex.endpoint, block.id) }), { cwd: "/", name: "", launchId: "R2" }), /pi closed as soon as it started, with status 2/);
  // pi's block gone: said, not opened elsewhere.
  rex.exitsWith = undefined;
  await assert.rejects(l.launch({ kind: "auto" }, report({ rex: rexPane(rex.endpoint, "block:gone") }), { cwd: "/", name: "", launchId: "R3" }), /not found/);
  assert.equal(rex.sessions.length, 1);
});

test("a pi's own report: its Rex block alone when it runs in one, else herdr's or tmux's; the Rex server it names", async () => {
  const env = { PATH: "/bin", REX_SERVER: "unix:///r.sock", TMUX: "/t,1,0", TMUX_PANE: "%1", PIRC_CONFIG: "/c" };
  const at = { server: "unix:///r.sock", block: "block:1", sessionId: "session:1", session: "work", windowId: "window:1", window: "api", windowNumber: 1, pane: "" };
  let asked: string[] = [];
  // Each program asked in turn; tmux names its session "s" and window "w".
  const parts = (rex: () => Promise<ReportPart | undefined>) => (t: Terminal) => {
    asked.push(t.kind);
    if (t.kind === "rex") return rex();
    const p = t.envPart(env);
    return Promise.resolve(p?.tmux ? { tmux: { ...p.tmux, session: "s", window: "w" } } : p);
  };
  const inRex = await ownReport(env, ["/pi"], 1, parts(async () => rexPart(at)));
  // In Rex, no other program is asked.
  assert.deepEqual(asked, ["rex"]);
  assert.deepEqual(inRex.rex, { server: "unix:///r.sock", block: "block:1", sessionId: "session:1", session: "work", window: "api" });
  assert.equal(inRex.tmux, undefined);
  assert.equal(inRex.rexServer, "unix:///r.sock");
  asked = [];
  const notInRex = await ownReport(env, ["/pi"], 1, parts(async () => undefined));
  assert.deepEqual(asked, ["rex", "herdr", "zellij", "tmux"], "nearest first");
  assert.equal(notInRex.rex, undefined);
  assert.deepEqual(notInRex.tmux, { socket: "/t", pane: "%1", session: "s", window: "w" });
  // Rex unreachable is no Rex.
  const failing = await ownReport(env, ["/pi"], 1, parts(() => Promise.reject(new Error("gone"))));
  assert.equal(failing.rex, undefined);
  assert.deepEqual(failing.tmux, { socket: "/t", pane: "%1", session: "s", window: "w" });
});

test("what the environment alone says: herdr's or zellij's pane before tmux's, tmux's before cmux's, Rex's block only once found", () => {
  const env = { PATH: "/bin", TMUX: "/t,1,0", TMUX_PANE: "%1", HERDR_ENV: "1", HERDR_SOCKET_PATH: "/h.sock", HERDR_PANE_ID: "p1", REX_BLOCK: "block:1" };
  const both = envReport(env);
  assert.deepEqual(both.herdr, { socket: "/h.sock", pane: "p1", workspace: "" });
  assert.equal(both.tmux, undefined);
  assert.equal(both.rex, undefined, "a Rex variable alone is no Rex");
  assert.deepEqual(envReport({ ...env, HERDR_ENV: "" }).tmux, { socket: "/t", pane: "%1", session: "", window: "" });
  // zellij inside tmux is the nearer; its folders as zellij finds them.
  const zj = { ZELLIJ: "0", ZELLIJ_SESSION_NAME: "z", ZELLIJ_SESSION_ID: "abc", ZELLIJ_PANE_ID: "3", ZELLIJ_SOCKET_DIR: "/zs", XDG_CACHE_HOME: "/c" };
  const inZellij = envReport({ ...env, HERDR_ENV: "", ...zj });
  assert.deepEqual(inZellij.zellij, { sockets: "/zs", cache: "/c", session: "z", sessionId: "abc", pane: "3" });
  assert.equal(inZellij.tmux, undefined);
  assert.equal(envReport({ ...env, HERDR_ENV: "", ...zj, ZELLIJ: undefined }).zellij, undefined, "a session's name alone is no zellij");
  const bare = envReport({ PATH: "/bin", ZELLIJ: "0", ZELLIJ_SESSION_NAME: "z", ZELLIJ_PANE_ID: "3", TMPDIR: "/tmpx" }).zellij;
  assert.deepEqual([bare?.sockets, bare?.cache], [`/tmpx/zellij-${process.getuid!()}`, ""]);
  if (process.platform === "linux") assert.equal(envReport({ PATH: "/bin", ZELLIJ: "0", ZELLIJ_SESSION_NAME: "z", ZELLIJ_PANE_ID: "3", XDG_RUNTIME_DIR: "/run/u" }).zellij?.sockets, "/run/u/zellij");
  // cmux is a window the others run in: tmux inside it is the nearer.
  const cx = { CMUX_SOCKET_PATH: "/c.sock", CMUX_WORKSPACE_ID: "W1", CMUX_SURFACE_ID: "S1" };
  assert.deepEqual(envReport({ PATH: "/bin", ...cx }).cmux, { socket: "/c.sock", workspace: "W1", surface: "S1" });
  const tmuxInCmux = envReport({ ...env, HERDR_ENV: "", ...cx });
  assert.deepEqual([tmuxInCmux.tmux?.pane, tmuxInCmux.cmux], ["%1", undefined]);
  assert.equal(envReport({ PATH: "/bin", ...cx, CMUX_SURFACE_ID: undefined }).cmux, undefined, "a socket alone is no cmux tab");
  const found = envReport(env, [], rexPart({ server: "unix:///r", block: "block:1", sessionId: "session:1", session: "s", window: "w" }));
  assert.deepEqual(Object.keys(found).filter((k) => k === "rex" || k === "tmux" || k === "herdr" || k === "zellij"), ["rex"]);
  assert.deepEqual(envReport({ PATH: "/bin" }).tmux ?? envReport({ PATH: "/bin" }).herdr ?? envReport({ PATH: "/bin" }).rex, undefined);
});

test("a command is told the Rex group; pircd groups pis by Rex server and session", async () => {
  const dir = scratch();
  const out = join(dir, "seen.json");
  const cmd = script(dir, "launch", `cat > "${out}"`);
  const l = new Launching({ home: dir });
  await l.launch(parseLaunch([cmd]), report({ rex: rexPane("unix:///r.sock", "block:9") }), { cwd: dir, name: "", launchId: "c" });
  assert.deepEqual(JSON.parse(readFileSync(out, "utf8")).group, { kind: "rex", server: "unix:///r.sock", session: "work", sessionId: "session:w", block: "block:9", window: "api" });
  const a = report({ rex: rexPane("unix:///r.sock", "block:1") });
  assert.equal(groupOf(a), groupOf(report({ rex: { ...rexPane("unix:///r.sock", "block:2"), session: "renamed" } })));
  assert.notEqual(groupOf(a), groupOf(report({ rex: { ...rexPane("unix:///r.sock", "block:1"), sessionId: "session:other" } })));
  assert.notEqual(groupOf(a), groupOf(report({ rex: rexPane("unix:///other.sock", "block:1") })));
});

test("a command gets the request's name first, then its own arguments, and v1 JSON on standard input", async () => {
  const dir = scratch();
  const out = join(dir, "seen");
  const cmd = script(dir, "launch", `printf '%s\\n' "$@" > "${out}.args"; cat > "${out}.json"; pwd > "${out}.pwd"; env > "${out}.env"`);
  const l = new Launching({ home: dir, lang: "C.UTF-8", config: "/c/host.json" });
  const folder = mkdtempSync(join(dir, "work-"));
  await l.launch(parseLaunch([cmd, "--box", "dev"]), report({ tmux: { socket: "/tmp/tmux-1/default", pane: "%4", session: "web", window: "api" } }), { cwd: folder, name: "api", launchId: "req-1" });
  assert.deepEqual(readFileSync(`${out}.args`, "utf8").trim().split("\n"), ["launch", "--box", "dev"]);
  const j = JSON.parse(readFileSync(`${out}.json`, "utf8"));
  assert.equal(j.v, 1);
  assert.equal(j.cwd, folder);
  assert.deepEqual(j.command, ["/opt/pi/bin/pi"]);
  assert.equal(j.name, "api");
  assert.deepEqual(j.group, { kind: "tmux", socket: "/tmp/tmux-1/default", session: "web", window: "api" });
  assert.deepEqual(j.env, { PATH: "/usr/bin:/bin", SHELL: "/bin/zsh", HOME: dir, LANG: "C.UTF-8", PIRC_CONFIG: "/c/host.json", PIRC_LAUNCH: "req-1" });
  // It runs in the home folder, with the pi's PATH, and no TERM.
  assert.equal(realpathSync(readFileSync(`${out}.pwd`, "utf8").trim()), realpathSync(dir));
  const env = readFileSync(`${out}.env`, "utf8");
  assert.match(env, /^PATH=\/usr\/bin:\/bin$/m);
  assert.doesNotMatch(env, /^TERM=/m);

  await l.launch(parseLaunch([cmd]), report(), { cwd: folder, name: "", launchId: "req-2" });
  assert.equal(JSON.parse(readFileSync(`${out}.json`, "utf8")).group, null);
});

test("a command's refusal, a command that cannot run, and one that does not finish", async () => {
  const dir = scratch();
  const l = new Launching({ home: dir });
  const folder = mkdtempSync(join(dir, "f-"));
  const refuse = script(dir, "refuse", 'echo "not in this folder: it is private" >&2\necho more >&2\nexit 3');
  await assert.rejects(l.launch(parseLaunch([refuse]), report(), { cwd: folder, name: "", launchId: "a" }), /^Error: not in this folder: it is private$/);
  await assert.rejects(l.launch(parseLaunch([join(dir, "missing")]), report(), { cwd: folder, name: "", launchId: "b" }), /the launch command could not be run/);
  const e126 = script(dir, "e126", "exit 126");
  await assert.rejects(l.launch(parseLaunch([e126]), report(), { cwd: folder, name: "", launchId: "c" }), /could not be run \(status 126\)/);
  await assert.rejects(l.launch(parseLaunch([refuse]), report(), { cwd: join(dir, "nowhere"), name: "", launchId: "d" }), /no such folder/);
  // The process group goes: what it started too.
  const pidFile = join(dir, "child.pid");
  const hang = script(dir, "hang", `sleep 30 & echo $! > "${pidFile}"; wait`);
  const began = Date.now();
  await assert.rejects(l.launch(parseLaunch({ command: [hang], timeout: 0.5 }), report(), { cwd: folder, name: "", launchId: "e" }), /the launch command did not finish/);
  assert.ok(Date.now() - began < 3000);
  await new Promise((r) => setTimeout(r, 1500));
  const child = Number(readFileSync(pidFile, "utf8"));
  assert.throws(() => process.kill(child, 0), /ESRCH/);
});

test("a command is judged by its exit, not by its output closing: a pi left running holds nothing", async () => {
  const dir = scratch();
  const l = new Launching({ home: dir });
  const pidFile = join(dir, "pi.pid");
  // What it leaves running keeps standard error open.
  const leave = script(dir, "leave", `sleep 30 & echo $! > "${pidFile}"; exit 0`);
  const began = Date.now();
  await l.launch(parseLaunch([leave]), report(), { cwd: dir, name: "", launchId: "a" });
  assert.ok(Date.now() - began < 2000);
  process.kill(Number(readFileSync(pidFile, "utf8")), "SIGKILL");
});

test("launches run one at a time", async () => {
  const dir = scratch();
  const l = new Launching({ home: dir });
  const log = join(dir, "log");
  const slow = script(dir, "slow", `echo start >> "${log}"; sleep 0.3; echo end >> "${log}"`);
  await Promise.all([1, 2, 3].map((n) => l.launch(parseLaunch([slow]), report(), { cwd: dir, name: "", launchId: `r${n}` })));
  assert.deepEqual(readFileSync(log, "utf8").trim().split("\n"), ["start", "end", "start", "end", "start", "end"]);
});

test("with no group, auto opens a window in the background session pirc of the default tmux server, made if missing", { skip: !existsSync("/opt/homebrew/bin/tmux") && !existsSync("/usr/bin/tmux") && "no tmux" }, async () => {
  // A tmux server of the test's own: TMUX_TMPDIR, never the person's.
  const dir = mkdtempSync("/tmp/pirc-tm-");
  const socket = join(dir, `tmux-${userInfo().uid}`, "default");
  const path = `${process.env.PATH ?? ""}:/opt/homebrew/bin:/usr/bin:/bin`;
  // No Rex: auto would open there first, on the person's server.
  const l = new Launching({ home: dir, find: (n, p) => (n === "rex" ? undefined : onPath(n, p)) });
  const r = report({ command: ["/bin/sh", "-c", "sleep 60"], path, tmuxTmpdir: dir });
  try {
    await l.launch({ kind: "auto" }, r, { cwd: dir, name: "one", launchId: "a" });
    // A folder whose name tmux would read as a command to run.
    const odd = join(dir, "a#(touch ran)b");
    mkdirSync(odd);
    await l.launch({ kind: "auto" }, r, { cwd: odd, name: "two#", launchId: "b" });
    const windows = execFileSync("tmux", ["-S", socket, "list-windows", "-t", "=pirc", "-F", "#{window_name} #{pane_current_path}"], { encoding: "utf8", env: { PATH: path } });
    assert.deepEqual(windows.trim().split("\n"), [`one ${realpathSync(dir)}`, `two# ${realpathSync(odd)}`]);
    assert.ok(!existsSync(join(dir, "ran")) && !existsSync(join(userInfo().homedir, "ran")), "nothing in the folder's name was run");
    const env = execFileSync("tmux", ["-S", socket, "show-environment", "-t", "=pirc"], { encoding: "utf8", env: { PATH: path } });
    assert.ok(env.length > 0);
    // A pi that does not start fails the launch.
    await assert.rejects(l.launch({ kind: "auto" }, { ...r, command: ["/bin/sh", "-c", "exit 4"] }, { cwd: dir, name: "dies", launchId: "c" }), /pi closed as soon as it started/);
  } finally {
    execFileSync("tmux", ["-S", socket, "kill-server"], { env: { PATH: path } });
  }
});

test("a tmux window opened beside pi or in the background session is remembered with its process and server, so a pane ID reused after tmux restarts is never read", async () => {
  const dir = scratch();
  const opened = () =>
    recorder((_cmd, args) => {
      if (args.includes("has-session")) return "";
      if (args.includes("#{window_id}")) return "@1\n";
      if (args.includes("new-window") || args.includes("new-session")) return "%5 4242 99\n";
      if (args.includes("#{pane_id} #{pane_dead} #{pane_dead_status}")) return "%5 0 \n";
      return new Error(`unexpected: ${args.join(" ")}`);
    });
  const beside = opened();
  const l = new Launching({ home: dir, run: beside.run, wait: async () => {}, find: (n) => (n === "tmux" ? "/bin/tmux" : undefined) });
  const at = await l.launch({ kind: "tmux" }, report({ tmux: { socket: "/t/default", pane: "%1", session: "web", window: "api" } }), { cwd: dir, name: "", launchId: "a" });
  assert.deepEqual(at && { ...at, env: undefined }, { kind: "tmux", tmux: "/bin/tmux", server: ["-S", "/t/default"], pane: "%5", who: "4242 99", env: undefined });
  const bg = opened();
  const b = new Launching({ home: dir, run: bg.run, wait: async () => {}, find: (n) => (n === "tmux" ? "/bin/tmux" : undefined) });
  const there = await b.launch({ kind: "tmux" }, report(), { cwd: dir, name: "", launchId: "b" });
  assert.equal(there?.kind === "tmux" && there.who, "4242 99");
  // At its first read the pane ID answers for another pane (tmux restarted): gone.
  const later = recorder(() => "%5 777 100 0 claude\n");
  assert.equal(await paneOf(at!, later.run).read(), undefined);
  assert.ok(!later.calls.some((c) => c.args.includes("capture-pane")));
});

// --- pircd's answers -----------------------------------------------------

function machine(o: { launcher?: boolean; setting?: unknown; listWithoutPi?: () => Promise<never[]>; runnable?: () => Promise<string[]>; dir?: string; launchesFile?: string; agentArgs?: (agent: string) => string[] } = {}) {
  const dir = o.dir ?? scratch();
  const seen = join(dir, "seen");
  const cmd = script(dir, "launch", `cat >> "${seen}"`);
  const m = new Machine({
    instanceId: "00ff00ff00ff00ff",
    version: "dev",
    launcher: () => o.launcher ?? true,
    setting: () => parseLaunch(o.setting ?? [cmd]),
    service: () => ({ pi: ["/saved/pi"], path: "/usr/bin:/bin", env: { PIRC_CONFIG: "/c/host.json" }, source: "", autoUpdate: false }),
    updateAvailable: () => "",
    launching: new Launching({ home: dir }),
    maxPayloadBytes: 1 << 20,
    log: () => {},
    runnable: o.runnable ?? (async (c) => c),
    listWithoutPi: o.listWithoutPi,
    launchesFile: o.launchesFile,
    agentArgs: o.agentArgs ?? (() => []),
  });
  return { m, dir, seen: () => (existsSync(seen) ? readFileSync(seen, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []) };
}

const msg = (body: unknown) => create(SessionMessageSchema, { body: body as never });
function ask(m: Machine, o: { own: boolean; named?: Reporter; pis?: Reporter[]; body: unknown; toPi?: (p: Reporter, m: SessionMessage) => void; key?: number; passOn?: (deliver: (r: SessionMessage) => void) => void; announced?: (launchId: string) => boolean }) {
  return new Promise<{ taken: boolean; reply?: SessionMessage }>((resolve) => {
    let taken = false;
    taken = m.take({ own: o.own, named: o.named, pis: o.pis ?? [], clientKey: new Uint8Array([o.key ?? 1]), m: msg(o.body), deliver: (reply) => resolve({ taken, reply }), toPi: (p, mm) => (o.toPi?.(p, mm), resolve({ taken: true })), passOn: o.passOn, announced: o.announced });
    if (!taken) resolve({ taken });
  });
}

test("pircd's own session: launches with no pi from the launcher's saved pi, once per request, and checks folders", async () => {
  const { m, dir, seen } = machine();
  const r1 = await ask(m, { own: true, body: { case: "launch", value: { requestId: "L1", cwd: dir, name: "x" } } });
  assert.equal(r1.reply?.body.case, "accepted");
  // A repeat of the request is answered, not run again.
  const r2 = await ask(m, { own: true, body: { case: "launch", value: { requestId: "L1", cwd: dir, name: "x" } } });
  assert.equal(r2.reply?.body.case, "accepted");
  assert.equal(seen().length, 1);
  assert.deepEqual(seen()[0].command, ["/saved/pi"]);
  assert.equal(seen()[0].group, null);
  const bad = await ask(m, { own: true, body: { case: "checkFolder", value: { requestId: "c", path: join(dir, "nope") } } });
  assert.equal(bad.reply?.body.case, "error");
  const ok = await ask(m, { own: true, body: { case: "checkFolder", value: { requestId: "c", path: dir } } });
  assert.equal(ok.reply?.body.case, "accepted");
  const other = await ask(m, { own: true, body: { case: "prompt", value: { requestId: "p", text: "hi" } as never } });
  assert.equal(other.reply?.body.case, "error");
  const a = m.announcement(undefined);
  assert.equal(a.startsAgents, true);
  assert.deepEqual(a.requests, ["launch", "check_folder", "list_past_sessions"]);
  assert.equal(a.launcher, "command");
});

test("a pi's launch beside its group goes through pircd with the newest report of that group; a pi that has not reported launches itself, its answer kept", async () => {
  const { m, dir, seen } = machine();
  const old: Reporter = { instanceId: "a" };
  // Passed on to the pi, whose answer is kept: a repeat once it has
  // reported is answered, not run again by pircd.
  let passed = 0;
  const passOn = (d: (r: SessionMessage) => void) => (passed++, d(msg({ case: "accepted", value: { requestId: "x" } })));
  assert.equal((await ask(m, { own: false, named: old, passOn, body: { case: "launch", value: { requestId: "x", cwd: dir, name: "" } } })).reply?.body.case, "accepted");
  m.reported(old, report({ tmux: { socket: "/t/default", pane: "%9", session: "s", window: "w" } }));
  assert.equal((await ask(m, { own: false, named: old, pis: [old], passOn, body: { case: "launch", value: { requestId: "x", cwd: dir, name: "" } } })).reply?.body.case, "accepted");
  assert.equal(passed, 1);
  assert.equal(seen().length, 0);
  // Without a way on (no carry), it is left to the pi.
  assert.equal((await ask(m, { own: false, named: { instanceId: "b" }, body: { case: "launch", value: { requestId: "x2", cwd: dir, name: "" } } })).taken, false);
  const tmux = { socket: "/t/default", pane: "%1", session: "web", window: "api" };
  const p1: Reporter = { instanceId: "p1" };
  const p2: Reporter = { instanceId: "p2" };
  m.reported(p1, report({ tmux, command: ["/old/pi"] }));
  m.reported(p2, report({ tmux: { ...tmux, pane: "%2" }, command: ["/new/pi"] }));
  const r = await ask(m, { own: false, named: p1, pis: [p1, p2], body: { case: "launch", value: { requestId: "y", cwd: dir, name: "n" } } });
  assert.equal(r.reply?.body.case, "accepted");
  assert.deepEqual(seen()[0].command, ["/new/pi"]);
  assert.deepEqual(seen()[0].group, { kind: "tmux", socket: "/t/default", session: "web", window: "api" });
  // A pi's own requests stay with it.
  assert.equal((await ask(m, { own: false, named: p1, pis: [p1], body: { case: "listPastSessions", value: { requestId: "z", allFolders: true } } })).taken, false);
  // Newest in the group, a Claude Code session, which says no pi command:
  // the pi opens there, with the saved pi.
  const cc: Reporter = { instanceId: "cc" };
  m.reported(cc, report({ tmux: { ...tmux, pane: "%3" }, command: [] }));
  assert.equal((await ask(m, { own: false, named: p1, pis: [p1, p2, cc], body: { case: "launch", value: { requestId: "y2", cwd: dir, name: "n" } } })).reply?.body.case, "accepted");
  assert.deepEqual(seen()[1].command, ["/saved/pi"]);
  assert.deepEqual(seen()[1].group, { kind: "tmux", socket: "/t/default", session: "web", window: "api" });
});

test("a launch runs once across a restart of pircd, and not at all once its pi is announced", async () => {
  const dir = scratch();
  const file = join(dir, "launches.json");
  const launch = (id: string) => ({ case: "launch", value: { requestId: id, cwd: dir, name: "x" } });
  const first = machine({ dir, launchesFile: file });
  assert.equal((await ask(first.m, { own: true, body: launch("L1") })).reply?.body.case, "accepted");
  assert.equal(first.seen().length, 1);
  // A new pircd: the repeat is answered from the file.
  const second = machine({ dir, launchesFile: file });
  assert.equal((await ask(second.m, { own: true, body: launch("L1") })).reply?.body.case, "accepted");
  assert.equal(second.seen().length, 1, "not run again");
  // One the pircd before began and never answered: it counts once its pi is announced.
  const kept = JSON.parse(readFileSync(file, "utf8"));
  kept[`01/L2`] = { at: Date.now() };
  writeFileSync(file, JSON.stringify(kept));
  let up = false;
  setTimeout(() => (up = true), 300);
  const third = machine({ dir, launchesFile: file });
  assert.equal((await ask(third.m, { own: true, body: launch("L2"), announced: (id) => up && id === "L2" })).reply?.body.case, "accepted");
  assert.equal(third.seen().length, 1, "not run again");
  // A launch whose pi is announced already is not run.
  assert.equal((await ask(third.m, { own: true, body: launch("L3"), announced: (id) => id === "L3" })).reply?.body.case, "accepted");
  assert.equal(third.seen().length, 1);
});

test("past sessions for pircd's own session: from the newest pi, else from pi's package, else a readable error", async () => {
  const p: Reporter = { instanceId: "p" };
  const { m } = machine({ listWithoutPi: async () => [] });
  m.reported(p, report());
  let to: Reporter | undefined;
  await ask(m, { own: true, pis: [p], body: { case: "listPastSessions", value: { requestId: "a", allFolders: true } }, toPi: (r) => (to = r) });
  assert.equal(to, p);
  const none = await ask(m, { own: true, pis: [], body: { case: "listPastSessions", value: { requestId: "b", allFolders: true } } });
  assert.equal(none.reply?.body.case, "pastSessions");
  const { m: failing } = machine({ listWithoutPi: async () => Promise.reject(new Error("no pi")) });
  const err = await ask(failing, { own: true, pis: [], body: { case: "listPastSessions", value: { requestId: "c", allFolders: false } } });
  assert.equal(err.reply?.body.case, "error");
  assert.equal(err.reply?.body.case === "error" && err.reply.body.value.message, "past sessions need a pi running here");
});

// --- The launcher's service ------------------------------------------------

test("the service files: restarted only after a failure, never given up on, killing only pircd", () => {
  const plist = launchdPlist("abc123", ["/usr/bin/env", "node", "/x/pircd.js"], { PATH: "/opt/bin", PIRC_CONFIG: "/c/host.json", PIRC_PIRCD_SERVICE: "1" }, "/s/pircd.log");
  assert.match(plist, /<string>dev\.pirc\.pircd\.abc123<\/string>/);
  assert.match(plist, /<key>KeepAlive<\/key>\s*<dict>\s*<key>SuccessfulExit<\/key>\s*<false\/>/);
  assert.match(plist, /<key>ThrottleInterval<\/key>\s*<integer>1<\/integer>/);
  assert.match(plist, /<key>AbandonProcessGroup<\/key>\s*<true\/>/);
  assert.match(plist, /<string>\/usr\/bin\/env<\/string>\s*<string>node<\/string>/);
  const unit = systemdUnit(["/usr/bin/env", "node", "/x/pircd.js"], { PATH: "/opt/bin", PIRC_CONFIG: "/c/host.json" }, true);
  assert.match(unit, /\[Unit\][^[]*StartLimitIntervalSec=0/);
  for (const l of ["Restart=on-failure", "RestartSec=1", "KillMode=process", "RestartSteps=10", "RestartMaxDelaySec=60", 'Environment="PIRC_CONFIG=/c/host.json"', 'ExecStart="/usr/bin/env" "node" "/x/pircd.js"']) assert.ok(unit.includes(l), l);
  assert.doesNotMatch(systemdUnit(["/x"], {}, false), /RestartSteps/);
});

test("installing, starting and removing the item: one per account folder, by launchctl and systemctl", async () => {
  const home = scratch();
  const svc = { path: "/opt/bin", env: { PIRC_PIRCD: "1", PI_X: "y" }, source: "", autoUpdate: false };
  const mac = recorder((_c, a) => (a[0] === "print" ? new Error("not loaded") : ""));
  await install({ id: "abc", config: "/c/host.json", root: "/r", service: svc, log: "/s/log", run: mac.run, platform: "darwin", home, uid: 501 });
  assert.ok(installed("abc", "darwin", home));
  assert.deepEqual(mac.calls.map((c) => c.args.join(" ")), ["bootout gui/501/dev.pirc.pircd.abc", "print gui/501/dev.pirc.pircd.abc", `bootstrap gui/501 ${serviceFile("abc", "darwin", home)}`]);
  const plist = readFileSync(serviceFile("abc", "darwin", home), "utf8");
  assert.match(plist, /<key>PIRC_PIRCD<\/key>\s*<string>1<\/string>/);
  assert.doesNotMatch(plist, /PI_X/);
  const kick = recorder();
  await start({ id: "abc", run: kick.run, platform: "darwin", uid: 501 });
  assert.deepEqual(kick.calls[0]!.args, ["kickstart", "gui/501/dev.pirc.pircd.abc"]);
  const linux = recorder((_c, a) => (a[0] === "--version" ? "systemd 255 (255.4-1)\n" : ""));
  await install({ id: "abc", config: "/c/host.json", root: "/r", service: svc, log: "/s/log", run: linux.run, platform: "linux", home });
  assert.deepEqual(linux.calls.map((c) => c.args.join(" ")), ["--version", "--user daemon-reload", "--user enable pirc-pircd-abc.service", "--user reset-failed pirc-pircd-abc.service", "--user start pirc-pircd-abc.service"]);
  assert.match(readFileSync(serviceFile("abc", "linux", home), "utf8"), /RestartSteps=10/);
  const off = recorder();
  await remove({ id: "abc", run: off.run, platform: "linux", home });
  assert.ok(!installed("abc", "linux", home));
  assert.deepEqual(off.calls[0]!.args, ["--user", "disable", "--now", "pirc-pircd-abc.service"]);
});

test("macOS: a restart waits for launchd to let go of the old job and tries the bootstrap again; a start loads an item launchd lost", async () => {
  const home = scratch();
  const svc = { path: "/opt/bin", env: {}, source: "", autoUpdate: false };
  // Still loaded twice after the bootout; the first bootstrap fails as launchd does then.
  let prints = 0;
  let boots = 0;
  const mac = recorder((_c, a) => {
    if (a[0] === "print") return ++prints <= 2 ? "loaded" : new Error("Could not find service");
    if (a[0] === "bootstrap") return ++boots === 1 ? new Error("Bootstrap failed: 5: Input/output error") : "";
    return "";
  });
  await install({ id: "abc", config: "/c/host.json", root: "/r", service: svc, log: "/s/log", run: mac.run, platform: "darwin", home, uid: 501, restart: true, sleep: async () => {} });
  assert.deepEqual(mac.calls.map((c) => c.args[0]), ["bootout", "print", "print", "print", "bootstrap", "bootstrap"]);
  // A kickstart of an item launchd does not have loaded loads it again from its file.
  const lost = recorder((_c, a) => (a[0] === "kickstart" ? new Error("Could not find service") : ""));
  await start({ id: "abc", run: lost.run, platform: "darwin", uid: 501, home, sleep: async () => {} });
  assert.deepEqual(lost.calls.map((c) => c.args.join(" ")), ["kickstart gui/501/dev.pirc.pircd.abc", `bootstrap gui/501 ${serviceFile("abc", "darwin", home)}`]);
});

test("the move from the launcher before pircd: settings carried into host.json, pircd's item in, the old item and window out, only beside its own host.json", async () => {
  const home = scratch();
  const config = join(home, "pirc", "host.json");
  mkdirSync(join(home, "pirc"));
  writeFileSync(config, JSON.stringify({ relay: "pirc-e2e:anchor", pircd: true, label: "box" }));
  const old = oldServiceFile("linux", home);
  mkdirSync(join(old, ".."), { recursive: true });
  writeFileSync(old, "[Service]\n");
  // launcher.json beside another host.json: not this one's to move.
  // This pi's settings, made as /pirc launcher on makes them.
  const settings = (autoUpdate: boolean) => ({ pi: ["/new/pi"], path: "/now/bin", env: { PIRC_PIRCD: "1", SHELL: "/bin/zsh", TMUX_TMPDIR: "/tt" }, source: "npm:pirc-extension", autoUpdate });
  const elsewhere = recorder();
  assert.equal(await migrate({ id: "abc", config, root: "/r", log: "/s/log", run: elsewhere.run, platform: "linux", home, settings }), undefined);
  assert.equal(elsewhere.calls.length, 0);
  writeFileSync(join(home, "pirc", "launcher.json"), JSON.stringify({ pi: ["/n", "/pi"], path: "/opt/bin", env: { PIRC_CONFIG: config }, source: "npm:pirc-extension", autoUpdate: true, updatedAt: 5 }));
  // An install that fails leaves the old launcher, and host.json, as they were.
  const failing = recorder((_c, a) => (a[1] === "start" ? new Error("Failed to connect to bus") : ""));
  await assert.rejects(migrate({ id: "abc", config, root: "/r", log: "/s/log", run: failing.run, platform: "linux", home, settings }), /bus/);
  assert.equal(JSON.parse(readFileSync(config, "utf8")).launcher, undefined);
  assert.ok(existsSync(old));
  // While the service commands run, host.json is not locked, and not yet changed.
  const during: string[] = [];
  const r = recorder((c, a) => {
    if (c === "systemctl" && a[1] === "start") during.push(`${existsSync(`${config}.lock`)} ${JSON.parse(readFileSync(config, "utf8")).launcher}`);
    return "";
  });
  assert.match((await migrate({ id: "abc", config, root: "/r", log: "/s/log", run: r.run, platform: "linux", home, settings }))!, /runs inside pircd/);
  assert.deepEqual(during, ["false undefined"]);
  const f = JSON.parse(readFileSync(config, "utf8"));
  assert.equal(f.launcher, true);
  assert.equal(f.label, "box");
  assert.deepEqual(f.launcherService, { ...settings(true), updatedAt: 5 });
  assert.match(readFileSync(serviceFile("abc", "linux", home), "utf8"), /Environment="TMUX_TMPDIR=\/tt"/);
  assert.ok(installed("abc", "linux", home));
  assert.ok(!existsSync(old));
  assert.ok(!existsSync(join(home, "pirc", "launcher.json")));
  const seq = r.calls.map((c) => `${c.cmd} ${c.args.join(" ")}`);
  const startNew = seq.indexOf("systemctl --user start pirc-pircd-abc.service");
  const stopOld = seq.indexOf("systemctl --user disable --now pirc-launcher.service");
  assert.ok(startNew >= 0 && stopOld > startNew, seq.join("\n"));
  assert.ok(seq.includes("tmux kill-window -t =pirc:=launcher"));
  assert.equal(pircdSettings(config, {}).launcher, true);
  // Nothing left to move.
  assert.equal(await migrate({ id: "abc", config, root: "/r", log: "/s/log", run: recorder().run, platform: "linux", home, settings }), undefined);
});

test("host.json written by several processes at once keeps every one's keys", async () => {
  const dir = scratch();
  const config = join(dir, "host.json");
  writeFileSync(config, "{}");
  const writer = join(dir, "writer.ts");
  const src = new URL("../src/config.ts", import.meta.url).pathname;
  writeFileSync(writer, `import { updateConfig } from ${JSON.stringify(src)};\nconst k = process.argv[2];\nconst nap = new Int32Array(new SharedArrayBuffer(4));\n// A few milliseconds between reading and writing, as a slow disk would take.\nfor (let i = 1; i <= 25; i++) updateConfig((f) => (Atomics.wait(nap, 0, 0, 3), { ...f, [k]: i }), ${JSON.stringify(config)});\n`);
  const n = 6;
  await Promise.all(
    Array.from({ length: n }, (_, i) =>
      new Promise<void>((resolve, reject) => {
        const c = spawn(process.execPath, ["--experimental-transform-types", "--no-warnings", writer, `k${i}`], { stdio: "inherit" });
        c.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`writer ${i}: ${code}`))));
      }),
    ),
  );
  const f = JSON.parse(readFileSync(config, "utf8"));
  for (let i = 0; i < n; i++) assert.equal(f[`k${i}`], 25, JSON.stringify(f));
  assert.ok(!existsSync(`${config}.lock`));
  updateConfig((x) => ({ ...x, done: true }), config);
  assert.equal(JSON.parse(readFileSync(config, "utf8")).done, true);
});

test("the launcher setting is host.json's alone: a pi whose environment reads pircd as off still sees it on", () => {
  const dir = scratch();
  const config = join(dir, "host.json");
  writeFileSync(config, JSON.stringify({ launcher: true }));
  assert.equal(pircdSettings(config, { PIRC_PIRCD: "1" }).launcher, true);
  assert.equal(pircdSettings(config, { PIRC_PIRCD: "0" }).launcher, true);
  assert.equal(pircdSettings(config, {}).launcher, true);
  writeFileSync(config, JSON.stringify({ pircd: true }));
  assert.equal(pircdSettings(config, {}).launcher, false);
});

test("host.json's lock: pircd waits for it without holding up its event loop; the writes from before pircd never fail for it", async () => {
  const dir = scratch();
  const config = join(dir, "host.json");
  writeFileSync(config, "{}");
  // Held by a live process: this one, under another start time it still has.
  const me = processId(process.pid)!;
  writeFileSync(`${config}.lock`, JSON.stringify(me));
  let ticks = 0;
  const t = setInterval(() => ticks++, 10);
  try {
    const done = updateConfigAsync((f) => ({ ...f, a: 1 }), config);
    await new Promise((r) => setTimeout(r, 400));
    rmSync(`${config}.lock`, { force: true });
    await done;
  } finally {
    clearInterval(t);
  }
  assert.ok(ticks >= 20, `the event loop ran while waiting (${ticks} ticks)`);
  assert.equal(JSON.parse(readFileSync(config, "utf8")).a, 1);
  // A lock that is never let go: the relay is written all the same, as before pircd.
  writeFileSync(`${config}.lock`, JSON.stringify(me));
  updateConfig((f) => ({ ...f, relay: "wss://r" }), config, true);
  assert.equal(JSON.parse(readFileSync(config, "utf8")).relay, "wss://r");
  assert.throws(() => updateConfig((f) => ({ ...f, b: 1 }), config), /held by another process/);
  rmSync(`${config}.lock`);
});

test("the person's own arguments for pi go after pi's command in a launch", async () => {
  const { m, dir, seen } = machine({ agentArgs: (a) => (a === "pi" ? ["--model", "x/y"] : ["no"]) });
  const r = await ask(m, { own: true, body: { case: "launch", value: { requestId: "A1", cwd: dir, name: "x" } } });
  assert.equal(r.reply?.body.case, "accepted");
  assert.deepEqual(seen()[0].command, ["/saved/pi", "--model", "x/y"]);
});

test("a new agent joins this pircd's account, and is never marked as pircd's service", () => {
  const l = new Launching({ home: "/h", config: "/mine/host.json", find: () => undefined });
  const env = l.env(report({ env: { PIRC_CONFIG: "/other/host.json", PIRC_PIRCD_SERVICE: "1", PI_X: "1" } }), "L1");
  assert.equal(env.PIRC_CONFIG, "/mine/host.json");
  assert.equal(env.PIRC_PIRCD_SERVICE, undefined);
  assert.equal(env.PI_X, "1");
  assert.equal(new Launching({ home: "/h", config: "/mine/host.json" }).env(report({ env: {} }), "L1").PIRC_CONFIG, "/mine/host.json");
});

test("the launcher a launch naming none uses is the setting's own choice beside the newest pi, not the first on PATH", () => {
  const beside = report({ tmux: { socket: "/t", pane: "%1", session: "s", window: "w" } });
  assert.equal(machine({ setting: "auto" }).m.defaultLauncher(beside), "tmux");
  assert.equal(machine({ setting: "auto" }).m.defaultLauncher(report({ herdr: { socket: "/h", pane: "p1", workspace: "w1" }, tmux: { socket: "/t", pane: "%1", session: "s", window: "w" } })), "herdr");
  assert.equal(machine({ setting: "tmux" }).m.defaultLauncher(beside), "tmux");
  assert.equal(machine().m.defaultLauncher(beside), "command");
});
