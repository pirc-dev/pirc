// Opening a new pi beside this one (src/launch.ts): what each launcher asks
// of its multiplexer, the new pi's variables and folder, and launchers
// another extension gives.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { builtInLauncher, herdrLauncher, launcherDescription, LauncherChoice, launchEnv, launchFolder, launchName, parseLauncher, onPath, piCommand, rexLauncher, runnable, runsPi, STARTED_MS, tmuxLauncher } from "../src/launch.ts";
import { rexHere, type RexAt } from "../src/rex.ts";
import { oneShotHerdr } from "./herdr-stand-in.ts";
import { RexStandIn } from "./rex-stand-in.ts";

test("tmux: a window after pi's, in the background, named, in the folder, with the variables, on pi's server by its socket", async () => {
  const calls: { cmd: string; args: string[]; env: NodeJS.ProcessEnv }[] = [];
  const env = { TMUX: "/tmp/tmux-1/x,1,0", TMUX_PANE: "%3" };
  const waits: number[] = [];
  const answer = (args: string[]) => (args[2] === "new-window" ? "%9 41 7\n" : args[5] === "%3" ? "@4\n" : "%9 0 0\n");
  const l = tmuxLauncher(env, async (cmd, args, e) => (calls.push({ cmd, args, env: e }), answer(args)), async (ms) => void waits.push(ms));
  assert.equal(l?.name, "tmux");
  await l!.launch({ cwd: "/w", command: ["/node", "/pi.js"], env: { PIRC_LAUNCH: "r1", PI_OFFLINE: "1" }, name: "w #2" });
  const on = ["-S", "/tmp/tmux-1/x"];
  assert.deepEqual(calls, [{ cmd: "tmux", args: [...on, "display-message", "-p", "-t", "%3", "#{window_id}"], env }, {
    cmd: "tmux",
    args: [...on, "new-window", "-d", "-a", "-P", "-F", "#{pane_id} #{pane_pid} #{pid}", "-t", "@4", "-n", "w ##2", "-c", "/w", "-e", "PIRC_LAUNCH=r1", "-e", "PI_OFFLINE=1", "--", "/node", "/pi.js"],
    env,
  }, { cmd: "tmux", args: [...on, "display-message", "-p", "-t", "%9", "#{pane_id} #{pane_dead} #{pane_dead_status}"], env }]);
  // Looked at once pi has had time to start.
  assert.deepEqual(waits, [STARTED_MS]);
  // No name: tmux's own.
  await l!.launch({ cwd: "/w", command: ["pi"], env: {}, name: "" });
  assert.deepEqual(calls[4].args, [...on, "new-window", "-d", "-a", "-P", "-F", "#{pane_id} #{pane_pid} #{pid}", "-t", "@4", "-c", "/w", "--", "pi"]);
  // tmux expands the folder as a format too, where #(...) would run a command.
  await l!.launch({ cwd: "/w/a#(touch x)", command: ["pi"], env: {}, name: "" });
  assert.deepEqual(calls[7].args.slice(-4), ["-c", "/w/a##(touch x)", "--", "pi"]);
  assert.equal(tmuxLauncher({ TMUX_PANE: "%3" }), undefined);
});

test("tmux: a pi that closes at once fails the launch, with its status when tmux kept the window", async () => {
  const env = { TMUX: "/tmp/tmux-1/x,1,0", TMUX_PANE: "%3" };
  const launcher = (dead: string | Error) =>
    tmuxLauncher(env, async (_cmd, args) => {
      if (args[2] === "new-window") return "%9\n";
      if (args[5] === "%3") return "@4\n";
      if (dead instanceof Error) throw dead;
      return dead;
    }, async () => {})!;
  const go = (l: ReturnType<typeof launcher>) => l.launch({ cwd: "/w", command: ["/node", "/pi.js"], env: {}, name: "" });
  // Closed: tmux no longer has the pane.
  await assert.rejects(go(launcher(new Error("can't find pane: %9"))), /^Error: pi closed as soon as it started; start pi by hand/);
  // Kept by remain-on-exit, dead.
  await assert.rejects(go(launcher("%9 1 134\n")), /^Error: pi closed as soon as it started, with status 134; /);
  // Gone, which tmux answers for no pane rather than refusing.
  await assert.rejects(go(launcher("  \n")), /^Error: pi closed as soon as it started; /);
  await go(launcher("%9 0 \n"));
});

