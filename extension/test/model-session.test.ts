// The adapter's side of the session model: what every adapter gets from
// ModelSession whatever its agent (the log, revisions, keys, checks,
// secrets), and that its events give every holder its own state.
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import assert from "node:assert/strict";
import { test } from "node:test";
import { conversation, emptyState, reduce, SessionCommandSchema, SessionEventSchema, type SessionEvent } from "@pirc/protocol/session";
import { ANSWERED, BUSY, CONFLICT, ModelSession, NOT_OFFERED, snapshotState, WINDOW, type Handler } from "../src/model/session.ts";

function make(h: Partial<Handler> = {}) {
  const sent: SessionEvent[] = [];
  const did: string[] = [];
  const handler: Handler = {
    async prompt(p) { did.push(`prompt ${p.text}`); return "u9"; },
    async answer(a) { did.push(`answer ${a.optionId}`); },
    async setSetting(id, v) { did.push(`set ${id}=${v}`); },
    async action(a) { did.push(`action ${a.id}`); },
    isCommandText: (t) => t.startsWith("/"),
    ...h,
  };
  let t = 1_800_000_000_000;
  const s = new ModelSession({ sessionId: "s1", emit: (b) => sent.push(...b), handler, now: () => t });
  return { s, sent, did, tick: (ms: number) => { t += ms; } };
}

const cmd = (body: any, key = "") => create(SessionCommandSchema, { idempotencyKey: key, body });
const json = (v: unknown) => JSON.stringify(v, (_, x) => (typeof x === "bigint" ? String(x) : x));
const user = (id: string, text = id) => ({ id, kind: { case: "user" as const, value: { text } } });

test("entries follow the leaf; one sent again is not; linked ones keep their parents", () => {
  const { s, sent } = make();
  s.write([user("a"), user("b")]);
  s.write([user("b"), user("c")]);
  s.flush();
  assert.deepEqual(s.state.entries.map((e) => [e.id, e.parent]), [["a", ""], ["b", "a"], ["c", "b"]]);
  assert.equal(s.state.leaf, "c");
  const ap = sent.filter((e) => e.body.case === "appended");
  assert.deepEqual(ap.map((e) => (e.body.value as { entries: { id: string }[] }).entries.map((x) => x.id)), [["a", "b"], ["c"]]);
  // A branch from a, linked by the adapter: b2 after a.
  s.write([{ ...user("b2"), parent: "a" }], { linked: true });
  assert.deepEqual(conversation(s.state).entries.map((e) => e.id), ["a", "b2"]);
  s.move("c", { composerText: "again" });
  s.move("c");
  s.flush();
  assert.equal(sent.filter((e) => e.body.case === "moved").length, 1);
  assert.deepEqual(conversation(s.state).entries.map((e) => e.id), ["a", "b", "c"]);
});

test("the events reduce, in any holder, to the adapter's own state", () => {
  const { s, sent } = make();
  s.infoChange({ name: "fix it" });
  s.write([user("u", "go")]);
  s.setReply("r1", { kind: { case: "agent", value: {} } });
  s.replyText("r1", 0, "Hel");
  s.replyText("r1", 0, "lo");
  s.child({ id: "k", kind: 1, hasEntries: true });
  s.write([{ id: "k1", kind: { case: "agent", value: { blocks: [{ kind: 1, text: "child" }] } } }], { childId: "k" });
  s.write([{ id: "a", kind: { case: "agent", value: { blocks: [{ kind: 1, text: "Hello" }] } } }], { endReply: "r1" });
  s.setTool("a#t", { status: 2, output: "..." });
  s.move("u", { composerText: "go" });
  s.flush();
  const there = reduce(emptyState(), sent);
  assert.deepEqual(there.entries, s.state.entries);
  assert.equal(there.leaf, "u");
  assert.deepEqual(there.childLeaves, { k: "k1" });
  assert.deepEqual(there.live, s.state.live);
  assert.deepEqual(there.live?.replies, []);
  assert.equal(there.entries.find((e) => e.id === "k1")?.childId, "k");
});

