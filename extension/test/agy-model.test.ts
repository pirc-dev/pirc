// An Antigravity CLI conversation on the session model: its steps as the
// CLI 1.6 stores them, its terminal's screens as it shows them, and what is
// typed into that terminal for each client's command.
import { create } from "@bufbuild/protobuf";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { emptyState, reduce, SessionCommandSchema, type SessionEvent } from "@pirc/protocol/session";

import { AgySession, cleanUser, optionKind, type Terminal } from "../src/agy/model.ts";
import { choices, footer, footerModel, inputEmpty } from "../src/agy/screen.ts";
import { keepDefault } from "../src/agy/settings.ts";
import { STATUS, stepOf, TYPE, type Step } from "../src/agy/steps.ts";

// --- protobuf, as the CLI writes it -----------------------------------------------------

type F = [number, string | number | F[]];
function varint(n: number): number[] {
  const out: number[] = [];
  do {
    let b = n & 0x7f;
    n = Math.floor(n / 128);
    if (n) b |= 0x80;
    out.push(b);
  } while (n);
  return out;
}
function pb(fields: F[]): Uint8Array {
  const out: number[] = [];
  for (const [n, v] of fields) {
    if (typeof v === "number") out.push(...varint(n << 3), ...varint(v));
    else {
      const b = typeof v === "string" ? new TextEncoder().encode(v) : pb(v);
      out.push(...varint((n << 3) | 2), ...varint(b.length), ...b);
    }
  }
  return Uint8Array.from(out);
}
// The metadata every step carries, which the reader skips.
const META: F[] = [[1, 15], [4, 3], [5, [[1, [[1, 1798482277]]], [12, "27c6f846"]]]];

const user = (idx: number, text: string): Step => stepOf({ idx, step_type: TYPE.user, status: STATUS.done, step_payload: pb([...META, [19, [[2, `<USER_REQUEST>\n${text}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: now.\n</ADDITIONAL_METADATA>`], [3, [[1, text]]]]]]) });
const reply = (idx: number, status: number, text: string, thinking = "", calls: [string, string, string][] = []): Step =>
  stepOf({ idx, step_type: TYPE.reply, status, step_payload: pb([...META, [20, [...(text ? [[1, text] as F] : []), ...(thinking ? [[3, thinking] as F] : []), [6, "resp"], ...calls.map(([id, name, args]) => [7, [[1, id], [2, name], [3, args]]] as F), [12, 2]]]]) });
const tool = (idx: number, status: number, args: Record<string, string>, more: F[] = [], err?: string): Step =>
  stepOf({ idx, step_type: TYPE.tool, status, step_payload: pb([...META, [140, [...Object.entries(args).map(([k, v]) => [1, [[1, k], [2, v]]] as F), ...more]]]), error_details: err ? pb([[2, err], [3, err]]) : null });

test("a step's fields as the CLI writes them; bytes that are no message read as an empty step", () => {
  assert.equal(user(0, "hello").user, "<USER_REQUEST>\nhello\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: now.\n</ADDITIONAL_METADATA>");
  assert.equal(cleanUser(user(0, "two\nlines").user!), "two\nlines");
  const r = reply(1, STATUS.done, "Done.", "Thinking it over", [["call_1", "run_command", '{"CommandLine":"ls"}']]);
  assert.deepEqual([r.text, r.thinking, r.calls], ["Done.", "Thinking it over", [{ id: "call_1", name: "run_command", args: '{"CommandLine":"ls"}' }]]);
  const t = tool(2, STATUS.done, { CommandLine: "ls", toolSummary: "List" }, [[2, [[1, "Command exited with code 0.\n\na\nb"]]]]);
  assert.deepEqual([t.args, t.output], [{ CommandLine: "ls", toolSummary: "List" }, "Command exited with code 0.\n\na\nb"]);
  const w = stepOf({ idx: 3, step_type: TYPE.tool, status: STATUS.waiting, step_payload: pb([...META, [56, [[21, [[1, [[1, "write_file"], [2, "/w/a.txt"]]], [5, "Writing a.txt"]]]]], [140, [[1, [[1, "Path"], [2, "/w/a.txt"]]]]]]) });
  assert.deepEqual(w.waiting, { tool: "write_file", target: "/w/a.txt", text: "Writing a.txt" });
  const q = stepOf({ idx: 4, step_type: TYPE.tool, status: STATUS.waiting, step_payload: pb([...META, [56, [[22, [[1, [[1, "Tea or coffee?"], [2, [[1, "1"], [2, "Tea"]]], [2, [[1, "2"], [2, "Coffee"]]]]]]]]]]) });
  assert.deepEqual(q.waiting?.question, { text: "Tea or coffee?", options: ["Tea", "Coffee"] });
  const e = tool(5, STATUS.error, { CommandLine: "ls" }, [], "user denied permission to run command");
  assert.equal(e.error, "user denied permission to run command");
  const junk = stepOf({ idx: 6, step_type: TYPE.reply, status: STATUS.done, step_payload: Uint8Array.from([0xff, 0xff, 0xff]) });
  assert.deepEqual([junk.text, junk.calls], ["", []]);
});