test("herdr: a tab in pi's workspace, not focused, labelled, running the command", async () => {
  const asked: [string, object][] = [];
  let closed = 0;
  const l = herdrLauncher({ HERDR_ENV: "1", HERDR_SOCKET_PATH: "/run/herdr.sock", HERDR_PANE_ID: "p7" }, () => ({
    ask: async (method, params) => {
      asked.push([method, params]);
      return method === "pane.current" ? { pane: { workspace_id: "w2" } } : {};
    },
    close: () => void closed++,
  }));
  assert.equal(l?.name, "herdr");
  await l!.launch({ cwd: "/w", command: ["pi"], env: { PIRC_LAUNCH: "r1" }, name: "w" });
  await l!.launch({ cwd: "/w", command: ["pi"], env: {}, name: "" });
  assert.deepEqual(asked, [
    ["pane.current", { caller_pane_id: "p7" }],
    ["layout.apply", { workspace_id: "w2", tab_label: "w", focus: false, root: { type: "pane", cwd: "/w", command: ["pi"], env: { PIRC_LAUNCH: "r1" } } }],
    ["pane.current", { caller_pane_id: "p7" }],
    ["layout.apply", { workspace_id: "w2", focus: false, root: { type: "pane", cwd: "/w", command: ["pi"], env: {} } }],
  ]);
  assert.equal(closed, 2);
  assert.equal(herdrLauncher({ HERDR_SOCKET_PATH: "/s", HERDR_PANE_ID: "p" }), undefined);
});

