// End to end, what pircd does to an agent's terminal (relocate.ts), in a
// tmux server and a Rex server of the test's own, with a stand-in agent: a
// script that writes down how it was started and runs until signalled.
//
//   tmux  a rename renames a window the agent is alone in, and no other;
//         its sessions are listed; a restart types into the shell the agent
//         ran from, or replaces the pane's program where the agent was it;
//         a move takes the window to another session, or the pane alone
//         when it shares one; a start opens a window in another session
//   Rex   the same: a rename, the sessions, a restart typed into the shell,
//         a restart of a tab's own program in a tab at its place, a move
//         of the tab to another session
//   herdr the same, with a rename and a restart after a move, which gives
//         the pane a new ID
//
//   node --experimental-transform-types --no-warnings extension/test/relocate-e2e.ts
//
// Needs rex, tmux and herdr on PATH. Leaves nothing running.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { Harness, rexReady, rexServerAt, sleep, step, withoutRex } from "../../test/harness.ts";
import type { Report } from "../src/launching.ts";
import { herdrSession } from "../src/place.ts";
import { Relocator, running } from "../src/relocate.ts";

const h = new Harness();
const dir = mkdtempSync("/tmp/pirc-rl-");
const done = async (code: number) => {
  await h.close();
  rmSync(dir, { recursive: true, force: true });
  process.exit(code);
};
process.once("SIGINT", () => void done(130));

for (const k of Object.keys(process.env)) if (k.startsWith("REX_")) delete process.env[k];
delete process.env.TMUX;
delete process.env.TMUX_PANE;
process.env.TMUX_TMPDIR = dir;

// The stand-in: where it ran from, its arguments, its launch.
const agent = join(dir, "agent.mjs");
writeFileSync(
  agent,
  `import { writeFileSync } from "node:fs";
writeFileSync(process.env.AGENT_OUT + "/" + process.pid, JSON.stringify({ argv: process.argv.slice(2), launch: process.env.PIRC_LAUNCH ?? "", cwd: process.cwd(), ppid: process.ppid, herdrPane: process.env.HERDR_PANE_ID ?? "" }));
process.on("SIGTERM", () => process.exit(0));
setInterval(() => {}, 1000);
`,
);
const out = join(dir, "out");
execFileSync("mkdir", ["-p", out]);
const work = join(dir, "work dir");
execFileSync("mkdir", ["-p", work]);
type Ran = { pid: number; argv: string[]; launch: string; cwd: string; ppid: number; herdrPane: string };
// Each agent's record; one being written is left for the next look.
const ran = (): Ran[] => readdirSync(out).flatMap((f) => {
  try {
    return [{ pid: Number(f), ...JSON.parse(readFileSync(join(out, f), "utf8")) }];
  } catch {
    return [];
  }
});
// A zombie, ended but not yet collected by its parent, has stopped.
const alive = running;
async function until<T>(what: string, f: () => T | undefined, ms = 10_000): Promise<T> {
  for (let t = 0; t < ms; t += 100) {
    const v = f();
    if (v !== undefined && v !== false) return v;
    await sleep(100);
  }
  throw new Error(`timed out: ${what}`);
}
const newAgent = (seen: Set<number>) => until("a new agent", () => ran().find((r) => !seen.has(r.pid) && alive(r.pid)));
const known = () => new Set(ran().map((r) => r.pid));

const node = process.execPath;
const rel = new Relocator({ home: process.env.HOME ?? dir, log: () => {} });
const base = (): Report => ({ command: [], path: process.env.PATH ?? "", shell: "/bin/sh", env: {}, tmuxTmpdir: dir });
const start = (launch: string) => ({ command: [node, agent, "--session", "/x/it's.jsonl"], env: { PIRC_LAUNCH: launch, AGENT_OUT: out }, folder: work });

