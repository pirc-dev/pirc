// The Claude Code plugin (claude-code/plugin/hooks/register.ts) wired to a
// ClaudeSession through a stand-in for Claude Code's `$`, its events
// shaped as Claude Code 2.1.341 raises them.
import { create } from "@bufbuild/protobuf";
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { conversation, emptyState, reduce, SessionCommandSchema, type SessionEvent } from "@pirc/protocol/session";
import { ClaudeSession } from "../src/claude/model.ts";
import { HistoryParts } from "../src/claude/parts.ts";

// Loaded by path: the plugin is typed against Claude Code's API, not this tree's.
const plugin = join(import.meta.dirname, "../../claude-code/plugin/hooks/register.ts");
const { register } = (await import(plugin)) as { register: (on: unknown) => void };

function rig() {
  const hooks = new Map<string, any>();
  register((name: string, a: any, b?: any) => void hooks.set(name, typeof a === "function" ? a : b));
  const sent: SessionEvent[] = [];
  const queue: string[] = [];
  let wake: (() => void) | undefined;
  const replies = new Map<number, (r: { ok: boolean; text: string }) => void>();
  let rid = 1;
  const c = new ClaudeSession({
    version: "1",
    models: [
      { provider: "anthropic", id: "claude-sonnet-5-5", name: "Sonnet 5.5", reasoning: true, contextWindow: 1e6, input: ["text"] },
      { provider: "anthropic", id: "claude-fable-5-2", name: "Fable 5.2", reasoning: true, contextWindow: 1e6, input: ["text"] },
    ],
    command: (cmd) =>
      new Promise((res) => {
        const r = rid++;
        replies.set(r, res);
        queue.push(JSON.stringify({ ...cmd, rid: r }) + "\n");
        wake?.();
      }),
    emit: (b) => sent.push(...b),
    savePhoto: () => "/tmp/p.png",
    title: () => undefined,
  });
  // As the bridge reads the plugin's lines: a long history's parts joined to their hello.
  const parts = new HistoryParts();
  const onLine = (line: any) => {
    const l = parts.take(line);
    if (!l) return;
    if (l.t !== "reply") return c.onLine(l);
    replies.get(l.rid)?.({ ok: l.ok, text: l.text });
    replies.delete(l.rid);
  };
  const $: any = {
    plugin: { root: "/p" },
    process: {
      open: async () => ({ token: 1 }),
      read: async () => {
        while (!queue.length) await new Promise<void>((r) => (wake = r));
        return { text: queue.shift(), stream: "stdout" };
      },
      send: async ({ text }: { text: string }) => void onLine(JSON.parse(text)),
      run: async () => (await new Promise((r) => setTimeout(r, 5)), {}),
    },
    command: { register: async () => {}, list: async () => [{ name: "review", description: "", source: "user" }], run: async () => ({}) },
    prompt: { submit: async () => ({}) },
    session: { info: async () => ({ transcriptPath: "" }), messages: async () => [], id: async () => "s1", cwd: async () => "/w", model: async () => "claude-sonnet-5-5", usage: async () => undefined, compact: async () => {} },
    turn: { abort: async () => {} },
    clock: { now: async () => Date.now(), sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, ms)) },
    ui: { log: () => {}, status: () => {}, toast: () => {} },
    // The session's values, by key; versions are not checked here.
    state: (() => {
      const held = new Map<string, unknown>();
      return { get: async (r: any) => ({ value: held.get(r.key), version: 0 }), set: async (r: any, v: unknown) => (held.set(r.key, v), { isSet: true, version: 0 }) };
    })(),
    tool: { call: async (_x: any): Promise<any> => ({ result: {}, text: "" }) },
  };
  const hook = (name: string) => hooks.get(name);
  const state = () => (c.model.flush(), reduce(emptyState(), sent));
  const cmd = (body: any, key = "") => c.model.command(create(SessionCommandSchema, { idempotencyKey: key, body }), "phone");
  const tick = () => new Promise((r) => setTimeout(r, 20));
  // The prompts on the conversation, oldest first.
  const users = () => conversation(state()).entries.flatMap((i) => (i.kind.case === "user" ? [[i.kind.value.text, i.kind.value.from, i.kind.value.client]] : []));
  return { $, hook, state, cmd, tick, users };
}

