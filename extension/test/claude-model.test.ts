// A Claude Code session on the session model, driven by the plugin's lines
// as claude-code/plugin/hooks/register.ts sends them.
import { create } from "@bufbuild/protobuf";
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { emptyState, reduce, SessionCommandSchema, type SessionEvent } from "@pirc/protocol/session";
import { ClaudeSession, type Model } from "../src/claude/model.ts";

const MODELS: Model[] = [
  { provider: "anthropic", id: "claude-opus-5-5", name: "Opus 5.5", reasoning: true, contextWindow: 1_000_000, input: ["text", "image"] },
  { provider: "anthropic", id: "claude-sonnet-5-5", name: "Sonnet 5.5", reasoning: true, contextWindow: 1_000_000, input: ["text", "image"] },
];

function rig() {
  const sent: SessionEvent[] = [];
  const plugin: Record<string, unknown>[] = [];
  let t = 1_800_000_000_000;
  const c = new ClaudeSession({
    version: "1.2.3",
    models: MODELS,
    command: async (x) => (plugin.push(x), { ok: true, text: "" }),
    emit: (b) => sent.push(...b),
    savePhoto: (_s, _d, m) => `/tmp/photo.${m.split("/")[1]}`,
    title: () => "fix the build",
    stamps: () => new Map([["u-1", 1_700_000_000_000], ["a-1", 1_700_000_005_000]]),
    now: () => (t += 7),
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

test("hello: info, settings, actions and the history as items, typed commands kept and their output left out", () => {
  const { c, flush } = rig();
  const s = flush();
  assert.equal(s.info?.agent?.id, "claude-code");
  assert.equal(s.info?.name, "fix the build");
  assert.equal(s.info?.modelLabel, "Sonnet 5.5");
  assert.equal(s.settings?.settings[0].current, "claude-sonnet-5-5");
  assert.deepEqual(s.items.map((i) => i.kind.case), ["user", "agent", "tool"]);
  assert.equal(s.items[0].kind.case === "user" && s.items[0].kind.value.text, "/model opus");
  assert.deepEqual(s.items, c.model.state.items);
});

test("a turn streams: the prompt, thinking and text blocks by Claude's index, a tool call pending, running, done", () => {
  const { flush, c } = rig();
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
  const agent = s.items.find((i) => i.id.endsWith(".a1.1"));
  assert.ok(agent?.kind.case === "agent");
  assert.deepEqual(agent.kind.value.blocks.map((b) => [b.kind, b.text]), [[2, "Hmm"], [1, "Running."]]);
  assert.equal(agent.kind.value.stopReason, 2);
  let tool = s.items.find((i) => i.id === "toolu_2");
  assert.ok(tool?.kind.case === "tool" && tool.kind.value.status === 2 && tool.kind.value.summary === "make");
  c.onLine({ t: "tool_end", key: "t1", name: "Bash", text: "ok", isError: false });
  c.onLine({ t: "turn_end" });
  s = flush();
  tool = s.items.find((i) => i.id === "toolu_2");
  assert.ok(tool?.kind.case === "tool" && tool.kind.value.status === 3 && tool.kind.value.output === "ok");
  assert.deepEqual(s.info?.state && [s.info.state.status, s.info.state.stopReason], [1, 1]);
  const orders = s.items.map((i) => i.order);
  assert.deepEqual([...orders].sort((a, b) => (a < b ? -1 : 1)), orders);
});

test("a permission: Claude Code's suggestions as options, the session's own rule an 'always', the answer as the plugin's decision", async () => {
  const { c, cmd, plugin, flush } = rig();
  c.onLine({ t: "ask", id: "k1", tool: "Bash", input: { command: "rm -rf build" }, suggestions: [
    { type: "addRules", destination: "localSettings", behavior: "allow", rules: [{ toolName: "Bash", ruleContent: "rm:*" }] },
    { type: "setMode", mode: "acceptEdits" },
  ] });
  let s = flush();
  const r = s.requests[0];
  assert.ok(r.kind.case === "permission");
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
  const u = s.items.at(-1);
  assert.ok(u?.kind.case === "user" && u.kind.value.from === 2 && u.kind.value.client === "phone");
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
  const agents = s.items.filter((i) => i.kind.case === "agent" && i.kind.value.blocks.length === 0);
  assert.equal(agents.length, 0);
  const t = s.items.find((i) => i.id === "toolu_x");
  assert.ok(t?.kind.case === "tool");
  const bytes = (x: string) => new TextEncoder().encode(x).length;
  assert.ok(bytes(t.kind.value.input) <= 64 * 1024 && t.kind.value.inputCut);
  assert.ok(bytes(t.kind.value.output) <= 64 * 1024 && t.kind.value.outputCut);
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
  const t = s.items.filter((i) => i.kind.case === "tool").at(-1);
  assert.ok(t?.kind.case === "tool");
  assert.deepEqual([t.kind.value.status, t.kind.value.cancellable], [5, false]);
  assert.equal(s.requests.length, 1);
  c.onLine({ t: "ask_closed", id: "p2" });
  s = flush();
  assert.equal(s.requests.length, 0);
  assert.notEqual(s.info?.state?.status, 3);
});

test("Fable review: slash text is refused only when it names a command Claude Code has", async () => {
  const { c, cmd } = rig();
  c.onLine({ t: "hello", sessionId: "s1", cwd: "/w", transcript: "/t.jsonl", model: "claude-sonnet-5-5", history: [], commands: ["clear", "compact"] });
  const path = await cmd({ case: "prompt", value: { text: "/tmp is full, clean it up" } });
  assert.equal(path.body.case, "accepted");
  const clear = await cmd({ case: "prompt", value: { text: "/clear" } });
  assert.equal(clear.body.case === "rejection" && clear.body.value.code, 8);
});

test("Fable review: a compaction is an item, with its summary and sizes", () => {
  const { c, flush } = rig();
  c.onLine({ t: "compacted", summary: "We fixed the build.", tokensBefore: 90000, tokensAfter: 12000, auto: true });
  const it = flush().items.at(-1);
  assert.ok(it?.kind.case === "compacted");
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
  c.onLine({ t: "hello", sessionId: "s1", cwd: "/w", transcript: "/t.jsonl", model: "claude-sonnet-5-5", history: [], commands: [{ name: "clear", description: "Clear", source: "builtin" }, { name: "deploy", description: "Ship it", source: "user" }] });
  const listed = flush().commands?.commands.map((x) => [x.name, x.atComputer]);
  assert.deepEqual(listed, [["clear", true], ["deploy", false]]);
  const ran = await cmd({ case: "prompt", value: { command: "deploy", text: "to staging" } });
  assert.equal(ran.body.case, "accepted");
  assert.deepEqual(plugin.at(-1), { c: "run", command: "deploy", args: "to staging" });
  const clear = await cmd({ case: "prompt", value: { command: "clear" } });
  assert.equal(clear.body.case === "rejection" && clear.body.value.code, 8);
});

test("a call says what the agent says it is for; an edit and a write carry their files with a patch, a write made or updated as its result says", () => {
  const { c, flush } = rig();
  c.onLine({ t: "turn_start" });
  c.onLine({ t: "tool_start", id: "toolu_b", key: "b", name: "Bash", input: { command: "make test", description: "Run the tests" } });
  c.onLine({ t: "tool_start", id: "toolu_e", key: "e", name: "Edit", input: { file_path: "/w/a.ts", old_string: "x = 1", new_string: "x = 2\ny = 3" } });
  c.onLine({ t: "tool_start", id: "toolu_w", key: "w", name: "Write", input: { file_path: "/w/b.ts", content: "new" } });
  c.onLine({ t: "tool_end", key: "w", name: "Write", text: "The file /w/b.ts has been updated successfully.", isError: false });
  const s = flush();
  const tool = (id: string) => {
    const it = s.items.find((i) => i.id === id);
    assert.ok(it?.kind.case === "tool");
    return it.kind.value;
  };
  assert.deepEqual([tool("toolu_b").summary, tool("toolu_b").description], ["make test", "Run the tests"]);
  const e = tool("toolu_e").changes[0];
  assert.deepEqual([e.path, e.kind, e.added, e.removed], ["/w/a.ts", 3, 2, 1]);
  assert.match(e.patch, /^-x = 1$/m);
  assert.match(e.patch, /^\+y = 3$/m);
  assert.deepEqual([tool("toolu_w").changes[0].kind, tool("toolu_w").changes[0].added], [3, 1]);
});

test("Fable review round 2: history items carry when they were written; a prompt typed between turns is the next turn's", () => {
  const { c, flush } = rig();
  let s = flush();
  assert.deepEqual(s.items.map((i) => i.at), [1_700_000_000_000n, 1_700_000_005_000n, 1_700_000_005_000n]);
  c.onLine({ t: "turn_start" });
  c.onLine({ t: "turn_end", aborted: false, reason: "answer" });
  c.onLine({ t: "user", text: "next thing" });
  c.onLine({ t: "turn_start" });
  s = flush();
  const typed = s.items.find((i) => i.kind.case === "user" && i.kind.value.text === "next thing");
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
  const tools = flush().items.filter((i) => i.kind.case === "tool").map((i) => [i.id, i.kind.case === "tool" && i.kind.value.status, i.kind.case === "tool" && i.kind.value.summary]);
  assert.deepEqual(tools, [["toolu_A", 2, "make"], ["toolu_B", 1, "/w/x"]]);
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
  const t = flush().items.find((i) => i.id === "toolu_e");
  assert.ok(t?.kind.case === "tool");
  assert.match(t.kind.value.changes[0].patch, /^@@ -1,1 \+1,2 @@$/m);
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
  const h = s.items.find((i) => i.id === "toolu_h");
  assert.ok(h?.kind.case === "tool");
  assert.deepEqual([h.kind.value.summary, h.kind.value.description, h.kind.value.changes.length, h.turnId !== ""], ["/w/a.ts", "fix", 1, true]);
  assert.equal(s.info?.modelLabel, "Opus 5.5");
  const w = s.items.find((i) => i.id === "toolu_w");
  assert.ok(w?.kind.case === "tool");
  assert.equal(w.kind.value.changes[0].kind, 1);
  assert.match(w.kind.value.changes[0].patch, /^@@ -0,0 \+1,1 @@$/m);
  assert.equal(s.commands?.commands.find((x) => x.name === "pirc")?.atComputer, true);
  const reply = s.items.filter((i) => i.kind.case === "agent").at(-1);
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
  // Over the input cap, to a file that was there.
  c.onLine({ t: "tool_start", id: "toolu_w2", key: "w2", name: "Write", input: { file_path: "/w/big", content: "y".repeat(80_000) } });
  c.onLine({ t: "tool_end", key: "w2", name: "Write", text: "The file /w/big has been updated successfully." });
  const tool = (id: string) => {
    const it = flush().items.find((i) => i.id === id);
    assert.ok(it?.kind.case === "tool");
    return it.kind.value;
  };
  const ten = tool("toolu_w1").changes[0];
  assert.equal(ten.added, 10);
  assert.ok(ten.patch.includes("@@ -0,0 +1,10 @@"));
  assert.ok(tool("toolu_w2").inputCut);
  assert.equal(tool("toolu_w2").changes[0].kind, 3);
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
    const it = flush().items.find((i) => i.kind.case === "user" && i.kind.value.text === t);
    assert.ok(it?.kind.case === "user");
    return it.kind.value.from;
  };
  assert.deepEqual([from("typed"), from("<task-notification>done</task-notification>"), from("old plugin"), from("from Claude's remote")], [1, 3, 1, 0]);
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
  const w = s.items.find((i) => i.id === "toolu_h");
  assert.ok(w?.kind.case === "tool");
  assert.equal(w.kind.value.changes[0].added, 30_000);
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
    const it = flush().items.find((i) => i.kind.case === "user" && i.kind.value.text === `via ${origin}`);
    assert.ok(it?.kind.case === "user");
    assert.equal(it.kind.value.from, want, origin);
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
