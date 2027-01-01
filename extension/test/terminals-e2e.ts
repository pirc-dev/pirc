// End to end, what every terminal program's adapter (src/terminals/) must
// do, the same for each, through the Terminal interface alone, in a server
// of the test's own with a stand-in agent: a script that writes down how
// it was started and where, answers each line typed into it, and runs
// until signalled.
//
//   where   an agent typed into a shell is found: its group and tab, its
//           pane, its part of a report; the groups are listed
//   open    a tab beside it runs a command in its group, under a name
//   pane    that tab's screen is read, text and keys are typed into it; a
//           pane whose program has gone reads as gone, and takes nothing
//   move    a rename names the agent's tab; a restart types it into its
//           shell again, or opens it again where it was its tab's own
//           program; a move takes it to another group, running on; a start
//           opens it in another group
//
// zellij moves no pane to another session: a move there starts the agent
// again, as a start does. What one program alone does after that is its
// rig's `own` (a zellij session nobody has open, a cmux tab whose program
// ended at once), or relocate-e2e.ts (a
// tmux window split, a Rex session's only tab, a herdr pane's new ID after
// a move).
//
//   node --experimental-transform-types --no-warnings extension/test/terminals-e2e.ts [rex|tmux|herdr|zellij|cmux ...]
//
// Runs each program named, or each on PATH; says which it skipped. Leaves
// nothing running. cmux, a Mac app, runs one at a time: its test starts
// its own, on a socket of its own, and cannot while another cmux is open.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { Harness, rexReady, rexServerAt, sleep, step, withoutRex } from "../../test/harness.ts";
import { onPath } from "../src/launch.ts";
import type { Report } from "../src/launching.ts";
import { Relocator, running } from "../src/relocate.ts";
import { isKind, terminal, terminalOf, type Kind, type Terminal, type Tools } from "../src/terminals/index.ts";
import { herdrSession } from "../src/terminals/herdr.ts";
import { runTool } from "../src/terminals/terminal.ts";

const h = new Harness();
const dir = mkdtempSync("/tmp/pirc-tc-");
const done = async (code: number) => {
  for (const x of ran()) if (alive(x.pid)) process.kill(x.pid, "SIGKILL");
  await h.close();
  rmSync(dir, { recursive: true, force: true });
  process.exit(code);
};
process.once("SIGINT", () => void done(130));

// Nothing of the person's programs: no Rex, tmux, herdr, zellij or cmux this runs in.
for (const k of Object.keys(process.env)) if (/^(REX_|HERDR_|ZELLIJ|CMUX_)/.test(k)) delete process.env[k];
delete process.env.TMUX;
delete process.env.TMUX_PANE;
process.env.TMUX_TMPDIR = dir;

// The stand-in: how and where it ran, and "heard <line>" for each line.
const agent = join(dir, "agent.mjs");
writeFileSync(
  agent,
  `import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => /^(TMUX|REX_|HERDR_|ZELLIJ|CMUX_|XDG_RUNTIME_DIR$|XDG_CACHE_HOME$|TMPDIR$|PATH$|HOME$)/.test(k)));
writeFileSync(process.env.AGENT_OUT + "/" + process.pid, JSON.stringify({ argv: process.argv.slice(2), launch: process.env.PIRC_LAUNCH ?? "", cwd: process.cwd(), ppid: process.ppid, env }));
createInterface({ input: process.stdin }).on("line", (l) => process.stdout.write("heard " + l + "\\n"));
process.on("SIGTERM", () => process.exit(0));
setInterval(() => {}, 1000);
`,
);
const out = join(dir, "out");
mkdirSync(out);
const work = join(dir, "work dir");
mkdirSync(work);
type Ran = { pid: number; argv: string[]; launch: string; cwd: string; ppid: number; env: NodeJS.ProcessEnv };
// Each agent's record; one being written is left for the next look.
const ran = (): Ran[] =>
  existsSync(out)
    ? readdirSync(out).flatMap((f) => {
        try {
          return [{ pid: Number(f), ...JSON.parse(readFileSync(join(out, f), "utf8")) }];
        } catch {
          return [];
        }
      })
    : [];