async function started() {
  const r = rig();
  await r.hook("session.start")(r.$, {}, async () => ({}));
  await r.tick();
  return r;
}

test("a client's command shows once, as the client's: the plugin's own prompt.submit is not told again", async () => {
  const r = await started();
  r.$.command.run = async ({ command, args }: { command: string; args: string }) => {
    await r.hook("prompt.submit")(r.$, { text: `/${command} ${args}`, command: { name: command, args }, origin: { kind: "plugin", name: "pirc" } }, async () => ({ text: "" }));
    return {};
  };
  const reply = await r.cmd({ case: "prompt", value: { command: "review", text: "the diff" } }, "key-1");
  assert.equal(reply.body.case, "accepted");
  await r.tick();
  assert.deepEqual(r.users(), [["/review the diff", 2, "phone"]]);
});

test("a prompt Claude Code blocks is refused to the client, and one typed and blocked writes no entry", async () => {
  const r = await started();
  r.$.prompt.submit = async () => ({ drop: "blocked by a hook" });
  const p = await r.cmd({ case: "prompt", value: { text: "deploy it" } });
  assert.ok(p.body.case === "rejection" && p.body.value.message.includes("blocked by a hook"));
  r.$.command.run = async ({ command, args }: { command: string; args: string }) => {
    await r.hook("prompt.submit")(r.$, { text: `/${command} ${args}`, command: { name: command, args }, origin: { kind: "plugin", name: "pirc" } }, async () => ({ drop: "not now" }));
    return {};
  };
  const run = await r.cmd({ case: "prompt", value: { command: "review", text: "x" } });
  assert.ok(run.body.case === "rejection" && run.body.value.message.includes("not now"));
  // Its prompt.submit raised just after the run resolves: still heard.
  r.$.command.run = async ({ command, args }: { command: string; args: string }) => {
    setTimeout(() => void r.hook("prompt.submit")(r.$, { text: `/${command} ${args}`, command: { name: command, args }, origin: { kind: "plugin", name: "pirc" } }, async () => ({ drop: "later" })), 5);
    return {};
  };
  const after = await r.cmd({ case: "prompt", value: { command: "review", text: "y" } });
  assert.ok(after.body.case === "rejection" && after.body.value.message.includes("later"));
  await r.hook("prompt.submit")(r.$, { text: "typed, then blocked", origin: { kind: "composer" } }, async () => ({ drop: "blocked" }));
  await r.tick();
  assert.deepEqual(r.users(), []);
});

test("who sent a prompt, by its origin, and a command typed at the terminal as typed", async () => {
  const r = await started();
  await r.hook("prompt.submit")(r.$, { text: "/review the diff", command: { name: "review", args: "the diff" }, origin: { kind: "composer" } }, async () => ({ text: "" }));
  for (const kind of ["bridge", "scheduled-trigger"]) await r.hook("prompt.submit")(r.$, { text: `via ${kind}`, origin: { kind } }, async () => ({ text: "" }));
  await r.hook("prompt.submit")(r.$, { text: "another plugin's", origin: { kind: "plugin", name: "other" } }, async () => ({ text: "" }));
  await r.tick();
  assert.deepEqual(r.users(), [["/review the diff", 1, ""], ["via bridge", 0, ""], ["via scheduled-trigger", 3, ""], ["another plugin's", 0, ""]]);
});

test("Reload is answered first, then runs /reload-plugins, whose reload ends this load before it returns", async () => {
  const r = await started();
  const order: string[] = [];
  r.$.command.run = ({ command, args }: { command: string; args: string }) => {
    order.push(`run /${command}${args}`);
    return new Promise(() => {});
  };
  const send = r.$.process.send;
  r.$.process.send = async (x: { text: string }) => {
    const l = JSON.parse(x.text);
    if (l.t === "reply") order.push(`reply ${l.ok}`);
    return send(x);
  };
  const reply = await r.cmd({ case: "action", value: { id: "claude-code/reload" } });
  assert.equal(reply.body.case, "accepted");
  await r.tick();
  assert.deepEqual(order, ["reply true", "run /reload-plugins"]);
});