// --- the terminal, as the CLI 1.6 shows it --------------------------------------------------

const RULE = "─".repeat(160);
const screen = (body: string[], input = ">", foot = "? for shortcuts                                       Gemini Helium · low") => [...body, RULE, input, RULE, foot].join("\n");
const APPROVAL = [
  "● Ran (ls -la) (ctrl+o to expand)",
  "Command",
  RULE,
  "Requesting permission for:",
  "   ls -la",
  "Run this command?",
  "> 1. Yes, run command",
  "  2. Yes, and always allow in this conversation for commands that start with 'ls'",
  "  3. Yes, and always allow for commands that start with 'ls' (Persist to settings.json)",
  "  4. No, cancel",
  "  ↑/↓ Navigate · tab Amend · ctrl+g edit/expand command",
  "esc to cancel                                              Gemini Helium · low · ⚑ 1 needs you · alt+[ agents",
].join("\n");
const QUESTION = ["? Which colour do you prefer?", "Question", RULE, "Question 1/1: Which colour do you prefer?", "> 1. Red", "  2. Blue", "  3. Write-in...", "  ↑/↓ Navigate · enter Select · esc Skip", "esc to cancel                    auto · Gemini Helium · low · ⚑ 1 needs you"].join("\n");

test("the terminal: its choices, whether a turn runs, and whether anything is typed", () => {
  assert.deepEqual(choices(APPROVAL).map((c) => c.key + c.label.slice(0, 11)), ["1Yes, run co", "2Yes, and al", "3Yes, and al", "4No, cancel"]);
  assert.deepEqual(choices(QUESTION).map((c) => c.label), ["Red", "Blue", "Write-in..."]);
  // A numbered list in a reply is no prompt.
  assert.deepEqual(choices(screen(["  1. Divisible by 2? No", "  2. Divisible by 3? No"])), []);
  assert.equal(footer(APPROVAL), "working");
  assert.equal(footer(screen([])), "idle");
  assert.equal(inputEmpty(screen([])), true);
  assert.equal(inputEmpty(screen([], "> Auto mode: edits & safe commands auto-approved (shift+tab to cycle)")), true);
  assert.equal(inputEmpty(screen([], "> Plan mode: research & plan only (shift+tab to cycle)")), true);
  assert.equal(inputEmpty(screen([], "> half typed")), false);
  assert.deepEqual([optionKind("Yes, run command"), optionKind("Yes, and always allow in this conversation for x"), optionKind("Yes, and always allow (Persist to settings.json)"), optionKind("No, cancel")], [1, 2, 3, 6]);
});

// --- the session ---------------------------------------------------------------------------