// A zombie, ended but not yet collected by its parent, has stopped.
const alive = running;
async function until<T>(what: string, f: () => T | undefined | Promise<T | undefined>, ms = 15_000): Promise<T> {
  let last: unknown;
  for (let t = 0; t < ms; t += 100) {
    try {
      const v = await f();
      if (v !== undefined && v !== false) return v;
    } catch (e) {
      last = e;
    }
    await sleep(100);
  }
  throw new Error(`timed out: ${what}${last ? ` (${(last as Error).message})` : ""}`);
}
const known = () => new Set(ran().map((r) => r.pid));
const newAgent = (seen: Set<number>) => until("a new agent", () => ran().find((r) => !seen.has(r.pid) && alive(r.pid)));

const node = process.execPath;
const PATH = process.env.PATH ?? "";
const base = (): Report => ({ command: [], path: PATH, shell: "/bin/sh", env: {}, tmuxTmpdir: dir });
const start = (launch: string) => ({ command: [node, agent, "--again"], env: { PIRC_LAUNCH: launch, AGENT_OUT: out }, folder: work });
const tools: Tools = { run: runTool, env: { ...withoutRex(process.env), PATH }, find: onPath, wait: async (ms) => void (await sleep(ms)), herdr: herdrSession };
const rel = new Relocator({ home: process.env.HOME ?? dir, log: () => {} });

/** A program's server of the test's own, and the test's own ways into it. */
interface Rig {
  /** A group named `name` with one tab, running a shell that has AGENT_OUT; its pane. */
  group(name: string): Promise<string>;
  /** A line typed into the pane, the test's own way. */
  typeIn(pane: string, line: string): Promise<void>;
  /** What this program alone does, after the contract. */
  own?(t: Terminal, r: Report): Promise<void>;
}

// --- The programs' servers ---------------------------------------------------

function tmuxRig(): Rig {
  const sock = join(dir, "tmux.sock");
  const tmux = (...a: string[]) => execFileSync("tmux", ["-S", sock, ...a], { encoding: "utf8", env: withoutRex(process.env) }).trim();
  h.onCleanup(() => {
    if (existsSync(sock)) tmux("kill-server");
  });
  return {
    group: async (name) => tmux("new-session", "-d", "-s", name, "-c", work, "-P", "-F", "#{pane_id}", "-e", `AGENT_OUT=${out}`, "--", "/bin/sh"),
    async typeIn(pane, line) {
      tmux("send-keys", "-t", pane, "-l", line);
      tmux("send-keys", "-t", pane, "Enter");
    },
  };
}

async function rexRig(): Promise<Rig> {
  const rx = rexServerAt(join(dir, "rex"), h);
  await rexReady(rx);
  return {
    async group(name) {
      // Its server named, as a person's default one is found without.
      const made = JSON.parse(rx.rex("new", name, "--shell=none", "-c", work, "--env", `AGENT_OUT=${out}`, "--env", `REX_SERVER=${rx.address}`, "--json", "--", "/bin/sh")) as { initial_windows: { block_ids: string[] }[] };
      return made.initial_windows[0]!.block_ids[0]!;
    },
    async typeIn(pane, line) {
      rx.rex("block", "call", "-b", pane, "write", JSON.stringify({ data: `${line}\r` }));
    },
  };
}

async function herdrRig(): Promise<Rig> {
  const home = join(dir, "herdr");
  mkdirSync(home);
  const env: NodeJS.ProcessEnv = { ...withoutRex(process.env), HOME: home, XDG_CONFIG_HOME: join(home, "c"), SHELL: "/bin/sh" };
  const sock = join(home, "c", "herdr", "herdr.sock");
  const server = spawn("herdr", ["server"], { env, stdio: "ignore" });
  h.onCleanup(() => {
    try {
      execFileSync("herdr", ["server", "stop"], { env, stdio: "ignore" });
    } catch (e) {
      console.error("herdr server stop:", (e as Error).message);
      server.kill("SIGKILL");
    }
  });
  await until("herdr's socket", () => existsSync(sock));
  const s = herdrSession(sock);
  h.onCleanup(() => s.close());
  return {
    async group(name) {
      const made = JSON.parse(execFileSync("herdr", ["workspace", "create", "--label", name, "--cwd", work, "--env", `AGENT_OUT=${out}`, "--no-focus"], { env, encoding: "utf8" })).result;
      // Its shell, ready for what is typed.
      await sleep(500);
      return made.root_pane.pane_id as string;
    },
    async typeIn(pane, line) {
      await s.ask("pane.send_input", { pane_id: pane, text: line, keys: ["Enter"] });
    },
  };
}

