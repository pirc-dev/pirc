// A Claude Code session on the session model, driven by the plugin's lines
// as claude-code/plugin/hooks/register.ts sends them.
import { create } from "@bufbuild/protobuf";
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { conversation, emptyState, reduce, rows, SessionCommandSchema, type Entry, type SessionEvent, type SessionState } from "@pirc/protocol/session";
import { ClaudeSession, STEER_ACK_MS, UNASKED_TEXT, type Model } from "../src/claude/model.ts";

const MODELS: Model[] = [
  { provider: "anthropic", id: "claude-opus-5-5", name: "Opus 5.5", reasoning: true, contextWindow: 1_000_000, input: ["text", "image"] },
  { provider: "anthropic", id: "claude-sonnet-5-5", name: "Sonnet 5.5", reasoning: true, contextWindow: 1_000_000, input: ["text", "image"] },
];

// An entry by the end of its id: ids are tagged with the run.
function find(s: SessionState, end: string): Entry | undefined {
  return s.entries.find((e) => e.id.endsWith(end));
}

// A tool's call, by Claude's tool id.
function call(s: SessionState, toolUseId: string) {
  const e = find(s, `.c.${toolUseId}`);
  assert.ok(e?.kind.case === "call", `no call ${toolUseId}`);
  return e.kind.value;
}

// A tool's result, if written.
function result(s: SessionState, toolUseId: string) {
  const e = find(s, `.c.${toolUseId}:r`);
  return e?.kind.case === "result" ? e.kind.value : undefined;
}

// Every entry is on the conversation, each the child of the one before.
function chained(s: SessionState): void {
  assert.deepEqual(conversation(s).entries.map((e) => e.id), s.entries.map((e) => e.id));
  assert.equal(conversation(s).missing, "");
  assert.equal(s.leaf, s.entries.at(-1)?.id);
}

const users = (s: SessionState) => s.entries.flatMap((e) => (e.kind.case === "user" ? [e.kind.value] : []));

function rig(more: Partial<ConstructorParameters<typeof ClaudeSession>[0]> = {}, command?: (x: Record<string, unknown>) => Promise<{ ok: boolean; text: string }>) {
  const sent: SessionEvent[] = [];
  const plugin: Record<string, unknown>[] = [];
  let t = 1_800_000_000_000;
  const c = new ClaudeSession({
    version: "1.2.3",
    models: MODELS,
    command: async (x) => (plugin.push(x), command ? command(x) : { ok: true, text: "" }),
    emit: (b) => sent.push(...b),
    savePhoto: (_s, _d, m) => `/tmp/photo.${m.split("/")[1]}`,
    title: () => "fix the build",
    stamps: () => new Map([["u-1", 1_700_000_000_000], ["a-1", 1_700_000_005_000]]),
    now: () => (t += 7),
    ...more,
  });
  c.onLine({ t: "hello", sessionId: "s1", cwd: "/w", transcript: "/t.jsonl", model: "claude-sonnet-5-5", history: [
    { role: "user", uuid: "u-1", text: "<command-name>/model</command-name><command-args>opus</command-args>" },
    { role: "user", text: "<local-command-stdout>Set model</local-command-stdout>" },
    { role: "assistant", uuid: "a-1", text: "Looking.", toolUses: [{ tool_use_id: "toolu_1", tool: "Bash", input: { command: "ls" }, text: "a\nb" }] },
  ] });
  const cmd = (body: any, key = "") => c.model.command(create(SessionCommandSchema, { idempotencyKey: key, body }), "phone");
  const flush = () => { c.model.flush(); return reduce(emptyState(), sent); };
  return { c, sent, plugin, cmd, flush };
}

test("hello: the history's last message is the session's latest, with its time", () => {
  const { flush } = rig();
  const s = flush();
  assert.deepEqual([s.info?.latest?.from, s.info?.latest?.text, s.info?.latest?.at], [0, "Looking.", 1_700_000_005_000n]);
});

test("hello: a history ending on the person's prompt previews it as theirs", () => {
  const sent: SessionEvent[] = [];
  const c = new ClaudeSession({ version: "1", models: MODELS, command: async () => ({ ok: true, text: "" }), emit: (b) => sent.push(...b), savePhoto: () => "", title: () => "", stamps: () => new Map([["a-1", 1_700_000_000_000], ["u-2", 1_700_000_009_000]]), now: () => 1_800_000_000_000 });
  c.onLine({ t: "hello", sessionId: "s1", cwd: "/w", transcript: "/t.jsonl", model: "claude-sonnet-5-5", history: [
    { role: "assistant", uuid: "a-1", text: "Done." },
    { role: "user", uuid: "u-2", text: "ship it" },
  ] });
  c.model.flush();
  const s = reduce(emptyState(), sent);
  assert.deepEqual([s.info?.latest?.from, s.info?.latest?.text, s.info?.latest?.at], [1, "ship it", 1_700_000_009_000n]);
});

test("hello: a command typed last, such as /reload-plugins, is not the latest: the message before it is", () => {
  const sent: SessionEvent[] = [];
  const c = new ClaudeSession({ version: "1", models: MODELS, command: async () => ({ ok: true, text: "" }), emit: (b) => sent.push(...b), savePhoto: () => "", title: () => "", stamps: () => new Map([["a-1", 1_700_000_000_000], ["u-2", 1_700_000_009_000]]), now: () => 1_800_000_000_000 });
  c.onLine({ t: "hello", sessionId: "s1", cwd: "/w", transcript: "/t.jsonl", model: "claude-sonnet-5-5", history: [
    { role: "assistant", uuid: "a-1", text: "Released." },
    { role: "user", uuid: "u-2", text: "<command-name>/reload-plugins</command-name><command-args></command-args>" },
    { role: "user", text: "<local-command-stdout>Reloaded: 2 plugins</local-command-stdout>" },
  ] });
  c.model.flush();
  const s = reduce(emptyState(), sent);
  assert.deepEqual([s.info?.latest?.from, s.info?.latest?.text, s.info?.latest?.at], [0, "Released.", 1_700_000_000_000n]);
});

test("hello: info, settings, actions and the history as entries, typed commands kept and their output left out", () => {
  const { c, flush } = rig();
  const s = flush();
  assert.equal(s.info?.agent?.id, "claude-code");
  assert.equal(s.info?.name, "fix the build");
  assert.equal(s.info?.modelLabel, "Sonnet 5.5");
  assert.equal(s.settings?.settings[0].current, "claude-sonnet-5-5");
  assert.deepEqual(s.entries.map((i) => i.kind.case), ["user", "agent", "call", "result"]);
  assert.equal(s.entries[0].kind.case === "user" && s.entries[0].kind.value.text, "/model opus");
  assert.deepEqual([call(s, "toolu_1").summary, result(s, "toolu_1")?.output, result(s, "toolu_1")?.callId], ["ls", "a\nb", s.entries[2].id]);
  chained(s);
  assert.deepEqual(s.entries, c.model.state.entries);
  assert.equal(s.leaf, c.model.state.leaf);
});

test("a turn streams: the prompt, thinking and text blocks by Claude's index, a tool call pending, running, done", () => {
  const { flush, c, sent } = rig();
  for (const l of [
    { t: "user", text: "fix it" },
    { t: "turn_start" },
    { t: "step_start", model: "claude-sonnet-5-5" },
    { t: "delta", kind: "thinking", block: 0, text: "Hmm" },
    { t: "delta", kind: "text", block: 1, text: "Run" },
    { t: "delta", kind: "text", block: 1, text: "ning." },
    { t: "tool_block", block: 2, id: "toolu_2", name: "Bash" },
    { t: "step_end", answer: "Running.", stopReason: "tool_use", usage: { input_tokens: 10, output_tokens: 5 }, toolUses: [{ id: "toolu_2", name: "Bash", input: { command: "make" } }] },
    { t: "tool_start", id: "toolu_2", key: "t1", name: "Bash", input: { command: "make" } },
  ]) c.onLine(l);
  let s = flush();
  assert.equal(s.info?.state?.status, 2);
  const agent = find(s, ".a1.1");
  assert.ok(agent?.kind.case === "agent");
  assert.deepEqual(agent.kind.value.blocks.map((b) => [b.kind, b.text]), [[2, "Hmm"], [1, "Running."]]);
  assert.equal(agent.kind.value.stopReason, 2);
  assert.equal(call(s, "toolu_2").summary, "make");
  const callId = find(s, ".c.toolu_2")!.id;
  assert.equal(result(s, "toolu_2"), undefined);
  assert.deepEqual([s.live?.tools[callId]?.status, s.live?.tools[callId]?.cancellable, s.live?.tools[callId]?.turnId], [2, true, "t1"]);
  assert.equal(s.live?.replies.length, 0);
  c.onLine({ t: "tool_end", key: "t1", name: "Bash", text: "ok", isError: false });
  c.onLine({ t: "turn_end" });
  s = flush();
  assert.deepEqual([result(s, "toolu_2")?.status, result(s, "toolu_2")?.output], [3, "ok"]);
  assert.equal(s.live?.tools[callId], undefined);
  assert.deepEqual(s.info?.state && [s.info.state.status, s.info.state.stopReason], [1, 1]);
  assert.deepEqual(s.entries.slice(-4).map((e) => e.kind.case), ["user", "agent", "call", "result"]);
  chained(s);
  const r = rows(s).rows.find((x) => x.entry.id === callId);
  assert.deepEqual([r?.result?.id, r?.running], [`${callId}:r`, false]);
  // Streamed, the reply was Live until its step ended.
  const streaming = sent.findIndex((e) => e.body.case === "replyText");
  assert.ok(streaming >= 0 && reduce(emptyState(), sent.slice(0, streaming + 1)).live?.replies.some((x) => x.id === agent.id));
});

test("a step's reply and its calls are one Appended, the reply leaving Live in it", () => {
  const { c, flush, sent } = rig();
  c.onLine({ t: "turn_start" });
  c.onLine({ t: "step_start", model: "claude-sonnet-5-5" });
  c.onLine({ t: "delta", kind: "text", block: 0, text: "Two calls." });
  flush();
  const before = sent.length;
  c.onLine({ t: "step_end", answer: "Two calls.", stopReason: "tool_use", usage: {}, toolUses: [{ id: "toolu_a", name: "Read", input: { file_path: "/a" } }, { id: "toolu_b", name: "Read", input: { file_path: "/b" } }] });
  const s = flush();
  const appended = sent.slice(before).filter((e) => e.body.case === "appended");
  assert.equal(appended.length, 1);
  const a = appended[0].body.value as { entries: Entry[]; live?: { replies: Entry[] }; leaf: string };
  assert.deepEqual(a.entries.map((e) => [e.kind.case, e.id.split(".").slice(1).join(".")]), [["agent", "a1.1"], ["call", "c.toolu_a"], ["call", "c.toolu_b"]]);
  assert.ok(a.live && !a.live.replies.length);
  assert.equal(a.leaf, a.entries[2].id);
  assert.equal(s.live?.replies.length, 0);
  // Each waits to start.
  assert.deepEqual([s.live?.tools[a.entries[1].id]?.status, s.live?.tools[a.entries[2].id]?.status], [1, 1]);
  chained(s);
});

test("parallel calls c1, c2, then their results r1, r2, are chained in that order", () => {
  const { c, flush } = rig();
  c.onLine({ t: "turn_start" });
  c.onLine({ t: "step_start", model: "claude-sonnet-5-5" });
  c.onLine({ t: "tool_block", block: 0, id: "toolu_c1", name: "Bash" });
  c.onLine({ t: "tool_block", block: 1, id: "toolu_c2", name: "Bash" });
  c.onLine({ t: "step_end", answer: "", stopReason: "tool_use", usage: {}, toolUses: [{ id: "toolu_c1", name: "Bash", input: { command: "one" } }, { id: "toolu_c2", name: "Bash", input: { command: "two" } }] });
  c.onLine({ t: "tool_start", id: "toolu_c1", key: "k1", name: "Bash", input: { command: "one" } });
  c.onLine({ t: "tool_start", id: "toolu_c2", key: "k2", name: "Bash", input: { command: "two" } });
  c.onLine({ t: "tool_end", key: "k1", name: "Bash", text: "1" });
  c.onLine({ t: "tool_end", key: "k2", name: "Bash", text: "2" });
  c.onLine({ t: "turn_end" });
  const s = flush();
  const last = s.entries.slice(-4);
  assert.deepEqual(last.map((e) => e.id.split(".").slice(1).join(".")), ["c.toolu_c1", "c.toolu_c2", "c.toolu_c1:r", "c.toolu_c2:r"]);
  assert.deepEqual(last.slice(1).map((e) => e.parent), last.slice(0, 3).map((e) => e.id));
  assert.deepEqual([result(s, "toolu_c1")?.output, result(s, "toolu_c2")?.output], ["1", "2"]);
  assert.equal(s.leaf, last[3].id);
  chained(s);
  // The client shows each call with its own result.
  const shown = rows(s).rows.slice(-2).map((r) => [r.entry.id, r.result?.id]);
  assert.deepEqual(shown, [[last[0].id, last[2].id], [last[1].id, last[3].id]]);
});

