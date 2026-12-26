// Which terminal a Codex session shows in (codex/terminal.ts).
import assert from "node:assert/strict";
import { test } from "node:test";

import { create } from "@bufbuild/protobuf";
import { PlaceSchema } from "@pirc/protocol";

import { codexPlace, placeVars, terminalOf, terminals, type Look, type Proc } from "../src/codex/terminal.ts";

const T = "01a2b236-cb14-7640-b1b2-9352100290d4";
const OTHER = "01a2b238-18c6-7852-ba26-2360bc3f3548";

const proc = (pid: number, ppid: number, line: string): Proc => ({ pid, ppid, args: line.split(" ") });

test("Codex's terminals: codex itself or npm's, not its server or headless commands, a wrapper once", () => {
  const ts = terminals([
    proc(10, 1, "codex"),
    proc(11, 10, "/opt/codex/bin/codex app-server --listen unix://"),
    proc(12, 1, "codex exec fix it"),
    proc(13, 1, "node /usr/local/bin/codex resume " + T),
    proc(14, 13, "/usr/local/lib/codex/vendor/codex resume " + T),
    proc(15, 1, "/bin/zsh"),
    proc(16, 1, "codex --model gpt-6.2-sol"),
  ]);
  assert.deepEqual(ts.map((t) => t.pid), [10, 13, 16]);
  assert.deepEqual(ts[1]!.args, ["/usr/local/bin/codex", "resume", T]);
});

test("a session's terminal: the one naming it, else the only one in its folder naming none", () => {
  const a = { ...proc(1, 0, "codex"), cwd: "/w" };
  const b = { ...proc(2, 0, `codex resume ${T}`), cwd: "/elsewhere" };
  const c = { ...proc(3, 0, `codex resume ${OTHER}`), cwd: "/w" };
  const d = { ...proc(4, 0, "codex"), cwd: "/v" };
  assert.equal(terminalOf(T, "/w", [a, b, c]), b);
  assert.equal(terminalOf(OTHER, "/w", [a, b, c]), c);
  // Named by none: the one in its folder, one naming another session aside.
  assert.equal(terminalOf("thr-new", "/w", [a, b, c, d]), a);
  // Two there: neither.
  assert.equal(terminalOf("thr-new", "/w", [a, { ...a, pid: 5 }]), undefined);
  // None there.
  assert.equal(terminalOf("thr-new", "/x", [a, d]), undefined);
  // Two naming it: neither.
  assert.equal(terminalOf(T, "/w", [b, { ...b, pid: 6 }]), undefined);
});

test("the variables of place from ps -E, a value with spaces kept whole", () => {
  assert.deepEqual(placeVars("codex resume x TERM=xterm REX_BIN_DIR=/Users/sz/Library/Application Support/rex/bin REX_BLOCK=block:1 PATH=/a:/b TMUX_PANE=%3"), {
    REX_BIN_DIR: "/Users/sz/Library/Application Support/rex/bin",
    REX_BLOCK: "block:1",
    TMUX_PANE: "%3",
  });
});

test("the place is found from the terminal's environment, with it as the process in the pane", async () => {
  const asked: [NodeJS.ProcessEnv, number][] = [];
  const l: Look = {
    run: async () => ["  20     1 codex", "  21     1 codex", `  22     1 codex resume ${T}`, "  23    22 /bin/zsh -c ls"].join("\n"),
    cwd: async (pid) => ({ 20: "/w", 21: "/v", 22: "/v" })[pid],
    env: async (pid) => ({ REX_BLOCK: `block:${pid}` }),
    place: async (env, pid) => (asked.push([env, pid]), create(PlaceSchema, { kind: "rex", window: String(env.REX_BLOCK) })),
  };
  process.env.TMUX_PANE = "%9";
  try {
    assert.equal((await codexPlace(T, "/v", l))?.window, "block:22");
    assert.equal((await codexPlace("thr-new", "/w", l))?.window, "block:20");
    assert.equal(await codexPlace("thr-new", "/x", l), undefined);
    assert.deepEqual(asked.map(([, pid]) => pid), [22, 20]);
    // The bridge's own place is none of the terminal's.
    assert.equal(asked[0]![0].TMUX_PANE, undefined);
  } finally {
    delete process.env.TMUX_PANE;
  }
});