test("Quit is answered first, then runs /exit, which ends Claude Code", async () => {
  const r = await started();
  const order: string[] = [];
  r.$.command.run = ({ command, args }: { command: string; args: string }) => {
    order.push(`run /${command}${args}`);
    return new Promise(() => {});
  };
  const send = r.$.process.send;
  r.$.process.send = async (x: { text: string }) => {
    const l = JSON.parse(x.text);
    if (l.t === "reply") order.push(`reply ${l.ok}`);
    return send(x);
  };
  const reply = await r.cmd({ case: "action", value: { id: "quit" } });
  assert.equal(reply.body.case, "accepted");
  await r.tick();
  assert.deepEqual(order, ["reply true", "run /exit"]);
});

test("New session is answered first, then runs /clear", async () => {
  const r = await started();
  const order: string[] = [];
  r.$.command.run = ({ command, args }: { command: string; args: string }) => {
    order.push(`run /${command}${args}`);
    return new Promise(() => {});
  };
  const send = r.$.process.send;
  r.$.process.send = async (x: { text: string }) => {
    const l = JSON.parse(x.text);
    if (l.t === "reply") order.push(`reply ${l.ok}`);
    return send(x);
  };
  assert.equal((await r.cmd({ case: "action", value: { id: "clear" } })).body.case, "accepted");
  await r.tick();
  assert.deepEqual(order, ["reply true", "run /clear"]);
});

// A call as Claude Code hands the hook it: the model's, or a plugin's own.
const asModel = (r: unknown) => Object.assign(async () => r, { origin: { plugin: "engine", tier: "core" } });

test("a background shell is a child until its notice comes; a subagent's too, and Claude Code's list at the turn's end settles the rest", async () => {
  const r = await started();
  const kids = () => r.state().children.map((x) => [x.id, x.kind, x.title, x.detail]);
  await r.hook("tool.call")(r.$, { tool: "Bash", tool_use_id: "toolu_1", command: "npm test", description: "Run the tests", run_in_background: true }, asModel({ result: { stdout: "", stderr: "", interrupted: false, backgroundTaskId: "b1" }, text: "Command running in background with ID: b1" }));
  await r.hook("tool.call")(r.$, { tool: "Agent", tool_use_id: "toolu_2", agentId: "a0", description: "x", prompt: "x", subagent_type: "Explore", run_in_background: true }, asModel({ result: { status: "async_launched", agentId: "a1", description: "Look around", prompt: "x", outputFile: "/o" }, text: "" }));
  await r.hook("tool.call")(r.$, { tool: "Bash", tool_use_id: "toolu_3", command: "ls" }, asModel({ result: { stdout: "a", stderr: "", interrupted: false }, text: "a" }));
  await r.tick();
  assert.deepEqual(kids(), [["b1", 3, "Run the tests", "npm test"], ["a1", 1, "Look around", "Explore"]]);
  // Started as the call's result came.
  assert.ok(r.state().children.every((x) => Math.abs(Number(x.startedAt) - Date.now()) < 5000));

  await r.hook("prompt.submit")(r.$, { text: "<task-notification>\n<task-id>b1</task-id>\n<status>completed</status>\n<summary>Background command \"Run the tests\" completed</summary>\n</task-notification>", origin: { kind: "task-notification" } }, async () => ({}));
  await r.tick();
  assert.deepEqual(kids().map((k) => k[0]), ["a1"]);

  // At the turn's end Claude Code lists what runs: a1 ended unheard, m1 was
  // started before the plugin loaded.
  r.$.agent = { list: async () => [{ id: "a5", startTime: 1_765_000_000_000 }] };
  await r.hook("classic.Stop")(r.$, { hook_event_name: "Stop", background_tasks: [{ id: "m1", type: "monitor", status: "running", description: "Watch the log", tool: "Monitor" }, { id: "x", type: "shell", status: "completed", description: "done" }, { id: "a5", type: "subagent", status: "running", description: "Older agent", agent_type: "Plan" }] }, async () => ({}));
  await r.tick();
  assert.deepEqual(kids(), [["m1", 5, "Watch the log", "Monitor"], ["a5", 1, "Older agent", "Plan"]]);
  // A subagent's start Claude Code kept; a monitor's it did not say.
  assert.deepEqual(r.state().children.map((x) => x.startedAt), [0n, 1_765_000_000_000n]);
});