test("a call Claude Code runs while its step still streams comes after the reply before it; text after it is a reply of its own", () => {
  const { c, flush } = rig();
  c.onLine({ t: "turn_start" });
  c.onLine({ t: "step_start", model: "claude-sonnet-5-5" });
  c.onLine({ t: "delta", kind: "text", block: 0, text: "I'll run it in the background." });
  c.onLine({ t: "tool_block", block: 1, id: "toolu_b", name: "Bash" });
  c.onLine({ t: "tool_start", id: "toolu_b", key: "b", name: "Bash", input: { command: "sleep 40", run_in_background: true } });
  let s = flush();
  const [reply, cl] = s.entries.slice(-2);
  assert.ok(reply.kind.case === "agent" && cl.kind.case === "call");
  assert.deepEqual([reply.kind.value.blocks.map((b) => b.text), reply.kind.value.stopReason, cl.parent], [["I'll run it in the background."], 2, reply.id]);
  assert.deepEqual(s.live?.replies, [], "the reply left Live with its entry");
  c.onLine({ t: "tool_end", key: "b", name: "Bash", text: "Command running in background" });
  c.onLine({ t: "delta", kind: "text", block: 2, text: "Started." });
  c.onLine({ t: "step_end", answer: "I'll run it in the background.Started.", stopReason: "end_turn", usage: {}, toolUses: [{ id: "toolu_b", name: "Bash", input: { command: "sleep 40", run_in_background: true } }] });
  c.onLine({ t: "turn_end" });
  s = flush();
  const kinds = s.entries.slice(-4).map((e) => (e.kind.case === "agent" ? `agent ${e.kind.value.blocks.map((b) => b.text).join("")}` : e.kind.case));
  assert.deepEqual(kinds, ["agent I'll run it in the background.", "call", "result", "agent Started."]);
  assert.equal(s.entries.filter((e) => e.id.endsWith(".c.toolu_b")).length, 1, "the call written once");
  chained(s);
});

test("a call started with no step_end before it is written as it starts; a result for a call never written writes the call first", () => {
  const { c, flush } = rig();
  c.onLine({ t: "turn_start" });
  c.onLine({ t: "step_start", model: "claude-sonnet-5-5" });
  c.onLine({ t: "tool_start", id: "toolu_s", key: "s", name: "Grep", input: { pattern: "TODO" } });
  let s = flush();
  assert.deepEqual([call(s, "toolu_s").summary, call(s, "toolu_s").kind], ["TODO", 5]);
  const id = find(s, ".c.toolu_s")!.id;
  assert.deepEqual([s.live?.tools[id]?.status, s.live?.tools[id]?.cancellable], [2, true]);
  chained(s);
  // The step's end names it again: it is not written twice.
  c.onLine({ t: "step_end", answer: "", stopReason: "tool_use", usage: {}, toolUses: [{ id: "toolu_s", name: "Grep", input: { pattern: "TODO" } }] });
  s = flush();
  assert.equal(s.entries.filter((e) => e.id === id).length, 1);
  assert.equal(s.live?.tools[id]?.status, 2);
  // A result whose call this session never wrote.
  (c as any).toolEnd("toolu_n", "Bash", false, "out");
  s = flush();
  const [cn, rn] = s.entries.slice(-2);
  assert.deepEqual([cn.id.endsWith(".c.toolu_n"), rn.id, rn.parent], [true, `${cn.id}:r`, cn.id]);
  assert.deepEqual([result(s, "toolu_n")?.callId, result(s, "toolu_n")?.status, result(s, "toolu_n")?.output], [cn.id, 3, "out"]);
  chained(s);
});

test("a resumed session reuses no entry id of the first, its tool ids included", () => {
  const ids = () => {
    const { c, flush } = rig();
    c.onLine({ t: "user", text: "again" });
    c.onLine({ t: "turn_start" });
    c.onLine({ t: "step_start", model: "claude-sonnet-5-5" });
    c.onLine({ t: "delta", kind: "text", block: 0, text: "On it." });
    c.onLine({ t: "step_end", answer: "On it.", stopReason: "tool_use", usage: {}, toolUses: [{ id: "toolu_2", name: "Bash", input: { command: "ls" } }] });
    c.onLine({ t: "tool_start", id: "toolu_2", key: "t", name: "Bash", input: { command: "ls" } });
    c.onLine({ t: "tool_end", key: "t", name: "Bash", text: "x" });
    c.onLine({ t: "compacted", summary: "s", tokensBefore: 1, tokensAfter: 1 });
    c.onLine({ t: "turn_end" });
    return flush().entries.map((e) => e.id);
  };
  const first = ids();
  const second = ids();
  assert.equal(first.length, second.length);
  assert.deepEqual(first.filter((id) => second.includes(id)), []);
});

test("a turn that ends with a reply still streaming writes it: stopped, or failed", () => {
  for (const [end, want] of [[{ aborted: true, reason: "aborted" }, 3], [{ aborted: false, reason: "error" }, 5], [{ aborted: false, reason: "refusal" }, 5]] as const) {
    const { c, flush } = rig();
    c.onLine({ t: "turn_start" });
    c.onLine({ t: "step_start", model: "claude-sonnet-5-5" });
    c.onLine({ t: "delta", kind: "thinking", block: 0, text: "Hm" });
    c.onLine({ t: "delta", kind: "text", block: 1, text: "Half a rep" });
    c.onLine({ t: "turn_end", ...end });
    const s = flush();
    const a = s.entries.at(-1);
    assert.ok(a?.kind.case === "agent" && a.id.endsWith(".a1.1"));
    assert.deepEqual([a.kind.value.stopReason, a.kind.value.blocks.map((b) => [b.kind, b.text])], [want, [[2, "Hm"], [1, "Half a rep"]]]);
    assert.equal(s.live?.replies.length, 0);
    chained(s);
  }
  // A step that streamed nothing writes nothing.
  const { c, flush } = rig();
  const n = flush().entries.length;
  c.onLine({ t: "turn_start" });
  c.onLine({ t: "step_start", model: "claude-sonnet-5-5" });
  c.onLine({ t: "turn_end", aborted: true });
  const s = flush();
  assert.equal(s.entries.length, n);
  assert.equal(s.live?.replies.length ?? 0, 0);
});

test("a permission: Claude Code's suggestions as options, the session's own rule an 'always', the answer as the plugin's decision", async () => {
  const { c, cmd, plugin, flush } = rig();
  c.onLine({ t: "ask", id: "k1", tool: "Bash", input: { command: "rm -rf build", description: "Clear the old build" }, suggestions: [
    { type: "addRules", destination: "localSettings", behavior: "allow", rules: [{ toolName: "Bash", ruleContent: "rm:*" }] },
    { type: "setMode", mode: "acceptEdits" },
  ] });
  let s = flush();
  const r = s.requests[0];
  assert.ok(r.kind.case === "permission");
  assert.deepEqual([r.kind.value.target, r.kind.value.reason, r.kind.value.folder], ["rm -rf build", "Clear the old build", "/w"]);
  assert.equal(r.text, "", "the target is shown as the permission's own, not again as its text");
  assert.deepEqual(r.kind.value.options.map((o) => [o.id, o.kind]), [["yes", 1], ["s0", 3], ["s1", 1], ["no", 4]]);
  assert.equal(s.info?.state?.status, 3);
  const rep = await cmd({ case: "answer", value: { requestId: "k1", revision: 1, optionId: "s0" } });
  assert.equal(rep.body.case, "accepted");
  assert.deepEqual(plugin.at(-1), { c: "answer", id: "k1", decision: { behavior: "allow", updatedPermissions: [{ type: "addRules", destination: "localSettings", behavior: "allow", rules: [{ toolName: "Bash", ruleContent: "rm:*" }] }] } });
  s = flush();
  assert.equal(s.requests.length, 0);
  c.onLine({ t: "ask", id: "k2", tool: "Bash", input: { command: "ls" } });
  await cmd({ case: "answer", value: { requestId: "k2", revision: 1, optionId: "no", reply: "use fd" } });
  assert.deepEqual(plugin.at(-1), { c: "answer", id: "k2", decision: { behavior: "deny", message: "use fd", interrupt: false } });
});

test("a plan is approved only at the computer; AskUserQuestion is a form, answered whole", async () => {
  const { c, cmd, plugin } = rig();
  c.onLine({ t: "ask", id: "p", tool: "ExitPlanMode", input: { plan: "1. do it" } });
  const no = await cmd({ case: "answer", value: { requestId: "p", revision: 1, optionId: "approve" } });
  assert.equal(no.body.case === "rejection" && no.body.value.code, 8);
  c.onLine({ t: "ask_closed", id: "p" });
  c.onLine({ t: "ask", id: "q", tool: "AskUserQuestion", input: { questions: [{ question: "Which?", multiSelect: true, options: [{ label: "A" }, { label: "B" }] }] } });
  await cmd({ case: "answer", value: { requestId: "q", revision: 1, fields: [{ questionId: "q0", optionIds: ["o0", "o1"], text: "C" }] } });
  assert.deepEqual(plugin.at(-1), { c: "answer", id: "q", decision: { behavior: "allow", answers: { "Which?": "A, B, C" } } });
});

test("clients' prompts, settings and actions reach the plugin; slash text and a prompt mid-turn without steer are refused", async () => {
  const { c, cmd, plugin, flush } = rig();
  const ok = await cmd({ case: "prompt", value: { text: "hello", attachments: [{ mediaType: "image/png", inline: new Uint8Array([1]) }] } }, "k1");
  assert.equal(ok.body.case, "accepted");
  assert.deepEqual(plugin.at(-1), { c: "prompt", text: "hello\n\n[Photo from PiRC: /tmp/photo.png]", wait: undefined });
  const s = flush();
  const u = s.entries.at(-1);
  assert.ok(u?.kind.case === "user" && u.kind.value.from === 2 && u.kind.value.client === "phone" && u.kind.value.idempotencyKey === "k1");
  // The chat shows the photo, not the line Claude reads it by.
  assert.equal(u.kind.value.text, "hello");
  assert.deepEqual(u.kind.value.attachments.map((a) => [a.mediaType, [...a.inline]]), [["image/png", [1]]]);
  assert.equal(ok.body.case === "accepted" && ok.body.value.entryId, u.id);
  chained(s);
  const slash = await cmd({ case: "prompt", value: { text: "/clear" } });
  assert.equal(slash.body.case === "rejection" && slash.body.value.code, 8);
  c.onLine({ t: "turn_start" });
  const busy = await cmd({ case: "prompt", value: { text: "more" } });
  assert.equal(busy.body.case === "rejection" && busy.body.value.code, 2);
  await cmd({ case: "prompt", value: { text: "more", delivery: 2 } });
  assert.deepEqual(plugin.at(-1), { c: "prompt", text: "more", wait: false });
  await cmd({ case: "action", value: { id: "stop" } });
  assert.deepEqual(plugin.at(-1), { c: "abort" });
  c.onLine({ t: "turn_end", aborted: true });
  await cmd({ case: "setSetting", value: { id: "model", value: "claude-opus-5-5" } });
  await cmd({ case: "setSetting", value: { id: "effort", value: "high" } });
  assert.deepEqual(plugin.slice(-2), [{ c: "model", id: "claude-opus-5-5" }, { c: "effort", level: "high" }]);
  const after = flush();
  assert.equal(after.info?.modelLabel, "Opus 5.5");
  assert.equal(after.info?.state?.stopReason, 2);
  assert.equal(after.settings?.settings[1].current, "high");
});

test("review fixes: a closed ask ends the wait, a failed answer can be retried, a tool-only step leaves no empty reply, text is cut to the caps", async () => {
  const { c, cmd, flush } = rig();
  c.onLine({ t: "turn_start" });
  c.onLine({ t: "ask", id: "k1", tool: "Bash", input: { command: "ls" } });
  c.onLine({ t: "state", status: "running" });
  c.onLine({ t: "ask_closed", id: "k1" });
  let s = flush();
  assert.deepEqual([s.requests.length, s.info?.state?.status], [0, 2]);

  let fail = true;
  const plugin: unknown[] = [];
  (c as any).o.command = async (x: unknown) => (plugin.push(x), fail ? { ok: false, text: "pipe broke" } : { ok: true, text: "" });
  c.onLine({ t: "ask", id: "k2", tool: "Bash", input: { command: "ls" } });
  const first = await cmd({ case: "answer", value: { requestId: "k2", revision: 1, optionId: "yes" } });
  assert.equal(first.body.case, "rejection");
  fail = false;
  const again = await cmd({ case: "answer", value: { requestId: "k2", revision: 1, optionId: "yes" } });
  assert.equal(again.body.case, "accepted");

  c.onLine({ t: "step_start" });
  c.onLine({ t: "tool_block", block: 0, id: "toolu_x", name: "Write" });
  c.onLine({ t: "step_end", stopReason: "tool_use", toolUses: [{ id: "toolu_x", name: "Write", input: { file_path: "/a", content: "é".repeat(400_000) } }] });
  c.onLine({ t: "tool_start", id: "toolu_x", key: "t9", name: "Write", input: { file_path: "/a", content: "é".repeat(400_000) } });
  c.onLine({ t: "tool_end", key: "t9", name: "Write", text: "日".repeat(65_536) });
  s = flush();
  assert.equal(s.entries.filter((i) => i.kind.case === "agent" && /\.a\d/.test(i.id)).length, 0);
  assert.equal(s.live?.replies.length, 0);
  const t = call(s, "toolu_x");
  const r = result(s, "toolu_x");
  const bytes = (x: string) => new TextEncoder().encode(x).length;
  assert.ok(bytes(t.input) <= 64 * 1024 && t.inputCut);
  assert.ok(r && bytes(r.output) <= 64 * 1024 && r.outputCut);
});