function rig(steps: Step[] = []) {
  const sent: SessionEvent[] = [];
  const typed: string[] = [];
  let shown = screen([]);
  let t = 1_800_000_000_000;
  const term: Terminal = {
    screen: async () => shown,
    type: async (x, now) => void typed.push(`type${now ? "!" : ""}:${x}`),
    key: async (k) => void typed.push(`key:${k}`),
  };
  const a = new AgySession({ version: "1.2.3", emit: (b) => sent.push(...b), terminal: term, now: () => (t += 7), quietMs: 0 });
  a.start({ id: "c0ffee00-0000-4000-8000-000000000000", folder: "/w", model: "gemini-helium-low" }, steps, [{ id: "gemini-helium-low", name: "Gemini Helium (Low)" }, { id: "gemini-4-hydrogen-low", name: "Gemini Hydrogen (Low)" }]);
  const cmd = (body: any) => a.model.command(create(SessionCommandSchema, { idempotencyKey: String(Math.random()), body }), "phone");
  const flush = () => {
    a.model.flush();
    return reduce(emptyState(), sent);
  };
  const tick = () => new Promise((r) => setTimeout(r, 5));
  return { a, cmd, flush, typed, tick, show: (s: string) => void (shown = s) };
}

test("the conversation as found: its history, the model, and idle", () => {
  const { flush } = rig([user(0, "hi"), reply(1, STATUS.done, "hello", "greeting back")]);
  const s = flush();
  assert.deepEqual(s.entries.map((e) => e.kind.case), ["user", "agent"]);
  assert.equal((s.entries[0]!.kind.value as any).text, "hi");
  assert.deepEqual((s.entries[1]!.kind.value as any).blocks.map((b: any) => [b.kind, b.text]), [[2, "greeting back"], [1, "hello"]]);
  assert.equal(s.info?.modelLabel, "Gemini Helium (Low)");
  assert.equal(s.info?.state?.status, 1);
  assert.equal(s.info?.agent?.id, "agy");
});

test("a prompt from a client is typed whole, and its step is the client's; a reply streams as the store grows", async () => {
  const { a, cmd, flush, typed } = rig();
  const r = await cmd({ case: "prompt", value: { text: "two\nlines", delivery: 1 } });
  assert.equal(r.body.case, "accepted");
  assert.deepEqual(typed, ["type:two\nlines"]);
  a.steps([user(0, "two\nlines")]);
  let s = flush();
  assert.equal((s.entries[0]!.kind.value as any).from, 2);
  assert.equal(s.info?.state?.status, 2);
  a.steps([reply(1, STATUS.generating, "Clouds", "Think")]);
  a.steps([reply(1, STATUS.generating, "Clouds form", "Thinking")]);
  s = flush();
  assert.deepEqual((s.live?.replies[0]?.kind.value as any).blocks.map((b: any) => b.text), ["Thinking", "Clouds form"]);
  a.steps([reply(1, STATUS.done, "Clouds form when air cools.", "Thinking")]);
  a.turnEnded();
  s = flush();
  assert.equal(s.live?.replies.length ?? 0, 0);
  assert.deepEqual((s.entries[1]!.kind.value as any).blocks.map((b: any) => b.text), ["Thinking", "Clouds form when air cools."]);
  assert.equal(s.info?.state?.status, 1);
  assert.equal(s.info?.notice?.kind, 1);
});