// herdr answers one request per connection: the launch's two requests
// must each open their own, or the second fails with "write EPIPE".
test("herdr: the launch over a socket that answers once per connection", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pirc-herdr-"));
  const path = join(dir, "herdr.sock");
  const asked: string[] = [];
  const server = oneShotHerdr((req) => (asked.push(req.method), req.method === "pane.current" ? { pane: { workspace_id: "w2" } } : {}));
  await new Promise<void>((r) => server.listen(path, r));
  try {
    const l = herdrLauncher({ HERDR_ENV: "1", HERDR_SOCKET_PATH: path, HERDR_PANE_ID: "p7" });
    await l!.launch({ cwd: "/w", command: ["pi"], env: {}, name: "w" });
    assert.deepEqual(asked, ["pane.current", "layout.apply"]);
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Rex: a tab in the session that holds pi's block now, in the background, labelled, run directly, then looked at", async () => {
  const rex = new RexStandIn();
  const { session, block } = rex.session("work", "api", 500);
  const env = { REX_BLOCK: block.id, PATH: "/bin" };
  const at: RexAt = { server: rex.endpoint, block: block.id, sessionId: session.id, session: "work", windowId: session.windows[0]!.id, window: "api", windowNumber: 1, pane: "" };
  const waits: number[] = [];
  let asked = 0;
  // Where pi's block is, asked again at the launch.
  const here: typeof rexHere = async () => (asked++, at);
  const l = rexLauncher({ ...env, REX_BIN_DIR: "/nowhere" }, at, rex.run, async (ms) => void waits.push(ms), here);
  assert.equal(l?.name, "rex");
  assert.equal(l?.label, "new Rex tab");
  assert.equal(launcherDescription(l!, { kind: "rex", group: "work" }), "a tab in Rex session work");
  // Rex's command, found on pi's PATH; the stand-in answers in its place.
  const rexDir = mkdtempSync(join(tmpdir(), "pirc-rex-"));
  writeFileSync(join(rexDir, "rex"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const withRex = rexLauncher({ ...env, PATH: rexDir }, at, rex.run, async (ms) => void waits.push(ms), here)!;
  await withRex.launch({ cwd: "/w", command: ["/node", "/pi.js"], env: { PIRC_LAUNCH: "r1" }, name: "w #2" });
  assert.equal(asked, 1);
  assert.deepEqual(waits, [STARTED_MS]);
  const w = session.windows.at(-1)!;
  assert.equal(w.label, "w #2");
  assert.deepEqual(w.blocks[0]!.command, ["/node", "/pi.js"]);
  assert.deepEqual(w.blocks[0]!.env, { PIRC_LAUNCH: "r1", REX_SERVER: rex.endpoint });
  // A pi that closes at once.
  rex.exitsWith = 1;
  await assert.rejects(withRex.launch({ cwd: "/w", command: ["pi"], env: {}, name: "" }), /pi closed as soon as it started, with status 1/);
  // pi's block gone since.
  const gone = rexLauncher(env, at, rex.run, async () => {}, async () => undefined)!;
  await assert.rejects(gone.launch({ cwd: "/w", command: ["pi"], env: {}, name: "" }), /pi's Rex block has gone/);
});

test("the built-in launcher: Rex's once pi is found in its block, before herdr's and tmux's; else as before", () => {
  const env = { REX_BLOCK: "block:1", HERDR_ENV: "1", HERDR_SOCKET_PATH: "/h", HERDR_PANE_ID: "p", TMUX: "/t,1,0", TMUX_PANE: "%1" };
  const at = { server: "unix:///r", block: "block:1", sessionId: "s", session: "w", windowId: "x", window: "y", windowNumber: 1, pane: "" };
  assert.equal(builtInLauncher(env, at)?.name, "rex");
  // REX_BLOCK alone is not enough: a multiplexer started in Rex passes it on.
  assert.equal(builtInLauncher(env)?.name, "herdr");
  assert.equal(builtInLauncher({ REX_BLOCK: "block:1", TMUX: "/t,1,0", TMUX_PANE: "%1" })?.name, "tmux");
  assert.equal(builtInLauncher({ REX_BLOCK: "block:1" }), undefined);
  // The choice follows what is found, each time it is asked.
  let found: typeof at | undefined;
  const c = new LauncherChoice(() => {}, () => builtInLauncher(env, found));
  assert.equal(c.current?.name, "herdr");
  found = at;
  assert.equal(c.current?.name, "rex");
});

test("the new pi gets pi's and PiRC's settings, no token, and its launch", () => {
  assert.deepEqual(launchEnv({ PI_CODING_AGENT_DIR: "/a", PIRC_CONFIG: "/c", PIRC_TOKEN: "t", PIRC_LAUNCH: "old", PI_CODING_AGENT: "true", HOME: "/h", PIPE: "x" }, "r2"),
    { PI_CODING_AGENT_DIR: "/a", PIRC_CONFIG: "/c", PIRC_LAUNCH: "r2" });
  // The Rex server it names, not the block it runs in.
  assert.deepEqual(launchEnv({ REX_SERVER: "unix:///r.sock", REX_BLOCK: "block:1", REX_BIN_DIR: "/r" }, "r3"), { REX_SERVER: "unix:///r.sock", PIRC_LAUNCH: "r3" });
});

test("the command is this pi's runtime and entry point, else pi", () => {
  const dir = mkdtempSync(join(tmpdir(), "pirc-launch-"));
  const entry = join(dir, "cli.js");
  writeFileSync(entry, "");
  assert.deepEqual(piCommand(["/node", entry], "/node"), ["/node", entry]);
  assert.deepEqual(piCommand(["/node", join(dir, "gone.js")], "/node"), ["pi"]);
});

test("the command to run now: the first that runs pi, by full path, else why none does", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pirc-launch-"));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  const script = (file: string, body: string) => writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  // A node on the PATH that runs what it is given, and a pi there.
  script(join(bin, "node"), 'exec /bin/sh "$@"');
  script(join(bin, "pi"), "echo 1.5.2");
  const entry = join(dir, "cli.js");
  script(entry, "echo 1.5.2");
  const env = { PATH: `relative:${join(dir, "none")}:${bin}` };
  const tried: string[][] = [];
  const only = (ok: (t: string[]) => boolean) => async (t: string[]) => (tried.push(t), ok(t) ? undefined : `no: ${t.join(" ")}`);

  // This runtime while it runs pi; then the runtime of its name on the
  // PATH; then the entry point alone; then pi.
  assert.deepEqual(await runnable(["/old/node", entry], env, only(() => true)), ["/old/node", entry]);
  tried.length = 0;
  assert.deepEqual(await runnable(["/old/node", entry], env, only((t) => t.length === 1 && t[0] === join(bin, "pi"))), [join(bin, "pi")]);
  assert.deepEqual(tried, [["/old/node", entry], [join(bin, "node"), entry], [entry], [join(bin, "pi")]]);
  // pi from the PATH, by its full path; tried once.
  tried.length = 0;
  assert.deepEqual(await runnable(["pi"], env, only(() => true)), ["pi"]);
  await assert.rejects(runnable(["pi"], env, only(() => false)), /^Error: pi does not start here: no: pi$/);
  assert.deepEqual(tried, [["pi"], ["pi"], [join(bin, "pi")]]);
  await assert.rejects(runnable(["pi"], { PATH: "" }, only(() => false)), /^Error: pi does not start here: no: pi$/);

  // The real look, pi --version: a runtime that is gone does not run pi,
  // the one on the PATH does.
  assert.equal(await runsPi([join(bin, "node"), entry], env), undefined);
  assert.match((await runsPi([join(dir, "gone"), entry], env))!, /ENOENT/);
  // An upgraded node: the old one dies at once, the PATH's runs pi.
  mkdirSync(join(dir, "old"));
  const old = join(dir, "old", "node");
  script(old, "echo 'dyld: Library not loaded' >&2; exit 134");
  assert.equal(await runsPi([old, entry], env), "dyld: Library not loaded");
  assert.deepEqual(await runnable([old, entry], env), [join(bin, "node"), entry]);
  assert.equal(onPath("node", env.PATH), join(bin, "node"));
  assert.equal(onPath("cli.js", env.PATH), undefined);
});

test("a folder: ~ is home, and it must be a folder that exists, given in full", () => {
  const home = mkdtempSync(join(tmpdir(), "pirc-home-"));
  const file = join(home, "f");
  writeFileSync(file, "");
  assert.deepEqual(launchFolder("~", home), { path: home });
  assert.deepEqual(launchFolder(` ${home} `, home), { path: home });
  assert.deepEqual(launchFolder("~/f", home), { problem: `not a folder: ${file}` });
  assert.deepEqual(launchFolder("~/nope", home), { problem: `no such folder: ${join(home, "nope")}` });
  assert.deepEqual(launchFolder("src", home), { problem: "not a full path: src" });
  assert.deepEqual(launchFolder("", home), { problem: "no folder given" });
});

test("a window's name is one line, without control characters, at most 64 characters", () => {
  assert.equal(launchName("  my\tproject\n\u0007x  "), "my project x");
  assert.equal(launchName("a".repeat(80)), "a".repeat(64));
  assert.equal(launchName(""), "");
});

test("another extension's launcher replaces the built-in one, false turns launching off, null hands back", async () => {
  let changes = 0;
  const builtIn = { name: "tmux", launch: async () => {} };
  const c = new LauncherChoice(() => changes++, () => builtIn);
  assert.equal(c.current?.name, "tmux");
  const got: object[] = [];
  c.give({ name: " kitty ", launch: (o: object) => void got.push(o) });
  assert.equal(c.current?.name, "kitty");
  await c.current!.launch({ cwd: "/w", command: ["pi"], env: {}, name: "w" });
  assert.deepEqual(got, [{ cwd: "/w", command: ["pi"], env: {}, name: "w" }]);
  c.give(false);
  assert.equal(c.current, undefined);
  c.give(null);
  assert.equal(c.current, builtIn);
  assert.equal(changes, 3);
  assert.throws(() => parseLauncher({ name: "x" }), /pirc:launcher takes/);
  const given = parseLauncher({ name: "box", label: " new\ncontainer ", description: "pi in a podman container", launch: async () => {} });
  assert.equal(given?.label, "new container");
  assert.equal(given?.description, "pi in a podman container");
  assert.equal(parseLauncher({ name: "box", label: 3, launch: async () => {} })?.label, undefined);
  assert.equal(launcherDescription({ name: "tmux", launch: async () => {} }, { kind: "tmux", group: "work" }), "a window in tmux session work");
  assert.equal(launcherDescription({ name: "herdr", launch: async () => {} }, { kind: "herdr", group: "main" }), "a tab in herdr workspace main");
  assert.equal(launcherDescription({ name: "kitty", launch: async () => {} }, undefined), "");
  assert.equal(launcherDescription({ name: "box", description: "own words", launch: async () => {} }, { kind: "tmux", group: "x" }), "own words");
  assert.throws(() => c.give("tmux"), /pirc:launcher takes/);
});