test("a move to no entry while a reply ends goes as a Moved and a Live, and holders follow", () => {
  const { s, sent } = make();
  s.write([user("e1")]);
  s.setReply("r1", { kind: { case: "agent", value: {} } });
  s.setTool("t1", { status: 2 });
  s.write([], { leaf: "", endReply: "r1" });
  s.write([], { leaf: "e1", endTools: ["t1"] });
  s.write([], { leaf: "" });
  s.flush();
  assert.equal(s.state.leaf, "");
  assert.deepEqual(s.state.live?.replies, []);
  assert.deepEqual(s.state.live?.tools, {});
  const there = reduce(emptyState(), sent);
  assert.equal(there.leaf, "");
  assert.deepEqual(there.live, s.state.live);
  assert.ok(!sent.some((e) => e.body.case === "appended" && !e.body.value.entries.length));
});

test("a reply's entry takes it out of Live in the same event; Live changes in a row go as one", () => {
  const { s, sent } = make();
  s.setReply("r1", { kind: { case: "agent", value: {} } });
  s.setTool("c1", { status: 1 });
  s.setTool("c1", { status: 2 });
  s.flush();
  assert.equal(sent.filter((e) => e.body.case === "live").length, 1);
  s.replyText("r1", 0, "done");
  s.write([{ id: "a1", kind: { case: "agent", value: { blocks: [{ kind: 1, text: "done" }] } } }], { endReply: "r1", endTools: ["c1"] });
  s.flush();
  const last = sent.at(-1)!;
  assert.ok(last.body.case === "appended");
  assert.deepEqual(last.body.value.live?.replies, []);
  assert.deepEqual(last.body.value.live?.tools, {});
  // Ending what is not live sends nothing more.
  const n = sent.length;
  s.write([], { endReply: "r9" });
  s.flush();
  assert.equal(sent.length, n);
});

test("a changed request rises in revision; an answer to the old one is refused, the new one carried out", async () => {
  const { s, did } = make();
  const opts = [{ id: "yes", label: "Yes", kind: 1 }, { id: "auto", label: "Yes, and auto mode", kind: 1, atComputer: true }];
  const r1 = s.request({ id: "r", title: "rm -rf build?", kind: { case: "permission", value: { options: opts } } });
  assert.equal(r1.revision, 1);
  assert.equal(s.request({ id: "r", title: "rm -rf build?", kind: { case: "permission", value: { options: opts } } }).revision, 1);
  const r2 = s.request({ id: "r", title: "rm -rf build dist?", kind: { case: "permission", value: { options: opts } } });
  assert.equal(r2.revision, 2);
  const old = await s.command(cmd({ case: "answer", value: { requestId: "r", optionId: "yes", revision: 1 } }), "p");
  assert.equal(old.body.case === "rejection" && old.body.value.code, CONFLICT);
  const comp = await s.command(cmd({ case: "answer", value: { requestId: "r", optionId: "auto", revision: 2 } }), "p");
  assert.equal(comp.body.case === "rejection" && comp.body.value.code, NOT_OFFERED);
  const ok = await s.command(cmd({ case: "answer", value: { requestId: "r", optionId: "yes", revision: 2 } }), "p");
  assert.equal(ok.body.case, "accepted");
  assert.deepEqual(did, ["answer yes"]);
  s.closeRequest("r", ANSWERED, "p");
  assert.equal(s.state.requests.length, 0);
});

