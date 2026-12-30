// What the Codex adapter offers beside a prompt, as the Claude and pi
// adapters do: the mode, a prompt queued for after the turn, Codex's
// commands and its skills, a new chat and quitting through its terminal,
// and its subagents as tasks of the session.
import { create } from "@bufbuild/protobuf";
import assert from "node:assert/strict";
import { test } from "node:test";
import { emptyState, reduce, SessionCommandSchema, type SessionEvent } from "@pirc/protocol/session";

import { ownCommands, skillCommands } from "../src/codex/commands.ts";
import { CodexSession, composerEmpty, type CodexTerminal, type Model, type NewChat } from "../src/codex/model.ts";

const MODELS: Model[] = [{ provider: "openai", id: "gpt-6.2-sol", name: "GPT-6.2 Sol", reasoning: true, contextWindow: 400_000, input: ["text"], efforts: ["low", "medium"] }];
const T = "thr-1";
const RULE = "─".repeat(60);
const screen = (composer = "Ask Codex to do anything", more: string[] = []) => ["  >_ OpenAI Codex (v0.180.0)", ...more, RULE, `› ${composer}`, RULE, "  GPT-6.2 Sol low · /w"].join("\n");

function rig(o: { terminal?: () => Promise<CodexTerminal | string | undefined>; rpc?: (m: string, p: any) => any; startChat?: (o: NewChat) => Promise<void> } = {}) {
  const sent: SessionEvent[] = [];
  const rpcs: [string, any][] = [];
  const ends: [number, string | undefined][] = [];
  let t = 1_800_000_000_000;
  const c = new CodexSession({
    version: "1",
    emit: (b) => sent.push(...b),
    rpc: async (method, params) => (rpcs.push([method, params]), o.rpc?.(method, params) ?? {}),
    respond: () => {},
    savePhoto: () => "/tmp/p.png",
    now: () => (t += 7),
    terminal: o.terminal,
    startChat: o.startChat,
    end: (reason, replacedBy) => void ends.push([reason, replacedBy]),
  });
  c.start(T, { model: "gpt-6.2-sol", reasoningEffort: "low", cwd: "/w", thread: { id: T, cwd: "/w", turns: [] } }, MODELS);
  const n = (method: string, params: object, thread = T) => c.onNotification(method, { threadId: thread, ...params });
  const cmd = (body: any, key = String(Math.random())) => c.model.command(create(SessionCommandSchema, { idempotencyKey: key, body }), "phone");
  const flush = () => {
    c.model.flush();
    return reduce(emptyState(), sent);
  };
  return { c, n, cmd, flush, rpcs, ends };
}

function fakeTerminal(start = screen()) {
  let shown = start;
  const typed: string[] = [];
  let alive = true;
  const t: CodexTerminal = {
    pid: 4242,
    screen: async () => shown,
    type: async (text) => {
      typed.push(text);
      if (text === "/exit") alive = false;
    },
    key: async (k) => void typed.push(k),
    alive: () => alive,
  };
  return { t, typed, show: (s: string) => (shown = s) };
}

test("Codex's composer: empty with a hint of its own, not with text typed, unknown without one", () => {
  assert.equal(composerEmpty(screen()), true);
  assert.equal(composerEmpty(screen("Find and fix a bug in @filename")), true);
  assert.equal(composerEmpty(screen("half a thought")), false);
  assert.equal(composerEmpty("  Where should the new conversation run?\n› 1. Use current Git worktree"), undefined);
});

test("the mode set here goes with each turn started here; until then a turn takes the thread's own", async () => {
  const { cmd, flush, rpcs } = rig();
  await cmd({ case: "prompt", value: { text: "hi", delivery: 1 } });
  assert.equal(rpcs.at(-1)![1].collaborationMode, undefined);
  assert.equal((await cmd({ case: "setSetting", value: { id: "mode", value: "plan" } })).body.case, "accepted");
  assert.equal(flush().settings?.settings.find((s) => s.id === "mode")?.current, "plan");
  await cmd({ case: "prompt", value: { text: "plan it", delivery: 1 } });
  assert.deepEqual(rpcs.at(-1)![1].collaborationMode, { mode: "plan", settings: { model: "gpt-6.2-sol", reasoning_effort: "low", developer_instructions: null } });
});