try {
  // --- tmux -------------------------------------------------------------------
  const sock = join(dir, "tmux.sock");
  const tmux = (...a: string[]) => execFileSync("tmux", ["-S", sock, ...a], { encoding: "utf8", env: withoutRex(process.env) }).trim();
  h.onCleanup(() => {
    try {
      tmux("kill-server");
    } catch {
      // Gone already.
    }
  });
  const shellPane = tmux("new-session", "-d", "-s", "one", "-n", "first", "-P", "-F", "#{pane_id}", "-e", `AGENT_OUT=${out}`, "--", "/bin/sh");
  tmux("new-session", "-d", "-s", "two", "-n", "other", "--", "/bin/sh");
  const report = (pane: string, pid: number): Report => ({ ...base(), tmux: { socket: sock, pane, session: "", window: "" }, agentPid: pid });

  step("tmux: the agent started from a shell");
  let seen = known();
  tmux("send-keys", "-t", shellPane, "-l", `AGENT_OUT=${out} ${node} ${agent}`);
  tmux("send-keys", "-t", shellPane, "Enter");
  const a1 = await newAgent(seen);
  let r = report(shellPane, a1.pid);

  step("tmux: a rename renames its window, alone in it");
  assert.equal(await rel.rename(r, "renamed one"), true);
  assert.equal(tmux("display-message", "-p", "-t", shellPane, "#{window_name}"), "renamed one");
  assert.equal(await rel.rename(r, "renamed one"), false, "the same name again changes nothing");
  const ran1 = join(dir, "ran");
  assert.equal(await rel.rename(r, `x #(touch ${ran1}) #S`), true);
  assert.equal(tmux("display-message", "-p", "-t", shellPane, "#{window_name}"), `x #(touch ${ran1}) #S`, "as written");
  await sleep(300);
  assert.equal(existsSync(ran1), false, "no command run");
  await rel.rename(r, "renamed one");

  step("tmux: its sessions are listed");
  const groups = await rel.groups([r]);
  const tmuxGroups = groups.filter((g) => g.kind === "tmux" && g.server === sock);
  assert.deepEqual(tmuxGroups.map((g) => g.name).sort(), ["one", "two"]);

  step("tmux: a restart types the agent's command into its shell");
  let shape = await rel.shape(r, a1.pid);
  assert.equal(shape.how, "typed");
  assert.equal(shape.alone, true);
  seen = known();
  await rel.keepPane(r, shape);
  await rel.stop(a1.pid);
  assert.equal(alive(a1.pid), false);
  await rel.startInPlace(r, shape, start("L1"));
  const a2 = await newAgent(seen);
  assert.deepEqual(a2.argv, ["--session", "/x/it's.jsonl"]);
  assert.equal(a2.launch, "L1");
  assert.equal(a2.cwd, execFileSync("realpath", [work], { encoding: "utf8" }).trim());
  assert.equal(a2.ppid, Number(tmux("display-message", "-p", "-t", shellPane, "#{pane_pid}")), "in the same shell");

  step("tmux: a split window is not renamed");
  const split = tmux("split-window", "-d", "-t", shellPane, "-P", "-F", "#{pane_id}", "--", "/bin/sh");
  r = report(shellPane, a2.pid);
  assert.equal(await rel.rename(r, "not this"), false);
  assert.equal(tmux("display-message", "-p", "-t", shellPane, "#{window_name}"), "renamed one");

  step("tmux: a move of a shared window's agent takes its pane alone");
  shape = await rel.shape(r, a2.pid);
  assert.equal(shape.alone, false);
  const two = tmuxGroups.find((g) => g.name === "two")!;
  assert.equal(rel.movesLive(r, shape, two), true);
  await rel.moveLive(r, shape, two);
  assert.equal(tmux("display-message", "-p", "-t", shellPane, "#{session_name}"), "two");
  assert.equal(tmux("display-message", "-p", "-t", split, "#{session_name}"), "one");
  assert.equal(alive(a2.pid), true, "the agent runs on");

  step("tmux: a move of a window the agent is alone in takes the window");
  shape = await rel.shape(r, a2.pid);
  assert.equal(shape.alone, true);
  const one = tmuxGroups.find((g) => g.name === "one")!;
  await rel.moveLive(r, shape, one);
  assert.equal(tmux("display-message", "-p", "-t", shellPane, "#{session_name}"), "one");

  step("tmux: a restart of an agent that was its pane's program replaces it");
  seen = known();
  const directPane = tmux("new-window", "-d", "-t", "one:", "-n", "direct", "-P", "-F", "#{pane_id}", "-e", `AGENT_OUT=${out}`, "--", node, agent);
  const a3 = await newAgent(seen);
  r = report(directPane, a3.pid);
  shape = await rel.shape(r, a3.pid);
  assert.equal(shape.how, "replaced");
  seen = known();
  await rel.keepPane(r, shape);
  await rel.stop(a3.pid);
  await rel.startInPlace(r, shape, start("L2"));
  const a4 = await newAgent(seen);
  assert.equal(a4.launch, "L2");
  assert.equal(Number(tmux("display-message", "-p", "-t", directPane, "#{pane_pid}")), a4.pid, "the same pane runs it");
  assert.equal(tmux("show-options", "-p", "-t", directPane, "-v", "remain-on-exit"), "", "remain-on-exit is the window's again");

  step("tmux: an agent a script started (sh -c) is its pane's program; a stuck quit is signalled");
  seen = known();
  const scriptPane = tmux("new-window", "-d", "-t", "one:", "-n", "script", "-P", "-F", "#{pane_id}", "-e", `AGENT_OUT=${out}`, "--", "/bin/sh", "-c", `${node} ${agent}; true`);
  const a6 = await newAgent(seen);
  r = report(scriptPane, a6.pid);
  shape = await rel.shape(r, a6.pid);
  assert.equal(shape.how, "replaced");
  seen = known();
  await rel.keepPane(r, shape);
  await rel.stop(a6.pid, () => new Promise<boolean>(() => {}));
  assert.equal(alive(a6.pid), false);
  await rel.startInPlace(r, shape, start("L4"));
  const a7 = await newAgent(seen);
  assert.equal(a7.launch, "L4");
  assert.equal(Number(tmux("display-message", "-p", "-t", scriptPane, "#{pane_pid}")), a7.pid, "the same pane runs it");

  step("tmux: a start opens a window in another session");
  seen = known();
  await rel.startIn(two, report(directPane, a4.pid), start("L3"), "moved here");
  const a5 = await newAgent(seen);
  assert.equal(a5.launch, "L3");
  assert.match(tmux("list-windows", "-t", "two", "-F", "#{window_name}"), /moved here/);

  // --- Rex --------------------------------------------------------------------
  const rx = rexServerAt(dir, h);
  await rexReady(rx);
  const made = JSON.parse(rx.rex("new", "alpha", "--window=first", "--shell=none", "-c", work, "--env", `AGENT_OUT=${out}`, "--json", "--", "/bin/sh")) as { session_id: string; initial_windows: { window_id: string; block_ids: string[] }[] };
  const block = made.initial_windows[0]!.block_ids[0]!;
  const beta = JSON.parse(rx.rex("new", "beta", "--shell=none", "--json", "--", "/bin/sh")) as { session_id: string };
  const rexReport = (b: string, sessionId: string, pid: number): Report => ({ ...base(), rexServer: rx.address, rex: { server: rx.address, block: b, sessionId, session: "", window: "" }, agentPid: pid });
  const windowOf = (b: string) => {
    for (const s of JSON.parse(rx.rex("ls", "--json")).sessions as { session_id: string; label: string }[]) {
      const w = (JSON.parse(rx.rex("session", "inspect", s.session_id, "--json")).windows ?? []) as { window_id: string; label: string; layers?: { blocks?: { block_id: string }[] }[] }[];
      const i = w.findIndex((x) => (x.layers ?? []).some((l) => (l.blocks ?? []).some((y) => y.block_id === b)));
      if (i >= 0) return { session: s.label, window: w[i]!.label, index: i + 1, id: w[i]!.window_id };
    }
    return undefined;
  };

  step("Rex: the agent started from a shell");
  seen = known();
  rx.rex("block", "call", "-b", block, "write", JSON.stringify({ data: `${node} ${agent}\r` }));
  const b1 = await newAgent(seen);
  let rr = rexReport(block, made.session_id, b1.pid);

  step("Rex: a rename renames its tab, alone in it");
  assert.equal(await rel.rename(rr, "named tab"), true);
  assert.equal(windowOf(block)?.window, "named tab");

  step("Rex: its sessions are listed, and only its server's");
  const rexGroups = (await rel.groups([rr])).filter((g) => g.kind === "rex");
  assert.deepEqual(rexGroups.map((g) => g.name).sort(), ["alpha", "beta"]);

  step("Rex: a restart types the agent's command into its shell");
  let rshape = await rel.shape(rr, b1.pid);
  assert.equal(rshape.how, "typed");
  seen = known();
  await rel.stop(b1.pid);
  await rel.startInPlace(rr, rshape, start("R1"));
  const b2 = await newAgent(seen);
  assert.equal(b2.launch, "R1");
  assert.deepEqual(b2.argv, ["--session", "/x/it's.jsonl"]);
  assert.equal(windowOf(block)?.window, "named tab", "in the same tab");

  step("Rex: a move takes the tab to another session, the agent running on");
  rr = rexReport(block, made.session_id, b2.pid);
  rshape = await rel.shape(rr, b2.pid);
  const betaGroup = rexGroups.find((g) => g.name === "beta")!;
  assert.equal(rel.movesLive(rr, rshape, betaGroup), true);
  await rel.moveLive(rr, rshape, betaGroup);
  assert.equal(windowOf(block)?.session, "beta");
  assert.equal(alive(b2.pid), true);
  assert.equal(rel.current(rr, await rel.shape(rr, b2.pid)).rex?.sessionId, beta.session_id, "where it is now, not where it said it was");

  step("Rex: a restart of a tab's own program opens a tab at its place");
  seen = known();
  const direct = JSON.parse(rx.rex("window", "new", "-s", made.session_id, "--shell=none", "--focus=false", "-c", work, "--env", `AGENT_OUT=${out}`, "--json", "--", node, agent)) as { window_id: string; block_ids: string[] };
  rx.rex("window", "rename", "--", direct.window_id, "direct tab");
  rx.rex("window", "new", "-s", made.session_id, "after", "--focus=false", "--shell=none", "--", "/bin/sh");
  const b3 = await newAgent(seen);
  rr = rexReport(direct.block_ids[0]!, made.session_id, b3.pid);
  rshape = await rel.shape(rr, b3.pid);
  assert.equal(rshape.how, "replaced");
  const index = rshape.index;
  seen = known();
  await rel.stop(b3.pid);
  await until("the tab closed", () => !windowOf(direct.block_ids[0]!));
  await rel.startInPlace(rr, rshape, start("R2"));
  const b4 = await newAgent(seen);
  assert.equal(b4.launch, "R2");
  const tabs = (JSON.parse(rx.rex("session", "inspect", made.session_id, "--json")).windows as { label: string }[]).map((w) => w.label);
  assert.equal(tabs[index - 1], "direct tab", `at its place: ${tabs.join(", ")}`);

  step("Rex: a restart of its session's only program");
  seen = known();
  const solo = JSON.parse(rx.rex("new", "solo", "--window=only tab", "--shell=none", "-c", work, "--env", `AGENT_OUT=${out}`, "--json", "--", node, agent)) as { session_id: string; initial_windows: { block_ids: string[] }[] };
  const b6 = await newAgent(seen);
  rr = rexReport(solo.initial_windows[0]!.block_ids[0]!, solo.session_id, b6.pid);
  rshape = await rel.shape(rr, b6.pid);
  assert.equal(rshape.how, "replaced");
  seen = known();
  await rel.stop(b6.pid);
  await rel.startInPlace(rr, rshape, start("R4"));
  const b7 = await newAgent(seen);
  assert.equal(b7.launch, "R4");
  const soloNow = (JSON.parse(rx.rex("ls", "--json")).sessions as { session_id: string; label: string }[]).filter((x) => x.label === "solo");
  assert.equal(soloNow.length, 1, "one session solo");
  assert.deepEqual((JSON.parse(rx.rex("session", "inspect", soloNow[0]!.session_id, "--json")).windows as { label: string }[]).map((w) => w.label), ["only tab"]);

  step("Rex: a start opens a tab in another session");
  seen = known();
  await rel.startIn(betaGroup, rr, start("R3"), "started there");
  const b5 = await newAgent(seen);
  assert.equal(b5.launch, "R3");
  assert.ok((JSON.parse(rx.rex("session", "inspect", beta.session_id, "--json")).windows as { label: string }[]).some((w) => w.label === "started there"));

  // --- herdr ------------------------------------------------------------------
  // A server of the test's own: its own home, so its own socket.
  const hhome = join(dir, "h");
  execFileSync("mkdir", ["-p", hhome]);
  const henv: NodeJS.ProcessEnv = { ...withoutRex(process.env), HOME: hhome, XDG_CONFIG_HOME: join(hhome, "c"), SHELL: "/bin/sh" };
  for (const k of Object.keys(henv)) if (k.startsWith("HERDR_")) delete henv[k];
  const hsock = join(hhome, "c", "herdr", "herdr.sock");
  const hserver = spawn("herdr", ["server"], { env: henv, stdio: "ignore" });
  h.onCleanup(() => {
    try {
      execFileSync("herdr", ["server", "stop"], { env: henv, stdio: "ignore" });
    } catch (e) {
      console.error("herdr server stop:", (e as Error).message);
      hserver.kill("SIGKILL");
    }
  });
  await until("herdr's socket", () => existsSync(hsock));
  const hd = (...a: string[]) => JSON.parse(execFileSync("herdr", a, { env: henv, encoding: "utf8" })).result;
  const ha = herdrSession(hsock);
  h.onCleanup(() => ha.close());
  const alpha = hd("workspace", "create", "--label", "alpha", "--cwd", work, "--env", `AGENT_OUT=${out}`, "--no-focus");
  hd("workspace", "create", "--label", "beta", "--cwd", work, "--no-focus");
  const hpane: string = alpha.root_pane.pane_id;
  const herdrReport = (pane: string, pid: number): Report => ({ ...base(), herdr: { socket: hsock, pane, workspace: alpha.workspace.workspace_id }, agentPid: pid });
  const paneNow = async (pane: string) => ((await ha.ask("pane.current", { caller_pane_id: pane })) as { pane: { pane_id: string; tab_id: string; workspace_id: string } }).pane;
  const tabLabel = async (pane: string) => ((await ha.ask("tab.get", { tab_id: (await paneNow(pane)).tab_id })) as { tab: { label: string } }).tab.label;
  const shellOf = async (pane: string) => ((await ha.ask("pane.process_info", { pane_id: (await paneNow(pane)).pane_id })) as { process_info: { shell_pid: number } }).process_info.shell_pid;

  step("herdr: the agent started from a shell");
  await sleep(500);
  seen = known();
  await ha.ask("pane.send_input", { pane_id: hpane, text: `${node} ${agent}`, keys: ["Enter"] });
  const c1 = await newAgent(seen);
  let hr = herdrReport(hpane, c1.pid);

  step("herdr: a rename renames its tab, alone in it");
  assert.equal(await rel.rename(hr, "named tab"), true);
  assert.equal(await tabLabel(hpane), "named tab");

  step("herdr: its workspaces are listed");
  const herdrGroups = (await rel.groups([hr])).filter((g) => g.kind === "herdr");
  assert.deepEqual(herdrGroups.map((g) => g.name).sort(), ["alpha", "beta"]);

  step("herdr: a restart types the agent's command into its shell");
  let hshape = await rel.shape(hr, c1.pid);
  assert.equal(hshape.how, "typed");
  assert.equal(hshape.alone, true);
  seen = known();
  await rel.stop(c1.pid);
  await rel.startInPlace(hr, hshape, start("H1"));
  const c2 = await newAgent(seen);
  assert.equal(c2.launch, "H1");
  assert.deepEqual(c2.argv, ["--session", "/x/it's.jsonl"]);
  assert.equal(c2.ppid, await shellOf(hpane), "in the same shell");

  step("herdr: a move takes its pane to another workspace, the agent running on");
  hr = herdrReport(hpane, c2.pid);
  hshape = await rel.shape(hr, c2.pid);
  const betaWs = herdrGroups.find((g) => g.name === "beta")!;
  assert.equal(rel.movesLive(hr, hshape, betaWs), true);
  await rel.moveLive(hr, hshape, betaWs);
  const movedPane = await paneNow(hpane);
  assert.equal(movedPane.workspace_id, betaWs.target);
  assert.ok(!(await rel.groups([hr])).some((g) => g.kind === "herdr" && g.name === "alpha"), "the workspace it left, empty, closed");
  assert.notEqual(movedPane.pane_id, hpane, "a new pane ID");
  assert.equal(await tabLabel(hpane), "named tab", "its tab keeps the name");
  assert.equal(alive(c2.pid), true);

  step("herdr: after the move, a rename and a restart find its pane by the ID it reported");
  assert.equal(await rel.rename(hr, "after the move"), true);
  assert.equal(await tabLabel(hpane), "after the move");
  hshape = await rel.shape(hr, c2.pid);
  assert.equal(hshape.how, "typed");
  seen = known();
  await rel.stop(c2.pid);
  await rel.startInPlace(hr, hshape, start("H2"));
  const c3 = await newAgent(seen);
  assert.equal(c3.launch, "H2");
  assert.equal(c3.ppid, await shellOf(hpane), "in the same shell");

  step("herdr: a restart of its workspace's only program makes the workspace again");
  seen = known();
  const gamma = hd("workspace", "create", "--label", "gamma", "--cwd", work, "--no-focus");
  await ha.ask("layout.apply", { tab_id: gamma.tab.tab_id, tab_label: "direct tab", focus: false, root: { type: "pane", cwd: work, command: [node, agent], env: { AGENT_OUT: out } } });
  const c4 = await newAgent(seen);
  assert.ok(c4.herdrPane, "herdr names its pane");
  hr = herdrReport(c4.herdrPane, c4.pid);
  hshape = await rel.shape(hr, c4.pid);
  assert.equal(hshape.how, "replaced");
  seen = known();
  await rel.stop(c4.pid);
  await rel.startInPlace(hr, hshape, start("H3"));
  const c5 = await newAgent(seen);
  assert.equal(c5.launch, "H3");
  assert.equal(await tabLabel(c5.herdrPane), "direct tab");
  const again = ((await ha.ask("workspace.get", { workspace_id: (await paneNow(c5.herdrPane)).workspace_id })) as { workspace: { label: string; tab_count: number } }).workspace;
  assert.equal(again.label, "gamma");
  assert.equal(again.tab_count, 1, "no shell tab beside it");

  step("herdr: a start opens a tab in another workspace");
  seen = known();
  await rel.startIn(betaWs, hr, start("H4"), "started there");
  const c6 = await newAgent(seen);
  assert.equal(c6.launch, "H4");
  assert.equal(await tabLabel(c6.herdrPane), "started there");
  assert.equal((await paneNow(c6.herdrPane)).workspace_id, betaWs.target);

  for (const x of ran()) if (alive(x.pid)) process.kill(x.pid, "SIGKILL");
  console.log("relocate e2e: ok");
  await done(0);
} catch (e) {
  console.error(e);
  for (const x of ran()) if (alive(x.pid)) process.kill(x.pid, "SIGKILL");
  await done(1);
}