test("a key carried out is answered from memory, a refused one runs again, and keys go after a day", async () => {
  let busy = true;
  const { s, did, tick } = make({ async prompt(p) { if (busy) { const { Refused } = await import("../src/model/session.ts"); throw new Refused(BUSY, "busy"); } did.push(`prompt ${p.text}`); return "u1"; } });
  const p = cmd({ case: "prompt", value: { text: "hi" } }, "k7");
  const r0 = await s.command(p, "phone");
  assert.equal(r0.body.case, "rejection");
  busy = false;
  const r1 = await s.command(p, "phone");
  const r2 = await s.command(p, "phone");
  assert.equal(r1.body.case, "accepted");
  assert.equal(r1.body.case === "accepted" && r1.body.value.entryId, "u1");
  assert.deepEqual(r2, r1);
  assert.deepEqual(did, ["prompt hi"]);
  tick(25 * 60 * 60 * 1000);
  await s.command(p, "phone");
  assert.deepEqual(did, ["prompt hi", "prompt hi"]);
});

test("command text, unlisted actions, settings and values are refused before the agent sees them", async () => {
  const { s, did } = make();
  s.actions({ actions: [{ id: "stop", label: "Stop", available: true }, { id: "compact", label: "Compact", available: false, unavailableReason: "stop first" }] });
  s.settings({ settings: [{ id: "model", kind: 1, values: [{ id: "sonnet" }], current: "sonnet" }, { id: "mode", kind: 1, values: [{ id: "auto" }], atComputer: true }] });
  const code = async (b: any) => { const r = await s.command(cmd(b), "p"); return r.body.case === "rejection" ? r.body.value.code : 0; };
  assert.equal(await code({ case: "prompt", value: { text: "/model opus" } }), NOT_OFFERED);
  assert.equal(await code({ case: "action", value: { id: "fork" } }), NOT_OFFERED);
  assert.equal(await code({ case: "action", value: { id: "compact" } }), NOT_OFFERED);
  assert.equal(await code({ case: "setSetting", value: { id: "mode", value: "auto" } }), NOT_OFFERED);
  assert.equal(await code({ case: "setSetting", value: { id: "model", value: "opus" } }), NOT_OFFERED);
  assert.equal(await code({ case: "setSetting", value: { id: "model", value: "sonnet" } }), 0);
  assert.equal(await code({ case: "action", value: { id: "stop" } }), 0);
  assert.deepEqual(did, ["set model=sonnet", "action stop"]);
});

