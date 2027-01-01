// An Antigravity CLI conversation on the session model: its steps as the
// CLI 1.6 stores them, its terminal's screens as it shows them, and what is
// typed into that terminal for each client's command.
import { create } from "@bufbuild/protobuf";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { conversation, emptyState, reduce, SessionCommandSchema, type SessionEvent } from "@pirc/protocol/session";

import { AgySession, cleanUser, optionKind, type Terminal } from "../src/agy/model.ts";
import { cursorLine, panelShown, rows, spawnedOf } from "../src/agy/agents.ts";
import { ownConversation } from "../src/agy/held.ts";
import { agyCommands, skillOf } from "../src/agy/commands.ts";
import { heldIn } from "../src/agy/held.ts";
import { choices, footer, footerMode, footerModel, inputEmpty, MODES } from "../src/agy/screen.ts";
import { keepDefault } from "../src/agy/settings.ts";
import { genUsage, STATUS, stepOf, TYPE, type Step } from "../src/agy/steps.ts";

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

function rig(steps: Step[] = [], more: Partial<ConstructorParameters<typeof AgySession>[0]> = {}) {
  const sent: SessionEvent[] = [];
  const typed: string[] = [];
  let shown = screen([]);
  let t = 1_800_000_000_000;
  const term: Terminal = {
    screen: async () => shown,
    type: async (x, now) => void typed.push(`type${now ? "!" : ""}:${x}`),
    key: async (k) => void typed.push(`key:${k}`),
  };
  const cmds = agyCommands(mkdtempSync(join(tmpdir(), "agy-home-")));
  const a = new AgySession({ version: "1.2.3", emit: (b) => sent.push(...b), terminal: term, now: () => (t += 7), quietMs: 0, commands: () => cmds, ...more });
  a.start({ id: "c0ffee00-0000-4000-8000-000000000000", folder: "/w", model: "gemini-helium-low" }, steps, [{ id: "gemini-helium-low", name: "Gemini Helium (Low)" }, { id: "gemini-4-hydrogen-low", name: "Gemini Hydrogen (Low)" }]);
  const cmd = (body: any) => a.model.command(create(SessionCommandSchema, { idempotencyKey: String(Math.random()), body }), "phone");
  const flush = () => {
    a.model.flush();
    return reduce(emptyState(), sent);
  };
  const tick = () => new Promise((r) => setTimeout(r, 5));
  return { a, cmd, flush, typed, tick, show: (s: string) => void (shown = s) };
}

test("Rewind: the CLI's /rewind picker, Up once per prompt back from the end, checked by its words, then Enter and the CLI's input emptied; the log moves back to before the prompt", async () => {
  const run = async (listed: string[]) => {
    const keys: string[] = [];
    let picker = false;
    let cursor = listed.length;
    const draw = () =>
      picker
        ? screen(["Rewind Conversation", ...listed.flatMap((p, i) => [`${i === cursor ? ">" : " "} ${p}`, "    (just now)"]), `${cursor === listed.length ? ">" : " "} (current)`, "Keyboard: ↑/↓ navigate  enter select  esc cancel"])
        : screen([]);
    const term: Terminal = {
      screen: async () => draw(),
      type: async (x) => void (keys.push(`type:${x}`), x === "/rewind" && ((picker = true), (cursor = listed.length))),
      key: async (k) => {
        keys.push(k);
        if (k === "up") cursor = Math.max(0, cursor - 1);
        if (k === "enter" || k === "escape") picker = false;
      },
    };
    const sent: SessionEvent[] = [];
    const a = new AgySession({ version: "1", emit: (b) => sent.push(...b), terminal: term, quietMs: 0 });
    a.start({ id: "c0ffee00-0000-4000-8000-000000000000", folder: "/w", model: "m" }, [user(0, "one"), reply(1, STATUS.done, "One."), user(2, "two"), reply(3, STATUS.done, "Two."), user(4, "three"), reply(5, STATUS.done, "Three.")], [{ id: "m", name: "M" }]);
    const flush = () => (a.model.flush(), reduce(emptyState(), sent));
    const two = conversation(flush()).entries.find((e) => e.kind.case === "user" && e.kind.value.text === "two")!;
    const r = await a.model.command(create(SessionCommandSchema, { idempotencyKey: "k", body: { case: "action", value: { id: "rewind", entryId: two.id } } }), "phone");
    const left = conversation(flush()).entries.flatMap((e) => (e.kind.case === "user" ? [e.kind.value.text] : []));
    return { r: r.body.case, keys, left };
  };
  assert.deepEqual(await run(["one", "two", "three"]), { r: "accepted", keys: ["type:/rewind", "up", "up", "enter", "clear"], left: ["one"] });
  // The picker lists something else there: closed, nothing rewound.
  assert.deepEqual(await run(["one", "other", "three"]), { r: "rejection", keys: ["type:/rewind", "up", "up", "escape"], left: ["one", "two", "three"] });
});