test("Fable review: a turn that ends raises a notice, a question or permission raises its own, each numbered higher; a stopped turn raises none", () => {
  const { c, flush } = rig();
  c.onLine({ t: "turn_start" });
  c.onLine({ t: "step_start", model: "claude-sonnet-5-5" });
  c.onLine({ t: "delta", index: 0, kind: "text", text: "All **done** here." });
  c.onLine({ t: "step_end", stopReason: "end_turn" });
  c.onLine({ t: "turn_end", aborted: false });
  const first = flush().info?.notice;
  assert.deepEqual([first?.kind, first?.text], [1, "All done here."]);
  c.onLine({ t: "turn_start" });
  c.onLine({ t: "ask", id: "p1", tool: "Bash", input: { command: "ls" }, suggestions: [] });
  const second = flush().info?.notice;
  assert.ok(second && first && second.number > first.number && second.kind === 4);
  c.onLine({ t: "turn_end", aborted: true });
  assert.equal(flush().info?.notice?.number, second.number);
});

test("Fable review: a turn stopped with a call still going cancels it; a question stays until the plugin closes it (a background agent's may outlive the turn)", () => {
  const { c, flush } = rig();
  c.onLine({ t: "turn_start" });
  c.onLine({ t: "step_start", model: "claude-sonnet-5-5" });
  c.onLine({ t: "tool_block", id: "toolu_9", name: "Bash" });
  c.onLine({ t: "step_end", stopReason: "tool_use", toolUses: [{ id: "toolu_9", name: "Bash", input: { command: "sleep 100" } }] });
  c.onLine({ t: "tool_start", id: "toolu_9", key: "t9", name: "Bash", input: { command: "sleep 100" } });
  c.onLine({ t: "ask", id: "p2", tool: "Bash", input: { command: "rm x" }, suggestions: [] });
  c.onLine({ t: "turn_end", aborted: true });
  let s = flush();
  const id = find(s, ".c.toolu_9")!.id;
  assert.deepEqual([result(s, "toolu_9")?.status, result(s, "toolu_9")?.callId, s.entries.at(-1)?.id], [5, id, `${id}:r`]);
  assert.deepEqual(Object.keys(s.live?.tools ?? {}), []);
  assert.equal(rows(s).rows.find((r) => r.entry.id === id)?.running, false);
  chained(s);
  assert.equal(s.requests.length, 1);
  c.onLine({ t: "ask_closed", id: "p2" });
  s = flush();
  assert.equal(s.requests.length, 0);
  assert.notEqual(s.info?.state?.status, 3);
});

test("Fable review: slash text is refused only when it names a command Claude Code has", async () => {
  const { c, cmd } = rig();
  c.onLine({ t: "hello", sessionId: "s1", cwd: "/w", transcript: "/t.jsonl", model: "claude-sonnet-5-5", history: [], commands: ["login", "compact"] });
  const path = await cmd({ case: "prompt", value: { text: "/tmp is full, clean it up" } });
  assert.equal(path.body.case, "accepted");
  const login = await cmd({ case: "prompt", value: { text: "/login" } });
  assert.equal(login.body.case === "rejection" && login.body.value.code, 8);
});

test("Fable review: a compaction is an entry, with its summary and sizes", () => {
  const { c, flush } = rig();
  c.onLine({ t: "compacted", summary: "We fixed the build.", tokensBefore: 90000, tokensAfter: 12000, auto: true });
  const s = flush();
  const it = s.entries.at(-1);
  chained(s);
  assert.ok(it?.kind.case === "compacted" && it.id.endsWith(".k1"));
  assert.deepEqual([it.kind.value.summary, it.kind.value.tokensBefore, it.kind.value.tokensAfter, it.kind.value.trigger], ["We fixed the build.", 90000n, 12000n, 2]);
});

test("Fable review round 2: a failed turn raises a failed notice; a turn that said nothing raises none", () => {
  const { c, flush } = rig();
  c.onLine({ t: "turn_start" });
  c.onLine({ t: "turn_end", aborted: false, reason: "answer" });
  assert.equal(flush().info?.notice, undefined);
  c.onLine({ t: "turn_start" });
  c.onLine({ t: "turn_end", aborted: false, reason: "error" });
  assert.equal(flush().info?.notice?.kind, 2);
});

test("Fable review round 2: Claude Code's commands are listed; a skill runs from here through the plugin, a built-in one only at the computer", async () => {
  const { c, cmd, plugin, flush } = rig();
  c.onLine({ t: "hello", sessionId: "s1", cwd: "/w", transcript: "/t.jsonl", model: "claude-sonnet-5-5", history: [], commands: [{ name: "login", description: "Log in", source: "builtin" }, { name: "deploy", description: "Ship it", source: "user" }] });
  const listed = flush().commands?.commands.map((x) => [x.name, x.atComputer]);
  assert.deepEqual(listed, [["login", true], ["deploy", false]]);
  const ran = await cmd({ case: "prompt", value: { command: "deploy", text: "to staging" } });
  assert.equal(ran.body.case, "accepted");
  assert.deepEqual(plugin.at(-1), { c: "run", command: "deploy", args: "to staging" });
  const login = await cmd({ case: "prompt", value: { command: "login" } });
  assert.equal(login.body.case === "rejection" && login.body.value.code, 8);
});

test("Claude Code's built-ins typed run as their actions and settings, and show as typed", async () => {
  const { c, cmd, plugin, flush } = rig();
  c.onLine({ t: "hello", sessionId: "s1", cwd: "/w", transcript: "/t.jsonl", model: "claude-sonnet-5-5", history: [], commands: [
    { name: "compact", description: "Compact", source: "builtin" },
    { name: "model", description: "Model", source: "builtin" },
    { name: "reload-plugins", description: "Reload", source: "builtin" },
    { name: "exit", description: "Exit", source: "builtin" },
    { name: "clear", description: "Clear", source: "builtin" },
    { name: "login", description: "Log in", source: "builtin" },
  ] });
  const listed = flush().commands?.commands.map((x) => [x.name, x.action, x.setting, x.atComputer]);
  assert.deepEqual(listed, [["compact", "compact", "", false], ["model", "", "model", false], ["reload-plugins", "claude-code/reload", "", false], ["exit", "quit", "", false], ["clear", "clear", "", false], ["login", "", "", true]]);
  assert.equal((await cmd({ case: "prompt", value: { text: "/clear" } })).body.case, "accepted");
  assert.deepEqual(plugin.at(-1), { c: "clear" });
  const r = await cmd({ case: "prompt", value: { text: "/compact keep the plan" } });
  assert.equal(r.body.case, "accepted");
  assert.deepEqual(plugin.at(-1), { c: "compact", instructions: "keep the plan" });
  assert.equal(users(flush()).at(-1)?.text, "/compact keep the plan");
  const login = await cmd({ case: "prompt", value: { text: "/login" } });
  assert.deepEqual(login.body.case === "rejection" && login.body.value.message, "/login runs only in the terminal");
});

test("a command typed that Claude Code did not list runs as one, and one it has not is refused as such, never sent as a prompt", async () => {
  const { c, cmd, plugin, flush } = rig();
  c.onLine({ t: "hello", sessionId: "s1", cwd: "/w", transcript: "/t.jsonl", model: "claude-sonnet-5-5", history: [], commands: [{ name: "deploy", description: "Ship it", source: "user" }] });
  flush();
  // Listed since the list was sent: Claude Code runs it.
  assert.equal((await cmd({ case: "prompt", value: { text: "/relisten" } })).body.case, "accepted");
  assert.deepEqual(plugin.at(-1), { c: "run", command: "relisten", args: "" });
  assert.equal(users(flush()).at(-1)?.text, "/relisten");
  // None by that name: refused, and no prompt goes.
  (c as any).o.command = async (x: Record<string, unknown>) => (plugin.push(x), x.c === "run" ? { ok: false, text: "Unknown command: forum" } : { ok: true, text: "" });
  const r = await cmd({ case: "prompt", value: { text: "/forum worms-blast" } });
  assert.deepEqual(r.body.case === "rejection" && [r.body.value.code, r.body.value.message], [8, "Claude Code has no /forum command"]);
  assert.deepEqual(plugin.at(-1), { c: "run", command: "forum", args: "worms-blast" });
  assert.ok(!plugin.some((x) => x.c === "prompt"));
  // A path is words.
  (c as any).o.command = async (x: Record<string, unknown>) => (plugin.push(x), { ok: true, text: "" });
  assert.equal((await cmd({ case: "prompt", value: { text: "/tmp/x is full" } })).body.case, "accepted");
  assert.equal(plugin.at(-1)?.c, "prompt");
});

test("a call says what the agent says it is for; an edit and a write carry their files with a patch, a write made or updated as its result says", () => {
  const { c, flush } = rig();
  c.onLine({ t: "turn_start" });
  c.onLine({ t: "tool_start", id: "toolu_b", key: "b", name: "Bash", input: { command: "make test", description: "Run the tests" } });
  c.onLine({ t: "tool_start", id: "toolu_e", key: "e", name: "Edit", input: { file_path: "/w/a.ts", old_string: "x = 1", new_string: "x = 2\ny = 3" } });
  c.onLine({ t: "tool_start", id: "toolu_w", key: "w", name: "Write", input: { file_path: "/w/b.ts", content: "new" } });
  c.onLine({ t: "tool_end", key: "w", name: "Write", text: "The file /w/b.ts has been updated successfully.", isError: false });
  c.onLine({ t: "tool_end", key: "e", name: "Edit", text: "ok", isError: false });
  const s = flush();
  assert.deepEqual([call(s, "toolu_b").summary, call(s, "toolu_b").description, call(s, "toolu_b").kind], ["make test", "Run the tests", 6]);
  const e = result(s, "toolu_e")!.changes[0];
  assert.deepEqual([e.path, e.kind, e.added, e.removed], ["/w/a.ts", 3, 2, 1]);
  assert.match(e.patch, /^-x = 1$/m);
  assert.match(e.patch, /^\+y = 3$/m);
  const w = result(s, "toolu_w")!.changes[0];
  assert.deepEqual([w.kind, w.added], [3, 1]);
  chained(s);
});

test("Fable review round 2: history entries carry when they were written; a prompt typed between turns is the next turn's", () => {
  const { c, flush } = rig();
  let s = flush();
  assert.deepEqual(s.entries.map((i) => i.at), [1_700_000_000_000n, 1_700_000_005_000n, 1_700_000_005_000n, 1_700_000_005_000n]);
  c.onLine({ t: "turn_start" });
  c.onLine({ t: "turn_end", aborted: false, reason: "answer" });
  c.onLine({ t: "user", text: "next thing" });
  c.onLine({ t: "turn_start" });
  s = flush();
  const typed = s.entries.find((i) => i.kind.case === "user" && i.kind.value.text === "next thing");
  assert.equal(typed?.turnId, "t2");
});