test("a typed command runs as the session's list says: itself, its action, its setting, or not at all", async () => {
  const lines: string[] = [];
  const { s, did } = make({
    async prompt(p) { did.push(p.command ? `command ${p.command} [${p.text}]` : `prompt ${p.text}`); return "u9"; },
    async action(a) { did.push(`action ${a.id} [${a.text}]`); },
    typed: (text, _client, key) => (lines.push(`${text} ${key}`), "t1"),
    isCommandText: (t) => /^\/(login|secret)\b/.test(t),
  });
  s.actions({ actions: [
    { id: "compact", label: "Compact", available: true, takes: [2] },
    { id: "pi/reload", label: "Reload", available: true },
    { id: "fork", label: "Fork", available: true, takes: [1] },
    { id: "quit", label: "Quit", available: false, unavailableReason: "stop the turn first" },
  ] });
  s.settings({ settings: [{ id: "model", name: "Model", kind: 1, values: [{ id: "anthropic/claude-sonnet", label: "Sonnet" }, { id: "openai/gpt-x", label: "GPT X" }], current: "openai/gpt-x" }] });
  s.commands({ commands: [
    { name: "compact", kind: 1, action: "compact" },
    { name: "reload", kind: 1, action: "pi/reload" },
    { name: "fork", kind: 1, action: "fork" },
    { name: "quit", kind: 1, action: "quit" },
    { name: "model", kind: 1, setting: "model" },
    { name: "login", kind: 1, atComputer: true },
    { name: "review", kind: 6 },
  ] });
  const run = async (text: string, more: object = {}, key = "") => {
    const r = await s.command(cmd({ case: "prompt", value: { text, ...more } }, key), "phone");
    return r.body.case === "rejection" ? `refused ${r.body.value.code}: ${r.body.value.message}` : r.body.case === "accepted" ? `ok ${r.body.value.entryId}` : r.body.case;
  };
  assert.equal(await run("/compact  keep the plan ", {}, "k1"), "ok t1");
  assert.equal(await run("/compact  keep the plan ", {}, "k1"), "ok t1");
  assert.equal(await run("/reload"), "ok t1");
  assert.equal(await run("/reload now"), "refused 1: /reload takes nothing after it");
  assert.equal(await run("/fork"), "refused 8: choose it in the app: Fork");
  assert.equal(await run("/quit"), "refused 8: stop the turn first");
  assert.equal(await run("/model sonnet"), "ok t1");
  assert.equal(await run("/model claude-sonnet"), "ok t1");
  assert.equal(await run("/model gpt-y"), "refused 1: no model \"gpt-y\"");
  assert.equal(await run("/model"), "refused 8: choose it in the app: Model");
  assert.equal(await run("/login"), "refused 8: /login runs only in the terminal");
  assert.equal(await run("/secret"), "refused 8: /secret runs only in the terminal");
  assert.equal(await run("/review the diff"), "ok u9");
  assert.equal(await run("/reload", { attachments: [{ name: "a.png", mediaType: "image/png", inline: new Uint8Array([1]) }] }), "refused 1: a command takes text only");
  // Sent as a command, the same.
  assert.equal(await run("", { command: "reload" }), "ok t1");
  assert.equal(await run("", { command: "login" }), "refused 8: /login runs only in the terminal");
  // Not a listed command: words.
  assert.equal(await run("/tmp is full"), "ok u9");
  assert.equal(await run("/tmp/x is full"), "ok u9");
  assert.deepEqual(did, [
    "action compact [keep the plan]",
    "action pi/reload []",
    "set model=anthropic/claude-sonnet",
    "set model=anthropic/claude-sonnet",
    "command review [the diff]",
    "action pi/reload []",
    "prompt /tmp is full",
    "prompt /tmp/x is full",
  ]);
  assert.deepEqual(lines, ["/compact  keep the plan k1", "/reload ", "/model sonnet ", "/model claude-sonnet ", "/reload "]);
});

test("a secret answer is taken out of every entry, live reply, live tool and plan sent after it", async () => {
  const { s, sent } = make();
  s.request({ id: "f", kind: { case: "form", value: { questions: [{ id: "pw", kind: 1, secret: true }] } } });
  await s.command(cmd({ case: "answer", value: { requestId: "f", revision: 1, fields: [{ questionId: "pw", text: "hunter22" }] } }), "p");
  s.write([{ id: "c", kind: { case: "call", value: { name: "bash", input: "echo hunter22", summary: "echo hunter22", description: "hunter22", paths: ["/tmp/hunter22.txt"] } } }]);
  s.write([{ id: "r", kind: { case: "result", value: { callId: "c", output: "answer: hunter22", changes: [{ path: "/tmp/hunter22.txt", movePath: "/x/hunter22", patch: "+hunter22" }] } } }]);
  s.write([{ id: "k", title: "hunter22", text: "hunter22", kind: { case: "command", value: { name: "run", args: "hunter22", output: "hunter22" } } }]);
  s.write([{ id: "m", kind: { case: "custom", value: { label: "hunter22", markdown: "hunter22" } } }]);
  s.setTool("c2", { status: 2, output: "so far hunter22" });
  s.setPlans([{ planId: "p", steps: [{ text: "use hunter22" }], document: "hunter22" }]);
  s.setReply("a", { kind: { case: "agent", value: {} } });
  s.replyText("a", 0, "you said hunter22");
  s.move("c", { composerText: "hunter22" });
  s.flush();
  assert.ok(!json(sent).includes("hunter22"));
});