test("Copy last reply: a client that asks gets the latest reply's text; with none, it is refused", async () => {
  const copy = async (cmd: (b: any) => Promise<any>) => {
    const r = await cmd({ case: "action", value: { id: "copy" } });
    return r.body.case === "accepted" ? r.body.value.text : `refused ${r.body.case}`;
  };
  assert.match(await copy(rig().cmd), /^refused/);
  assert.equal(await copy(rig([user(0, "hi"), reply(1, STATUS.done, "hello", "greeting back")]).cmd), "hello");
});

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
  const text = (e: any) => (e.kind.value as any).text ?? (e.kind.value as any).blocks?.[0]?.text;
  assert.deepEqual(s.entries.map(text), ["one", "1", "uno", "un"]);
  // The conversation now is the new branch alone.
  assert.deepEqual(conversation(s).entries.map(text), ["uno", "un"]);
});

test("entries carry the time the CLI wrote each step, not when the bridge read it", () => {
  const { flush } = rig([user(0, "one"), reply(1, STATUS.done, "1")]);
  assert.deepEqual(flush().entries.map((e) => e.at), [1798482277000n, 1798482277000n]);
});

test("a rewind in the terminal takes the rewound turns off the conversation at once; what follows branches from before them", () => {
  const { a, flush } = rig([user(0, "one"), reply(1, STATUS.done, "1"), user(2, "two"), reply(3, STATUS.done, "2")]);
  const text = (e: any) => (e.kind.value as any).text ?? (e.kind.value as any).blocks?.[0]?.text;
  a.rewoundTo(2);
  assert.deepEqual(conversation(flush()).entries.map(text), ["one", "1"]);
  a.steps([user(2, "three")]);
  a.steps([reply(3, STATUS.done, "3")]);
  const s = flush();
  assert.deepEqual(conversation(s).entries.map(text), ["one", "1", "three", "3"]);
  assert.ok(s.entries.some((e) => text(e) === "two"), "the rewound turn is kept, off the branch");
  // Steps it never had: nothing moves.
  a.rewoundTo(9);
  assert.deepEqual(conversation(flush()).entries.map(text), ["one", "1", "three", "3"]);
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

test("quit, clear, compact and rename type the CLI's own command, only while nothing runs and nothing is typed", async () => {
  const { a, cmd, flush, typed, show } = rig([user(0, "hi"), reply(1, STATUS.done, "hello")]);
  let s = flush();
  const offered = (id: string) => s.actions?.actions.find((x) => x.id === id);
  for (const id of ["quit", "clear", "compact", "rename"]) assert.equal(offered(id)?.available, true, id);
  assert.deepEqual(offered("rename")?.takes, [2]);
  assert.equal((await cmd({ case: "action", value: { id: "rename", text: "worms" } })).body.case, "accepted");
  assert.equal((await cmd({ case: "action", value: { id: "compact" } })).body.case, "accepted");
  assert.equal((await cmd({ case: "action", value: { id: "clear" } })).body.case, "accepted");
  assert.equal((await cmd({ case: "action", value: { id: "quit" } })).body.case, "accepted");
  assert.deepEqual(typed, ["type:/rename worms", "type:/compact", "type:/clear", "type:/exit"]);
  s = flush();
  assert.equal(s.info?.name, "worms");
  // Cleared from here: the session ends as cleared, whatever the next one holds.
  assert.equal(a.endingAs(true), 2);
  // Something half typed at the computer: nothing is typed over it.
  show(screen([], "> half a thought"));
  assert.equal((await cmd({ case: "action", value: { id: "quit" } })).body.case, "rejection");
  assert.equal((await cmd({ case: "action", value: { id: "rename", text: "a\nb" } })).body.case, "rejection");
  // During a turn: not offered.
  show(screen([]));
  a.steps([user(2, "again")]);
  s = flush();
  assert.equal(offered("quit")?.available, false);
  assert.equal(offered("quit")?.unavailableReason, "stop the turn first");
  assert.equal(typed.length, 4);
});

test("a rename during a turn: the session takes the name at once, and /rename is typed once the turn ends and nothing is typed at the computer", async () => {
  const { a, cmd, flush, typed, tick, show } = rig([user(0, "hi"), reply(1, STATUS.done, "hello")]);
  show(screen([]));
  a.steps([user(2, "again")]);
  let s = flush();
  assert.equal(s.actions?.actions.find((x) => x.id === "rename")?.available, true);
  assert.equal(s.actions?.actions.find((x) => x.id === "compact")?.available, false);
  assert.equal((await cmd({ case: "action", value: { id: "rename", text: "first" } })).body.case, "accepted");
  assert.equal((await cmd({ case: "action", value: { id: "rename", text: "worms" } })).body.case, "accepted");
  s = flush();
  assert.equal(s.info?.name, "worms");
  assert.deepEqual(typed, []);
  // Something half typed at the computer as the turn ends: kept until it goes.
  show(screen([], "> half a thought"));
  a.turnEnded();
  await tick();
  await a.tick();
  await tick();
  assert.deepEqual(typed, []);
  show(screen([]));
  await a.tick();
  await tick();
  assert.deepEqual(typed, ["type:/rename worms"]);
  await a.tick();
  await tick();
  assert.deepEqual(typed, ["type:/rename worms"], "typed once");
});

test("nothing is typed once the CLI holds another conversation (a /clear not seen yet): refused as gone, for pircd to send to the session in its place; a clear from here looks for its conversation at once", async () => {
  let holds = true;
  let switching = 0;
  const { cmd, typed } = rig([user(0, "hi"), reply(1, STATUS.done, "hello")], { holdsCli: async () => holds, switching: () => void switching++ });
  assert.equal((await cmd({ case: "action", value: { id: "clear" } })).body.case, "accepted");
  assert.equal(switching, 1);
  holds = false;
  for (const body of [{ case: "action", value: { id: "rename", text: "worms" } }, { case: "prompt", value: { text: "hi" } }, { case: "setSetting", value: { id: "model", value: "gemini-4-hydrogen-low" } }]) {
    const r = await cmd(body);
    assert.equal(r.body.case, "rejection", body.case);
    assert.equal(r.body.value.code, 4, body.case);
  }
  assert.deepEqual(typed, ["type:/clear"]);
});

test("another conversation in this one's place: resumed when it holds a prompt, cleared when it does not, forked when /fork was typed here", async () => {
  const { a, cmd } = rig([user(0, "hi"), reply(1, STATUS.done, "hello")]);
  assert.equal(a.endingAs(true), 3);
  assert.equal(a.endingAs(false), 2);
  assert.equal((await cmd({ case: "prompt", value: { text: "", command: "fork", delivery: 1 } })).body.case, "accepted");
  assert.equal(a.endingAs(true), 6);
  assert.equal(heldIn("p123\nf31\nn/Users/x/.gemini/antigravity-cli/presence/3d682518-f232-43b9-901f-9cea2a2b8045.lock\nf13\nn/Users/x/.gemini/antigravity-cli/conversations/3d682518-f232-43b9-901f-9cea2a2b8045.db\n"), "3d682518-f232-43b9-901f-9cea2a2b8045");
  assert.equal(heldIn("p123\nf13\nn/tmp/x\n"), undefined);
});

test("the mode: read from the idle footer, and set by Shift+Tab as many times as it takes, checked after", async () => {
  const foot = (m: string) => screen([], ">", `? for shortcuts                       ${m ? `${m} · ` : ""}Gemini Neon · high`);
  assert.equal(footerMode(foot("auto")), "auto");
  assert.equal(footerMode(foot("plan")), "plan");
  assert.equal(footerMode(foot("accept-edits")), "accept-edits");
  assert.equal(footerMode(foot("")), "default");
  assert.equal(footerMode(screen([], ">", "? for shortcuts")), undefined);
  assert.equal(footerMode(screen([], ">", "esc to cancel                    auto · Gemini Neon · high")), undefined);
  let at = 0;
  const keys: string[] = [];
  const sent: SessionEvent[] = [];
  const name = (i: number) => (MODES[i] === "default" ? "" : MODES[i]!);
  const a = new AgySession({
    version: "1", emit: (b) => sent.push(...b), quietMs: 0,
    terminal: { screen: async () => foot(name(at)), type: async () => {}, key: async (k) => void (keys.push(k), k === "btab" && (at = (at + 1) % MODES.length)) },
  });
  a.start({ id: "5e551011-0000-4000-8000-000000000002", folder: "/w" }, [], [{ id: "gemini-4-neon-high", name: "Gemini Neon (High)" }]);
  await a.tick();
  let s = reduce(emptyState(), (a.model.flush(), sent));
  assert.equal(s.settings?.settings.find((x) => x.id === "mode")?.current, "auto");
  const set = (value: string) => a.model.command(create(SessionCommandSchema, { idempotencyKey: String(Math.random()), body: { case: "setSetting", value: { id: "mode", value } } }), "phone");
  assert.equal((await set("accept-edits")).body.case, "accepted");
  assert.deepEqual(keys, ["btab", "btab", "btab"]);
  assert.equal((await set("auto")).body.case, "accepted");
  assert.equal(keys.length, 4);
  s = reduce(emptyState(), (a.model.flush(), sent));
  assert.equal(s.settings?.settings.find((x) => x.id === "mode")?.current, "auto");
  assert.equal((await set("yolo")).body.case, "rejection");
});

test("usage: the latest generation's context and window, as /context shows them, and every generation's tokens summed", () => {
  const gen = (context: number, input: number, output: number, cache?: number): Uint8Array =>
    pb([[1, [[3, 1532], [4, [[1, 1532], [2, input], [3, output], ...(cache ? ([[5, cache]] as F[]) : [])]], [9, [[10, [[1, context], [4, 512000]]]]]]]]);
  assert.deepEqual(genUsage(gen(18543, 13351, 21)), { context: 18543n, window: 512000n, input: 13351n, output: 21n });
  assert.deepEqual(genUsage(gen(454257, 3492, 744, 448771)).cacheRead, 448771n);
  assert.deepEqual(genUsage(new Uint8Array([0xff])), {});
  const { a, flush } = rig([user(0, "hi")]);
  a.usage({ context: 18543n, window: 512000n, input: 20000n, output: 300n, cacheRead: 5n });
  const u = flush().usage!;
  assert.deepEqual([u.contextTokens, u.contextWindow, u.inputTokens, u.outputTokens, u.cacheReadTokens], [18543n, 512000n, 20000n, 300n, 5n]);
});

test("the CLI's commands as its menu lists them: its own, then every skill by name; one that opens a panel runs at the computer, a listed one typed from here", async () => {
  const home = mkdtempSync(join(tmpdir(), "agy-cmds-"));
  const skill = (dir: string, md: string) => (mkdirSync(dir, { recursive: true }), writeFileSync(join(dir, "SKILL.md"), md));
  skill(join(home, "skills", "rex"), "---\nname: rex\ndescription: Use the rex CLI\n---\nbody");
  skill(join(home, "skills", "hidden"), "---\nname: hidden\ndescription: x\ndisable-slash-command: true\n---\n");
  skill(join(home, "config", "plugins", "forum", "skills", "forums"), "---\nname: forums\ndescription: >-\n  List every local agent forum.\n  Handled directly.\n---\n");
  const list = agyCommands(home);
  const names = list.map((c) => c.name);
  assert.equal(names[0], "add-dir");
  assert.ok(!names.includes("hidden"));
  const skills = names.slice(names.indexOf("boost") + 1);
  assert.deepEqual(skills, ["agy-customizations", "antigravity-guide", "forum:forums", "rex", "run-workflow", "swarm"]);
  assert.equal(list.find((c) => c.name === "forum:forums")?.description, "List every local agent forum. Handled directly.");
  assert.equal(list.find((c) => c.name === "forum:forums")?.kind, 4);
  assert.equal(list.find((c) => c.name === "config")?.atComputer, true);
  assert.equal(list.find((c) => c.name === "clear")?.action, "clear");
  assert.equal(list.find((c) => c.name === "model")?.setting, "model");
  assert.equal(skillOf("no front matter"), undefined);
  // On the session; a listed one runs typed into the terminal.
  const sent: SessionEvent[] = [];
  const typed: string[] = [];
  const a = new AgySession({ version: "1", emit: (b) => sent.push(...b), commands: () => list, terminal: { screen: async () => screen([]), type: async (x) => void typed.push(x), key: async () => {} } });
  a.start({ id: "5e551011-0000-4000-8000-000000000003", folder: "/w" }, [], []);
  const s = reduce(emptyState(), (a.model.flush(), sent));
  assert.equal(s.commands?.commands.find((c) => c.name === "context")?.atComputer, true);
  const r = await a.model.command(create(SessionCommandSchema, { idempotencyKey: "k", body: { case: "prompt", value: { text: "tidy the README", command: "goal", delivery: 1 } } }), "phone");
  assert.equal(r.body.case, "accepted");
  assert.deepEqual(typed, ["/goal tidy the README"]);
});

test("a prompt sent in plan mode, which the CLI writes as /plan and the prompt, is still the client's", async () => {
  const { a, cmd, flush } = rig([user(0, "hi"), reply(1, STATUS.done, "hello")]);
  assert.equal((await cmd({ case: "prompt", value: { text: "Reply with just the word ok.", delivery: 1 } })).body.case, "accepted");
  a.steps([user(2, "/plan Reply with just the word  ok.")]);
  const s = flush();
  const u = s.entries.at(-1)!.kind.value as any;
  assert.deepEqual([u.text, u.from, u.client], ["Reply with just the word ok.", 2, "phone"]);
  assert.equal(s.info?.latest?.text, "Reply with just the word ok.", "the list's line shows it as the chat does");
});

test("a conversation that took another's place names it, keeps its marks until it has its own, and not the launch that started the other", () => {
  const sent: SessionEvent[] = [];
  const kept = new Map<string, { muted: boolean; pinned: number; hidden: boolean }>([["c0ffee00-0000-4000-8000-0000000000aa", { muted: true, pinned: 7, hidden: false }]]);
  const a = new AgySession({ version: "1", emit: (b) => sent.push(...b), replaces: "c0ffee00-0000-4000-8000-0000000000aa", launchId: "L1", marks: { read: (id) => kept.get(id), write: () => {} } });
  a.start({ id: "c0ffee00-0000-4000-8000-0000000000bb", folder: "/w" }, [], []);
  const i = reduce(emptyState(), (a.model.flush(), sent)).info!;
  assert.deepEqual([i.replaces, i.muted, i.pinned, i.launchId], ["c0ffee00-0000-4000-8000-0000000000aa", true, 7, ""]);
});

const SUB = "71fa3518-e3c2-4c7c-9f37-a12444e63e3c";
const SPAWN_ARGS = JSON.stringify({ Prompt: "Run sleep 90", Role: "Shell Runner", TypeName: "self" });
const SPAWN_OUT = `Created the following subagent:\n{\n  "conversationId":  "${SUB}",\n  "logAbsoluteUri":  "file:///x"\n}`;
const panel = (cursor: "default" | "runner" | "group", state = "Waiting for 1 background task · 18s") =>
  [
    "> /agents",
    RULE,
    ">",
    RULE,
    "Create New Agents",
    "  Workspace: /w/.agents/agents/{agent_name}/agent.md",
    `${cursor === "group" ? ">" : " "} ▾ Use invoke_subagent: have a subagent run the shell...  (1 running, 0 done)`,
    `${cursor === "runner" ? ">" : " "}   |_ * Agent(self: Shell Runner) · Gemini Neon  ${state}`,
    "  ▸ Use the invoke_subagent tool to have a subagent co...  (1 done)",
    "Available Agents",
    `${cursor === "default" ? ">" : " "} ● default  Default agent`,
    "Tip: Press enter on a subagent to view details.",
    "Keyboard: ↑/↓ Navigate  enter Select / Toggle  k Kill Active Subagent  esc Go Back",
  ].join("\n");

test("the /agents panel as the CLI draws it: its subagents, which still work, and the cursor's line", () => {
  assert.deepEqual(spawnedOf(SPAWN_ARGS, SPAWN_OUT), { conversation: SUB, role: "Shell Runner", type: "self", task: "Run sleep 90" });
  assert.equal(spawnedOf(SPAWN_ARGS, "no subagent"), undefined);
  const p = panel("default");
  assert.ok(panelShown(p));
  assert.ok(!panelShown(screen([])));
  assert.deepEqual(rows(p).map((r) => [r.label, r.active, r.cursor]), [["self: Shell Runner", true, false]]);
  assert.deepEqual(rows(panel("runner", "Killed · worked 11s")).map((r) => [r.active, r.cursor]), [[false, true]]);
  assert.deepEqual(rows(panel("runner", "Done · worked 16s"))[0]!.active, false);
  assert.equal(cursorLine(p), 10);
  assert.equal(cursorLine(panel("runner")), 7);
});

test("a subagent: a task under the session with its own log, ended as the CLI's summaries say", () => {
  const { a, flush } = rig([user(0, "go")]);
  a.steps([reply(1, STATUS.done, "", "", [["c1", "invoke_subagent", SPAWN_ARGS]]), tool(2, STATUS.done, JSON.parse(SPAWN_ARGS), [[2, [[1, SPAWN_OUT]]]])]);
  let s = flush();
  const k = s.children.find((c) => c.id === SUB)!;
  assert.deepEqual([k.kind, k.title, k.detail, k.task, k.state?.status, k.canStop, k.hasEntries], [1, "Shell Runner", "self", "Run sleep 90", 2, true, true]);
  assert.deepEqual(a.subagentIds(), [SUB]);
  a.subagentSteps(SUB, [user(0, "Run sleep 90"), reply(1, STATUS.generating, "half"), tool(2, STATUS.done, { CommandLine: "ls" }, [[2, [[1, "a b"]]]])]);
  s = flush();
  const mine = s.entries.filter((e) => e.childId === SUB);
  assert.deepEqual(mine.map((e) => e.kind.case), ["user", "call", "result"], "a step still at work is written once done");
  assert.equal((mine[0]!.kind.value as any).from, 4);
  a.subagentRunning(SUB, false);
  s = flush();
  assert.deepEqual([s.children[0]!.state?.status, s.children[0]!.state?.stopReason, s.children[0]!.canStop], [1, 1, false]);
});

test("a subagent stopped from here: /agents, the cursor taken to its line, k, and the panel closed with Esc only while it shows", async () => {
  const keys: string[] = [];
  let at: "default" | "runner" | "group" | "closed" = "closed";
  let killed = false;
  const order = ["group", "runner", "default"] as const;
  const sent: SessionEvent[] = [];
  const a = new AgySession({
    version: "1", emit: (b) => sent.push(...b), quietMs: 0,
    terminal: {
      screen: async () => (at === "closed" ? screen([]) : panel(at, killed ? "Killed · worked 11s" : "Waiting for 1 background task · 18s")),
      type: async (x) => void (keys.push(`type:${x}`), x === "/agents" && (at = "default")),
      key: async (k) => {
        keys.push(k);
        if (at === "closed") return;
        const i = order.indexOf(at as never);
        if (k === "up") at = order[Math.max(0, i - 1)]!;
        if (k === "down") at = order[Math.min(order.length - 1, i + 1)]!;
        if (k === "k" && at === "runner") killed = true;
        if (k === "escape") at = "closed";
      },
    },
  });
  a.start({ id: "5e551011-0000-4000-8000-000000000004", folder: "/w" }, [user(0, "go"), reply(1, STATUS.done, "", "", [["c1", "invoke_subagent", SPAWN_ARGS]]), tool(2, STATUS.done, JSON.parse(SPAWN_ARGS), [[2, [[1, SPAWN_OUT]]]]), reply(3, STATUS.done, "started it")], []);
  const stop = () => a.model.command(create(SessionCommandSchema, { idempotencyKey: String(Math.random()), body: { case: "child", value: { childId: SUB, change: 1 } } }), "phone");
  const r = await stop();
  assert.equal(r.body.case, "accepted", JSON.stringify(r.body.value));
  assert.deepEqual(keys, ["type:/agents", "up", "k", "escape"]);
  const s = reduce(emptyState(), (a.model.flush(), sent));
  assert.deepEqual([s.children[0]!.state?.status, s.children[0]!.state?.stopReason], [1, 2]);
  // Ended: refused, and nothing typed.
  assert.equal((await stop()).body.case, "rejection");
  assert.equal(keys.length, 4);
});

test("a subagent the panel does not show at work is not stopped, and Esc is pressed only while the panel shows", async () => {
  const keys: string[] = [];
  let open = false;
  const a = new AgySession({
    version: "1", emit: () => {}, quietMs: 0,
    terminal: {
      screen: async () => (open ? panel("default", "Done · worked 3s") : screen([])),
      type: async (x) => void (keys.push(`type:${x}`), (open = x === "/agents")),
      key: async (k) => void (keys.push(k), k === "escape" && (open = false)),
    },
  });
  a.start({ id: "5e551011-0000-4000-8000-000000000005", folder: "/w" }, [user(0, "go"), reply(1, STATUS.done, "", "", [["c1", "invoke_subagent", SPAWN_ARGS]]), tool(2, STATUS.done, JSON.parse(SPAWN_ARGS), [[2, [[1, SPAWN_OUT]]]]), reply(3, STATUS.done, "ok")], []);
  const r = await a.model.command(create(SessionCommandSchema, { idempotencyKey: "s", body: { case: "child", value: { childId: SUB, change: 1 } } }), "phone");
  assert.equal(r.body.case, "rejection");
  assert.match(String((r.body.value as any).message), /does not show that subagent at work/);
  assert.deepEqual(keys, ["type:/agents", "escape"]);
});

test("a subagent's conversation is not a session: its summary names a parent; undecided, it counts as the CLI's own", async () => {
  // This test's own process holds no presence lock.
  assert.equal(await ownConversation(SUB, process.pid, () => "1b4a2d50-0c9b-4ac0-ab26-4a2a6fc88066", 0), false);
  assert.equal(await ownConversation(SUB, process.pid, () => undefined, 0), true);
  let n = 0;
  assert.equal(await ownConversation(SUB, process.pid, () => (++n > 2 ? "1b4a2d50-0c9b-4ac0-ab26-4a2a6fc88066" : undefined), 5000), false, "the parent named a little later");
});

test("a command still running when its turn ends is a background command, stopped from /tasks, ended when its step says so", async () => {
  const keys: string[] = [];
  let open = false;
  let at = 0;
  const RUN = { CommandLine: "sleep 300", WaitMsBeforeAsync: "500" };
  const tasks = () =>
    [RULE, ">", RULE, "Tasks", "Agent Backgrounded", `${at === 0 ? ">" : " "} ● [04:30:10] sleep 300                       cancelled`, `${at === 1 ? ">" : " "} ● [04:30:14] sleep 300                         running`, "Keyboard: ↑/↓ Navigate  ←/→ Page  enter View output  k Kill Task  x Remove Task From List"].join("\n");
  const sent: SessionEvent[] = [];
  const a = new AgySession({
    version: "1", emit: (b) => sent.push(...b), quietMs: 0,
    terminal: {
      screen: async () => (open ? tasks() : screen([])),
      type: async (x) => void (keys.push(`type:${x}`), (open = x === "/tasks")),
      key: async (k) => {
        keys.push(k);
        if (k === "down") at = Math.min(1, at + 1);
        if (k === "up") at = Math.max(0, at - 1);
        if (k === "escape") open = false;
        if (k === "k" && at === 1) setTimeout(() => a.steps([tool(2, STATUS.cancelled, RUN, [[2, [[1, "Command was terminated by signal or canceled."]]]])]), 50);
      },
    },
  });
  a.start({ id: "5e551011-0000-4000-8000-000000000006", folder: "/w" }, [user(0, "go"), reply(1, STATUS.done, "", "", [["c1", "run_command", JSON.stringify(RUN)]]), tool(2, STATUS.running, RUN), reply(3, STATUS.done, "started")], []);
  a.turnEnded();
  let s = reduce(emptyState(), (a.model.flush(), sent));
  const k = s.children.find((c) => c.id === "bg.2")!;
  assert.deepEqual([k.kind, k.title, k.state?.status, k.canStop], [3, "sleep 300", 2, true]);
  const r = await a.model.command(create(SessionCommandSchema, { idempotencyKey: "bg", body: { case: "child", value: { childId: "bg.2", change: 1 } } }), "phone");
  assert.equal(r.body.case, "accepted", JSON.stringify(r.body.value));
  assert.deepEqual(keys, ["type:/tasks", "down", "k", "escape"]);
  s = reduce(emptyState(), (a.model.flush(), sent));
  assert.deepEqual([s.children[0]!.state?.status, s.children[0]!.state?.stopReason, s.children[0]!.canStop], [1, 2, false]);
});
