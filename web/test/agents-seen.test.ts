// Which agent a session runs, for its mark (page/src/agents-seen.ts): as
// the session model says, kept across loads by session ID; while not known,
// no mark; pi once the session's history came with no session model.
import assert from "node:assert/strict";
import { test } from "node:test";

import type { SessionView } from "../core/view.ts";
import { agentOf, forgetSeen, markOf, SEEN_MAX } from "../page/src/agents-seen.ts";

const store = new Map<string, string>();
Object.assign(globalThis, { localStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) } });

const view = (sessionId: string, o: Partial<SessionView> = {}) => ({ id: `abc-${sessionId}-run2`, sessionId, ...o }) as SessionView;
const claude = { agent: { id: "claude-code", name: "Claude Code" } } as unknown as SessionView["sessionModel"];

test("a session's agent is kept across loads: its mark is right before its computer says it again", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  forgetSeen();
  assert.equal(markOf(view("s1")), "", "not known: no mark");
  assert.equal(agentOf(view("s1")), "pi", "its words say pi meanwhile");
  assert.equal(markOf(view("s1", { sessionModel: claude })), "claude-code");
  t.mock.timers.tick(500);

  // A new load, and another process for the same session.
  forgetSeen();
  assert.equal(markOf({ ...view("s1"), id: "abc-other-run" }), "claude-code");
  assert.equal(agentOf(view("s1")), "claude-code");
  // A session whose history came with no session model: its computer runs pi.
  assert.equal(markOf(view("s2", { last: { who: "user", text: "hi", at: 1 } } as Partial<SessionView>)), "pi");
  // One on the session model that names no agent: pi.
  assert.equal(markOf(view("s3", { sessionModel: {} as SessionView["sessionModel"] })), "pi");
});

test("only the latest are kept", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  store.clear();
  forgetSeen();
  for (let i = 0; i <= SEEN_MAX; i++) markOf(view(`k${i}`, { sessionModel: claude }));
  t.mock.timers.tick(500);
  forgetSeen();
  assert.equal(markOf(view("k0")), "", "the oldest dropped");
  assert.equal(markOf(view(`k${SEEN_MAX}`)), "claude-code");
  assert.equal((JSON.parse(store.get("pirc.agents.v1")!) as unknown[]).length, SEEN_MAX);
});

test("a computer that does not speak the session model: a bridge's agent by the name it says in pi's version's place", () => {
  forgetSeen();
  const last = { who: "user", text: "hi", at: 1 } as SessionView["last"];
  assert.equal(markOf(view("b1", { piVersion: "Claude Code", last })), "claude-code");
  assert.equal(markOf(view("b2", { piVersion: "Codex", last })), "codex");
  assert.equal(markOf(view("b4", { piVersion: "Antigravity", last })), "agy");
  assert.equal(markOf(view("b3", { piVersion: "0.70.0", last })), "pi");
});