test("review fixes: a choice answered without a choice is refused; a secret split across appends never shows", async () => {
  const { s, sent, did } = make();
  s.request({ id: "p", kind: { case: "picker", value: { entries: [{ id: "o0", label: "Delete everything" }, { id: "o1", label: "Keep" }] } } });
  const r = await s.command(cmd({ case: "answer", value: { requestId: "p", revision: 1, reply: "hmm" } }), "c");
  assert.equal(r.body.case === "rejection" && r.body.value.code, 1);
  assert.deepEqual(did, []);
  s.request({ id: "f", kind: { case: "form", value: { questions: [{ id: "pw", kind: 1, secret: true }] } } });
  await s.command(cmd({ case: "answer", value: { requestId: "f", revision: 1, fields: [{ questionId: "pw", text: "hunter2" }] } }), "c");
  s.setReply("a", { kind: { case: "agent", value: {} } });
  s.replyText("a", 0, "the token is hun");
  s.replyText("a", 0, "ter2 ok");
  s.flush();
  assert.ok(!json(sent).includes("hun"), "no part of the secret is streamed");
  s.write([{ id: "a1", kind: { case: "agent", value: { blocks: [{ kind: 1, text: "the token is hunter2 ok" }] } } }], { endReply: "a" });
  s.flush();
  assert.ok(!json(sent).includes("hunter2"));
  const there = reduce(emptyState(), sent);
  const a = there.entries.find((i) => i.id === "a1");
  assert.ok(a?.kind.case === "agent");
  assert.equal(a.kind.value.blocks[0]!.text, "the token is •••••• ok");
  assert.deepEqual(there.live?.replies, []);
});

test("review fixes: with a secret known, streamed text still keeps the caps; a reply alone answers a plan that takes one", async () => {
  const { s, sent } = make();
  s.request({ id: "f", kind: { case: "form", value: { questions: [{ id: "pw", kind: 1, secret: true }] } } });
  await s.command(cmd({ case: "answer", value: { requestId: "f", revision: 1, fields: [{ questionId: "pw", text: "hunter2" }] } }), "c");
  s.setReply("a", { kind: { case: "agent", value: {} } });
  for (let i = 0; i < 80; i++) s.replyText("a", 0, "x".repeat(1024));
  s.flush();
  const there = reduce(emptyState(), sent);
  const a = there.live?.replies.find((i) => i.id === "a");
  assert.ok(a?.kind.case === "agent");
  assert.ok(a.cut && a.kind.value.blocks[0]!.text.length <= 64 * 1024);
  assert.ok(sent.filter((e) => e.body.case === "live").length <= 2, "appends stay appends");
  s.request({ id: "p", kind: { case: "planReview", value: { plan: "1.", takesReply: true, options: [{ id: "change", label: "Change", kind: 4 }] } } });
  const r = await s.command(cmd({ case: "answer", value: { requestId: "p", revision: 1, reply: "smaller steps" } }), "c");
  assert.equal(r.body.case, "accepted");
});

test("many entries at once send holders the latest only, and keep the rest here; a snapshot carries each path's latest", () => {
  const { s, sent } = make();
  const many = Array.from({ length: 300 }, (_, i) => user(`e${i}`, "x".repeat(50_000)));
  s.child({ id: "k", kind: 1, hasEntries: true });
  s.write(many);
  s.write(Array.from({ length: 250 }, (_, i) => user(`k${i}`)), { childId: "k" });
  s.flush();
  const ap = sent.find((e) => e.body.case === "appended");
  assert.ok(ap?.body.case === "appended");
  assert.ok(ap.body.value.entries.length < 300);
  assert.equal(ap.body.value.leaf, "e299");
  assert.ok(toBinary(SessionEventSchema, ap).length < 16 * 1024 * 1024);
  assert.equal(s.state.entries.length, 550);
  const there = reduce(emptyState(), sent);
  const path = conversation(there);
  assert.equal(path.missing, `e${299 - path.entries.length}`);
  assert.deepEqual(path.entries, conversation(s.state).entries.slice(300 - path.entries.length));
  const snap = snapshotState(s.state);
  assert.equal(conversation(snap, "k").entries.length, WINDOW);
  assert.ok(conversation(snap).entries.length <= WINDOW && conversation(snap).entries.at(-1)?.id === "e299");
});