test("stampsOf reads each message's time by uuid from a transcript, skipping lines it cannot parse", async () => {
  const { stampsOf } = await import("../src/claude/past.ts");
  const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const d = mkdtempSync(join(tmpdir(), "pirc-stamps-"));
  try {
    const f = join(d, "t.jsonl");
    writeFileSync(f, ['{"type":"user","uuid":"u1","timestamp":"2026-12-01T10:00:00.000Z"}', '{"cut', '{"type":"summary"}', '{"type":"assistant","uuid":"a1","timestamp":"2026-12-01T10:00:05.000Z"}'].join("\n"));
    assert.deepEqual([...stampsOf(f)], [["u1", Date.parse("2026-12-01T10:00:00Z")], ["a1", Date.parse("2026-12-01T10:00:05Z")]]);
    assert.equal(stampsOf(join(d, "none.jsonl")).size, 0);
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

// A session whose plugin answers as `reply` says, for one test.
function bare(reply: (x: Record<string, unknown>) => { ok: boolean; text: string }, more: Partial<ConstructorParameters<typeof ClaudeSession>[0]> = {}) {
  const sent: SessionEvent[] = [];
  const plugin: Record<string, unknown>[] = [];
  const c = new ClaudeSession({
    version: "1", models: MODELS, emit: (b) => sent.push(...b), savePhoto: () => "/p", title: () => undefined,
    command: async (x) => (plugin.push(x), reply(x)),
    ...more,
  });
  c.onLine({ t: "hello", sessionId: "s2", cwd: "/w", transcript: "/t.jsonl", model: "claude-sonnet-5-5", history: [] });
  const flush = () => (c.model.flush(), reduce(emptyState(), sent));
  const cmd = (body: any) => c.model.command(create(SessionCommandSchema, { body }), "phone");
  return { c, flush, cmd, plugin, sent };
}

test("Fable review round 3: a step's calls, named by place only, are the calls it streamed; a running call stays running", () => {
  const { c, flush } = bare(() => ({ ok: true, text: "" }));
  c.onLine({ t: "turn_start" });
  c.onLine({ t: "step_start", model: "claude-sonnet-5-5" });
  c.onLine({ t: "tool_block", block: 0, id: "toolu_A", name: "Bash" });
  c.onLine({ t: "tool_start", id: "toolu_A", key: "k", name: "Bash", input: { command: "make" } });
  c.onLine({ t: "tool_block", block: 1, id: "toolu_B", name: "Read" });
  c.onLine({ t: "step_end", answer: "", stopReason: "tool_use", usage: {}, toolUses: [{ name: "Bash", input: { command: "make" } }, { name: "Read", input: { file_path: "/w/x" } }] });
  const s = flush();
  const tools = s.entries.flatMap((i) => (i.kind.case === "call" ? [[i.id.split(".").slice(1).join("."), s.live?.tools[i.id]?.status, i.kind.value.summary]] : []));
  assert.deepEqual(tools, [["c.toolu_A", 2, "make"], ["c.toolu_B", 1, "/w/x"]]);
  chained(s);
});

test("Fable review round 3: an answer the terminal beat is CONFLICT; a dismiss closes as dismissed; a failed turn stops as failed", async () => {
  const { c, flush, cmd } = bare((x) => (x.c === "answer" && x.id === "late" ? { ok: false, text: "conflict: answered first" } : { ok: true, text: "" }));
  c.onLine({ t: "turn_start" });
  c.onLine({ t: "ask", id: "late", tool: "Bash", input: { command: "ls" } });
  const r = await cmd({ case: "answer", value: { requestId: "late", revision: 1, optionId: "yes" } });
  assert.equal(r.body.case === "rejection" && r.body.value.code, 6);
  c.onLine({ t: "ask_closed", id: "late" });
  c.onLine({ t: "ask", id: "d", tool: "Bash", input: { command: "ls" } });
  await cmd({ case: "answer", value: { requestId: "d", revision: 1, dismiss: true } });
  c.onLine({ t: "turn_end", aborted: false, reason: "error" });
  const s = flush();
  assert.equal(s.info?.state?.stopReason, 3);
  assert.ok(!s.requests.some((q) => q.id === "d"));
});

test("Fable review round 3: a model chosen at the terminal shows; a plan read from its file; the session says what it replaced", () => {
  const { c, flush } = bare(() => ({ ok: true, text: "" }), { readPlan: (p) => (p === "/plans/p.md" ? "1. step" : undefined), replaces: "s1" });
  c.onLine({ t: "turn_start" });
  c.onLine({ t: "step_start", model: "claude-opus-5-5" });
  c.onLine({ t: "ask", id: "p", tool: "ExitPlanMode", input: {}, planFile: "/plans/p.md" });
  const s = flush();
  assert.equal(s.info?.modelLabel, "Opus 5.5");
  assert.equal(s.settings?.settings.find((x) => x.id === "model")?.current, "claude-opus-5-5");
  const plan = s.requests.find((q) => q.id === "p");
  assert.ok(plan?.kind.case === "planReview");
  assert.equal(plan.kind.value.plan, "1. step");
  assert.equal(s.info?.replaces, "s1");
});

test("Fable review round 3: commands said after hello are known, and a hunk has a unified header", () => {
  const { c, flush } = bare(() => ({ ok: true, text: "" }));
  c.onLine({ t: "commands", commands: [{ name: "pirc", description: "join", source: "plugin" }] });
  assert.deepEqual(flush().commands?.commands.map((x) => x.name), ["pirc"]);
  c.onLine({ t: "turn_start" });
  c.onLine({ t: "tool_start", id: "toolu_e", key: "e", name: "Edit", input: { file_path: "/a", old_string: "a", new_string: "b\nc" } });
  c.onLine({ t: "tool_end", key: "e", name: "Edit", text: "ok" });
  assert.match(result(flush(), "toolu_e")!.changes[0].patch, /^@@ -1,1 \+1,2 @@$/m);
});

test("Fable review round 4: history calls are whole; a model with a suffix shows; a new file named 'updated' is made; /pirc runs at the computer; a full context window is a limit", () => {
  const sent: SessionEvent[] = [];
  const c = new ClaudeSession({ version: "1", models: MODELS, emit: (b) => sent.push(...b), savePhoto: () => "/p", title: () => undefined, command: async () => ({ ok: true, text: "" }) });
  c.onLine({ t: "hello", sessionId: "s3", cwd: "/w", transcript: "/t.jsonl", model: "claude-sonnet-5-5", commands: [{ name: "pirc", description: "join", source: "plugin" }], history: [
    { role: "user", text: "fix it" },
    { role: "assistant", text: "", toolUses: [{ tool_use_id: "toolu_h", tool: "Edit", input: { file_path: "/w/a.ts", old_string: "a", new_string: "b", description: "fix" }, text: "ok" }] },
  ] });
  c.onLine({ t: "turn_start" });
  c.onLine({ t: "step_start", model: "claude-opus-5-5[1m]" });
  c.onLine({ t: "tool_start", id: "toolu_w", key: "w", name: "Write", input: { file_path: "/w/updated-notes.md", content: "x" } });
  c.onLine({ t: "tool_end", key: "w", name: "Write", text: "File created successfully at: /w/updated-notes.md", isError: false });
  c.onLine({ t: "step_end", answer: "out of room", stopReason: "model_context_window_exceeded", usage: {}, toolUses: [] });
  c.model.flush();
  const s = reduce(emptyState(), sent);
  const h = call(s, "toolu_h");
  assert.deepEqual([h.summary, h.description, result(s, "toolu_h")?.changes.length, find(s, ".c.toolu_h")?.turnId !== ""], ["/w/a.ts", "fix", 1, true]);
  assert.equal(s.info?.modelLabel, "Opus 5.5");
  const w = result(s, "toolu_w")!;
  assert.equal(w.changes[0].kind, 1);
  assert.match(w.changes[0].patch, /^@@ -0,0 \+1,1 @@$/m);
  assert.equal(s.commands?.commands.find((x) => x.name === "pirc")?.atComputer, true);
  chained(s);
  const reply = s.entries.filter((i) => i.kind.case === "agent").at(-1);
  assert.ok(reply?.kind.case === "agent");
  assert.equal(reply.kind.value.stopReason, 4);
});

test("Fable review round 4: an ask closed after a stopped turn is answered outside; a stop the turn outran leaves it finished", async () => {
  const { c, flush, cmd, sent } = bare(() => ({ ok: true, text: "" }));
  c.onLine({ t: "turn_start" });
  await cmd({ case: "action", value: { id: "stop" } });
  c.onLine({ t: "turn_end", aborted: false, reason: "answer" });
  let s = flush();
  assert.equal(s.info?.state?.stopReason, 1);
  c.onLine({ t: "turn_start" });
  await cmd({ case: "action", value: { id: "stop" } });
  c.onLine({ t: "turn_end", aborted: true, reason: "aborted" });
  assert.equal(flush().info?.state?.stopReason, 2);
  c.onLine({ t: "ask", id: "bg", tool: "Bash", input: { command: "ls" } });
  c.onLine({ t: "ask_closed", id: "bg" });
  s = flush();
  assert.ok(!s.requests.some((q) => q.id === "bg"));
  const closed = sent.flatMap((e) => (e.body.case === "requestClosed" ? [e.body.value.outcome] : []));
  assert.deepEqual(closed, [2]);
});

test("Fable review round 5: an answer the ask took closes as the client's, though the plugin's close comes first; a refused one as the plugin said", async () => {
  for (const [dismiss, ok, want] of [[false, true, [1, "phone"]], [true, true, [6, "phone"]], [false, false, [2, ""]]] as const) {
    let c!: ClaudeSession;
    const r = bare((x) => {
      // The plugin's two lines in one read: its close before its reply.
      if (x.c === "answer") c.onLine({ t: "ask_closed", id: "q1" });
      return ok ? { ok: true, text: "" } : { ok: false, text: "conflict: answered first" };
    });
    c = r.c;
    c.onLine({ t: "turn_start" });
    c.onLine({ t: "ask", id: "q1", tool: "Bash", input: { command: "make" }, suggestions: [] });
    const q = r.flush().requests[0];
    const reply = await r.cmd({ case: "answer", value: { requestId: q.id, revision: q.revision, ...(dismiss ? { dismiss: true } : { optionId: "yes" }) } });
    assert.equal(reply.body.case, ok ? "accepted" : "rejection");
    r.flush();
    const closed = r.sent.flatMap((e) => (e.body.case === "requestClosed" ? [[e.body.value.outcome, e.body.value.answeredBy]] : []));
    assert.deepEqual(closed, [want]);
  }
});

test("Fable review round 5: a question left blank is refused; a write's lines and kind; effort set at the terminal; a partial history", async () => {
  const { c, flush, cmd, plugin } = bare(() => ({ ok: true, text: "" }));
  c.onLine({ t: "turn_start" });
  c.onLine({ t: "ask", id: "q2", tool: "AskUserQuestion", input: { questions: [{ question: "Which?", header: "Pick", options: [{ label: "a" }, { label: "b" }], multiSelect: false }] }, suggestions: [] });
  const q = flush().requests[0];
  const r = await cmd({ case: "answer", value: { requestId: q.id, revision: q.revision } });
  assert.ok(r.body.case === "rejection" && r.body.value.code === 1);
  assert.ok(!plugin.some((x) => x.c === "answer"));
  // Ten lines, the last ended: ten added.
  c.onLine({ t: "tool_start", id: "toolu_w1", key: "w1", name: "Write", input: { file_path: "/w/ten", content: "x\n".repeat(10) } });
  c.onLine({ t: "tool_end", key: "w1", name: "Write", text: "File created successfully at: /w/ten" });
  // Over the input cap, to a file that was there.
  c.onLine({ t: "tool_start", id: "toolu_w2", key: "w2", name: "Write", input: { file_path: "/w/big", content: "y".repeat(80_000) } });
  c.onLine({ t: "tool_end", key: "w2", name: "Write", text: "The file /w/big has been updated successfully." });
  const s = flush();
  const ten = result(s, "toolu_w1")!.changes[0];
  assert.deepEqual([ten.added, ten.kind], [10, 1]);
  assert.ok(ten.patch.includes("@@ -0,0 +1,10 @@"));
  assert.ok(call(s, "toolu_w2").inputCut);
  assert.equal(result(s, "toolu_w2")!.changes[0].kind, 3);
  c.onLine({ t: "effort", level: "max" });
  assert.equal(flush().settings?.settings.find((s) => s.id === "effort")?.current, "max");
  c.onLine({ t: "effort", level: "" });
  assert.equal(flush().settings?.settings.find((s) => s.id === "effort")?.known, false);
  const p = bare(() => ({ ok: true, text: "" }));
  p.c.onLine({ t: "hello", sessionId: "s3", cwd: "/w", transcript: "", model: "claude-sonnet-5-5", history: [], historyPartial: true });
  assert.equal(p.flush().info?.historyPartial, true);
});

test("Fable review round 6: who sent a prompt, by its origin; history's counts; choices checked; effort at hello; an answer with no reply times out", async () => {
  const { c, flush, cmd, plugin } = bare(() => ({ ok: true, text: "" }));
  c.onLine({ t: "user", text: "typed", origin: "composer" });
  c.onLine({ t: "user", text: "<task-notification>done</task-notification>", origin: "task-notification" });
  c.onLine({ t: "user", text: "old plugin" });
  c.onLine({ t: "user", text: "from Claude's remote", origin: "bridge" });
  const from = (t: string) => {
    const it = users(flush()).find((u) => u.text === t);
    assert.ok(it);
    return it.from;
  };
  assert.deepEqual([from("typed"), from("Background task ended"), from("old plugin"), from("from Claude's remote")], [1, 3, 1, 0]);
  c.onLine({ t: "turn_start" });
  c.onLine({ t: "ask", id: "q3", tool: "AskUserQuestion", input: { questions: [{ question: "Which?", options: [{ label: "a" }, { label: "b" }], multiSelect: false }] }, suggestions: [] });
  const q = flush().requests[0];
  for (const optionIds of [["o7"], ["bogus"], ["o0", "o1"]]) {
    const r = await cmd({ case: "answer", value: { requestId: q.id, revision: q.revision, fields: [{ questionId: "q0", optionIds }] } });
    assert.ok(r.body.case === "rejection" && r.body.value.code === 1, String(optionIds));
  }
  assert.ok(!plugin.some((x) => x.c === "answer"));
  const h = bare(() => ({ ok: true, text: "" }));
  h.c.onLine({ t: "hello", sessionId: "s4", cwd: "/w", transcript: "", model: "claude-sonnet-5-5", effort: "high", history: [
    { role: "user", text: "write it" },
    { role: "assistant", text: "", toolUses: [{ tool_use_id: "toolu_h", tool: "Write", input: { file_path: "/w/f", content: "z\n".repeat(30) }, counts: [30_000, 0], text: "File created" }] },
  ] });
  const s = h.flush();
  assert.equal(s.settings?.settings.find((x) => x.id === "effort")?.current, "high");
  assert.equal(result(s, "toolu_h")!.changes[0].added, 30_000);
  chained(s);
  // The plugin closes the ask, and its reply to the answer is lost.
  let k!: ClaudeSession;
  const lost = bare((x) => {
    if (x.c === "answer") k.onLine({ t: "ask_closed", id: "q4" });
    return new Promise(() => {}) as never;
  });
  k = lost.c;
  k.onLine({ t: "turn_start" });
  k.onLine({ t: "ask", id: "q4", tool: "Bash", input: { command: "make" }, suggestions: [] });
  const q4 = lost.flush().requests[0];
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const done = lost.cmd({ case: "answer", value: { requestId: q4.id, revision: q4.revision, optionId: "yes" } });
    await new Promise((r) => setImmediate(r));
    mock.timers.tick(30_001);
    const r = await done;
    assert.ok(r.body.case === "rejection" && r.body.value.code === 3);
  } finally {
    mock.timers.reset();
  }
  assert.equal(lost.flush().requests.length, 0);
});

test("Fable review round 7: people elsewhere are not known, not 'no person'; a choice twice, or one beside text, is refused; a late reply still settles the answer", async () => {
  const { c, flush, cmd } = bare(() => ({ ok: true, text: "" }));
  for (const [origin, want] of [["sdk", 0], ["channel", 0], ["plugin", 0], ["auto-continuation", 0], ["scheduled-trigger", 3], ["peer", 3]] as const) {
    c.onLine({ t: "user", text: `via ${origin}`, origin });
    const it = users(flush()).find((u) => u.text === `via ${origin}`);
    assert.equal(it?.from, want, origin);
  }
  c.onLine({ t: "turn_start" });
  c.onLine({ t: "ask", id: "q5", tool: "AskUserQuestion", input: { questions: [
    { question: "One?", options: [{ label: "a" }, { label: "b" }], multiSelect: false },
    { question: "Many?", options: [{ label: "x" }, { label: "y" }], multiSelect: true },
  ] }, suggestions: [] });
  const q = flush().requests[0];
  for (const fields of [
    [{ questionId: "q0", optionIds: ["o0"], text: "my words" }, { questionId: "q1", optionIds: ["o0"] }],
    [{ questionId: "q0", optionIds: ["o0"] }, { questionId: "q1", optionIds: ["o0", "o0"] }],
  ]) {
    const r = await cmd({ case: "answer", value: { requestId: q.id, revision: q.revision, fields } });
    assert.ok(r.body.case === "rejection" && r.body.value.code === 1);
  }
  // The reply comes after the client was told it timed out.
  let answered!: (r: { ok: boolean; text: string }) => void;
  const late = bare((x) => (x.c === "answer" ? (new Promise((res) => (answered = res)) as never) : { ok: true, text: "" }));
  late.c.onLine({ t: "turn_start" });
  late.c.onLine({ t: "ask", id: "q6", tool: "Bash", input: { command: "make" }, suggestions: [] });
  const q6 = late.flush().requests[0];
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const done = late.cmd({ case: "answer", value: { requestId: q6.id, revision: q6.revision, optionId: "yes" } });
    await new Promise((r) => setImmediate(r));
    mock.timers.tick(30_001);
    const r = await done;
    assert.ok(r.body.case === "rejection" && r.body.value.code === 3);
    // Asked again meanwhile: the first is still on its way.
    const again = await late.cmd({ case: "answer", value: { requestId: q6.id, revision: q6.revision, optionId: "yes" } });
    assert.ok(again.body.case === "rejection" && again.body.value.code === 2);
    answered({ ok: true, text: "" });
    late.c.onLine({ t: "ask_closed", id: "q6" });
    await new Promise((r) => setImmediate(r));
  } finally {
    mock.timers.reset();
  }
  late.flush();
  const closed = late.sent.flatMap((e) => (e.body.case === "requestClosed" ? [[e.body.value.outcome, e.body.value.answeredBy]] : []));
  assert.deepEqual(closed, [[1, "phone"]]);
  // The plugin's close comes after the timeout and its reply is lost.
  let k!: ClaudeSession;
  const lost = bare((x) => (x.c === "answer" ? (new Promise(() => {}) as never) : { ok: true, text: "" }));
  k = lost.c;
  k.onLine({ t: "turn_start" });
  k.onLine({ t: "ask", id: "q7", tool: "Bash", input: { command: "make" }, suggestions: [] });
  const q7 = lost.flush().requests[0];
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const done = lost.cmd({ case: "answer", value: { requestId: q7.id, revision: q7.revision, optionId: "yes" } });
    await new Promise((r) => setImmediate(r));
    mock.timers.tick(30_001);
    await done;
    k.onLine({ t: "ask_closed", id: "q7" });
    assert.equal(lost.flush().requests.length, 1);
    mock.timers.tick(2_001);
  } finally {
    mock.timers.reset();
  }
  assert.equal(lost.flush().requests.length, 0);
});

