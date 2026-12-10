// A Claude Code session on the session model, driven by the plugin's lines
// as claude-code/plugin/hooks/register.ts sends them.
import { create } from "@bufbuild/protobuf";
import assert from "node:assert/strict";
import { test } from "node:test";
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
    now: () => (t += 7),
  });
  c.onLine({ t: "hello", sessionId: "s1", cwd: "/w", transcript: "/t.jsonl", model: "claude-sonnet-5-5", history: [
    { role: "user", text: "<command-name>/model</command-name><command-args>opus</command-args>" },
    { role: "user", text: "<local-command-stdout>Set model</local-command-stdout>" },
    { role: "assistant", text: "Looking.", toolUses: [{ tool_use_id: "toolu_1", tool: "Bash", input: { command: "ls" }, text: "a\nb" }] },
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
