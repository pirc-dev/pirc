// What a session is doing (SessionInfo.doing): pircd sets it from the
// newest tool call of the session's own log still running, tells it in the
// session's info at most every DOING_MS, keeps it over an adapter's info,
// clears it when the call ends, and carries it to the derived announcement.
/* eslint-disable @typescript-eslint/no-explicit-any */
import assert from "node:assert/strict";
import { mock, test } from "node:test";

import { create, fromJson, type JsonValue } from "@bufbuild/protobuf";
import { ErrorCode } from "@pirc/protocol";
import { PiFrameSchema } from "@pirc/protocol/local";
import { ClientFrameSchema, ComputerSchema, type HostFrame } from "@pirc/protocol/v2";
import { Derivation } from "../src/pircd/derive.ts";
import { DOING_MS, ModelHost, type ModelChannel } from "../src/pircd/model.ts";

const pi = (j: JsonValue) => fromJson(PiFrameSchema, j);

function make() {
  let now = 1_000_000;
  const model = new ModelHost({ pircdVersion: "dev", computer: () => create(ComputerSchema), log: () => {}, epoch: "E", invalidCode: ErrorCode.INVALID, now: () => now });
  const a = { instance: "i", send: () => {} };
  model.adapterConnected(a);
  const frames: HostFrame[] = [];
  const ch: ModelChannel = { state: "open", client: { signingKey: new Uint8Array(32).fill(1) }, sendV2: (_k, f) => (frames.push(f), true), close: (code) => assert.fail(`closed ${code}`) };
  model.clientFrame(ch, fromJson(ClientFrameSchema, { hello: { models: [2] } }));
  const infos = () => frames.filter((f) => f.body.case === "session").map((f) => (f.body.value as any).info);
  const doing = () => {
    const d = infos().at(-1)?.doing;
    return d ? `${d.kind} ${d.summary}` : "";
  };
  const events = (events: JsonValue[]) => model.adapterFrame(a, pi({ events: { sessionId: "s", events } }));
  const call = (id: string, at: number, summary: string, kind = 6, extra: Record<string, JsonValue> = {}) => ({ id, at: String(at), call: { name: "Bash", kind, summary }, ...extra });
  const tick = (ms: number) => {
    now += ms;
    mock.timers.tick(ms);
  };
  return { model, a, infos, doing, events, call, tick };
}

test("the newest running call is told at once, a change within DOING_MS waits and the latest goes, and an ended call clears it", () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const t = make();
    t.model.adapterFrame(t.a, pi({ snapshot: { sessionId: "s", state: { info: { sessionId: "conv", state: { status: 2 } } } } }));
    assert.equal(t.doing(), "");
    t.tick(DOING_MS);
    t.events([{ appended: { entries: [t.call("c1", 10, "npm test -- relay")], live: { tools: { c1: { status: 2 } } } } }]);
    assert.equal(t.doing(), "6 npm test -- relay", "the first change goes at once");
    // Two changes within DOING_MS: neither goes yet...
    t.events([{ appended: { entries: [{ id: "r1", at: "11", result: { callId: "c1", status: 3 } }, t.call("c2", 12, "posts/a.md", 2)], live: { tools: { c2: { status: 2 } } } } }]);
    t.events([{ appended: { entries: [t.call("c3", 13, "posts/b.md", 2)], live: { tools: { c2: { status: 2 }, c3: { status: 2 } } } } }]);
    assert.equal(t.doing(), "6 npm test -- relay");
    // ...then the latest, the newer of the two running.
    t.tick(DOING_MS);
    assert.equal(t.doing(), "2 posts/b.md");
    // An adapter's info keeps it.
    t.events([{ info: { sessionId: "conv", title: "t", state: { status: 2 } } }]);
    assert.equal(t.infos().at(-1).title, "t");
    assert.equal(t.doing(), "2 posts/b.md");
    // The calls end: cleared, once DOING_MS has passed.
    t.events([{ appended: { entries: [], live: {} } }]);
    t.tick(DOING_MS);
    assert.equal(t.doing(), "");
    const n = t.infos().length;
    t.tick(DOING_MS * 3);
    assert.equal(t.infos().length, n, "nothing more while nothing changes");
  } finally {
    mock.timers.reset();
  }
});

test("a child's call is not the session's, and a long summary is cut to 200 characters", () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const t = make();
    t.model.adapterFrame(t.a, pi({ snapshot: { sessionId: "s", state: { info: { sessionId: "conv" } } } }));
    t.tick(DOING_MS);
    t.events([{ appended: { entries: [t.call("p", 10, "Task: look", 12)], live: { tools: { p: { status: 2 } } } } }]);
    t.events([{ appended: { childId: "k", entries: [t.call("k1", 20, "grep x", 5, { childId: "k" })], live: { tools: { p: { status: 2 }, k1: { status: 2 } } } } }]);
    t.tick(DOING_MS);
    assert.equal(t.doing(), "12 Task: look");
    t.events([{ appended: { entries: [t.call("q", 30, "é".repeat(300))], live: { tools: { q: { status: 2 } } } } }]);
    t.tick(DOING_MS);
    assert.equal(t.infos().at(-1).doing.summary, "é".repeat(200));
  } finally {
    mock.timers.reset();
  }
});