test("nothing is typed while a choice shows or the person has typed something; mid-turn a prompt is queued, or steered with Alt+M", async () => {
  const { a, cmd, flush, typed, show } = rig();
  const why = async (body: any) => String(((await cmd(body)).body.value as any)?.message ?? "");
  show(screen([], "> half typed"));
  assert.match(await why({ case: "prompt", value: { text: "x", delivery: 1 } }), /typed in Antigravity's terminal/);
  show(APPROVAL);
  assert.equal((await cmd({ case: "prompt", value: { text: "x", delivery: 1 } })).body.case, "rejection");
  show(screen([]));
  // Esc while idle would start the CLI's rewind.
  assert.match(await why({ case: "action", value: { id: "stop" } }), /nothing is running/);
  assert.deepEqual(typed, []);
  a.steps([user(0, "go")]);
  show(screen([], ">", "esc to cancel                         Gemini Helium · low"));
  assert.equal((await cmd({ case: "prompt", value: { text: "after it", delivery: 3 } })).body.case, "accepted");
  assert.equal((await cmd({ case: "prompt", value: { text: "now", delivery: 2 } })).body.case, "accepted");
  assert.match(await why({ case: "prompt", value: { text: "x", delivery: 4 } }), /now, into the turn under way, or after it/);
  assert.deepEqual(typed, ["type:after it", "type!:now"]);
  let s = flush();
  assert.deepEqual(s.queue?.entries.map((e) => [e.text, e.delivery, e.client]), [["after it", 3, "phone"], ["now", 2, "phone"]]);
  assert.equal(s.queue?.complete, false);
  a.steps([reply(1, STATUS.done, "went"), user(2, "now")]);
  s = flush();
  assert.deepEqual(s.queue?.entries.map((e) => e.text), ["after it"]);
  const u = s.entries.find((e) => e.id.endsWith(".u2"))!.kind.value as any;
  assert.deepEqual([u.from, u.delivery, u.client], [2, 2, "phone"]);
  // One typed at the computer meanwhile is the person's, not the client's.
  a.steps([reply(3, STATUS.done, "ok"), user(4, "something else")]);
  s = flush();
  assert.equal((s.entries.find((e) => e.id.endsWith(".u4"))!.kind.value as any).from, 1);
  assert.deepEqual(s.queue?.entries.map((e) => e.text), ["after it"]);
  // What waited in the CLI's queue goes as one message, a line apart: a part each.
  show(screen([], ">", "esc to cancel                         Gemini Helium · low"));
  await cmd({ case: "prompt", value: { text: "two\nlines", delivery: 3 } });
  a.steps([reply(5, STATUS.done, "ok"), user(6, "after it\nmine at the computer\ntwo\nlines")]);
  s = flush();
  const parts = s.entries.filter((e) => /\.u6(\.\d)?$/.test(e.id)).map((e) => [(e.kind.value as any).text, (e.kind.value as any).from]);
  assert.deepEqual(parts, [["after it", 2], ["mine at the computer", 1], ["two\nlines", 2]]);
  assert.deepEqual(s.queue?.entries ?? [], []);
});

test("a tool call runs and ends with its output; a command's exit code is read from it", () => {
  const { a, flush } = rig([user(0, "list")]);
  a.steps([reply(1, STATUS.done, "", "", [["c1", "run_command", '{"CommandLine":"ls","toolSummary":"List files"}']])]);
  let s = flush();
  const call = s.entries.find((e) => e.kind.case === "call")!;
  assert.deepEqual([(call.kind.value as any).name, (call.kind.value as any).kind, (call.kind.value as any).summary], ["run_command", 6, "ls"]);
  assert.ok(s.live?.tools[call.id]);
  a.steps([tool(2, STATUS.done, { CommandLine: "ls" }, [[2, [[1, "Command exited with code 2.\n\nno such file"]]]])]);
  s = flush();
  const res = s.entries.find((e) => e.kind.case === "result")!;
  assert.deepEqual([(res.kind.value as any).callId, (res.kind.value as any).status, (res.kind.value as any).exitCode], [call.id, 4, 2]);
  assert.equal(s.live?.tools[call.id], undefined);
});

test("an approval: its choices from the terminal, answered by number; a refusal ends the turn as stopped", async () => {
  const { a, cmd, flush, typed, show, tick } = rig([user(0, "run ls")]);
  a.steps([reply(1, STATUS.done, "", "", [["c1", "run_command", '{"CommandLine":"ls -la"}']])]);
  show(APPROVAL);
  a.steps([stepOf({ idx: 2, step_type: TYPE.tool, status: STATUS.waiting, step_payload: pb([...META, [56, [[21, [[1, [[1, "command"], [2, "ls -la"]]], [5, "List directory contents"]]]]], [140, [[1, [[1, "CommandLine"], [2, "ls -la"]]]]]]) })]);
  await tick();
  let s = flush();
  const r = s.requests[0]!;
  assert.equal(r.title, "Allow Antigravity to run a command?");
  assert.deepEqual((r.kind.value as any).options.map((o: any) => [o.id, o.kind]), [["1", 1], ["2", 2], ["3", 3], ["4", 6]]);
  assert.equal((r.kind.value as any).target, "ls -la");
  assert.equal(s.info?.state?.status, 3);
  assert.equal((await cmd({ case: "answer", value: { requestId: r.id, revision: r.revision, optionId: "4" } })).body.case, "accepted");
  assert.deepEqual(typed, ["key:4"]);
  show(screen(["  ⎿  Interrupted · What should Antigravity CLI do instead?"]));
  a.steps([tool(2, STATUS.error, { CommandLine: "ls -la" }, [], "permission check failed: user denied permission to run command")]);
  s = flush();
  assert.equal(s.requests.length, 0);
  // No Stop hook runs on a refusal: the screen says the turn ended.
  await a.tick();
  await a.tick();
  s = flush();
  assert.deepEqual([s.info?.state?.status, s.info?.state?.stopReason], [1, 2]);
});

test("an approval recorded before the terminal draws it: the screen is read again until its choices show", async () => {
  const { a, flush, show } = rig([user(0, "run ls")]);
  a.steps([reply(1, STATUS.done, "", "", [["c1", "run_command", '{"CommandLine":"ls -la"}']])]);
  // The step waits; the dialog is not on the screen yet.
  a.steps([stepOf({ idx: 2, step_type: TYPE.tool, status: STATUS.waiting, step_payload: pb([...META, [56, [[21, [[1, [[1, "command"], [2, "ls -la"]]], [5, "List directory contents"]]]]], [140, [[1, [[1, "CommandLine"], [2, "ls -la"]]]]]]) })]);
  await new Promise((r) => setTimeout(r, 40));
  show(APPROVAL);
  await new Promise((r) => setTimeout(r, 400));
  const r = flush().requests[0]!;
  assert.equal(r.atComputer, false);
  assert.deepEqual((r.kind.value as any).options.map((o: any) => o.id), ["1", "2", "3", "4"]);
});

test("an answer is refused once the terminal no longer shows its question", async () => {
  const { a, cmd, flush, typed, show, tick } = rig([user(0, "q")]);
  a.steps([reply(1, STATUS.done, "", "", [["c1", "ask_question", '{"questions":[{"is_multi_select":false,"options":["Red","Blue"],"question":"Which colour do you prefer?"}]}']])]);
  show(QUESTION);
  a.steps([stepOf({ idx: 2, step_type: TYPE.tool, status: STATUS.waiting, step_payload: pb([...META, [56, [[22, [[1, [[1, "Which colour do you prefer?"]]]]]]]]) })]);
  await tick();
  const r = flush().requests[0]!;
  const q = (r.kind.value as any).questions[0];
  assert.deepEqual([q.text, q.options.map((o: any) => o.label), q.other], ["Which colour do you prefer?", ["Red", "Blue"], true]);
  // Answered at the computer meanwhile.
  show(screen([]));
  assert.equal((await cmd({ case: "answer", value: { requestId: r.id, revision: r.revision, fields: [{ questionId: "q0", optionIds: ["2"] }] } })).body.case, "rejection");
  // A written answer picks Write-in, then types it.
  show(QUESTION);
  assert.equal((await cmd({ case: "answer", value: { requestId: r.id, revision: r.revision, fields: [{ questionId: "q0", text: "green" }] } })).body.case, "accepted");
  assert.deepEqual(typed, ["key:3", "type:green"]);
});

test("stop sends Esc only while the terminal shows a turn running; the model goes by /model", async () => {
  const { a, cmd, flush, typed, show } = rig([user(0, "go")]);
  a.steps([user(1, "again")]);
  show(screen([], ">", "esc to cancel                         Gemini Helium · low"));
  assert.equal((await cmd({ case: "action", value: { id: "stop" } })).body.case, "accepted");
  assert.deepEqual(typed, ["key:escape"]);
  a.steps([reply(2, STATUS.cancelled, "Half a rep")]);
  show(screen([]));
  await a.tick();
  await a.tick();
  let s = flush();
  assert.deepEqual([s.info?.state?.status, s.info?.state?.stopReason], [1, 2]);
  assert.equal((s.entries.at(-1)!.kind.value as any).stopReason, 3);
  assert.equal((await cmd({ case: "setSetting", value: { id: "model", value: "gemini-4-hydrogen-low" } })).body.case, "accepted");
  assert.equal(typed.at(-1), "type:/model gemini-4-hydrogen-low");
  s = flush();
  assert.equal(s.info?.modelLabel, "Gemini Hydrogen (Low)");
  assert.equal((await cmd({ case: "setSetting", value: { id: "model", value: "no-such" } })).body.case, "rejection");
});

test("with no terminal to type into, the conversation is followed and commands are refused saying why", async () => {
  const sent: SessionEvent[] = [];
  const a = new AgySession({ version: "1", emit: (b) => sent.push(...b), noTerminal: "run it in Rex, tmux or herdr" });
  a.start({ id: "c0ffee00-0000-4000-8000-000000000001", folder: "/w" }, [user(0, "hi")], []);
  const r = await a.model.command(create(SessionCommandSchema, { body: { case: "prompt", value: { text: "x", delivery: 1 } } }), "phone");
  assert.match(String((r.body.value as any).message), /Rex, tmux or herdr/);
});

test("a rewind writes the same step index again: what follows is new", () => {
  const { a, flush } = rig([user(0, "one"), reply(1, STATUS.done, "1")]);
  a.steps([user(0, "uno")]);
  a.steps([reply(1, STATUS.done, "un")]);
  const s = flush();
  assert.deepEqual(s.entries.map((e) => (e.kind.value as any).text ?? (e.kind.value as any).blocks?.[0]?.text), ["one", "1", "uno", "un"]);
});

test("the CLI's default model is put back after /model saves another", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agy-settings-"));
  const path = join(dir, "settings.json");
  writeFileSync(path, JSON.stringify({ trustedWorkspaces: ["/w"] }));
  await keepDefault(path, async () => writeFileSync(path, JSON.stringify({ trustedWorkspaces: ["/w"], model: "Gemini Hydrogen (Low)" })), 1000);
  await new Promise((r) => setTimeout(r, 300));
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { trustedWorkspaces: ["/w"] });
  writeFileSync(path, JSON.stringify({ model: "Gemini Neon (High)" }));
  await keepDefault(path, async () => writeFileSync(path, JSON.stringify({ model: "Gemini Helium (Low)" })), 1000);
  await new Promise((r) => setTimeout(r, 300));
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { model: "Gemini Neon (High)" });
});