async function zellijRig(): Promise<Rig> {
  const home = join(dir, "zellij");
  const sockets = join(home, "sockets");
  mkdirSync(sockets, { recursive: true });
  const env: NodeJS.ProcessEnv = {
    ...withoutRex(process.env),
    HOME: home,
    XDG_CONFIG_HOME: join(home, "config"),
    XDG_CACHE_HOME: join(home, "cache"),
    XDG_DATA_HOME: join(home, "data"),
    ZELLIJ_SOCKET_DIR: sockets,
    SHELL: "/bin/sh",
    AGENT_OUT: out,
  };
  const zellij = (...a: string[]) => execFileSync("zellij", a, { env, cwd: work, encoding: "utf8" }).trim();
  // zellij makes tabs only in a session a client is attached to: each
  // session's, in a tmux server of the test's own.
  const clients = join(home, "clients.sock");
  const tmux = (...a: string[]) => execFileSync("tmux", ["-S", clients, ...a], { encoding: "utf8", env: withoutRex(process.env) }).trim();
  const made: string[] = [];
  h.onCleanup(() => {
    if (existsSync(clients)) tmux("kill-server");
    for (const name of made) {
      try {
        zellij("kill-session", name);
      } catch (e) {
        console.error(`zellij kill-session ${name}:`, (e as Error).message);
      }
    }
  });
  return {
    async group(name) {
      zellij("attach", "--create-background", name);
      made.push(name);
      const attach = ["env", ...Object.entries(env).map(([k, v]) => `${k}=${v}`), "zellij", "attach", name];
      tmux("new-session", "-d", "-x", "160", "-y", "48", "-s", name, "--", ...attach);
      await until(`a client in ${name}`, () => zellij("--session", name, "action", "list-clients").split("\n").length > 1);
      const panes = JSON.parse(zellij("--session", name, "action", "list-panes", "--json", "--all")) as { id: number; is_plugin: boolean }[];
      // Its shell, ready for what is typed.
      await sleep(500);
      return `${name}:${panes.find((p) => !p.is_plugin)!.id}`;
    },
    // A session nobody has open: zellij makes no tab there, so a start is a
    // pane in its current tab.
    async own(t, r) {
      step("zellij: a start in a session nobody has open is a pane in its tab");
      zellij("attach", "--create-background", "three");
      made.push("three");
      // A session just made drops what it is asked, saying nothing, until it has its first pane.
      await until("session three ready", () => (JSON.parse(zellij("--session", "three", "action", "list-panes", "--json", "--all")) as { is_plugin: boolean }[]).some((p) => !p.is_plugin));
      await sleep(500);
      const three = (await rel.groups([r])).find((g) => g.kind === "zellij" && g.name === "three");
      assert.ok(three, "session three listed");
      const seen = known();
      await rel.startIn(three, r, start("H1"), "no tab");
      const a = await newAgent(seen);
      assert.equal(a.launch, "H1");
      const place = (await t.locate(a.env, a.pid))?.place;
      assert.deepEqual([place?.group, place?.window], ["three", "Tab #1"]);

      step("zellij: a pane closed reads as gone and takes nothing, though zellij takes text for it");
      const o = await t.openedOf(a.env, a.pid);
      assert.ok(o?.kind === "zellij");
      await rel.stop(a.pid);
      zellij("--session", "three", "action", "close-pane", "--pane-id", `terminal_${o.pane}`);
      const gone = t.pane(o, runTool);
      await until("the pane closed", async () => (await gone.read()) === undefined);
      await assert.rejects(gone.text("lost", true));
      await assert.rejects(gone.key("enter"));
    },
    async typeIn(pane, line) {
      const [name, id] = pane.split(":");
      zellij("--session", name!, "action", "write-chars", "--pane-id", `terminal_${id}`, line);
      zellij("--session", name!, "action", "send-keys", "--pane-id", `terminal_${id}`, "Enter");
    },
  };
}