test("a prompt queued for after the turn goes into Codex's own queue, shown from it, and runs as its own when Codex starts it", async () => {
  const queue: any[] = [];
  const { n, cmd, flush, rpcs } = rig({ rpc: (m, p) => (m === "thread/queue/add" ? (queue.push({ id: "qs1", clientUserMessageId: p.clientUserMessageId, input: p.input }), {}) : m === "thread/queue/list" ? { data: queue, nextCursor: null } : {}) });
  n("turn/started", { turn: { id: "u1" } });
  assert.equal((await cmd({ case: "prompt", value: { text: "and then this", delivery: 3 } }, "k9")).body.case, "accepted");
  assert.equal(rpcs.filter(([m]) => m === "turn/start").length, 0);
  const added = rpcs.find(([m]) => m === "thread/queue/add")![1];
  assert.deepEqual(added.input, [{ type: "text", text: "and then this", text_elements: [] }]);
  await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(flush().queue?.entries.map((e) => [e.text, e.delivery, e.client]), [["and then this", 3, "phone"]]);
  // Codex starts it once the turn ends: its message carries the id given.
  n("turn/completed", { turn: { id: "u1", status: "completed" } });
  queue.length = 0;
  n("thread/queue/changed", {});
  n("turn/started", { turn: { id: "u2" } });
  n("item/completed", { turnId: "u2", item: { type: "userMessage", id: "m2", clientId: added.clientUserMessageId, content: [{ type: "text", text: "and then this" }] } });
  await new Promise((r) => setTimeout(r, 5));
  const s = flush();
  assert.equal(s.queue?.entries.length, 0);
  const u = s.entries.find((e) => e.kind.case === "user");
  assert.ok(u?.kind.case === "user" && u.kind.value.from === 2 && u.kind.value.client === "phone" && u.kind.value.idempotencyKey === "k9");
});

test("Codex's background terminals, the session's and its subagents', are tasks; one stopped ends by itself", async () => {
  let listed: Record<string, any[]> = { [T]: [{ processId: "61", itemId: "e1", command: "npm run dev", cwd: "/w" }] };
  const { c, n, cmd, flush, rpcs } = rig({ rpc: (m, p) => (m === "thread/backgroundTerminals/list" ? { data: listed[p.threadId] ?? [] } : m === "thread/backgroundTerminals/terminate" ? ((listed = {}), { terminated: true }) : {}) });
  n("turn/started", { turn: { id: "u1" } });
  await c.lookAtTerminals();
  let s = flush();
  const t = s.children.find((x) => x.id === `bg.${T}.61`)!;
  assert.deepEqual([t.kind, t.title, t.detail, t.state?.status, t.canStop], [3, "npm run dev", "/w", 2, true]);
  assert.equal((await cmd({ case: "child", value: { childId: `bg.${T}.61`, change: 1 } })).body.case, "accepted");
  assert.deepEqual(rpcs.find(([m]) => m === "thread/backgroundTerminals/terminate")![1], { threadId: T, processId: "61" });
  s = flush();
  assert.deepEqual([s.children[0]!.state?.status, s.children[0]!.state?.stopReason, s.children[0]!.canStop], [1, 2, false]);
  // Idle with none known: Codex is not asked (but for the first look, which
  // finds those running when the bridge came).
  n("turn/completed", { turn: { id: "u1", status: "completed" } });
  const asked = rpcs.length;
  await c.lookAtTerminals();
  assert.equal(rpcs.length, asked);
});