test("Fable review round 8: an unknown sender previews as a person; only a choice's own id; an answer unheard of for long gives way to another", async () => {
  const { c, flush, cmd, plugin } = bare(() => ({ ok: true, text: "" }));
  c.onLine({ t: "user", text: "via sdk", origin: "sdk" });
  assert.equal(flush().info?.latest?.from, 1);
  c.onLine({ t: "turn_start" });
  c.onLine({ t: "ask", id: "q8", tool: "AskUserQuestion", input: { questions: [{ question: "Many?", options: [{ label: "x" }, { label: "y" }], multiSelect: true }] }, suggestions: [] });
  const q = flush().requests[0];
  const r = await cmd({ case: "answer", value: { requestId: q.id, revision: q.revision, fields: [{ questionId: "q0", optionIds: ["o0", "o00"] }] } });
  assert.ok(r.body.case === "rejection" && r.body.value.code === 1);
  assert.ok(!plugin.some((x) => x.c === "answer"));
  let n = 0;
  const lost = bare((x) => (x.c === "answer" && n++ === 0 ? (new Promise(() => {}) as never) : { ok: true, text: "" }));
  lost.c.onLine({ t: "turn_start" });
  lost.c.onLine({ t: "ask", id: "q9", tool: "Bash", input: { command: "make" }, suggestions: [] });
  const q9 = lost.flush().requests[0];
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const done = lost.cmd({ case: "answer", value: { requestId: q9.id, revision: q9.revision, optionId: "yes" } });
    await new Promise((res) => setImmediate(res));
    mock.timers.tick(30_001);
    await done;
    mock.timers.tick(120_001);
  } finally {
    mock.timers.reset();
  }
  const again = await lost.cmd({ case: "answer", value: { requestId: q9.id, revision: q9.revision, optionId: "yes" } });
  assert.equal(again.body.case, "accepted");
});

test("the session's info says where Claude Code's terminal is, and a move changes it", () => {
  let place: { kind: string; group: string; groupNumber?: number; window: string; windowNumber?: number; pane: string; display: string } | undefined = { kind: "rex", group: "PiRC", groupNumber: 2, window: "pirc", windowNumber: 8, pane: "", display: "" };
  const { c, flush } = bare(() => ({ ok: true, text: "" }), { place: () => place as any });
  assert.equal(flush().info?.place?.group, "PiRC");
  assert.equal(flush().info?.place?.windowNumber, 8);
  place = { ...place!, group: "agents", groupNumber: 1 };
  c.placeChanged();
  assert.equal(flush().info?.place?.group, "agents");
  place = undefined;
  c.placeChanged();
  assert.equal(flush().info?.place, undefined);
});

test("Reload is offered while the session is idle, and asks the plugin to reload", async () => {
  const { c, flush, cmd, plugin } = bare(() => ({ ok: true, text: "" }));
  const reload = () => flush().actions?.actions.find((a) => a.id === "claude-code/reload");
  assert.equal(reload()?.available, true);
  c.onLine({ t: "turn_start" });
  assert.equal(reload()?.available, false);
  assert.equal(reload()?.unavailableReason, "stop the turn first");
  c.onLine({ t: "turn_end", aborted: false });
  const r = await cmd({ case: "action", value: { id: "claude-code/reload" } });
  assert.equal(r.body.case, "accepted");
  assert.deepEqual(plugin.map((x) => x.c), ["reload"]);
});

test("Quit is offered while the session is idle, and asks the plugin to quit", async () => {
  const { c, flush, cmd, plugin } = bare(() => ({ ok: true, text: "" }));
  const quit = () => flush().actions?.actions.find((a) => a.id === "quit");
  assert.equal(quit()?.available, true);
  c.onLine({ t: "turn_start" });
  assert.equal(quit()?.available, false);
  assert.equal(quit()?.unavailableReason, "stop the turn first");
  c.onLine({ t: "turn_end", aborted: false });
  const r = await cmd({ case: "action", value: { id: "quit" } });
  assert.equal(r.body.case, "accepted");
  assert.deepEqual(plugin.map((x) => x.c), ["quit"]);
});

test("a client's photos in the history are shown as photos, read back from their files, a gone one without its bytes", () => {
  const sent: SessionEvent[] = [];
  const read: string[] = [];
  const c = new ClaudeSession({
    version: "1", models: MODELS, emit: (b) => sent.push(...b), savePhoto: () => "/p", title: () => undefined, command: async () => ({ ok: true, text: "" }),
    readPhoto: (path) => (read.push(path), path.endsWith(".jpg") ? new Uint8Array([7, 8]) : undefined),
  });
  c.onLine({ t: "hello", sessionId: "s1", cwd: "/w", transcript: "/t.jsonl", model: "claude-sonnet-5-5", history: [
    { role: "user", text: "what is this\n\n[Photo from PiRC: /tmp/pirc-claude/s1/1-a.jpg]\n\n[Photo from PiRC: /tmp/pirc-claude/s1/2-b.png]" },
    { role: "assistant", text: "A cat." },
    { role: "user", text: "[Photo from PiRC: /tmp/pirc-claude/s1/3-c.jpg]" },
  ] });
  c.model.flush();
  const s = reduce(emptyState(), sent);
  assert.deepEqual(read, ["/tmp/pirc-claude/s1/1-a.jpg", "/tmp/pirc-claude/s1/2-b.png", "/tmp/pirc-claude/s1/3-c.jpg"]);
  assert.deepEqual(users(s).map((u) => [u.text, u.attachments.map((a) => [a.mediaType, [...a.inline], a.ref])]), [
    ["what is this", [["image/jpeg", [7, 8], "photo:1-a.jpg"], ["image/png", [], ""]]],
    ["", [["image/jpeg", [7, 8], "photo:3-c.jpg"]]],
  ]);
});

test("a client photo's bytes are fetched by its ref from its file, a piece at a time; a ref not held is refused", async () => {
  const sent: SessionEvent[] = [];
  const big = new Uint8Array(600 * 1024).map((_, i) => i % 253);
  const c = new ClaudeSession({
    version: "1", models: MODELS, emit: (b) => sent.push(...b), title: () => undefined, command: async () => ({ ok: true, text: "" }),
    savePhoto: () => "/tmp/pirc-claude/s1/9-z.jpg", readPhoto: (path) => (path === "/tmp/pirc-claude/s1/9-z.jpg" ? big : undefined),
  });
  c.onLine({ t: "hello", sessionId: "s1", cwd: "/w", transcript: "/t.jsonl", model: "claude-sonnet-5-5", history: [] });
  const cmd = (body: any) => c.model.command(create(SessionCommandSchema, { body }), "phone");
  await cmd({ case: "prompt", value: { text: "see", attachments: [{ mediaType: "image/jpeg", inline: big }] } });
  c.model.flush();
  const a = users(reduce(emptyState(), sent)).at(-1)?.attachments[0];
  assert.ok(a && a.ref === "photo:9-z.jpg" && a.inline.length === 0 && a.size === BigInt(big.length));
  const got: Uint8Array[] = [];
  for (let offset = 0n, more = true; more; ) {
    const r = await cmd({ case: "detail", value: { ref: a.ref, part: 4, offset } });
    assert.ok(r.body.case === "detail", String(r.body.case));
    assert.equal(r.body.value.mediaType, "image/jpeg");
    got.push(r.body.value.data);
    offset += BigInt(r.body.value.data.length);
    more = r.body.value.more;
  }
  assert.equal(got.length, 2);
  assert.deepEqual(Buffer.concat(got), Buffer.from(big));
  const gone = await cmd({ case: "detail", value: { ref: "photo:other.jpg", part: 4, offset: 0n } });
  assert.equal(gone.body.case === "rejection" && gone.body.value.code, 4);
  const other = await cmd({ case: "detail", value: { ref: a.ref, part: 2, offset: 0n } });
  assert.equal(other.body.case === "rejection" && other.body.value.code, 8);
});

