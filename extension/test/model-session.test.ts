// The adapter's side of the session model: what every adapter gets from
// ModelSession whatever its agent (order, revisions, keys, checks, secrets),
// and that its events give every holder its own state.
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import assert from "node:assert/strict";
import { test } from "node:test";
import { emptyState, reduce, SessionCommandSchema, SessionEventSchema, type SessionEvent } from "@pirc/protocol/session";
import { ANSWERED, BUSY, CONFLICT, ModelSession, NOT_OFFERED, orderOf, type Handler } from "../src/model/session.ts";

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
  const s = new ModelSession({ sessionId: "s1", emit: (b) => sent.push(...b), handler, now: () => t, run: "r1" });
  return { s, sent, did, tick: (ms: number) => { t += ms; } };
}

const cmd = (body: any, key = "") => create(SessionCommandSchema, { idempotencyKey: key, body });

test("a new item takes at least its list's last order plus one; a held one keeps its order", () => {
  const { s } = make();
  const a = s.item({ id: "a", order: orderOf(1000, 0), kind: { case: "user", value: { text: "one" } } });
  const b = s.item({ id: "b", order: orderOf(1000, 0), kind: { case: "agent", value: {} } });
  assert.equal(b.order, a.order + 1n);
  const c = s.item({ id: "c", order: orderOf(500, 0) });
  assert.equal(c.order, b.order + 1n);
  const a2 = s.item({ id: "a", order: orderOf(9999, 0), kind: { case: "user", value: { text: "one, edited" } } });
  assert.equal(a2.order, a.order);
  assert.ok(c.order < 2n ** 53n);
});