test("Codex's commands: its own as its menu lists them, run as actions, settings, here or at the computer; its skills after", async () => {
  const own = ownCommands();
  assert.equal(own.length, 58);
  const by = (name: string) => own.find((c) => c.name === name)!;
  assert.deepEqual([by("compact").action, by("new").action, by("exit").action, by("model").setting, by("status").atComputer, by("review").atComputer], ["compact", "clear", "quit", "model", true, undefined]);
  const skills = skillCommands({ data: [{ skills: [{ name: "pdf", description: "Read PDFs", path: "/s/pdf/SKILL.md", enabled: true }, { name: "off", description: "", path: "/s/off", enabled: false }] }] });
  assert.deepEqual(skills.map((s) => [s.name, s.kind, s.path]), [["pdf", 3, "/s/pdf/SKILL.md"]]);

  const { c, cmd, flush, rpcs } = rig({ rpc: (m) => (m === "skills/list" ? { data: [{ skills: [{ name: "pdf", description: "Read PDFs", path: "/s/pdf/SKILL.md" }] }] } : {}) });
  await c.refreshSkills();
  const listed = flush().commands?.commands ?? [];
  assert.equal(listed.length, 59);
  assert.equal(listed.at(-1)!.name, "pdf");
  await cmd({ case: "prompt", value: { text: "the auth changes", command: "review", delivery: 1 } });
  assert.deepEqual(rpcs.at(-1), ["review/start", { threadId: T, target: { type: "custom", instructions: "the auth changes" } }]);
  await cmd({ case: "prompt", value: { text: "summarise it", command: "pdf", delivery: 1 } });
  assert.deepEqual(rpcs.at(-1)![1].input, [{ type: "text", text: "$pdf summarise it", text_elements: [] }, { type: "skill", name: "pdf", path: "/s/pdf/SKILL.md" }]);
  await cmd({ case: "prompt", value: { text: "/plan", delivery: 1 } });
  assert.equal(flush().settings?.settings.find((s) => s.id === "mode")?.current, "plan");
  const r = await cmd({ case: "prompt", value: { text: "/status", delivery: 1 } });
  assert.equal(r.body.case, "rejection");
  assert.equal(rpcs.filter(([m]) => m === "turn/start").length, 1, "/status is not sent to the model");
});