test("a CLI with no conversation yet: a session with no past ID takes its first prompt, then follows the conversation it made", async () => {
  const sent: SessionEvent[] = [];
  const typed: string[] = [];
  const kept: Record<string, unknown> = {};
  const term: Terminal = { screen: async () => screen([]), type: async (x) => void typed.push(x), key: async () => {} };
  const a = new AgySession({ version: "1", emit: (b) => sent.push(...b), terminal: term, quietMs: 0, marks: { read: () => undefined, write: (id, m) => void (kept[id] = m) } });
  a.start({ id: "5e551011-0000-4000-8000-000000000000", folder: "/w", pending: true }, [], []);
  let s = reduce(emptyState(), (a.model.flush(), sent));
  assert.deepEqual([s.info?.sessionId, s.info?.pastId, s.entries.length], ["5e551011-0000-4000-8000-000000000000", "", 0]);
  const cmd = (body: any) => a.model.command(create(SessionCommandSchema, { idempotencyKey: String(Math.random()), body }), "phone");
  assert.equal((await cmd({ case: "action", value: { id: "pin" } })).body.case, "accepted");
  assert.deepEqual(kept, {});
  assert.equal((await cmd({ case: "prompt", value: { text: "first", delivery: 1 } })).body.case, "accepted");
  assert.deepEqual(typed, ["first"]);
  a.conversationIs("c0ffee00-0000-4000-8000-0000000000aa");
  a.steps([user(0, "first"), reply(1, STATUS.done, "ok")]);
  a.turnEnded();
  s = reduce(emptyState(), (a.model.flush(), sent));
  assert.deepEqual([s.info?.sessionId, s.info?.pastId], ["5e551011-0000-4000-8000-000000000000", "c0ffee00-0000-4000-8000-0000000000aa"]);
  assert.deepEqual(s.entries.map((e) => e.kind.case), ["user", "agent"]);
  assert.equal((s.entries[0]!.kind.value as any).from, 2);
  // What was set before the conversation is kept under it.
  assert.ok((kept["c0ffee00-0000-4000-8000-0000000000aa"] as any)?.pinned > 0);
});