test("a prompt of photos alone previews as its images", async () => {
  const { cmd, flush } = rig();
  await cmd({ case: "prompt", value: { text: "", attachments: [{ mediaType: "image/png", inline: new Uint8Array([1]) }, { mediaType: "image/jpeg", inline: new Uint8Array([2]) }] } });
  assert.equal(flush().info?.latest?.text, "2 images");
});

test("a background task's notice and another session's message are no person's, in a line each, live and in the history", () => {
  const task = '<task-notification>\n<task-id>b1</task-id>\n<output-file>/tmp/b1.output</output-file>\n<status>completed</status>\n<summary>Background command "make &gt; b.log 2&gt;&amp;1 # &amp;lt;" completed (exit code 0)</summary>\n</task-notification>';
  const peer = 'Another Claude session sent a message:\n<cross-session-message from="uds:/tmp/x.sock" from-name="reviewer" from-mode="bypass">\nPlease publish.\n</cross-session-message>\n\nThis came from another Claude session — not typed by your user.';
  const sent: SessionEvent[] = [];
  const c = new ClaudeSession({ version: "1", models: MODELS, emit: (b) => sent.push(...b), savePhoto: () => "/p", title: () => undefined, command: async () => ({ ok: true, text: "" }) });
  c.onLine({ t: "hello", sessionId: "s1", cwd: "/w", transcript: "/t.jsonl", model: "claude-sonnet-5-5", history: [
    { role: "user", text: task },
    { role: "user", text: peer },
    { role: "user", text: "mentions <task-notification> in passing" },
  ] });
  c.onLine({ t: "user", text: task, origin: "task-notification" });
  c.onLine({ t: "user", text: peer, origin: "peer" });
  c.model.flush();
  const s = reduce(emptyState(), sent);
  assert.deepEqual(users(s).map((u) => [u.from, u.text]), [
    [3, 'Background command "make > b.log 2>&1 # &lt;" completed (exit code 0)'],
    [3, "reviewer: Please publish."],
    [0, "mentions <task-notification> in passing"],
    [3, 'Background command "make > b.log 2>&1 # &lt;" completed (exit code 0)'],
    [3, "reviewer: Please publish."],
  ]);
  assert.equal(s.info?.latest?.text, "reviewer: Please publish.");
});

test("a message sent while a turn ran is in the history, by its time, in that turn; one from before the rows begin is not", () => {
  const sent: SessionEvent[] = [];
  const c = new ClaudeSession({
    version: "1", models: MODELS, emit: (b) => sent.push(...b), savePhoto: () => "/p", title: () => undefined, command: async () => ({ ok: true, text: "" }),
    stamps: () => new Map([["u1", 1000], ["a1", 2000], ["a2", 4000]]),
    queued: () => [{ at: 500, text: "too old" }, { at: 3000, text: "and this too" }, { at: 5000, text: '<task-notification><summary>Build done</summary></task-notification>' }],
  });
  c.onLine({ t: "hello", sessionId: "s1", cwd: "/w", transcript: "/t.jsonl", model: "claude-sonnet-5-5", history: [
    { role: "user", uuid: "u1", text: "do it" },
    { role: "assistant", uuid: "a1", text: "Doing." },
    { role: "assistant", uuid: "a2", text: "Done, and that too." },
  ] });
  c.model.flush();
  const s = reduce(emptyState(), sent);
  assert.deepEqual(s.entries.map((e) => [e.kind.case, e.kind.case === "user" ? e.kind.value.text : "", e.turnId, Number(e.at)]), [
    ["user", "do it", "h1", 1000],
    ["agent", "", "h1", 2000],
    ["user", "and this too", "h1", 3000],
    ["agent", "", "h1", 4000],
    ["user", "Build done", "h1", 5000],
  ]);
});

test("a compaction's summary in the history is the compaction, not a message the person sent", async () => {
  const sent: SessionEvent[] = [];
  const c = new ClaudeSession({
    version: "1", models: MODELS, emit: (b) => sent.push(...b), savePhoto: () => "/p", title: () => undefined, command: async () => ({ ok: true, text: "" }),
    stamps: () => new Map([["u1", 1000], ["a1", 2000], ["k1", 3000], ["u2", 4000]]),
    summaries: () => new Map([["k1", { tokensBefore: 261445, tokensAfter: 24164, auto: true }]]),
  });
  c.onLine({ t: "hello", sessionId: "s1", cwd: "/w", transcript: "/t.jsonl", model: "claude-sonnet-5-5", history: [
    { role: "user", uuid: "u1", text: "do it" },
    { role: "assistant", uuid: "a1", text: "Doing." },
    { role: "user", uuid: "k1", text: "This session is being continued from a previous conversation that ran out of context." },
    { role: "user", uuid: "u2", text: "and now" },
  ] });
  c.model.flush();
  const s = reduce(emptyState(), sent);
  assert.deepEqual(s.entries.map((e) => [e.kind.case, e.kind.case === "user" ? e.kind.value.text : e.kind.case === "compacted" ? `${e.kind.value.summary.slice(0, 12)} ${e.kind.value.tokensBefore}` : "", e.turnId, Number(e.at)]), [
    ["user", "do it", "h1", 1000],
    ["agent", "", "h1", 2000],
    ["compacted", "This session 261445", "", 3000],
    ["user", "and now", "h2", 4000],
  ]);

  const { summariesOf } = await import("../src/claude/past.ts");
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const f = join(mkdtempSync(join(tmpdir(), "pirc-summaries-")), "t.jsonl");
  writeFileSync(f, [
    JSON.stringify({ type: "user", uuid: "u1", message: { content: "hi" } }),
    JSON.stringify({ type: "system", subtype: "compact_boundary", uuid: "b1", compactMetadata: { trigger: "auto", preTokens: 261445, postTokens: 24164 } }),
    JSON.stringify({ type: "user", uuid: "k1", parentUuid: "b1", isCompactSummary: true, isVisibleInTranscriptOnly: true, message: { content: "This session is being continued" } }),
    '{"type":"user","uuid":"cut","isCompactSummary":true',
  ].join("\n") + "\n");
  assert.deepEqual([...summariesOf(f)], [["k1", { tokensBefore: 261445, tokensAfter: 24164, auto: true }]]);
});

test("a message's parallel calls in the history: its calls, then their results as they finished, as they came live; the next message's after", () => {
  const sent: SessionEvent[] = [];
  const c = new ClaudeSession({
    version: "1", models: MODELS, emit: (b) => sent.push(...b), savePhoto: () => "/p", title: () => undefined, command: async () => ({ ok: true, text: "" }),
    steps: () => ({ steps: new Map([["a1", "m1"], ["a2", "m1"], ["a3", "m2"], ["a4", "m3"]]), results: new Map([["B", 0], ["A", 1], ["C", 2]]) }),
  });
  const use = (id: string) => ({ tool_use_id: id, tool: "Bash", input: { command: "true" }, text: "ok" });
  c.onLine({ t: "hello", sessionId: "s1", cwd: "/w", transcript: "/t.jsonl", model: "claude-sonnet-5-5", history: [
    { role: "user", uuid: "u1", text: "go" },
    { role: "assistant", uuid: "a1", text: "", toolUses: [use("A")] },
    { role: "user", uuid: "r1", text: "" },
    { role: "assistant", uuid: "a2", text: "", toolUses: [use("B")] },
    { role: "user", uuid: "r2", text: "" },
    { role: "assistant", uuid: "a3", text: "", toolUses: [use("C")] },
    { role: "assistant", uuid: "a4", text: "done" },
  ] });
  c.model.flush();
  const s = reduce(emptyState(), sent);
  // Each call by its place among the calls, each result by its call's.
  const calls = s.entries.filter((e) => e.kind.case === "call").map((e) => e.id);
  assert.deepEqual(s.entries.map((e) => (e.kind.case === "call" ? `call ${calls.indexOf(e.id)}` : e.kind.case === "result" ? `result ${calls.indexOf(e.kind.value.callId)}` : e.kind.case)), [
    "user", "call 0", "call 1", "result 1", "result 0", "call 2", "result 2", "agent",
  ]);
});

