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
//           pane whose program has gone reads as gone
//   move    a rename names the agent's tab; a restart types it into its
//           shell again, or opens it again where it was its tab's own
//           program; a move takes it to another group, running on; a start
//           opens it in another group
//
// What one program alone does (a tmux window split, a Rex session's only
// tab, a herdr pane's new ID after a move) is relocate-e2e.ts.
//
//   node --experimental-transform-types --no-warnings extension/test/terminals-e2e.ts [rex|tmux|herdr ...]
//
// Runs each program named, or each on PATH; says which it skipped. Leaves
// nothing running.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { Harness, rexReady, rexServerAt, sleep, step, withoutRex } from "../../test/harness.ts";
import { onPath } from "../src/launch.ts";
import type { Report } from "../src/launching.ts";
import { Relocator } from "../src/relocate.ts";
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

// Nothing of the person's programs: no Rex, tmux or herdr this runs in.
for (const k of Object.keys(process.env)) if (/^(REX_|HERDR_)/.test(k)) delete process.env[k];
delete process.env.TMUX;
delete process.env.TMUX_PANE;
process.env.TMUX_TMPDIR = dir;

// The stand-in: how and where it ran, and "heard <line>" for each line.
const agent = join(dir, "agent.mjs");
writeFileSync(
  agent,
  `import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => /^(TMUX|REX_|HERDR_|PATH$|HOME$)/.test(k)));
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
const ran = (): Ran[] => (existsSync(out) ? readdirSync(out).map((f) => ({ pid: Number(f), ...JSON.parse(readFileSync(join(out, f), "utf8")) })) : []);
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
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

const rigs: Record<Kind, () => Rig | Promise<Rig>> = { tmux: tmuxRig, rex: rexRig, herdr: herdrRig };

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

  say("a move takes the agent to another group, running on");
  const r2 = await report(a2);
  shape = await rel.shape(r2, a2.pid);
  assert.equal(rel.movesLive(r2, shape, two), true);
  await rel.moveLive(r2, shape, two);
  await until("in group two", async () => (await where(a2)).group === "two");
  assert.equal(alive(a2.pid), true);

  say("a start opens the agent in another group, under a name");
  seen = known();
  await rel.startIn(two, r1, start("S1"), "started there");
  const s1 = await newAgent(seen);
  assert.equal(s1.launch, "S1");
  assert.deepEqual([(await where(s1)).group, (await where(s1)).window], ["two", "started there"]);
  assert.notEqual(t.groupKey(await report(s1)), t.groupKey(r1), "its report: another group");
}

// --- Each program -------------------------------------------------------------

const asked = process.argv.slice(2);
for (const a of asked) if (!isKind(a)) throw new Error(`not a terminal program: ${a}`);
const kinds = (asked.length ? asked : ["rex", "tmux", "herdr"]) as Kind[];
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
