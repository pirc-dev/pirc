// TRIAL: today's protocol from the log (pircd/logderive.ts).
import { create, fromJson, type JsonValue } from "@bufbuild/protobuf";
import { SessionEventSchema } from "@pirc/protocol";
import { applyLog, emptyLog, LogEventSchema, type LogHolder } from "@pirc/protocol/log";
import assert from "node:assert/strict";
import { test } from "node:test";
import { eventsOf, historyFrom } from "../src/pircd/logderive.ts";

const BUDGET = 1 << 20;

// Applies each event to a holder, as pircd does, collecting today's events.
function run(events: JsonValue[], h: LogHolder = emptyLog()): { h: LogHolder; out: string[] } {
  const out: string[] = [];
  for (const j of events) {
    const ev = fromJson(LogEventSchema, j);
    for (const body of eventsOf(h, ev, BUDGET)) {
      const b = create(SessionEventSchema, { body }).body;
      if (b.case === "item") out.push(`${b.value.body.case} ${b.value.entryId}`);
      else if (b.case === "assistantDelta") out.push(`delta ${b.value.messageId} ${b.value.body.value}`);
      else if (b.case === "toolProgress") out.push(`progress ${b.value.toolCallId} ${b.value.text}`);
      else if (b.case === "branchChanged") out.push(`branch ${b.value.leafId}`);
    }
    applyLog(h, ev);
  }
  return { h, out };
}

const user = (id: string, parent: string, text = id) => ({ id, parent, user: { text } });
const agent = (id: string, parent: string, text: string) => ({ id, parent, agent: { blocks: [{ kind: 1, text }], stopReason: 1 } });
const call = (id: string, parent: string) => ({ id, parent, call: { name: "bash", input: "{}" } });
const result = (id: string, parent: string, callId: string, output: string) => ({ id, parent, result: { callId, status: 3, output } });

// A turn: a prompt, a reply streamed then finished, a tool run with
// progress and its result, a last reply; then a rewind to the prompt.
const TURN: JsonValue[] = [
  { appended: { entries: [user("u1", "")], leaf: "u1" } },
  { live: { reply: { id: "a1", parent: "u1", agent: { blocks: [{ kind: 1, text: "" }] } } } },
  { replyText: { itemId: "a1", block: 0, text: "Let me " } },
  { replyText: { itemId: "a1", block: 0, text: "look." } },
  { appended: { entries: [agent("a1", "u1", "Let me look.")], leaf: "a1", live: {} } },
  { appended: { entries: [call("c1", "a1")], leaf: "c1", live: { tools: { c1: { status: 2 } } } } },
  { live: { tools: { c1: { status: 2, output: "3 passed" } } } },
  { live: { tools: { c1: { status: 2, output: "3 passed" } } } },
  { appended: { entries: [result("r1", "c1", "c1", "5 passed")], leaf: "r1", live: {} } },
  { appended: { entries: [agent("a2", "r1", "All pass.")], leaf: "a2", live: {} } },
];

test("a turn: each entry once as its item, streamed text as deltas, new tool output as progress", () => {
  const { out } = run(TURN);
  assert.deepEqual(out, ["userMessage u1", "delta a1 Let me ", "delta a1 look.", "assistantMessage a1", "toolCall c1", "progress c1 3 passed", "toolResult r1", "assistantMessage a2"]);
});

test("a rewind is a branch change, and the history is the new path", () => {
  const { h, out } = run([...TURN, { moved: { leaf: "u1" } }, { appended: { entries: [user("u2", "u1", "again")], leaf: "u2" } }]);
  assert.deepEqual(out.slice(-2), ["branch u1", "userMessage u2"]);
  const m = historyFrom(h, { requestId: "h", limit: 0, afterEntryId: "", seq: 9n, budget: BUDGET });
  assert.ok(m.body.case === "history");
  assert.deepEqual(m.body.value.items.map((i) => i.entryId), ["u1", "u2"]);
});

test("an entry given again is not sent again", () => {
  const { out } = run([...TURN, { appended: { entries: [result("r1", "c1", "c1", "5 passed")], leaf: "a2" } }]);
  assert.equal(out.filter((x) => x === "toolResult r1").length, 1);
});

test("a child's entries and live state stay out of today's protocol", () => {
  const { out } = run([
    { appended: { entries: [user("u1", "")], leaf: "u1" } },
    { appended: { childId: "k1", entries: [{ ...user("k-u1", ""), childId: "k1" }], leaf: "k-u1", live: { tools: { kc: { status: 2, output: "x", childId: "k1" } } } } },
  ]);
  assert.deepEqual(out, ["userMessage u1"]);
});

test("the history: what follows the client's last entry, or the latest, saying there is more", () => {
  const { h } = run(TURN);
  const after = historyFrom(h, { requestId: "h", limit: 50, afterEntryId: "c1", seq: 9n, budget: BUDGET });
  assert.ok(after.body.case === "history");
  assert.deepEqual(after.body.value.items.map((i) => i.entryId), ["r1", "a2"]);
  assert.equal(after.body.value.fromEntry, true);
  const latest = historyFrom(h, { requestId: "h", limit: 2, afterEntryId: "", seq: 9n, budget: BUDGET });
  assert.ok(latest.body.case === "history");
  assert.deepEqual(latest.body.value.items.map((i) => i.entryId), ["r1", "a2"]);
  assert.equal(latest.body.value.truncated, true);
  // pircd holding only the latest of the path: the history says there is more.
  const tail = emptyLog();
  for (const e of [...h.entries.values()].slice(-2)) tail.entries.set(e.id, e);
  tail.leaf = h.leaf;
  const short = historyFrom(tail, { requestId: "h", limit: 0, afterEntryId: "", seq: 9n, budget: BUDGET });
  assert.ok(short.body.case === "history" && short.body.value.truncated);
});