test("stepsOf reads each assistant line's message id by uuid, and where each result was written", async () => {
  const { stepsOf } = await import("../src/claude/past.ts");
  const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const d = mkdtempSync(join(tmpdir(), "pirc-steps-"));
  try {
    const f = join(d, "t.jsonl");
    writeFileSync(f, ['{"type":"user","uuid":"u1","message":{"id":"x"}}', '{"type":"assistant","uuid":"a1","message":{"id":"m1"}}', '{"cut', '{"type":"assistant","uuid":"a2","message":{"id":"m1"}}', '{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"T2"}]}}', '{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"T1"}]}}'].join("\n"));
    const got = stepsOf(f);
    assert.deepEqual([...got.steps], [["a1", "m1"], ["a2", "m1"]]);
    assert.deepEqual([...got.results], [["T2", 0], ["T1", 1]]);
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test("background tasks are children a client stops: the plugin's TaskStop, then gone", async () => {
  const { c, plugin, cmd, flush } = rig();
  c.onLine({ t: "task", id: "b7x", kind: 3, title: "Run the tests", detail: "npm test", startedAt: 1_765_000_000_000 });
  c.onLine({ t: "task", id: "a9", kind: 1, title: "Look around", detail: "Explore", model: "claude-haiku-5-5" });
  let s = flush();
  assert.deepEqual(s.children.map((x) => [x.id, x.kind, x.title, x.detail, x.state?.status, x.canStop]), [
    ["b7x", 3, "Run the tests", "npm test", 2, true],
    ["a9", 1, "Look around", "Explore", 2, true],
  ]);
  assert.equal(s.children[1]!.model, "claude-haiku-5-5");
  // When it started, when known.
  assert.deepEqual(s.children.map((x) => x.startedAt), [1_765_000_000_000n, 0n]);

  const r = await cmd({ case: "child", value: { childId: "b7x", change: 1 } });
  assert.equal(r.body.case, "accepted");
  assert.deepEqual(plugin.at(-1), { c: "stopTask", id: "b7x" });
  // Sending one a message is not offered; one gone is refused.
  assert.equal((await cmd({ case: "child", value: { childId: "a9", change: 2, text: "hi" } })).body.case, "rejection");
  c.onLine({ t: "task_end", id: "b7x" });
  s = flush();
  assert.deepEqual(s.children.map((x) => x.id), ["a9"]);
  const gone = await cmd({ case: "child", value: { childId: "b7x", change: 1 } });
  assert.equal(gone.body.case, "rejection");
  assert.equal(plugin.filter((x) => x.c === "stopTask").length, 1);
});

test("a hello carries the tasks still running, as after a reload", () => {
  const sent: SessionEvent[] = [];
  const c = new ClaudeSession({ version: "1", models: MODELS, command: async () => ({ ok: true, text: "" }), emit: (b) => sent.push(...b), savePhoto: () => "", title: () => undefined });
  c.onLine({ t: "hello", sessionId: "s2", cwd: "/w", transcript: "", model: "claude-sonnet-5-5", history: [], tasks: [{ id: "m1", kind: 5, title: "Watch the log", detail: "tail -f x" }] });
  c.model.flush();
  const s = reduce(emptyState(), sent);
  assert.deepEqual(s.children.map((x) => [x.id, x.kind, x.title]), [["m1", 5, "Watch the log"]]);
});

test("a stop Claude Code refuses reaches the client", async () => {
  const sent: SessionEvent[] = [];
  const c = new ClaudeSession({ version: "1", models: MODELS, command: async () => ({ ok: false, text: "No task found with ID: b1" }), emit: (b) => sent.push(...b), savePhoto: () => "", title: () => undefined });
  c.onLine({ t: "hello", sessionId: "s3", cwd: "/w", transcript: "", model: "claude-sonnet-5-5", history: [], tasks: [{ id: "b1", kind: 3, title: "x", detail: "x" }] });
  const r = await c.model.command(create(SessionCommandSchema, { body: { case: "child", value: { childId: "b1", change: 1 } } }), "phone");
  assert.equal(r.body.case, "rejection");
  assert.match(JSON.stringify(r.body.value, (_k, v) => (typeof v === "bigint" ? String(v) : v)), /No task found/);
});

test("what Claude sends the person is a card: its images by ref, kept beside the photos; other files by name", async () => {
  const sent: SessionEvent[] = [];
  const kept: string[] = [];
  const bytes = new Map([["/tmp/pirc-claude/s5/sent-abc.png", new Uint8Array(200_000)], ["/tmp/pirc-claude/s5/sent-def.png", new Uint8Array(10)]]);
  const c = new ClaudeSession({
    version: "1", models: MODELS, command: async () => ({ ok: true, text: "" }), emit: (b) => sent.push(...b), savePhoto: () => "", title: () => undefined,
    readPhoto: (p) => bytes.get(p),
    keepSent: (_s, p) => (kept.push(p), p.endsWith("big.png") ? "/tmp/pirc-claude/s5/sent-abc.png" : p.endsWith("small.png") ? "/tmp/pirc-claude/s5/sent-def.png" : undefined),
  });
  c.onLine({ t: "hello", sessionId: "s5", cwd: "/w", transcript: "", model: "claude-sonnet-5-5", history: [] });
  c.onLine({ t: "turn_start" });
  c.onLine({ t: "tool_start", id: "toolu_s", key: "k", name: "SendUserFile", input: { files: ["/w/big.png", "/w/small.png", "/w/notes.pdf"], caption: "The mockups" } });
  c.onLine({ t: "tool_end", key: "k", name: "SendUserFile", text: "3 files delivered to user." });
  c.model.flush();
  const s = reduce(emptyState(), sent);
  const card = s.entries.find((e) => e.kind.case === "custom");
  assert.ok(card?.kind.case === "custom");
  assert.equal(card.kind.value.label, "Sent to you");
  assert.equal(card.kind.value.markdown, "The mockups\n- `notes.pdf`");
  assert.deepEqual(kept, ["/w/big.png", "/w/small.png"]);
  // The big one by ref alone, the small one with its bytes; each ref reads its copy.
  assert.deepEqual(card.kind.value.images.map((x) => [x.mediaType, x.ref, x.inline.length, Number(x.size)]), [
    ["image/png", "photo:sent-abc.png", 0, 200_000],
    ["image/png", "photo:sent-def.png", 10, 10],
  ]);
  const r = await c.model.command(create(SessionCommandSchema, { body: { case: "detail", value: { ref: "photo:sent-abc.png", part: 4, offset: 0n } } }), "phone");
  assert.equal(r.body.case, "detail");
  // After the call's result, on the conversation.
  const path = conversation(s).entries.map((e) => e.kind.case);
  assert.deepEqual(path.slice(-3), ["call", "result", "custom"]);
});

test("a SendUserFile in the history is the same card", () => {
  const sent: SessionEvent[] = [];
  const c = new ClaudeSession({ version: "1", models: MODELS, command: async () => ({ ok: true, text: "" }), emit: (b) => sent.push(...b), savePhoto: () => "", title: () => undefined, readPhoto: () => new Uint8Array(5), keepSent: (_s, p) => `/tmp/pirc-claude/s6/sent-${p.length}.png` });
  c.onLine({ t: "hello", sessionId: "s6", cwd: "/w", transcript: "", model: "claude-sonnet-5-5", history: [
    { role: "user", text: "show me" },
    { role: "assistant", text: "Here.", toolUses: [{ tool_use_id: "toolu_h", tool: "SendUserFile", input: { files: ["/w/a.png"] }, text: "1 file delivered to user." }] },
  ] });
  c.model.flush();
  const s = reduce(emptyState(), sent);
  const card = s.entries.find((e) => e.kind.case === "custom");
  assert.ok(card?.kind.case === "custom");
  assert.equal(card.kind.value.images.length, 1);
  assert.equal(card.kind.value.markdown, "");
});

test("a session's name is read again as a turn starts; a client's rename shows at once and holds until Claude Code has it", async () => {
  let title: string | undefined;
  const sent: SessionEvent[] = [];
  const c = new ClaudeSession({ version: "1", models: MODELS, command: async () => ({ ok: true, text: "" }), emit: (b) => sent.push(...b), savePhoto: () => "", title: () => title });
  c.onLine({ t: "hello", sessionId: "s7", cwd: "/w", transcript: "/t", model: "claude-sonnet-5-5", history: [] });
  const name = () => (c.model.flush(), reduce(emptyState(), sent).info?.name);
  assert.equal(name(), "");
  // Started with --name: written with the first message.
  title = "my-session";
  c.onLine({ t: "turn_start" });
  assert.equal(name(), "my-session");
  // Renamed from a client mid-turn: Claude Code applies it after the turn.
  const r = await c.model.command(create(SessionCommandSchema, { body: { case: "action", value: { id: "rename", text: "whisper" } } }), "phone");
  assert.equal(r.body.case, "accepted");
  assert.equal(name(), "whisper");
  c.onLine({ t: "turn_end" });
  assert.equal(name(), "whisper");
  title = "whisper";
  c.onLine({ t: "turn_start" });
  c.onLine({ t: "turn_end" });
  assert.equal(name(), "whisper");
  // Renamed at the terminal later: that name.
  title = "at the terminal";
  c.onLine({ t: "turn_start" });
  assert.equal(name(), "at the terminal");
});

test("a rename Claude Code dropped gives way after the next turn", async () => {
  const sent: SessionEvent[] = [];
  const c = new ClaudeSession({ version: "1", models: MODELS, command: async () => ({ ok: true, text: "" }), emit: (b) => sent.push(...b), savePhoto: () => "", title: () => "old" });
  c.onLine({ t: "hello", sessionId: "s8", cwd: "/w", transcript: "/t", model: "claude-sonnet-5-5", history: [] });
  const name = () => (c.model.flush(), reduce(emptyState(), sent).info?.name);
  c.onLine({ t: "turn_start" });
  await c.model.command(create(SessionCommandSchema, { body: { case: "action", value: { id: "rename", text: "new" } } }), "phone");
  c.onLine({ t: "turn_end" });
  c.onLine({ t: "turn_start" });
  assert.equal(name(), "new");
  c.onLine({ t: "turn_end" });
  assert.equal(name(), "old");
});

test("usage: the steps' tokens summed, with the context and cost", () => {
  const { flush, c } = rig();
  for (const l of [
    { t: "user", text: "go" },
    { t: "turn_start" },
    { t: "step_start", model: "claude-sonnet-5-5" },
    { t: "step_end", answer: "One.", stopReason: "end_turn", usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100, cache_creation_input_tokens: 7 }, toolUses: [] },
    { t: "step_start", model: "claude-sonnet-5-5" },
    { t: "step_end", answer: "Two.", stopReason: "end_turn", usage: { input_tokens: 3, output_tokens: 2 }, toolUses: [] },
    { t: "turn_end" },
    { t: "usage", tokens: 40, window: 1000, usd: 0.5 },
  ]) c.onLine(l);
  const u = flush().usage!;
  assert.deepEqual([u.inputTokens, u.outputTokens, u.cacheReadTokens, u.cacheWriteTokens], [13n, 7n, 100n, 7n]);
  assert.equal(u.contextTokens, 40n);
  assert.equal(u.cost, 0.5);
});

test("mute, pin and hide are kept by session ID, read again at the next hello, and carried to a session that takes the place of one", async () => {
  const kept = new Map<string, object>();
  const marks = { read: (id: string) => kept.get(id), write: (id: string, m: object) => void kept.set(id, m) };
  const session = (id: string, replaces?: string) => {
    const sent: SessionEvent[] = [];
    const c = new ClaudeSession({
      version: "1", models: MODELS, command: async () => ({ ok: true, text: "" }), emit: (b) => sent.push(...b),
      savePhoto: () => "", title: () => undefined, marks, replaces, now: () => 1_800_000_000_000,
    });
    c.onLine({ t: "hello", sessionId: id, cwd: "/w", transcript: "/t.jsonl", model: "claude-opus-5-5", history: [] });
    const cmd = (body: any) => c.model.command(create(SessionCommandSchema, { idempotencyKey: "", body }), "phone");
    const flush = () => { c.model.flush(); return reduce(emptyState(), sent); };
    const offered = () => flush().actions?.actions.filter((a) => a.available).map((a) => a.id) ?? [];
    return { cmd, flush, offered };
  };
  const a = session("s1");
  assert.deepEqual(a.offered().filter((x) => /pin|hide/.test(x)), ["pin", "hide"]);
  await a.cmd({ case: "action", value: { id: "pin" } });
  assert.equal(a.flush().info?.pinned, 1_800_000_000_000, "a pin with no place takes now");
  await a.cmd({ case: "action", value: { id: "pin", pinned: 12.5 } });
  await a.cmd({ case: "action", value: { id: "hide" } });
  await a.cmd({ case: "action", value: { id: "mute" } });
  assert.deepEqual([a.flush().info?.pinned, a.flush().info?.hidden, a.flush().info?.muted], [12.5, true, true]);
  assert.deepEqual(a.offered().filter((x) => /pin|hide|mute/.test(x)), ["unmute", "pin", "unpin", "unhide"]);
  assert.deepEqual(kept.get("s1"), { muted: true, pinned: 12.5, hidden: true });

  // The same session again (a restart, a resume of itself).
  const b = session("s1");
  assert.deepEqual([b.flush().info?.pinned, b.flush().info?.hidden, b.flush().info?.muted], [12.5, true, true]);
  // One that takes its place keeps them, under its own ID.
  const c = session("s2", "s1");
  assert.deepEqual([c.flush().info?.pinned, c.flush().info?.hidden, c.flush().info?.muted], [12.5, true, true]);
  await c.cmd({ case: "action", value: { id: "unpin" } });
  await c.cmd({ case: "action", value: { id: "unhide" } });
  assert.deepEqual(kept.get("s2"), { muted: true, pinned: 0, hidden: false });
  assert.deepEqual(kept.get("s1"), { muted: true, pinned: 12.5, hidden: true }, "the first's are its own");
  // A session never marked starts with none.
  assert.deepEqual([session("s3").flush().info?.pinned, session("s3").flush().info?.hidden], [0, false]);
});

test("a mark that cannot be kept is refused and changes nothing", async () => {
  const sent: SessionEvent[] = [];
  const c = new ClaudeSession({
    version: "1", models: MODELS, command: async () => ({ ok: true, text: "" }), emit: (b) => sent.push(...b),
    savePhoto: () => "", title: () => undefined,
    marks: { read: () => undefined, write: () => { throw new Error("disk full"); } },
  });
  c.onLine({ t: "hello", sessionId: "s1", cwd: "/w", transcript: "/t.jsonl", model: "claude-opus-5-5", history: [] });
  const r = await c.model.command(create(SessionCommandSchema, { idempotencyKey: "", body: { case: "action", value: { id: "hide" } } }), "phone");
  assert.equal(r.body.case, "rejection");
  assert.match(r.body.case === "rejection" ? r.body.value.message : "", /could not keep it: disk full/);
  c.model.flush();
  assert.equal(reduce(emptyState(), sent).info?.hidden, false);
});

test("a client's other file is kept where Claude reads it and named in the prompt by its line; the chat and the history show it by name", async () => {
  const sent: SessionEvent[] = [];
  const plugin: Record<string, unknown>[] = [];
  const kept: { client: string; path: string }[] = [];
  const c = new ClaudeSession({
    version: "1", models: MODELS, emit: (b) => sent.push(...b), savePhoto: () => "/tmp/p.png", title: () => undefined,
    command: async (x) => (plugin.push(x), { ok: true, text: "" }),
    saveFile: (_s, client, a) => (kept.push({ client, path: a.path }), { path: `/tmp/pirc-attachments-1/s1/x/${a.name}`, name: a.name, mimeType: a.mediaType, size: 9 }),
  });
  c.onLine({ t: "hello", sessionId: "s1", cwd: "/w", transcript: "/t.jsonl", model: "claude-sonnet-5-5", history: [
    { role: "user", text: "and this\n\n[pirc attachment] /tmp/pirc-attachments-1/s1/y/old.mov (video/quicktime, 42 bytes)" },
  ] });
  const ok = await c.model.command(create(SessionCommandSchema, { idempotencyKey: "k", body: { case: "prompt", value: { text: "watch", attachments: [
    { name: "clip.mp4", mediaType: "video/mp4", size: 9n, ref: "r", path: "/pircd/u-1/.part" },
    { mediaType: "image/png", inline: new Uint8Array([1]) },
    { name: "huge.png", mediaType: "image/png", size: 9n, ref: "q", path: "/pircd/u-2/.part" },
  ] } } }), "phone");
  assert.equal(ok.body.case, "accepted");
  // A photo pircd passed by its path (too big to see) is kept as a file.
  assert.deepEqual(kept, [{ client: "phone", path: "/pircd/u-1/.part" }, { client: "phone", path: "/pircd/u-2/.part" }]);
  assert.deepEqual(plugin.at(-1), { c: "prompt", text: "watch\n\n[Photo from PiRC: /tmp/p.png]\n\n[pirc attachment] /tmp/pirc-attachments-1/s1/x/clip.mp4 (video/mp4, 9 bytes)\n[pirc attachment] /tmp/pirc-attachments-1/s1/x/huge.png (image/png, 9 bytes)", wait: undefined });
  c.model.flush();
  const s = reduce(emptyState(), sent);
  assert.deepEqual(users(s).map((u) => [u.text, u.attachments.map((a) => [a.name, a.mediaType, Number(a.size)])]), [
    ["and this", [["old.mov", "video/quicktime", 42]]],
    ["watch", [["", "image/png", 1], ["clip.mp4", "video/mp4", 9], ["huge.png", "image/png", 9]]],
  ]);
});

test("without a place for files, Claude Code takes photos only", async () => {
  const { cmd } = rig();
  const no = await cmd({ case: "prompt", value: { text: "x", attachments: [{ name: "a.pdf", mediaType: "application/pdf", size: 1n, inline: new Uint8Array([1]) }] } });
  assert.equal(no.body.case === "rejection" && no.body.value.code, 8);
});

test("a background agent's dialog raised while the turn ran waits on after it, until Claude Code says it no longer waits", () => {
  const { c, flush } = rig();
  const at = () => {
    const st = flush().info?.state;
    return st && [st.status, st.waitingFor, st.waitingText];
  };
  c.onLine({ t: "turn_start" });
  c.onLine({ t: "state", status: "busy" });
  c.onLine({ t: "user", text: "start the agent, then read the files", images: 0, origin: "composer" });
  // The agent's permission prompt shows in the terminal while the turn runs.
  c.onLine({ t: "state", status: "waiting", waitingFor: "permission prompt" });
  assert.deepEqual(at(), [3, 2, "permission prompt"]);
  // The turn ends; Claude Code still waits, and says nothing more.
  c.onLine({ t: "step_end", answer: "Started it.", stopReason: "end_turn", usage: {} });
  c.onLine({ t: "turn_end", aborted: false, reason: "answer" });
  assert.deepEqual(at(), [3, 2, "permission prompt"]);
  // Answered at the terminal.
  c.onLine({ t: "state", status: "idle" });
  assert.deepEqual(at()?.slice(0, 2), [1, 0]);
});

test("a permission prompt Claude Code says is open but the plugin never asked: PiRC says Claude Code keeps it from PiRC, and raises a notice; an ask in time, or one late, puts the prompt itself", async () => {
  const { c, flush } = rig({ unaskedMs: 20 });
  const at = () => {
    const s = flush();
    const st = s.info?.state;
    return { st: st && [st.status, st.waitingFor, st.waitingText], notice: s.info?.notice };
  };
  const wait = () => new Promise((res) => setTimeout(res, 40));
  // The plugin's ask comes in time: the prompt itself, nothing said of a block.
  c.onLine({ t: "state", status: "waiting", waitingFor: "permission prompt" });
  c.onLine({ t: "ask", id: "k1", tool: "Bash", input: { command: "ls" } });
  await wait();
  assert.equal(at().st?.[2], "Allow Bash?");
  c.onLine({ t: "ask_closed", id: "k1" });
  c.onLine({ t: "state", status: "idle" });
  assert.deepEqual(at().st?.slice(0, 2), [1, 0]);
  // No ask: at first the bare wait, then why PiRC can't put it.
  c.onLine({ t: "state", status: "waiting", waitingFor: "permission prompt" });
  assert.deepEqual(at().st, [3, 2, "permission prompt"]);
  await wait();
  const kept = at();
  assert.deepEqual(kept.st, [3, 2, UNASKED_TEXT]);
  assert.equal(kept.notice?.kind, 4);
  assert.match(kept.notice?.text ?? "", /^A permission prompt Claude Code keeps from PiRC/);
  // Answered at the terminal: the mark goes.
  c.onLine({ t: "state", status: "idle" });
  assert.deepEqual(at().st?.slice(0, 2), [1, 0]);
  // Another wait (not a permission prompt) is never marked.
  c.onLine({ t: "state", status: "waiting", waitingFor: "input needed" });
  await wait();
  assert.deepEqual(at().st, [3, 2, "input needed"]);
  c.onLine({ t: "state", status: "idle" });
  // An ask that comes late still puts the prompt itself.
  c.onLine({ t: "state", status: "waiting", waitingFor: "permission prompt" });
  await wait();
  assert.equal(at().st?.[2], UNASKED_TEXT);
  c.onLine({ t: "ask", id: "k2", tool: "Bash", input: { command: "ls" } });
  assert.equal(at().st?.[2], "Allow Bash?");
});

test("the plugin says Claude Code's security plugin is seated: a notice at once, and each permission prompt is said to be kept from PiRC without waiting", () => {
  const { c, flush } = rig({ unaskedMs: 60_000 });
  c.onLine({ t: "kept", by: "cc-plugin-sec-default" });
  const n = flush().info?.notice;
  assert.equal(n?.kind, 2);
  assert.match(n?.text ?? "", /restart the session/);
  c.onLine({ t: "state", status: "waiting", waitingFor: "permission prompt" });
  const st = flush().info?.state;
  assert.deepEqual(st && [st.status, st.waitingFor, st.waitingText], [3, 2, UNASKED_TEXT]);
  // Said once: a second hello's line raises no new notice.
  const before = flush().info?.notice?.number;
  c.onLine({ t: "kept", by: "cc-plugin-sec-default" });
  assert.equal(flush().info?.notice?.number, before);
});

test("Copy last reply: a client that asks gets the latest reply's text; with none, it is refused", async () => {
  const { c, cmd } = rig();
  const got = async () => {
    const r = await cmd({ case: "action", value: { id: "copy" } });
    return r.body.case === "accepted" ? ["ok", r.body.value.text] : [r.body.case, r.body.case === "rejection" ? r.body.value.code : 0];
  };
  // The history's reply, then a newer one from a turn.
  assert.deepEqual(await got(), ["ok", "Looking."]);
  for (const l of [
    { t: "user", text: "and now?" },
    { t: "turn_start" },
    { t: "step_start", model: "claude-sonnet-5-5" },
    { t: "delta", kind: "text", block: 0, text: "All green." },
    { t: "step_end", answer: "All green.", stopReason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } },
    { t: "turn_end", aborted: false, reason: "answer" },
  ]) c.onLine(l);
  assert.deepEqual(await got(), ["ok", "All green."]);
});

test("Rewind and Fork: the plugin is asked for the prompt by its words and how many like it came after; a rewind moves back to before it, its words in the composer", async () => {
  const { c, cmd, plugin, flush } = rig();
  const turn = (text: string) => {
    for (const l of [
      { t: "user", text },
      { t: "turn_start" },
      { t: "step_start", model: "claude-sonnet-5-5" },
      { t: "delta", kind: "text", block: 0, text: "ok" },
      { t: "step_end", answer: "ok", stopReason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } },
      { t: "turn_end", aborted: false, reason: "answer" },
    ]) c.onLine(l);
  };
  turn("again");
  turn("other");
  turn("again");
  const prompts = () => conversation(flush()).entries.filter((e) => e.kind.case === "user");
  const [, firstAgain, , lastAgain] = prompts();
  // A reply is not a message sent.
  const reply = conversation(flush()).entries.find((e) => e.kind.case === "agent")!;
  assert.equal((await cmd({ case: "action", value: { id: "rewind", entryId: reply.id } })).body.case, "rejection");
  await cmd({ case: "action", value: { id: "fork", entryId: firstAgain.id } });
  assert.deepEqual(plugin.at(-1), { c: "fork", text: "again", nth: 1 });
  await cmd({ case: "action", value: { id: "rewind", entryId: lastAgain.id } });
  assert.deepEqual(plugin.at(-1), { c: "rewind", text: "again", nth: 0 });
  assert.ok(!conversation(flush()).entries.some((e) => e.id === lastAgain.id), "back to before it");
  assert.equal(prompts().length, 3);
  await cmd({ case: "action", value: { id: "clone" } });
  assert.deepEqual(plugin.at(-1), { c: "clone" });
});

