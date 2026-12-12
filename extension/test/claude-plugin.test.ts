// The Claude Code plugin (claude-code/plugin/hooks/register.ts) wired to a
// ClaudeSession through a stand-in for Claude Code's `$`, its events
// shaped as Claude Code 2.1.341 raises them.
import { create } from "@bufbuild/protobuf";
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { conversation, emptyState, reduce, SessionCommandSchema, type SessionEvent } from "@pirc/protocol/session";
import { ClaudeSession } from "../src/claude/model.ts";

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
    models: [{ provider: "anthropic", id: "claude-sonnet-5-5", name: "Sonnet 5.5", reasoning: true, contextWindow: 1e6, input: ["text"] }],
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
  const onLine = (l: any) => {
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