test("the events reduce, in any holder, to the adapter's own state", async () => {
  const { s, sent } = make();
  s.infoChange({ name: "fix it" });
  s.item({ id: "u", kind: { case: "user", value: { text: "go" } } });
  s.item({ id: "a", kind: { case: "agent", value: {} } });
  s.append("a", 0, "Hel");
  s.append("a", 0, "lo");
  s.child({ id: "k", kind: 1, hasItems: true });
  s.item({ id: "k1", childId: "k", kind: { case: "agent", value: { blocks: [{ kind: 1, text: "child" }] } } });
  s.truncateAfter("u", "go");
  s.flush();
  const there = reduce(emptyState(), sent);
  assert.deepEqual(there.items.map((i) => i.id), ["u"]);
  assert.deepEqual(there.items, s.state.items);
  assert.equal(there.childItems.k.items.length, 0);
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

test("a secret answer is taken out of every item sent after it", async () => {
  const { s, sent } = make();
  s.request({ id: "f", kind: { case: "form", value: { questions: [{ id: "pw", kind: 1, secret: true }] } } });
  await s.command(cmd({ case: "answer", value: { requestId: "f", revision: 1, fields: [{ questionId: "pw", text: "hunter22" }] } }), "p");
  s.item({ id: "t", kind: { case: "tool", value: { name: "AskUserQuestion", output: "answer: hunter22" } } });
  s.item({ id: "a", kind: { case: "agent", value: {} } });
  s.append("a", 0, "you said hunter22");
  s.flush();
  assert.ok(!JSON.stringify(sent, (_, v) => (typeof v === "bigint" ? String(v) : v)).includes("hunter22"));
});

test("review fixes: a choice answered without a choice is refused; a secret split across appends never shows", async () => {
  const { s, sent, did } = make();
  s.request({ id: "p", kind: { case: "picker", value: { entries: [{ id: "o0", label: "Delete everything" }, { id: "o1", label: "Keep" }] } } });
  const r = await s.command(cmd({ case: "answer", value: { requestId: "p", revision: 1, reply: "hmm" } }), "c");
  assert.equal(r.body.case === "rejection" && r.body.value.code, 1);
  assert.deepEqual(did, []);
  s.request({ id: "f", kind: { case: "form", value: { questions: [{ id: "pw", kind: 1, secret: true }] } } });
  await s.command(cmd({ case: "answer", value: { requestId: "f", revision: 1, fields: [{ questionId: "pw", text: "hunter2" }] } }), "c");
  s.item({ id: "a", kind: { case: "agent", value: {} } });
  s.append("a", 0, "the token is hun");
  s.append("a", 0, "ter2 ok");
  s.flush();
  const streamed = JSON.stringify(sent, (_, v) => (typeof v === "bigint" ? String(v) : v));
  assert.ok(!streamed.includes("hun"), "no part of the secret is streamed");
  s.item({ id: "a", kind: { case: "agent", value: { blocks: [{ kind: 1, text: "the token is hunter2 ok" }] } } });
  s.flush();
  const all = JSON.stringify(sent, (_, v) => (typeof v === "bigint" ? String(v) : v));
  assert.ok(!all.includes("hunter2"));
  const there = reduce(emptyState(), sent);
  const a = there.items.find((i) => i.id === "a");
  assert.ok(a?.kind.case === "agent");
  assert.equal(a.kind.value.blocks[0].text, "the token is •••••• ok");
});

test("review fixes: a Replace keeps the orders of items already held", () => {
  const { s } = make();
  const a = s.item({ id: "e1", order: orderOf(1_800_000_000_000, 0) });
  s.replace([{ id: "e1", order: orderOf(1_700_000_000_000, 0) }, { id: "e2", order: orderOf(1_700_000_000_001, 0) }]);
  assert.equal(s.state.items[0].order, a.order);
  assert.ok(s.state.items[1].order > a.order);
});

test("review fixes: with a secret known, streamed text still keeps the caps; a reply alone answers a plan that takes one", async () => {
  const { s, sent } = make();
  s.request({ id: "f", kind: { case: "form", value: { questions: [{ id: "pw", kind: 1, secret: true }] } } });
  await s.command(cmd({ case: "answer", value: { requestId: "f", revision: 1, fields: [{ questionId: "pw", text: "hunter2" }] } }), "c");
  s.item({ id: "a", kind: { case: "agent", value: {} } });
  for (let i = 0; i < 80; i++) s.append("a", 0, "x".repeat(1024));
  s.flush();
  const there = reduce(emptyState(), sent);
  const a = there.items.find((i) => i.id === "a");
  assert.ok(a?.kind.case === "agent");
  assert.ok(a.cut && a.kind.value.blocks[0].text.length <= 64 * 1024);
  assert.ok(sent.filter((e) => e.body.case === "item").length <= 2, "appends stay appends");
  s.request({ id: "p", kind: { case: "planReview", value: { plan: "1.", takesReply: true, options: [{ id: "change", label: "Change", kind: 4 }] } } });
  const r = await s.command(cmd({ case: "answer", value: { requestId: "p", revision: 1, reply: "smaller steps" } }), "c");
  assert.equal(r.body.case, "accepted");
});

test("review fixes: a Replace past the window sends holders the latest items, the floor under them, and keeps the rest here", () => {
  const { s, sent } = make();
  const items = Array.from({ length: 300 }, (_, i) => ({ id: `e${i}`, order: orderOf(1_800_000_000_000 + i, 0), kind: { case: "user" as const, value: { text: "x".repeat(50_000) } } }));
  s.replace(items);
  s.flush();
  const rep = sent.find((e) => e.body.case === "replace");
  assert.ok(rep?.body.case === "replace");
  assert.ok(rep.body.value.moreBefore && rep.body.value.items.length < 300);
  assert.equal(rep.body.value.floorOrder, rep.body.value.items[0].order);
  assert.ok(toBinary(SessionEventSchema, rep).length < 16 * 1024 * 1024);
  assert.equal(s.state.items.length, 300);
  const there = reduce(emptyState(), sent);
  assert.deepEqual(there.items, s.state.items.slice(300 - there.items.length));
});

// Secrets learned from a form answer, then holders' view through the wire.
async function withSecrets(...secrets: string[]) {
  const m = make();
  m.s.request({ id: "f", kind: { case: "form", value: { questions: secrets.map((_, i) => ({ id: `q${i}`, kind: 1, secret: true })) } } });
  await m.s.command(cmd({ case: "answer", value: { requestId: "f", revision: 1, fields: secrets.map((t, i) => ({ questionId: `q${i}`, text: t })) } }), "c");
  m.s.item({ id: "a", kind: { case: "agent", value: {} } });
  const holders = () => {
    m.s.flush();
    const wire = m.sent.map((e) => fromBinary(SessionEventSchema, toBinary(SessionEventSchema, e)));
    return reduce(emptyState(), wire).items.find((i) => i.id === "a");
  };
  const blocks = () => {
    const a = holders();
    return a?.kind.case === "agent" ? a.kind.value.blocks.map((b) => b.text) : [];
  };
  return { ...m, holders, blocks, streamed: () => JSON.stringify(m.sent, (_, v) => (typeof v === "bigint" ? String(v) : v)) };
}

test("third review: held text never splits a UTF-16 pair, so holders and the adapter agree", async () => {
  const w = await withSecrets("abcd");
  w.s.append("a", 0, "hello😀xy");
  w.s.append("a", 0, "zzzzzz");
  const mine = w.s.state.items.find((i) => i.id === "a");
  assert.ok(mine?.kind.case === "agent");
  assert.deepEqual(w.blocks(), [mine.kind.value.blocks[0].text]);
  assert.ok(!w.blocks()[0].includes("�"));
});

test("a block held whole is opened empty, so the next block's text is taken; release() gives every block its rest", async () => {
  const w = await withSecrets("a-secret-twenty-nine-chars-xx");
  w.s.append("a", 0, "Thinking short", 2);
  w.s.append("a", 1, "a long reply ".repeat(10));
  assert.equal(w.blocks().length, 2);
  assert.equal(w.blocks()[0], "");
  w.s.release("a");
  assert.deepEqual(w.blocks(), ["Thinking short", "a long reply ".repeat(10)]);
});

test("fourth review: a secret split across appends to two blocks taking turns never streams", async () => {
  const w = await withSecrets("hunter2");
  w.s.append("a", 0, "is hun");
  w.s.append("a", 1, "x");
  w.s.append("a", 0, "t");
  w.s.append("a", 0, "er2 ok");
  w.s.release("a");
  assert.ok(!w.streamed().includes("hun"));
  assert.equal(w.blocks()[0], "is •••••• ok");
});

test("fourth review: an ended session gives what it held; a truncate drops holds of items cut away", async () => {
  const w = await withSecrets("hunter2");
  w.s.append("a", 0, "All good here");
  w.s.ended(1);
  assert.equal(w.blocks()[0], "All good here");
  const v = await withSecrets("hunter2");
  v.s.item({ id: "u", kind: { case: "user", value: { text: "hi" } } });
  v.s.append("a", 0, "gone soon");
  v.s.truncateAfter("");
  v.s.release("a");
  v.s.flush();
  assert.equal(v.sent.at(-1)?.body.case, "truncate");
});

test("third review: overlapping secrets stream no part of either, in whichever order they were learned", async () => {
  for (const order of [["abcdef", "defghi"], ["defghi", "abcdef"]]) {
    const w = await withSecrets(...order);
    w.s.append("a", 0, "xxabcdefghiyy");
    w.s.append("a", 0, " and on and on");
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
  const after = JSON.stringify(w.sent.slice(-2), (_, v) => (typeof v === "bigint" ? String(v) : v));
  assert.ok(!after.includes("hunter2"));
});

test("fuzz: whatever the secrets, chunks and block order, holders end with the masked text and no append carries a secret", async () => {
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
    while (sent[0] < full[0].length || sent[1] < full[1].length) {
      const b = !sent[0] || sent[1] >= full[1].length ? 0 : sent[0] >= full[0].length ? 1 : rnd(2);
      let n = 1 + rnd(6);
      // Never split a UTF-16 pair: agents stream whole characters.
      if (/[\uD800-\uDBFF]/.test(full[b][sent[b] + n - 1] ?? "")) n++;
      w.s.append("a", b, full[b].slice(sent[b], sent[b] + n));
      sent[b] += n;
    }
    w.s.release("a");
    w.s.flush();
    const mask = (t: string) => {
      const spans: [number, number][] = [];
      for (const s of secrets) for (let at = t.indexOf(s); at >= 0; at = t.indexOf(s, at + 1)) spans.push([at, at + s.length]);
      spans.sort((x, y) => x[0] - y[0]);
      let out = "", from = 0;
      for (let i = 0; i < spans.length; ) {
        let end = spans[i][1];
        const start = spans[i][0];
        for (i++; i < spans.length && spans[i][0] < end; i++) end = Math.max(end, spans[i][1]);
        out += t.slice(from, start) + "••••••";
        from = end;
      }
      return out + t.slice(from);
    };
    const ctx = JSON.stringify({ secrets, full });
    const blocks = w.blocks();
    for (const b of [0, 1]) if (full[b] || blocks[b] !== undefined) assert.equal(blocks[b] ?? "", mask(full[b]), ctx);
    for (const e of w.sent) if (e.body.case === "append") for (const s of secrets) assert.ok(!e.body.value.text.includes(s), ctx);
  }
});

test("Fable review: a long session's items are found by id, not read through: 20,000 added, then replaced twice, in well under a second each", () => {
  const { s } = make();
  const items = Array.from({ length: 20_000 }, (_, i) => ({ id: `i${i}`, order: orderOf(1_800_000_000_000 + i, 0), kind: { case: "user" as const, value: { text: "x" } } }));
  let t = performance.now();
  for (const it of items) s.item(it);
  s.flush();
  const added = performance.now() - t;
  t = performance.now();
  s.replace(items);
  s.replace(items);
  s.flush();
  const replaced = performance.now() - t;
  assert.ok(added < 1000 && replaced < 2000, `added in ${added} ms, replaced in ${replaced} ms`);
});

test("an item given again unchanged sends nothing; changed, it goes; one its streamed text already made is not sent again", () => {
  const { s, sent } = make();
  const tool = { id: "t1", turnId: "t", at: 1n, kind: { case: "tool" as const, value: { name: "bash", status: 3, output: "ok" } } };
  s.item(tool);
  s.item(tool);
  s.flush();
  assert.equal(sent.filter((e) => e.body.case === "item").length, 1);
  s.item({ ...tool, kind: { case: "tool", value: { name: "bash", status: 4, output: "failed" } } });
  s.flush();
  assert.equal(sent.filter((e) => e.body.case === "item").length, 2);
  const msg = { id: "a1", turnId: "t", at: 2n, kind: { case: "agent" as const, value: { blocks: [{ kind: 1, text: "Hi" }] } } };
  s.item(msg);
  s.append("a1", 0, " there");
  s.item({ ...msg, kind: { case: "agent", value: { blocks: [{ kind: 1, text: "Hi there" }] } } });
  s.item({ ...msg, kind: { case: "agent", value: { blocks: [{ kind: 1, text: "Hi there" }], stopReason: 1 } } });
  s.flush();
  const a1 = reduce(emptyState(), sent).items.find((i) => i.id === "a1");
  assert.ok(a1?.kind.case === "agent");
  assert.deepEqual([a1.kind.value.blocks[0].text, a1.kind.value.stopReason], ["Hi there", 1]);
  assert.equal(sent.filter((e) => e.body.case === "item" && e.body.value.id === "a1").length, 2);
});
