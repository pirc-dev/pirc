// Which terminal a Codex session shows in (codex/terminal.ts).
import assert from "node:assert/strict";
import { test } from "node:test";

import { create } from "@bufbuild/protobuf";
import { PlaceSchema } from "@pirc/protocol";

import { chatEmpty, codexPlace, placeVars, shownOn, terminalOf, terminals, type Look, type Proc } from "../src/codex/terminal.ts";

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
    screen: async () => undefined,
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

const PROMPT = "Can you add support for agy so an agy agent can use the forum tool too?";
const REPLY = "I added the **forum** tool to `agy`: it reads the same socket, and the test posts a message and reads it back.";
// Codex's screens: a prompt after ›, a reply wrapped at the width, Markdown
// rendered without its marks.
const screenOf = (prompt: string, reply: string): string =>
  `› ${prompt.slice(0, 40)}\n  ${prompt.slice(40)}\n\n• ${reply.replace(/\*\*|`/g, "").slice(0, 60)}\n  ${reply.replace(/\*\*|`/g, "").slice(60)}\n\n› Find and fix a bug in @filename\n  gpt-6.2-sol high · ~/src/soarez`;

test("of several terminals, the one whose screen alone shows what the session said", () => {
  const mine = screenOf(PROMPT, REPLY);
  const other = screenOf("Assess whether the claim about the new model holds, with sources", "No, I overlooked it: the model was released on the 22nd.");
  assert.equal(shownOn([PROMPT, REPLY], [other, mine]), 1);
  assert.equal(shownOn([PROMPT, REPLY], [mine, other, undefined]), 0);
  // Its reply alone, the prompt scrolled away.
  assert.equal(shownOn([PROMPT, REPLY], [other, screenOf("something else entirely, long enough", REPLY)]), 1);
  // On both screens, or on none: neither.
  assert.equal(shownOn([PROMPT, REPLY], [mine, mine]), undefined);
  assert.equal(shownOn([PROMPT, REPLY], [other, other]), undefined);
  // Nothing said yet, or too short to tell.
  assert.equal(shownOn([], [mine, other]), undefined);
  assert.equal(shownOn(["ok", "yes"], ["› ok\n• yes", "› no"]), undefined);
  // Two texts that name different screens: neither.
  assert.equal(shownOn([PROMPT, REPLY], [screenOf(PROMPT, "a different reply that is long enough to count"), screenOf("another prompt that is long enough to count", REPLY)]), undefined);
});

test("two terminals in the session's folder: the one whose screen shows the session, by its own pane", async () => {
  const screens: Record<number, string> = { 20: screenOf("Assess whether the claim about the new model holds", "No, I overlooked it."), 21: screenOf(PROMPT, REPLY) };
  const read: number[] = [];
  const l: Look = {
    run: async () => ["  20     1 codex", "  21     1 codex", `  22     1 codex resume ${T}`].join("\n"),
    cwd: async (pid) => ({ 20: "/w", 21: "/w", 22: "/w" })[pid],
    env: async (pid) => ({ REX_BLOCK: `block:${pid}` }),
    place: async (env) => create(PlaceSchema, { kind: "rex", window: String(env.REX_BLOCK) }),
    screen: async (env, pid) => (read.push(pid), env.REX_BLOCK === `block:${pid}` ? screens[pid] : undefined),
  };
  assert.equal((await codexPlace("thr-new", "/w", l, () => [PROMPT, REPLY]))?.window, "block:21");
  assert.deepEqual(read.sort(), [20, 21]);
  // Nothing said yet: no screen read, no place.
  read.length = 0;
  assert.equal(await codexPlace("thr-new", "/w", l, () => []), undefined);
  assert.deepEqual(read, []);
  // A screen that cannot be read counts as showing nothing.
  const failing: Look = { ...l, screen: async (_e, pid) => (pid === 21 ? Promise.reject(new Error("gone")) : screens[pid]) };
  assert.equal(await codexPlace("thr-new", "/w", failing, () => [PROMPT, REPLY]), undefined);
  // The one naming the session needs no screen.
  read.length = 0;
  assert.equal((await codexPlace(T, "/w", l, () => [PROMPT]))?.window, "block:22");
  assert.deepEqual(read, []);
});

test("an empty chat on a Codex terminal's screen: its header and nothing said yet; one with a turn, or with its header scrolled away, is not", () => {
  const RULE = "─".repeat(60);
  const head = ["╭──────────────────────────────╮", "│ >_ OpenAI Codex (v0.180.0)   │", "│ /w                           │", "╰──────────────────────────────╯", "  permissions: YOLO mode"];
  const foot = [RULE, "› Ask Codex to do anything", RULE, "  GPT-5.6 Luna low · /w"];
  assert.equal(chatEmpty([...head, "", "  Local  ⌃x b cycle", ...foot].join("\n")), true);
  assert.equal(chatEmpty([...head, "› Reply with just the word one.", "• one", "  Worked for 1s • 13:33", ...foot].join("\n")), false);
  assert.equal(chatEmpty(["• a long reply's last lines", "  and more", ...foot].join("\n")), false);
  assert.equal(chatEmpty("$ ls\nfile"), undefined);
});