test("a snapshot with a call running says so, and the announcement carries it", () => {
  const t = make();
  t.model.adapterFrame(t.a, pi({ snapshot: { sessionId: "s", state: { info: { sessionId: "conv", state: { status: 2 } }, entries: [t.call("c1", 10, "make")], leaf: "c1", live: { tools: { c1: { status: 2 } } } } } }));
  assert.equal(t.doing(), "6 make");
  const d = new Derivation("i", "s", { computer: () => create(ComputerSchema), budget: () => 1 << 20 }, 0n);
  const a = d.announcement(t.model.state("i", "s")!);
  assert.equal(a.doing?.kind, 6);
  assert.equal(a.doing?.summary, "make");
});

test("a turn ending soon after its last call starts says at once it does nothing, in the idle info itself", () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const t = make();
    t.model.adapterFrame(t.a, pi({ snapshot: { sessionId: "s", state: { info: { sessionId: "conv", state: { status: 2 } } } } }));
    t.tick(DOING_MS);
    t.events([{ appended: { entries: [t.call("c1", 10, "ls")], live: { tools: { c1: { status: 2 } } } } }]);
    assert.equal(t.doing(), "6 ls");
    const n = t.infos().length;
    t.tick(100);
    t.events([{ appended: { entries: [{ id: "r1", at: "11", result: { callId: "c1", status: 3 } }], live: {} } }, { info: { sessionId: "conv", state: { status: 1 } } }]);
    assert.equal(t.infos().length, n + 1, "one info: the idle one");
    assert.equal(t.doing(), "");
    t.tick(DOING_MS * 2);
    assert.equal(t.infos().length, n + 1, "and nothing after it");
  } finally {
    mock.timers.reset();
  }
});

test("after a quiet spell, a call and an info together go as one info that says it", () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const t = make();
    t.model.adapterFrame(t.a, pi({ snapshot: { sessionId: "s", state: { info: { sessionId: "conv", state: { status: 2 } } } } }));
    t.tick(DOING_MS);
    const n = t.infos().length;
    t.events([{ appended: { entries: [t.call("c1", 10, "ls")], live: { tools: { c1: { status: 2 } } } } }, { info: { sessionId: "conv", title: "x", state: { status: 2 } } }]);
    assert.equal(t.infos().length, n + 1);
    assert.equal(t.doing(), "6 ls");
  } finally {
    mock.timers.reset();
  }
});

test("a change waiting when the session ends, or a snapshot comes, sends nothing stale", () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const t = make();
    t.model.adapterFrame(t.a, pi({ snapshot: { sessionId: "s", state: { info: { sessionId: "conv", state: { status: 2 } } } } }));
    t.tick(DOING_MS);
    t.events([{ appended: { entries: [t.call("c1", 10, "ls")], live: { tools: { c1: { status: 2 } } } } }]);
    t.events([{ appended: { entries: [t.call("c2", 12, "pwd")], live: { tools: { c1: { status: 2 }, c2: { status: 2 } } } } }]);
    // A snapshot says what runs now, and the change waiting goes no more:
    // the next waits DOING_MS from the snapshot.
    t.tick(DOING_MS - 500);
    t.model.adapterFrame(t.a, pi({ snapshot: { sessionId: "s", state: { info: { sessionId: "conv", state: { status: 2 } }, entries: [t.call("c9", 20, "make")], leaf: "c9", live: { tools: { c9: { status: 2 } } } } } }));
    assert.equal(t.doing(), "6 make");
    const n = t.infos().length;
    t.events([{ appended: { entries: [t.call("c11", 25, "cargo build")], live: { tools: { c9: { status: 2 }, c11: { status: 2 } } } } }]);
    t.tick(600);
    assert.equal(t.infos().length, n, "not before DOING_MS from the snapshot");
    t.tick(DOING_MS);
    assert.equal(t.doing(), "6 cargo build");
    const k = t.infos().length;
    t.tick(DOING_MS);
    assert.equal(t.infos().length, k);
    // One waiting when the session ends is dropped.
    t.events([{ appended: { entries: [t.call("c10", 30, "sleep 1")], live: { tools: { c10: { status: 2 } } } } }]);
    t.events([{ ended: { reason: 1 } }]);
    const m = t.infos().length;
    t.tick(DOING_MS * 2);
    assert.equal(t.infos().length, m);
  } finally {
    mock.timers.reset();
  }
});