test("the model in use is read from the terminal's footer while no turn runs, before any reply names it", async () => {
  const names = ["Gemini Helium (Low)", "Gemini Neon (High)", "Gemini Neon (Low)"];
  assert.equal(footerModel(screen([], ">", "? for shortcuts                       auto · Gemini Neon · high"), names), "Gemini Neon (High)");
  assert.equal(footerModel(screen([], ">", "? for shortcuts                       Gemini Helium · low"), names), "Gemini Helium (Low)");
  assert.equal(footerModel(screen([], ">", "? for shortcuts"), names), undefined);
  const sent: SessionEvent[] = [];
  let shown = screen([], ">", "? for shortcuts                       auto · Gemini Neon · high");
  const a = new AgySession({ version: "1", emit: (b) => sent.push(...b), terminal: { screen: async () => shown, type: async () => {}, key: async () => {} }, quietMs: 0 });
  a.start({ id: "5e551011-0000-4000-8000-000000000001", folder: "/w", pending: true }, [], [{ id: "gemini-helium-low", name: "Gemini Helium (Low)" }, { id: "gemini-4-neon-high", name: "Gemini Neon (High)" }]);
  await a.tick();
  let s = reduce(emptyState(), (a.model.flush(), sent));
  assert.equal(s.info?.modelLabel, "Gemini Neon (High)");
  assert.equal(s.settings?.settings.find((x) => x.id === "model")?.current, "gemini-4-neon-high");
  // Changed with /model in the terminal.
  shown = screen([], ">", "? for shortcuts                       Gemini Helium · low");
  await a.tick();
  s = reduce(emptyState(), (a.model.flush(), sent));
  assert.equal(s.info?.modelLabel, "Gemini Neon (High)", "read again only after a while");
});

