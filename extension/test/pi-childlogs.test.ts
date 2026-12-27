// A subagent's log, read from the pi session file pi-subagents keeps it in:
// from its last part, following what is added, earlier parts on request.
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { ChildLog, TAIL_BYTES } from "../src/pi/childlogs.ts";

const at = "2026-12-27T10:00:00.000Z";
let n = 0;
const id = () => `e${(n++).toString(16).padStart(6, "0")}`;

// A pi session file as pi-subagents' agents write them: header lines, the
// system prompt, the task, then turns.
function session() {
  const lines: object[] = [];
  let parent: string | null = null;
  const add = (e: Record<string, unknown>) => {
    const x = { id: id(), parentId: parent, timestamp: at, ...e };
    lines.push(x);
    parent = x.id;
    return x.id;
  };
  lines.push({ type: "session", version: 3, id: "s", timestamp: at, cwd: "/w" });
  add({ type: "model_change", provider: "p", modelId: "m" });
  add({ type: "message", message: { role: "system", content: "", timestamp: 0 } });
  const user = (text: string) => add({ type: "message", message: { role: "user", content: [{ type: "text", text }], timestamp: 0 } });
  const turn = (k: number, pad = "") => {
    const call = `call_${k}`;
    add({ type: "message", message: { role: "assistant", content: [{ type: "text", text: `looking ${k}` }, { type: "toolCall", id: call, name: "bash", arguments: { command: `ls ${k}` } }], provider: "p", model: "m", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { total: 0 } }, stopReason: "toolUse", timestamp: 0 } });
    add({ type: "message", message: { role: "toolResult", toolCallId: call, toolName: "bash", content: [{ type: "text", text: `out ${k} ${pad}` }], isError: false, timestamp: 0 } });
  };
  const reply = (text: string) => add({ type: "message", message: { role: "assistant", content: [{ type: "text", text }], provider: "p", model: "m", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { total: 0 } }, stopReason: "stop", timestamp: 0 } });
  return { user, turn, reply, take: () => lines.splice(0).map((l) => JSON.stringify(l) + "\n").join("") };
}

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "pirc-childlog-"));
  const file = join(dir, "child.jsonl");
  const written: { entries: any[]; leaf: string }[] = [];
  const sent: { text: string; client: string; idempotencyKey: string }[] = [];
  const log = new ChildLog("c1", file, {
    write: (entries, leaf) => void written.push({ entries, leaf }),
    sent: (text) => {
      const i = sent.findIndex((x) => x.text === text);
      return i < 0 ? undefined : sent.splice(i, 1)[0];
    },
  });
  return { dir, file, log, written, sent, all: () => written.flatMap((w) => w.entries), done: () => rmSync(dir, { recursive: true }) };
}

test("a log from its file: the task first, from 4, each entry under the child's id; then what is added, a steer from the client who sent it", async () => {
  const t = setup();
  const s = session();
  s.user("find the bug");
  s.turn(1);
  writeFileSync(t.file, s.take());
  await t.log.open();
  assert.equal(t.log.task, "find the bug");
  assert.equal(t.log.whole, true);
  const first = t.all();
  assert.deepEqual(first.map((e) => e.kind.case), ["user", "agent", "call", "result"]);
  assert.equal(first[0].kind.value.from, 4);
  assert.equal(first[0].parent, "");
  assert.ok(first.every((e) => e.id.startsWith("c1/")));
  // The result names its call; the leaf is the newest.
  assert.equal(first[3].kind.value.callId, first[2].id);
  assert.equal(t.written.at(-1)!.leaf, first[3].id);
  assert.equal(t.log.lastReply, first[1].id);

  // What the agent adds: a steer a client sent, then its reply. Read in
  // two parts, the second's result naming the first's call.
  t.sent.push({ text: "also check the tests", client: "phone", idempotencyKey: "k1" });
  s.user("also check the tests");
  s.turn(2);
  const more = s.take();
  const cut = more.lastIndexOf("\n", more.length - 2) + 1;
  appendFileSync(t.file, more.slice(0, cut));
  await t.log.grow();
  appendFileSync(t.file, more.slice(cut));
  // Its reply, half written: not read until its line ends.
  s.reply("found it");
  const reply = s.take();
  appendFileSync(t.file, reply.slice(0, 20));
  await t.log.grow();
  const after = t.all().slice(first.length);
  assert.deepEqual(after.map((e) => e.kind.case), ["user", "agent", "call", "result"]);
  assert.deepEqual([after[0].kind.value.from, after[0].kind.value.client, after[0].kind.value.idempotencyKey], [2, "phone", "k1"]);
  assert.equal(after[0].parent, first[3].id);
  assert.equal(after[3].kind.value.callId, after[2].id);
  appendFileSync(t.file, reply.slice(20));
  await t.log.grow();
  const last = t.all().at(-1)!;
  assert.deepEqual([last.kind.case, last.parent, t.log.lastReply], ["agent", after[3].id, last.id]);
  t.done();
});

test("a big file: only its last part read at first; earlier parts, page by page, back to the task", async () => {
  const t = setup();
  const s = session();
  s.user("the task");
  const pad = "x".repeat(4000);
  for (let k = 0; k < 400; k++) s.turn(k, pad);
  s.reply("done");
  const text = s.take();
  assert.ok(text.length > 4 * TAIL_BYTES);
  writeFileSync(t.file, text);
  await t.log.open();
  assert.equal(t.log.task, "the task");
  assert.equal(t.log.whole, false);
  const first = t.all();
  assert.ok(first.length < 200, `${first.length} entries read at first`);
  assert.equal(first.at(-1)!.kind.case, "agent");
  // Its first entry's parent is an entry of the earlier part.
  assert.match(first[0].parent, /^c1\//);
  let pages = 0;
  while (!t.log.whole && pages < 100) {
    assert.equal(await t.log.older(), true);
    pages++;
  }
  assert.equal(t.log.whole, true);
  const all = t.all();
  const ids = new Set(all.map((e) => e.id));
  assert.equal(ids.size, all.length, "no entry twice");
  // Every entry's parent is held: the log is whole, from the task.
  for (const e of all) assert.ok(e.parent === "" || ids.has(e.parent), `${e.id}'s parent ${e.parent}`);
  const task = all.find((e) => e.parent === "")!;
  assert.deepEqual([task.kind.case, task.kind.value.from, task.kind.value.text], ["user", 4, "the task"]);
  assert.equal(all.length, 1 + 400 * 3 + 1);
  // Earlier parts leave the leaf where it was.
  assert.ok(t.written.every((w) => w.leaf === first.at(-1)!.id));
  assert.equal(await t.log.older(), false);
  t.done();
});