test("a prompt queued for after the turn is held here, shown queued, and sent once the turn ends", async () => {
  const { c, plugin, cmd, flush } = rig();
  c.onLine({ t: "turn_start" });
  const r = await cmd({ case: "prompt", value: { text: "then this", delivery: 3 } }, "q1");
  assert.equal(r.body.case, "accepted");
  assert.equal(plugin.filter((x) => x.c === "prompt").length, 0);
  assert.deepEqual(flush().queue?.entries.map((e) => [e.text, e.delivery, e.client]), [["then this", 3, "phone"]]);
  c.onLine({ t: "turn_end" });
  await new Promise((res) => setTimeout(res, 5));
  assert.deepEqual(plugin.filter((x) => x.c === "prompt"), [{ c: "prompt", text: "then this", wait: undefined }]);
  const s = flush();
  assert.equal(s.queue?.entries.length, 0);
  assert.ok(s.entries.some((e) => e.kind.case === "user" && e.kind.value.text === "then this" && e.kind.value.idempotencyKey === "q1"));
  // Not working: it goes at once.
  await cmd({ case: "prompt", value: { text: "now", delivery: 3 } });
  assert.deepEqual(plugin.at(-1), { c: "prompt", text: "now", wait: undefined });
});

// A message sent during a long command: Claude Code takes a steered prompt
// only after the tool calls under way, so waiting for that left the client
// with no answer, and "Not sent", while it was queued all along.
test("a steered prompt Claude Code has not taken in yet is answered as queued, shown in the queue, then in the chat; a late refusal is said", { timeout: 10_000 }, async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const held: { resolve: (r: { ok: boolean; text: string }) => void }[] = [];
    const { c, cmd, flush } = rig({}, (x) => (x.c === "prompt" ? new Promise((resolve) => held.push({ resolve })) : Promise.resolve({ ok: true, text: "" })));
    c.onLine({ t: "turn_start" });
    const reply = cmd({ case: "prompt", value: { text: "how is it going", delivery: 2 } }, "k-steer");
    for (let i = 0; i < 5; i++) await Promise.resolve();
    mock.timers.tick(STEER_ACK_MS);
    const r = await reply;
    assert.equal(r.body.case, "accepted", "answered before Claude Code takes it in");
    let s = flush();
    assert.deepEqual(s.queue?.entries.map((e) => [e.text, e.delivery, e.client]), [["how is it going", 2, "phone"]]);
    assert.ok(!users(s).some((u) => u.idempotencyKey === "k-steer"), "not in the chat before Claude Code reads it");
    held[0].resolve({ ok: true, text: "" });
    for (let i = 0; i < 5; i++) await Promise.resolve();
    s = flush();
    assert.deepEqual(s.queue?.entries ?? [], []);
    const u = users(s).find((x) => x.idempotencyKey === "k-steer");
    assert.ok(u && u.text === "how is it going" && u.client === "phone", "in the chat under its key once taken in");
    // Refused only once it entered: the session says so.
    const second = cmd({ case: "prompt", value: { text: "and now", delivery: 2 } }, "k-two");
    for (let i = 0; i < 5; i++) await Promise.resolve();
    mock.timers.tick(STEER_ACK_MS);
    assert.equal((await second).body.case, "accepted");
    held[1].resolve({ ok: false, text: "blocked: a hook said no" });
    for (let i = 0; i < 5; i++) await Promise.resolve();
    s = flush();
    assert.deepEqual(s.queue?.entries ?? [], []);
    assert.ok(!users(s).some((x) => x.idempotencyKey === "k-two"));
    assert.match(s.info?.notice?.text ?? "", /not sent: blocked: a hook said no/);
  } finally {
    mock.timers.reset();
  }
});

test("a steered prompt Claude Code takes in at once is answered with its entry", async () => {
  const { c, cmd, flush } = rig();
  c.onLine({ t: "turn_start" });
  const r = await cmd({ case: "prompt", value: { text: "quick", delivery: 2 } }, "k-q");
  const u = flush().entries.at(-1);
  assert.ok(u?.kind.case === "user" && u.kind.value.idempotencyKey === "k-q");
  assert.equal(r.body.case === "accepted" && r.body.value.entryId, u.id);
});

// A client that heard nothing sends it again under the same key: Claude
// Code gets it once, and the chat shows it once.
test("a prompt sent again under its key, while held and after it was taken in, reaches Claude Code once", { timeout: 10_000 }, async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const held: (() => void)[] = [];
    const { c, cmd, plugin, flush } = rig({}, (x) => (x.c === "prompt" ? new Promise((resolve) => held.push(() => resolve({ ok: true, text: "" }))) : Promise.resolve({ ok: true, text: "" })));
    c.onLine({ t: "turn_start" });
    const first = cmd({ case: "prompt", value: { text: "once", delivery: 2 } }, "k-once");
    const again = cmd({ case: "prompt", value: { text: "once", delivery: 2 } }, "k-once");
    for (let i = 0; i < 5; i++) await Promise.resolve();
    mock.timers.tick(STEER_ACK_MS);
    assert.equal((await first).body.case, "accepted");
    assert.equal((await again).body.case, "accepted");
    held[0]();
    for (let i = 0; i < 5; i++) await Promise.resolve();
    assert.equal((await cmd({ case: "prompt", value: { text: "once", delivery: 2 } }, "k-once")).body.case, "accepted");
    assert.equal(plugin.filter((x) => x.c === "prompt").length, 1);
    assert.equal(users(flush()).filter((u) => u.idempotencyKey === "k-once").length, 1);
  } finally {
    mock.timers.reset();
  }
});