test("a question that takes several: its boxes ticked as asked by number, then Enter", async () => {
  const box = (ticks: Set<string>) =>
    ["? Which fruits do you like?", RULE, "Question 1/1: Which fruits do you like?", ...["apple", "pear", "fig"].map((f, i) => `${i ? "  " : "> "}${i + 1}. [${ticks.has(String(i + 1)) ? "x" : " "}] ${f}`), "  4. Write-in...", "  ↑/↓ Navigate · space Toggle · enter Submit · esc Skip", "esc to cancel   auto · Gemini Helium · low"].join("\n");
  // Ticked at the computer already: pear.
  const ticks = new Set(["2"]);
  const keys: string[] = [];
  const sent: SessionEvent[] = [];
  const term: Terminal = { screen: async () => box(ticks), type: async () => {}, key: async (k) => { keys.push(k); if (/^\d$/.test(k)) ticks.has(k) ? ticks.delete(k) : ticks.add(k); } };
  const a = new AgySession({ version: "1", emit: (b) => sent.push(...b), terminal: term, quietMs: 0 });
  a.start({ id: "c0ffee00-0000-4000-8000-0000000000bb", folder: "/w" }, [user(0, "q")], []);
  a.steps([reply(1, STATUS.done, "", "", [["c1", "ask_question", '{"questions":[{"is_multi_select":true,"options":["apple","pear","fig"],"question":"Which fruits do you like?"}]}']])]);
  a.steps([stepOf({ idx: 2, step_type: TYPE.tool, status: STATUS.waiting, step_payload: pb([...META, [56, [[22, [[1, [[1, "Which fruits do you like?"]]]]]]]]) })]);
  await new Promise((r) => setTimeout(r, 5));
  a.model.flush();
  const r = reduce(emptyState(), sent).requests[0]!;
  const q = (r.kind.value as any).questions[0];
  assert.deepEqual([r.atComputer, q.kind, q.other, q.options.map((o: any) => o.label)], [false, 5, false, ["apple", "pear", "fig"]]);
  const answer = (optionIds: string[], text = "") => a.model.command(create(SessionCommandSchema, { idempotencyKey: String(Math.random()), body: { case: "answer", value: { requestId: r.id, revision: r.revision, fields: [{ questionId: "q0", optionIds, text }] } } }), "phone");
  assert.equal((await answer([], "kiwi")).body.case, "rejection");
  assert.equal((await answer(["1", "3"])).body.case, "accepted");
  assert.deepEqual(keys, ["1", "2", "3", "enter"]);
  assert.deepEqual([...ticks].sort(), ["1", "3"]);
});