async function cmuxRig(): Promise<Rig> {
  const home = join(dir, "cmux");
  mkdirSync(home);
  const sock = join(home, "cmux.sock");
  const app = "/Applications/cmux.app/Contents/MacOS/cmux";
  // Its own socket, in the mode that lets the test's programs in, and none of the person's workspaces.
  const env: NodeJS.ProcessEnv = {
    ...withoutRex(process.env),
    CMUX_ALLOW_SOCKET_OVERRIDE: "1",
    CMUX_SOCKET_PATH: sock,
    CMUX_SOCKET_MODE: "automation",
    CMUX_DISABLE_SESSION_RESTORE: "1",
    SHELL: "/bin/sh",
    AGENT_OUT: out,
  };
  const server = spawn(app, [], { env, stdio: ["ignore", "ignore", "pipe"] });
  let said = "";
  server.stderr!.on("data", (b: Buffer) => void (said += b.toString()));
  let exited = false;
  server.once("exit", () => void (exited = true));
  // The app the test started, by its PID, waited for here: cleanups are not awaited.
  h.onCleanup(() => {
    if (exited || !server.pid) return;
    server.kill("SIGTERM");
    const nap = new Int32Array(new SharedArrayBuffer(4));
    for (let i = 0; i < 50 && alive(server.pid); i++) Atomics.wait(nap, 0, 0, 100);
    if (alive(server.pid)) server.kill("SIGKILL");
  });
  const cli = (...a: string[]) => execFileSync("cmux", ["--socket", sock, ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...withoutRex(process.env), CMUX_QUIET: "1" } }).trim();
  const rpc = <T,>(method: string, params: Record<string, unknown>) => JSON.parse(cli("rpc", method, JSON.stringify(params))) as T;
  await until("cmux's socket", () => {
    if (exited) throw new Error(`cmux quit: ${said.includes("another instance") ? "another cmux is open; quit it to run this" : said.trim().split("\n").pop()}`);
    return cli("ping") === "PONG";
  }, 30_000);
  // Every tab, with its workspace.
  const tabs = () =>
    (JSON.parse(cli("--json", "--id-format", "both", "tree", "--all")) as { windows: { workspaces: { id: string; panes: { surfaces: { id: string }[] }[] }[] }[] }).windows.flatMap((w) =>
      w.workspaces.flatMap((ws) => ws.panes.flatMap((p) => p.surfaces.map((x) => ({ id: x.id, workspace: ws.id })))),
    );
  // The workspace cmux opens with: not the test's.
  const first = rpc<{ workspaces: { id: string }[] }>("workspace.list", {}).workspaces.map((w) => w.id);
  return {
    async group(name) {
      const made = rpc<{ workspace_id: string; surface_id: string }>("workspace.create", { title: name, working_directory: work, focus: false });
      // --force: its shell may still be starting, which cmux asks about.
      for (const id of first.splice(0)) cli("close-workspace", "--workspace", id, "--force");
      // Its shell, ready for what is typed.
      await sleep(1000);
      return `${made.workspace_id}:${made.surface_id}`;
    },
    async typeIn(pane, line) {
      const [ws, surface] = pane.split(":");
      cli("send", "--workspace", ws!, "--surface", surface!, "--", line);
      cli("send-key", "--workspace", ws!, "--surface", surface!, "enter");
    },
    // A program that ends at once leaves its tab, marked as ended, where
    // cmux closes one that ran a while.
    async own(t, r) {
      step("cmux: a launch whose program ends at once fails, and its tab takes nothing");
      const before = new Set(tabs().map((x) => x.id));
      await assert.rejects(t.openBeside(tools, r, { cwd: work, command: ["/bin/sh", "-c", "exit 3"], env: {}, name: "ends" }), /closed as soon as it started/);
      const ended = tabs().find((x) => !before.has(x.id));
      assert.ok(ended, "the ended tab stays");
      const gone = t.pane({ kind: "cmux", cmux: "cmux", socket: sock, workspace: ended.workspace, surface: ended.id, env: tools.env }, runTool);
      assert.equal((await gone.read())?.ended, true);
      await assert.rejects(gone.text("lost", true));
      await assert.rejects(gone.key("enter"));

      step("cmux: an agent alone in its workspace starts again there, though cmux closes a workspace with its last tab");
      let seen = known();
      rpc("workspace.create", { title: "solo", working_directory: work, initial_command: `${node} ${agent} --solo`, focus: false });
      const w1 = await newAgent(seen);
      const rw = { ...base(), ...(await t.ownPart(w1.env, w1.pid)), agentPid: w1.pid };
      assert.equal(await rel.rename(rw, "solo tab"), true);
      const shape = await rel.shape(rw, w1.pid);
      assert.equal(shape.how, "replaced");
      seen = known();
      await rel.keepPane(rw, shape);
      await rel.stop(w1.pid);
      await rel.startInPlace(rw, shape, start("W2"));
      const w2 = await newAgent(seen);
      assert.equal(w2.launch, "W2");
      const place = (await t.locate(w2.env, w2.pid))?.place;
      assert.deepEqual([place?.group, place?.window], ["solo", "solo tab"]);
      await sleep(3000);
      assert.equal(alive(w2.pid), true, "still running, its workspace kept");
    },
  };
}

