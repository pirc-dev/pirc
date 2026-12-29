// pircd finding Antigravity CLIs started by hand (src/pircd/agy-find.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { findAgys, psEnv, RETRY_MS, type AgyFinder } from "../src/pircd/agy-find.ts";

function finder(o: Partial<AgyFinder> & { procs: { pid: number; comm: string }[]; envs: Record<number, Record<string, string>>; held?: Set<number> }) {
  const started: { command: string[]; env: Record<string, string> }[] = [];
  let t = 1_000;
  const f: AgyFinder = {
    processes: async () => o.procs,
    env: async (pid) => o.envs[pid],
    cwd: async (pid) => `/work/${pid}`,
    claimed: (pid) => o.held?.has(pid) ?? false,
    bridge: () => "/p/bridge.mjs",
    start: (command, env) => started.push({ command, env }),
    now: () => t,
    log: () => {},
    ...(({ procs: _p, envs: _e, held: _h, ...rest }) => rest)(o),
  };
  return { f, started, tick: (ms: number) => (t += ms) };
}

test("an agy in a pane with no bridge gets one, pending, with the pane's variables and its folder; one claimed, outside a pane, or not agy, none", async () => {
  const { f, started } = finder({
    procs: [
      { pid: 10, comm: "/Users/u/.local/bin/agy" },
      { pid: 11, comm: "agy" },
      { pid: 12, comm: "agy" },
      { pid: 13, comm: "zsh" },
    ],
    envs: {
      10: { REX_BLOCK: "block:a", REX_SERVER: "unix:///s.sock", SECRET: "x" },
      11: { TMUX: "/t,1,0", TMUX_PANE: "%3" },
      12: {},
      13: { REX_BLOCK: "block:b" },
    },
    held: new Set([11]),
  });
  assert.deepEqual(await findAgys(f, new Map()), [10]);
  assert.equal(started.length, 1);
  assert.deepEqual(started[0]!.command.slice(1), ["/p/bridge.mjs", "--pending", "10", "/work/10"]);
  assert.deepEqual(started[0]!.env, { REX_BLOCK: "block:a", REX_SERVER: "unix:///s.sock" });
});

test("a CLI started for is not started for again within a minute, and is forgotten once it has gone", async () => {
  const procs = [{ pid: 20, comm: "agy" }];
  const { f, started, tick } = finder({ procs, envs: { 20: { REX_BLOCK: "block:c" } } });
  const tried = new Map<number, number>();
  await findAgys(f, tried);
  await findAgys(f, tried);
  assert.equal(started.length, 1);
  tick(RETRY_MS);
  await findAgys(f, tried);
  assert.equal(started.length, 2);
  procs.length = 0;
  await findAgys(f, tried);
  assert.equal(tried.size, 0);
});

test("no plugin installed: nothing looked at", async () => {
  let asked = false;
  const { f, started } = finder({ procs: [{ pid: 30, comm: "agy" }], envs: { 30: { REX_BLOCK: "b" } }, bridge: () => undefined, processes: async () => ((asked = true), []) });
  assert.deepEqual(await findAgys(f, new Map()), []);
  assert.equal(asked, false);
  assert.equal(started.length, 0);
});

test("ps -E on macOS: the pane's variables by name, a value with a space not misread", () => {
  const line = "/Users/u/.local/bin/agy TERM=xterm REX_BIN_DIR=/Users/u/Library/Application Support/rex REX_BLOCK=block:01a2 REX_SERVER=unix:///Users/u/Library/Application%20Support/rex/server.sock TMUX_PANE=%4";
  assert.deepEqual(psEnv(line), { REX_BLOCK: "block:01a2", REX_SERVER: "unix:///Users/u/Library/Application%20Support/rex/server.sock", TMUX_PANE: "%4" });
});