// Secrets learned from a form answer, then holders' view through the wire.
async function withSecrets(...secrets: string[]) {
  const m = make();
  m.s.request({ id: "f", kind: { case: "form", value: { questions: secrets.map((_, i) => ({ id: `q${i}`, kind: 1, secret: true })) } } });
  await m.s.command(cmd({ case: "answer", value: { requestId: "f", revision: 1, fields: secrets.map((t, i) => ({ questionId: `q${i}`, text: t })) } }), "c");
  m.s.setReply("a", { kind: { case: "agent", value: {} } });
  const holders = () => {
    m.s.flush();
    const wire = m.sent.map((e) => fromBinary(SessionEventSchema, toBinary(SessionEventSchema, e)));
    return reduce(emptyState(), wire).live?.replies.find((i) => i.id === "a");
  };
  const blocks = () => {
    const a = holders();
    return a?.kind.case === "agent" ? a.kind.value.blocks.map((b) => b.text) : [];
  };
  return { ...m, holders, blocks, streamed: () => json(m.sent) };
}

test("third review: held text never splits a UTF-16 pair, so holders and the adapter agree", async () => {
  const w = await withSecrets("abcd");
  w.s.replyText("a", 0, "hello😀xy");
  w.s.replyText("a", 0, "zzzzzz");
  const mine = w.s.reply("a");
  assert.ok(mine?.kind.case === "agent");
  assert.deepEqual(w.blocks(), [mine.kind.value.blocks[0]!.text]);
  assert.ok(!w.blocks()[0]!.includes("�"));
});

test("a block held whole is opened empty, so the next block's text is taken; release() gives every block its rest", async () => {
  const w = await withSecrets("a-secret-twenty-nine-chars-xx");
  w.s.replyText("a", 0, "Thinking short", 2);
  w.s.replyText("a", 1, "a long reply ".repeat(10));
  assert.equal(w.blocks().length, 2);
  assert.equal(w.blocks()[0], "");
  w.s.release("a");
  assert.deepEqual(w.blocks(), ["Thinking short", "a long reply ".repeat(10)]);
});

test("fourth review: a secret split across appends to two blocks taking turns never streams", async () => {
  const w = await withSecrets("hunter2");
  w.s.replyText("a", 0, "is hun");
  w.s.replyText("a", 1, "x");
  w.s.replyText("a", 0, "t");
  w.s.replyText("a", 0, "er2 ok");
  w.s.release("a");
  assert.ok(!w.streamed().includes("hun"));
  assert.equal(w.blocks()[0], "is •••••• ok");
});

test("fourth review: an ended session gives what it held; a reply that ends drops its holds", async () => {
  const w = await withSecrets("hunter2");
  w.s.replyText("a", 0, "All good here");
  w.s.ended(1);
  assert.equal(w.blocks()[0], "All good here");
  const v = await withSecrets("hunter2");
  v.s.replyText("a", 0, "gone soon");
  v.s.flush();
  const texts = v.sent.filter((e) => e.body.case === "replyText").length;
  v.s.setReply("a", undefined);
  v.s.release("a");
  v.s.flush();
  assert.equal(v.sent.at(-1)?.body.case, "live");
  assert.equal(v.sent.filter((e) => e.body.case === "replyText").length, texts, "what it held is not sent after it ended");
});

test("third review: overlapping secrets stream no part of either, in whichever order they were learned", async () => {
  for (const order of [["abcdef", "defghi"], ["defghi", "abcdef"]]) {
    const w = await withSecrets(...order);
    w.s.replyText("a", 0, "xxabcdefghiyy");
    w.s.replyText("a", 0, " and on and on");
    w.s.release("a");
    const all = w.streamed();
    for (const part of ["abc", "def", "ghi"]) assert.ok(!all.includes(part), `${order}: ${part}`);
    assert.equal(w.blocks()[0], "xx••••••yy and on and on");
  }
});