test("Quit types /exit into the session's terminal, only with its composer empty, and ends the session once it exits", async () => {
  const f = fakeTerminal(screen("half typed"));
  const { cmd, ends } = rig({ terminal: async () => f.t });
  const quit = () => cmd({ case: "action", value: { id: "quit" } });
  const r = await quit();
  assert.equal(r.body.case, "rejection");
  assert.match(String((r.body.value as any).message), /typed in Codex's terminal/);
  assert.deepEqual(f.typed, []);
  f.show(screen());
  assert.equal((await quit()).body.case, "accepted");
  assert.deepEqual(f.typed, ["/exit"]);
  assert.deepEqual(ends, [[1, undefined]]);
});

test("Quit with no terminal ends the session here; with several that may be its, it is refused", async () => {
  const a = rig({ terminal: async () => undefined });
  assert.equal((await a.cmd({ case: "action", value: { id: "quit" } })).body.case, "accepted");
  assert.deepEqual(a.ends, [[1, undefined]]);
  const b = rig({ terminal: async () => "several Codex terminals in this folder may show this session: do it in its own" });
  assert.equal((await b.cmd({ case: "action", value: { id: "quit" } })).body.case, "rejection");
  assert.deepEqual(b.ends, []);
});

test("New chat types /new, answers Codex's where-to-run question with this folder, and takes the next new thread in it as its own", async () => {
  const f = fakeTerminal();
  const { c, cmd } = rig({ terminal: async () => f.t });
  const done = cmd({ case: "action", value: { id: "clear" } });
  await new Promise((r) => setTimeout(r, 20));
  f.show(["  Where should the new conversation run?", "› 1. Use current Git worktree  Keep using the current working directory", "  2. Create new Git worktree", "  enter select · esc back"].join("\n"));
  assert.equal((await done).body.case, "accepted");
  assert.deepEqual(f.typed, ["/new", "enter"]);
  assert.equal(c.newChat("/elsewhere"), false);
  assert.equal(c.newChat("/w"), true);
  assert.equal(c.newChat("/w"), false, "once");
});

test("a subagent: a task with its own log, its state from its turns, stopped by interrupting its turn", async () => {
  const { n, cmd, flush, rpcs } = rig();
  n("turn/started", { turn: { id: "u1" } });
  n("item/started", { item: { type: "collabAgentToolCall", id: "c1", tool: "spawnAgent", status: "inProgress", senderThreadId: T, receiverThreadIds: ["kid-1"], prompt: "Count the files", model: "gpt-6.2-sol", agentsStates: {} } });
  n("thread/started", { thread: { id: "kid-1", parentThreadId: T, agentNickname: "Counter", agentRole: "explorer", cwd: "/w" } }, "kid-1");
  n("turn/started", { turn: { id: "k1" } }, "kid-1");
  n("item/completed", { item: { type: "userMessage", id: "m1", content: [{ type: "text", text: "Count the files" }] } }, "kid-1");
  n("item/completed", { item: { type: "commandExecution", id: "m2", command: "ls", cwd: "/w", status: "completed", exitCode: 0, aggregatedOutput: "a b" } }, "kid-1");
  let s = flush();
  const k = s.children.find((x) => x.id === "kid-1")!;
  assert.deepEqual([k.kind, k.title, k.detail, k.task, k.state?.status, k.canStop, k.hasEntries], [1, "Counter", "explorer", "Count the files", 2, true, true]);
  assert.deepEqual(s.entries.filter((e) => e.childId === "kid-1").map((e) => e.kind.case), ["user", "call", "result"]);
  assert.deepEqual(s.entries.filter((e) => !e.childId).map((e) => e.kind.case), ["call"], "of it, the session's own log has the call that spawned it");
  assert.equal((await cmd({ case: "child", value: { childId: "kid-1", change: 1 } })).body.case, "accepted");
  assert.deepEqual(rpcs.at(-1), ["turn/interrupt", { threadId: "kid-1", turnId: "k1" }]);
  n("turn/completed", { turn: { id: "k1", status: "interrupted" } }, "kid-1");
  s = flush();
  assert.deepEqual([s.children[0]!.state?.status, s.children[0]!.state?.stopReason, s.children[0]!.canStop], [1, 2, false]);
  assert.equal((await cmd({ case: "child", value: { childId: "kid-1", change: 1 } })).body.case, "rejection");
});

test("the model, effort and mode as Codex has them, set at its terminal too, show here", () => {
  const { n, flush } = rig();
  n("thread/settings/updated", { threadSettings: { model: "gpt-6.2-sol", effort: "medium", collaborationMode: { mode: "plan", settings: {} } } });
  const s = flush();
  assert.deepEqual(s.settings?.settings.map((x) => [x.id, x.current]), [["model", "gpt-6.2-sol"], ["effort", "medium"], ["mode", "plan"]]);
});

test("Yes, clear context and implement is chosen in Codex's own plan question, whose new chat then takes the session's place", async () => {
  const f = fakeTerminal(["  Implement this plan?", "› 1. Yes, implement this plan          Switch to Default and start coding", "  2. Yes, clear context and implement  Start a fresh thread", "  3. No, stay in Plan mode             Continue planning with the model"].join("\n"));
  const typedNoEnter: string[] = [];
  f.t.type = async (text, enter) => void typedNoEnter.push(`${text}${enter === false ? "" : "⏎"}`);
  const { c, n, cmd, flush } = rig({ terminal: async () => f.t });
  n("turn/started", { turn: { id: "u1" } });
  n("item/completed", { turnId: "u1", item: { type: "plan", id: "p1", text: "1. Do it" } });
  n("turn/completed", { turn: { id: "u1", status: "completed" } });
  const r = flush().requests.find((x) => x.kind.case === "planReview")!;
  f.show(screen());
  const answer = cmd({ case: "answer", value: { requestId: r.id, revision: r.revision, optionId: "fresh" } });
  assert.equal((await answer).body.case, "rejection", "refused while the terminal shows no plan question");
  f.show(["  Implement this plan?", "  2. Yes, clear context and implement  Start a fresh thread"].join("\n"));
  const ok = await cmd({ case: "answer", value: { requestId: r.id, revision: r.revision, optionId: "fresh" } });
  assert.equal(ok.body.case, "accepted");
  assert.equal(typedNoEnter[0], "2");
  assert.equal(c.newChat("/w"), true);
});

test("a plan carried out or kept from here is chosen in the terminal's own plan question when it shows one, which then closes", async () => {
  const QUESTION = ["  Implement this plan?", "› 1. Yes, implement this plan          Switch to Default and start coding", "  2. Yes, clear context and implement  Start a fresh thread", "  3. No, stay in Plan mode             Continue planning with the model"].join("\n");
  const planned = (o: Parameters<typeof rig>[0]) => {
    const r = rig(o);
    r.n("turn/started", { turn: { id: "u1" } });
    r.n("item/completed", { turnId: "u1", item: { type: "plan", id: "p1", text: "1. Do it" } });
    r.n("turn/completed", { turn: { id: "u1", status: "completed" } });
    return { ...r, req: r.flush().requests.find((x) => x.kind.case === "planReview")! };
  };
  // Implement: typed as its number; the terminal starts the turn, not the app server.
  let f = fakeTerminal(QUESTION);
  f.t.type = async (text) => void (f.typed.push(text), text === "1" && f.show(screen()));
  let p = planned({ terminal: async () => f.t });
  assert.equal((await p.cmd({ case: "answer", value: { requestId: p.req.id, revision: p.req.revision, optionId: "implement" } })).body.case, "accepted");
  assert.deepEqual(f.typed, ["1"]);
  assert.equal(p.rpcs.filter(([m]) => m === "turn/start").length, 0);
  // Words instead: the question closes with Esc, and the words go as a prompt.
  f = fakeTerminal(QUESTION);
  f.t.key = async (k) => void (f.typed.push(k), k === "escape" && f.show(screen()));
  p = planned({ terminal: async () => f.t });
  assert.equal((await p.cmd({ case: "answer", value: { requestId: p.req.id, revision: p.req.revision, reply: "smaller steps" } })).body.case, "accepted");
  assert.deepEqual(f.typed, ["escape"]);
  assert.equal((p.rpcs.find(([m]) => m === "turn/start")?.[1] as any)?.input?.[0]?.text, "smaller steps");
  // Put aside here: the terminal's question stays for the person there.
  f = fakeTerminal(QUESTION);
  p = planned({ terminal: async () => f.t });
  assert.equal((await p.cmd({ case: "answer", value: { requestId: p.req.id, revision: p.req.revision, dismiss: true } })).body.case, "accepted");
  assert.deepEqual(f.typed, []);
  // No question on the terminal: the app server starts the turn, as before.
  f = fakeTerminal(screen());
  p = planned({ terminal: async () => f.t });
  await p.cmd({ case: "answer", value: { requestId: p.req.id, revision: p.req.revision, optionId: "implement" } });
  assert.deepEqual(f.typed, []);
  assert.equal((p.rpcs.find(([m]) => m === "turn/start")?.[1] as any)?.input?.[0]?.text, "Implement the plan.");
});

test("with no terminal, New chat and clear context and implement start the new chat in Codex's server, with the session's settings, to take its place", async () => {
  const chats: NewChat[] = [];
  const startChat = async (o: NewChat) => void chats.push(o);
  // New chat: the session's model and effort, no prompt.
  let r = rig({ terminal: async () => undefined, startChat });
  assert.equal((await r.cmd({ case: "action", value: { id: "clear" } })).body.case, "accepted");
  assert.deepEqual(chats[0], { model: "gpt-6.2-sol", effort: "low" });
  assert.equal(chats.length, 1);
  assert.equal(r.c.newChat("/w"), true);
  // Clear context and implement: the plan, carried out in Default mode.
  r = rig({ terminal: async () => undefined, startChat });
  r.n("turn/started", { turn: { id: "u1" } });
  r.n("item/completed", { turnId: "u1", item: { type: "plan", id: "p1", text: "1. Do it" } });
  r.n("turn/completed", { turn: { id: "u1", status: "completed" } });
  const q = r.flush().requests.find((x) => x.kind.case === "planReview")!;
  assert.equal((await r.cmd({ case: "answer", value: { requestId: q.id, revision: q.revision, optionId: "fresh" } })).body.case, "accepted");
  assert.equal(chats[1].plan, "1. Do it");
  assert.equal(r.rpcs.filter(([m]) => m === "turn/start").length, 0, "the new chat's bridge starts its turn, not this one");
  assert.equal((chats[1].collaborationMode as any)?.mode, "default");
  assert.equal(r.c.newChat("/w"), true);
  // Codex not starting it: refused, and the next new thread is not taken.
  r = rig({ terminal: async () => undefined, startChat: async () => { throw new Error("it did not start in time"); } });
  assert.equal((await r.cmd({ case: "action", value: { id: "clear" } })).body.case, "rejection");
  assert.equal(r.c.newChat("/w"), false);
  // No way to start one: refused as before.
  r = rig({ terminal: async () => undefined });
  assert.equal((await r.cmd({ case: "action", value: { id: "clear" } })).body.case, "rejection");
});