test("a client stops a background task through TaskStop, as the plugin's own call, not shown as the model's", async () => {
  const r = await started();
  await r.hook("tool.call")(r.$, { tool: "Bash", tool_use_id: "toolu_1", command: "sleep 600", run_in_background: true }, asModel({ result: { stdout: "", stderr: "", interrupted: false, backgroundTaskId: "b9" }, text: "" }));
  await r.tick();
  const asked: any[] = [];
  r.$.tool.call = async (x: any) => {
    asked.push(x);
    // Claude Code runs the plugin's call through its hooks, this one's too.
    return r.hook("tool.call")(r.$, { ...x, tool_use_id: "toolu_p" }, Object.assign(async () => ({ result: { message: "stopped", task_id: "b9", task_type: "local_bash" }, text: "" }), { origin: { plugin: "pirc", tier: "user" } }));
  };
  const before = r.state().entries.length;
  const reply = await r.cmd({ case: "child", value: { childId: "b9", change: 1 } });
  assert.equal(reply.body.case, "accepted");
  assert.deepEqual(asked, [{ tool: "TaskStop", task_id: "b9" }]);
  await r.tick();
  assert.deepEqual(r.state().children, []);
  assert.equal(r.state().entries.length, before);
});

test("a stop Claude Code refuses is refused to the client, and the task stays", async () => {
  const r = await started();
  await r.hook("tool.call")(r.$, { tool: "Monitor", tool_use_id: "toolu_1", description: "Watch", command: "tail -f x", timeout_ms: 1 }, asModel({ result: { taskId: "m2", timeoutMs: 1 }, text: "" }));
  await r.tick();
  r.$.tool.call = async () => ({ result: "No task found with ID: m2", text: "No task found with ID: m2", isError: true });
  const reply = await r.cmd({ case: "child", value: { childId: "m2", change: 1 } });
  assert.equal(reply.body.case, "rejection");
  assert.deepEqual(r.state().children.map((x) => x.id), ["m2"]);
});

test("the tasks running come again in the hello of a reloaded plugin", async () => {
  const r = await started();
  await r.hook("tool.call")(r.$, { tool: "Bash", tool_use_id: "toolu_1", command: "make", run_in_background: true }, asModel({ result: { stdout: "", stderr: "", interrupted: false, backgroundTaskId: "b3" }, text: "" }));
  await r.tick();
  const lines: any[] = [];
  const send = r.$.process.send;
  r.$.process.send = async (x: { text: string }) => (lines.push(JSON.parse(x.text)), send(x));
  await r.hook("session.start")(r.$, {}, async () => ({}));
  await r.tick();
  assert.deepEqual(lines.find((l) => l.t === "hello")?.tasks?.map((t: any) => t.id), ["b3"]);
});