test("third review: options' descriptions, rules and effects, a permission's folder and a form's text are masked", async () => {
  const w = await withSecrets("hunter2");
  w.s.request({ id: "p", kind: { case: "permission", value: { target: "t", folder: "/x/hunter2", options: [{ id: "o", label: "l", description: "d hunter2", rule: "Bash(hunter2)", effect: "e hunter2" }] } } });
  w.s.request({ id: "g", kind: { case: "form", value: { questions: [{ id: "q", header: "hunter2", text: "is hunter2 right?", kind: 1, options: [{ id: "y", label: "hunter2" }] }] } } });
  w.s.flush();
  assert.ok(!json(w.sent.slice(-2)).includes("hunter2"));
});

test("fuzz: whatever the secrets, chunks and block order, holders end with the masked text and no ReplyText carries a secret", async () => {
  const alphabet = ["a", "b", "c", "d", "😀", " "];
  let seed = 7;
  const rnd = (n: number) => ((seed = (seed * 1103515245 + 12345) % 2 ** 31), seed % n);
  const word = (min: number, max: number) => Array.from({ length: min + rnd(max - min + 1) }, () => alphabet[rnd(alphabet.length)]).join("");
  for (let run = 0; run < 400; run++) {
    const secrets = Array.from({ length: 1 + rnd(3) }, () => word(2, 5)).filter((x, i, all) => all.indexOf(x) === i);
    const w = await withSecrets(...secrets);
    // Block 1 only once block 0 has begun, as agents stream them.
    const full = [word(1, 40), word(0, 40)];
    const sent = [0, 0];
    while (sent[0]! < full[0]!.length || sent[1]! < full[1]!.length) {
      const b = !sent[0] || sent[1]! >= full[1]!.length ? 0 : sent[0]! >= full[0]!.length ? 1 : rnd(2);
      let n = 1 + rnd(6);
      // Never split a UTF-16 pair: agents stream whole characters.
      if (/[\uD800-\uDBFF]/.test(full[b]![sent[b]! + n - 1] ?? "")) n++;
      w.s.replyText("a", b, full[b]!.slice(sent[b], sent[b]! + n));
      sent[b]! += n;
    }
    w.s.release("a");
    w.s.flush();
    const mask = (t: string) => {
      const spans: [number, number][] = [];
      for (const s of secrets) for (let at = t.indexOf(s); at >= 0; at = t.indexOf(s, at + 1)) spans.push([at, at + s.length]);
      spans.sort((x, y) => x[0] - y[0]);
      let out = "", from = 0;
      for (let i = 0; i < spans.length; ) {
        let end = spans[i]![1];
        const start = spans[i]![0];
        for (i++; i < spans.length && spans[i]![0] < end; i++) end = Math.max(end, spans[i]![1]);
        out += t.slice(from, start) + "••••••";
        from = end;
      }
      return out + t.slice(from);
    };
    const ctx = JSON.stringify({ secrets, full });
    const blocks = w.blocks();
    for (const b of [0, 1]) if (full[b] || blocks[b] !== undefined) assert.equal(blocks[b] ?? "", mask(full[b]!), ctx);
    for (const e of w.sent) if (e.body.case === "replyText") for (const s of secrets) assert.ok(!e.body.value.text.includes(s), ctx);
  }
});

test("Fable review: a long session's entries are found by id, not read through: 20,000 written one by one, then all again, in well under a second each", () => {
  const { s } = make();
  const entries = Array.from({ length: 20_000 }, (_, i) => user(`i${i}`, "x"));
  let t = performance.now();
  for (const e of entries) s.write([e]);
  s.flush();
  const added = performance.now() - t;
  t = performance.now();
  s.write(entries);
  s.write(entries);
  s.flush();
  const again = performance.now() - t;
  assert.ok(added < 1500 && again < 1000, `added in ${added} ms, again in ${again} ms`);
});