const rigs: Record<Kind, () => Rig | Promise<Rig>> = { tmux: tmuxRig, rex: rexRig, herdr: herdrRig, zellij: zellijRig, cmux: cmuxRig };

// Whether a program moves an agent to another group running on: zellij
// moves no pane to another session.
const MOVES_LIVE: Record<Kind, boolean> = { tmux: true, rex: true, herdr: true, zellij: false, cmux: true };

// --- What every adapter does -------------------------------------------------

async function contract(t: Terminal, rig: Rig): Promise<void> {
  const say = (s: string) => step(`${t.name}: ${s}`);
  // Where the agent is, as the program says now.
  const where = async (a: Ran) => {
    const found = await t.locate(a.env, a.pid);
    assert.ok(found?.place, `${t.name} finds agent ${a.pid}, its variables ${JSON.stringify(a.env)}`);
    return found.place;
  };
  // The agent's report, as it would make it.
  const report = async (a: Ran): Promise<Report> => {
    const part = await t.ownPart(a.env, a.pid);
    assert.ok(part, `agent ${a.pid}'s part of a report`);
    return { ...base(), ...part, agentPid: a.pid };
  };

  const one = await rig.group("one");
  await rig.group("two");

  say("an agent typed into a shell is found: its group, its pane, its report");
  let seen = known();
  await rig.typeIn(one, `${node} ${agent} --first`);
  const a1 = await newAgent(seen);
  const place = await where(a1);
  assert.equal(place.kind, t.kind);
  assert.equal(place.group, "one");
  const envPart = t.envPart(a1.env);
  if (t.kind === "rex") assert.equal(envPart, undefined, "a Rex block counts once found to run the process");
  else assert.ok(envPart && t.in({ ...base(), ...envPart }), "the environment alone places it");
  const r1 = await report(a1);
  assert.equal(terminalOf(r1), t);
  assert.ok(t.groupKey(r1));
  assert.equal((await t.openedOf(a1.env, a1.pid))?.kind, t.kind, "its pane");

  say("the groups are listed");
  const groups = (await rel.groups([r1])).filter((g) => g.kind === t.kind);
  assert.deepEqual(groups.map((g) => g.name).sort(), ["one", "two"]);
  const two = groups.find((g) => g.name === "two")!;

  say("a tab beside the agent runs a command in its group, under a name");
  seen = known();
  const opened = await t.openBeside(tools, r1, { cwd: work, command: [node, agent, "--beside"], env: { AGENT_OUT: out, PIRC_LAUNCH: "B1" }, name: "beside tab" });
  const b1 = await newAgent(seen);
  assert.deepEqual([b1.launch, b1.argv, b1.cwd], ["B1", ["--beside"], realpathSync(work)]);
  assert.deepEqual([(await where(b1)).group, (await where(b1)).window], ["one", "beside tab"]);
  assert.equal(opened?.kind, t.kind, "the pane it opened");
  assert.equal(t.groupKey(await report(b1)), t.groupKey(r1), "its report: the same group");

  say("that pane's screen is read; text and keys typed into it");
  const pane = t.pane(opened!, runTool);
  await pane.text("hello there", true);
  await until("the line heard", async () => (await pane.read())?.screen.includes("heard hello there"));
  await pane.text("abcd", false);
  await pane.key("backspace");
  await pane.key("enter");
  const heard = await until("the keys heard", async () => {
    const s = await pane.read();
    return s?.screen.includes("heard abc\n") || s?.screen.endsWith("heard abc") ? s : undefined;
  });
  assert.equal(heard.ended, false);

  say("an agent that was its tab's own program starts again in its place");
  let rb = await report(b1);
  let shape = await rel.shape(rb, b1.pid);
  assert.equal(shape.how, "replaced");
  seen = known();
  await rel.keepPane(rb, shape);
  await rel.stop(b1.pid);
  await rel.startInPlace(rb, shape, start("B2"));
  const b2 = await newAgent(seen);
  assert.equal(b2.launch, "B2");
  assert.deepEqual([(await where(b2)).group, (await where(b2)).window], ["one", "beside tab"]);

  say("a pane whose program has gone reads as gone");
  rb = await report(b2);
  const last = await t.openedOf(b2.env, b2.pid);
  assert.ok(last);
  const lastPane = t.pane(last, runTool);
  assert.equal((await lastPane.read())?.ended, false);
  await rel.stop(b2.pid);
  await until("the pane gone", async () => {
    const s = await lastPane.read();
    return !s || s.ended;
  });
  await assert.rejects(lastPane.text("lost", true), "nothing typed into it");
  await assert.rejects(lastPane.key("enter"), "no key pressed in it");

  say("a rename names the agent's tab");
  assert.equal(await rel.rename(r1, "renamed"), true);
  assert.equal((await where(a1)).window, "renamed");
  assert.equal(await rel.rename(r1, "renamed"), false, "the same name again changes nothing");

  say("a restart types the agent into its shell again");
  shape = await rel.shape(r1, a1.pid);
  assert.equal(shape.how, "typed");
  seen = known();
  await rel.keepPane(r1, shape);
  await rel.stop(a1.pid);
  await rel.startInPlace(r1, shape, start("T1"));
  const a2 = await newAgent(seen);
  assert.deepEqual([a2.launch, a2.argv, a2.ppid], ["T1", ["--again"], a1.ppid], "in the same shell");
  assert.deepEqual([(await where(a2)).group, (await where(a2)).window], ["one", "renamed"]);

  const r2 = await report(a2);
  shape = await rel.shape(r2, a2.pid);
  if (MOVES_LIVE[t.kind]) {
    say("a move takes the agent to another group, running on");
    assert.equal(rel.movesLive(r2, shape, two), true);
    await rel.moveLive(r2, shape, two);
    await until("in group two", async () => (await where(a2)).group === "two");
    assert.equal(alive(a2.pid), true);
  } else {
    say("a move to another group is a start there, not a move running on");
    assert.equal(rel.movesLive(r2, shape, two), false);
  }

  say("a start opens the agent in another group, under a name");
  seen = known();
  await rel.startIn(two, r1, start("S1"), "started there");
  const s1 = await newAgent(seen);
  assert.equal(s1.launch, "S1");
  assert.deepEqual([(await where(s1)).group, (await where(s1)).window], ["two", "started there"]);
  assert.notEqual(t.groupKey(await report(s1)), t.groupKey(r1), "its report: another group");

  await rig.own?.(t, r1);
}

// --- Each program -------------------------------------------------------------

const asked = process.argv.slice(2);
for (const a of asked) if (!isKind(a)) throw new Error(`not a terminal program: ${a}`);
const kinds = (asked.length ? asked : ["rex", "tmux", "herdr", "zellij", "cmux"]) as Kind[];
const skipped: string[] = [];
try {
  for (const kind of kinds) {
    const t = terminal(kind);
    if (!onPath(kind, PATH)) {
      if (asked.length) throw new Error(`${t.name} is not on PATH`);
      skipped.push(t.name);
      continue;
    }
    await contract(t, await rigs[kind]());
  }
  console.log(`terminals e2e: ok${skipped.length ? `; skipped, not on PATH: ${skipped.join(", ")}` : ""}`);
  await done(0);
} catch (e) {
  console.error(e);
  await done(1);
}