test("where Claude Code's security plugin is seated, the plugin says so after its hello, and the session says each permission prompt is kept from PiRC; where it is not, nothing is said", async () => {
  const hello = async (plugins: unknown) => {
    const r = rig();
    await r.$.state.set({ plugin: "engine", key: "plugins" }, plugins);
    const lines: any[] = [];
    const send = r.$.process.send;
    r.$.process.send = async (x: { text: string }) => (lines.push(JSON.parse(x.text)), send(x));
    await r.hook("session.start")(r.$, {}, async () => ({}));
    await r.tick();
    return { r, kinds: lines.map((l) => l.t) };
  };
  const off = await hello([{ name: "pirc", scope: "user", state: "enabled" }, { name: "cc-plugin-privacy", scope: "builtin", state: "enabled" }]);
  assert.ok(off.kinds.includes("hello"));
  assert.ok(!off.kinds.includes("kept"));
  // Listed but turned off is not seated either.
  assert.ok(!(await hello([{ name: "cc-plugin-sec-default", scope: "builtin", state: "disabled" }])).kinds.includes("kept"));
  const on = await hello([{ name: "pirc", scope: "user", state: "enabled" }, { name: "cc-plugin-sec-default", scope: "builtin", state: "enabled" }]);
  assert.ok(on.kinds.indexOf("kept") > on.kinds.indexOf("hello"), `kept after the hello: ${on.kinds}`);
  assert.match(on.r.state().info?.notice?.text ?? "", /keeps this session's permission prompts from PiRC/);
  await on.r.hook("session.state")(on.r.$, { status: "waiting", waitingFor: "permission prompt" }, async () => ({}));
  await on.r.tick();
  assert.match(on.r.state().info?.state?.waitingText ?? "", /Claude Code keeps from PiRC/);
});

test("rewind, fork and clone from a client: the prompt found by its words, the nth from the end; Claude Code's swap given the rows before it, with the session's id only for a rewind, and a fork's new session said hello", async () => {
  const r = rig();
  let rows = [
    { role: "user", text: "again", toolUses: [], uuid: "u0", handle: "h0" },
    { role: "assistant", text: "ok", toolUses: [], uuid: "a0", handle: "h1" },
    { role: "user", text: "again", toolUses: [], uuid: "u1", handle: "h2" },
    { role: "user", text: "", toolUses: [], toolResults: [{ tool_use_id: "x", text: "again" }], uuid: "u2", handle: "h3" },
    { role: "assistant", text: "ok", toolUses: [], uuid: "a1", handle: "h4" },
  ];
  const loads: any[] = [];
  let id = "s1";
  r.$.session.messages = async () => rows;
  r.$.session.id = async () => id;
  // A rewind leaves the rows given; a fork or clone is another session.
  r.$.session.load = async (x: any) => (loads.push(x), x.id ? ((rows = x.messages), { id: x.id }) : ((id = "s2"), { id }));
  await r.hook("session.start")(r.$, {}, async () => ({}));
  await r.tick();
  const [first, second] = conversation(r.state()).entries.filter((e) => e.kind.case === "user");
  assert.ok(first && second, "both prompts shown");
  const act = async (value: object) => (await r.cmd({ case: "action", value })).body.case;
  // Back to before the second prompt: the rows before it, this session.
  assert.equal(await act({ id: "rewind", entryId: second.id }), "accepted");
  assert.deepEqual([loads[0].id, loads[0].messages.map((m: any) => m.handle)], ["s1", ["h0", "h1"]]);
  // Back to before the first: Claude Code keeps one message at least.
  assert.equal(await act({ id: "rewind", entryId: first.id }), "rejection");
  assert.equal(loads.length, 1);
  // A fork from the first: a new session with nothing before it, said hello.
  const lines: any[] = [];
  const send = r.$.process.send;
  r.$.process.send = async (x: { text: string }) => (lines.push(JSON.parse(x.text)), send(x));
  assert.equal(await act({ id: "fork", entryId: first.id }), "accepted");
  assert.deepEqual([loads[1].id, loads[1].messages], [undefined, []]);
  await r.tick();
  assert.equal(lines.find((l) => l.t === "hello")?.sessionId, "s2");
  // A clone: all of it.
  assert.equal(await act({ id: "clone" }), "accepted");
  assert.deepEqual(loads[2].messages.map((m: any) => m.handle), ["h0", "h1"]);
});

test("the effort is the person's setting at the start, then the one each step runs at, and a client's choice wins", async () => {
  const r = rig();
  r.$.settings = { read: async ({ key }: { key: string }) => (key === "effortLevel" ? "high" : undefined) };
  await r.hook("session.start")(r.$, {}, async () => ({}));
  await r.tick();
  const effort = () => r.state().settings?.settings.find((x) => x.id === "effort")?.current;
  assert.equal(effort(), "high");
  assert.equal(r.state().info?.effortLabel, "high");
  // A step at another level (the model's default, an env variable).
  const step = (e: any) => r.hook("turn.step")(r.$, { index: 0, model: "claude-sonnet-5-5", ...e }, () => (async function* () { return { answer: "", stopReason: "end_turn", usage: {}, toolUses: [] }; })());
  for await (const _ of step({ effort: "medium" }));
  await r.tick();
  assert.equal(effort(), "medium");
  const reply = await r.cmd({ case: "setSetting", value: { id: "effort", value: "low" } });
  assert.equal(reply.body.case, "accepted");
  for await (const _ of step({ effort: "medium" }));
  await r.tick();
  assert.equal(effort(), "low");
});

test("a client's model is the one the model is told it is: the system prompt is composed for it, and the note naming the model names it", async () => {
  const r = await started();
  const composed: any[] = [];
  r.$.prompt.compose = async (facts: any) => (composed.push(facts), { sections: [{ id: "intro", text: `prompt for ${facts.model}`, scope: "shared" }] });
  const compose = (model: string) => r.hook("prompt.compose")(r.$, { model, promptModel: model, surfaces: [], tools: [], outputStyle: null, traits: [] }, async () => ({ sections: [{ id: "intro", text: `prompt for ${model}`, scope: "shared" }] }));
  const note = () => r.hook("prompt.attachment")(r.$, { type: "model", text: "", origin: { kind: "engine" } }, async () => ({ text: "You are powered by the model named Sonnet 5.5. The exact model ID is claude-sonnet-5-5. Assistant knowledge cutoff is June 2026." }));
  // No choice of a client's: as Claude Code has it.
  assert.deepEqual((await compose("claude-sonnet-5-5")).sections.map((x: any) => x.text), ["prompt for claude-sonnet-5-5"]);
  assert.match((await note()).text, /Sonnet 5\.5/);
  let asked = 0;
  r.$.ui.invalidate = (event: string) => void (event === "prompt.attachment" && asked++);
  const reply = await r.cmd({ case: "setSetting", value: { id: "model", value: "claude-fable-5-2" } });
  assert.equal(reply.body.case, "accepted");
  // The note already stored is answered again.
  assert.equal(asked, 1);
  const sections = (await compose("claude-sonnet-5-5")).sections;
  assert.equal(composed.length, 1);
  assert.equal(composed[0].model, "claude-fable-5-2");
  assert.equal(composed[0].promptModel, undefined);
  assert.equal(sections[0].text, "prompt for claude-fable-5-2");
  assert.deepEqual(sections.at(-1), { id: "pirc:model", scope: "session", text: "This session's model was chosen in PiRC: you are Fable 5.2, model ID claude-fable-5-2. A note earlier in the conversation that names another model is out of date." });
  assert.equal((await note()).text, "You are powered by the model named Fable 5.2. The exact model ID is claude-fable-5-2.");
  // A subagent on a model of its own keeps its prompt.
  assert.deepEqual((await compose("claude-haiku-5-5")).sections.map((x: any) => x.text), ["prompt for claude-haiku-5-5"]);
  assert.equal(composed.length, 1);
  // The model chosen at the terminal ends the client's choice.
  await r.hook("command.run")(r.$, { command: "model", args: "opus", origin: { kind: "user" } }, async () => ({}));
  assert.equal(asked, 2);
  assert.match((await note()).text, /Sonnet 5\.5/);
  assert.deepEqual((await compose("claude-sonnet-5-5")).sections.map((x: any) => x.text), ["prompt for claude-sonnet-5-5"]);
});

test("the cost is sent only where it is billed by the token, not on a claude.ai subscription", async () => {
  for (const [kind, shown] of [["claude.ai", false], ["oauth-token", false], ["api-key", true], ["console", true]] as const) {
    const r = rig();
    r.$.session.usage = async () => ({ cost: { usd: 12.5 }, context: { tokens: 1000, window: 200_000 } });
    r.$.session.identity = async () => ({ kind });
    await r.hook("session.start")(r.$, {}, async () => ({}));
    await r.tick();
    const s = r.state();
    assert.equal(s.usage?.cost, shown ? 12.5 : undefined, kind);
    assert.equal(s.info?.cost, shown ? 12.5 : undefined, kind);
    assert.equal(s.info?.contextPercent, 1, kind);
  }
});

test("a call's line Claude Code refuses to pass on goes again with its words left out, so the call still shows", async () => {
  const r = await started();
  const lines: any[] = [];
  const send = r.$.process.send;
  r.$.process.send = async (x: { text: string }) => {
    // As Claude Code refuses a line that reads like "wait, then read".
    if (x.text.includes("setTimeout")) throw new Error("HooksError: pirc: $.process.spawn: this repeats a Bash call that is not allowed; serve an allowed call at tool.run");
    lines.push(JSON.parse(x.text));
    return send(x);
  };
  const logged: string[] = [];
  const shown: string[] = [];
  r.$.ui.log = (t: string, o?: { to?: string }) => void (o?.to === "debug" ? logged : shown).push(t);
  const expression = "new Promise(r=>setTimeout(()=>r(document.body.innerText),4000))";
  await r.hook("tool.call")(r.$, { tool: "mcp__chrome__evaluate", tool_use_id: "toolu_7", expression }, asModel({ text: "setTimeout done" }));
  await r.tick();
  const start = lines.find((l) => l.t === "tool_start");
  const end = lines.find((l) => l.t === "tool_end");
  assert.deepEqual(start?.input, { note: "not shown: Claude Code did not let PiRC pass this on" });
  assert.equal(start?.id, "toolu_7");
  assert.equal(end?.text, "not shown: Claude Code did not let PiRC pass this on");
  assert.deepEqual(logged, []);
  // A line with nothing to leave out is still lost, and logged.
  await r.hook("prompt.submit")(r.$, { text: "setTimeout", origin: { kind: "user" } }, async () => ({ text: "" }));
  await r.tick();
  assert.equal(logged.length, 1);
  assert.deepEqual(shown, [], "only in the debug log");
});

test("a bridge Claude Code ends is started again and told the session; lines sent meanwhile are dropped quietly", async () => {
  const r = rig();
  const opens: number[] = [];
  const hellos: unknown[] = [];
  const logs: string[] = [];
  const shown: string[] = [];
  let token = 0;
  let cut: ((e: Error) => void) | undefined;
  r.$.ui.log = (l: string, o?: { to?: string }) => void (o?.to === "debug" ? logs : shown).push(l);
  r.$.clock.sleep = async () => {};
  r.$.process.open = async () => (opens.push(++token), { token });
  // The first bridge's read is aborted, as Claude Code ends it; the next waits.
  r.$.process.read = ({ token: t }: { token: number }) => new Promise((_res, rej) => { if (t === 1) cut = rej; });
  r.$.process.send = async ({ token: t, text }: { token: number; text: string }) => {
    if (t !== token) throw new Error("takes a token this hooks module holds open (host check)");
    const l = JSON.parse(text);
    if (l.t === "hello") hellos.push(t);
  };
  await r.hook("session.start")(r.$, {}, async () => ({}));
  assert.deepEqual([opens, hellos], [[1], [1]]);
  cut!(new Error("$.process(/usr/bin/env) aborted"));
  await r.tick();
  assert.deepEqual([opens, hellos], [[1, 2], [1, 2]], "a second bridge, told the session");
  assert.ok(logs.some((l) => /ended \(Error: \$\.process\(\/usr\/bin\/env\) aborted\); starting it again/.test(l)));
  assert.ok(!logs.some((l) => /was lost/.test(l)));
  assert.deepEqual(shown, [], "only in the debug log");
  // The session's end: a bridge that stops then is not started again.
  await r.hook("session.end")(r.$, { reason: "prompt_input_exit" }, async () => ({}));
  let exit: (() => void) | undefined;
  r.$.process.read = () => new Promise((res) => (exit = () => res({ exit: { code: 0 } })));
  token = 3;
  await r.hook("session.start")(r.$, {}, async () => ({}));
  await r.hook("session.end")(r.$, { reason: "prompt_input_exit" }, async () => ({}));
  exit!();
  await r.tick();
  assert.deepEqual(opens, [1, 2, 4], "the third started at the next session.start, and none after its end");
});

test("a hello Claude Code refuses goes again with less, down to the session alone, and is logged only if none goes", async () => {
  const r = rig();
  r.$.command.list = async () => [{ name: "update-config", description: "configure the harness via settings.json", source: "bundled" }];
  const hellos: any[] = [];
  const logged: string[] = [];
  const shown: string[] = [];
  r.$.ui.log = (t: string, o?: { to?: string }) => void (o?.to === "debug" ? logged : shown).push(t);
  let refuse = (text: string) => text.includes("settings.json");
  r.$.process.send = async ({ text }: { text: string }) => {
    const l = JSON.parse(text);
    if (l.t !== "hello") return;
    // As Claude Code refuses a line naming one of its settings files.
    if (refuse(text)) throw new Error("HooksError: pirc: $.process.spawn: a Claude Code settings file is not for plugins outside policy to write; read settings with $.settings.read");
    hellos.push(l);
  };
  await r.hook("session.start")(r.$, {}, async () => ({}));
  assert.equal(hellos.length, 1);
  assert.equal(hellos[0].sessionId, "s1");
  assert.deepEqual(hellos[0].commands, [{ name: "update-config", source: "bundled" }], "the commands kept, by name");
  assert.deepEqual(logged.filter((l) => /lost/.test(l)), []);
  // Refused even with nothing but the session: lost, and said once.
  hellos.length = 0;
  refuse = () => true;
  await r.hook("session.start")(r.$, {}, async () => ({}));
  assert.equal(hellos.length, 0);
  assert.equal(logged.filter((l) => /lost/.test(l)).length, 1);
  assert.deepEqual(shown, [], "only in the debug log");
});

test("a history row Claude Code refuses to pass on shows with its words left out; the rest of the history shows whole", async () => {
  const r = rig();
  const rows = Array.from({ length: 40 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", text: i === 18 ? "see ~/.claude/settings.json" : `row ${i}`, uuid: `u${i}` }));
  r.$.session.messages = async () => rows;
  const logged: string[] = [];
  const shown: string[] = [];
  r.$.ui.log = (t: string, o?: { to?: string }) => void (o?.to === "debug" ? logged : shown).push(t);
  const send = r.$.process.send;
  r.$.process.send = async (x: { text: string }) => {
    if (x.text.includes("settings.json")) throw new Error("HooksError: pirc: $.process.spawn: a Claude Code settings file is not for plugins outside policy to write; read settings with $.settings.read");
    return send(x);
  };
  await r.hook("session.start")(r.$, {}, async () => ({}));
  await r.tick();
  const texts = r.users().map(([t]) => t as string);
  assert.equal(texts.length, 20);
  assert.ok(texts.includes("row 0") && texts.includes("row 38"), JSON.stringify(texts.slice(0, 5)));
  assert.ok(texts.includes("not shown: Claude Code did not let PiRC pass this on"));
  assert.ok(!texts.some((t) => t.includes("settings.json")));
  assert.deepEqual(logged, []);
});

test("Node's own words when a debugger attaches to the bridge are not shown; the bridge's are", async () => {
  const r = rig();
  const logged: string[] = [];
  const shown: string[] = [];
  r.$.ui.log = (t: string, o?: { to?: string }) => void (o?.to === "debug" ? logged : shown).push(t);
  const pieces = [
    { text: "Debugger attached.\n", stream: "stderr" },
    { text: "Debugger ending on ws://127.0.0.1:9229/0bafe754\nFor help, see: https://nodejs.org/learn/getting-started/debugging\n", stream: "stderr" },
    { text: "pircd refused: version\n", stream: "stderr" },
  ];
  r.$.process.read = () => (pieces.length ? Promise.resolve(pieces.shift()) : new Promise(() => {}));
  await r.hook("session.start")(r.$, {}, async () => ({}));
  await r.tick();
  assert.deepEqual(logged, ["bridge: pircd refused: version"]);
  assert.deepEqual(shown, [], "only in the debug log");
});

test("a bridge that cannot start again is said in the transcript: PiRC is off in that session", async () => {
  const r = rig();
  const shown: string[] = [];
  r.$.ui.log = (t: string, o?: { to?: string }) => void (o?.to === "debug" ? undefined : shown.push(t));
  r.$.clock.sleep = async () => {};
  let opens = 0;
  r.$.process.open = async () => {
    if (++opens > 1) throw new Error("spawn refused");
    return { token: 1 };
  };
  r.$.process.read = async () => ({ exit: { code: 1 } });
  await r.hook("session.start")(r.$, {}, async () => ({}));
  await r.tick();
  assert.equal(shown.length, 1, JSON.stringify(shown));
  assert.match(shown[0], /^PiRC is off in this session: its bridge could not start again: Error: spawn refused/);
});
