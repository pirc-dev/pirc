// End to end, what other extensions show (docs/design.md, section 8): the
// Go relay, pi with the built package and two test extensions, and a test
// client that sees their widgets and status, their messages in the
// conversation, and answers a questionnaire.
//
//   node --experimental-transform-types extension/test/extensions-e2e.ts
//
// Needs go, tmux and pi on PATH. PIRC_E2E_ASK=<folder> loads that
// ask_user_question extension (rpiv-ask-user-question, installed) in place
// of the stand-in. pi's own MCP support loads for /mcp. PIRC_E2E_PLAN=<folder> also loads pi-plan-mode
// (installed), whose questions are drawn by pi-tui-kit, and answers one.
// PIRC_E2E_SUBAGENTS=<folder> also loads @tintinweb/pi-subagents
// (installed), runs a background agent, and sees its widgets stay in pi's
// terminal.
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { FrameSchema, QuestionKind, SessionAnnouncementSchema, SessionMessageSchema, type ConversationItem, type ExtensionUi, type Frame, type SessionAnnouncement, type SessionMessage, type SessionRef } from "@pirc/protocol";
import { loadOrCreateKey, RelayConnection } from "@pirc/relay-client";

import { Harness, repo, sleep, startPi, startRelay, step } from "../../test/harness.ts";
import { ChildLog } from "../src/pi/childlogs.ts";

const h = new Harness();
const T = h.dir;
const pkg = join(T, "extension");
if (process.env.PIRC_E2E_EXTENSION) cpSync(process.env.PIRC_E2E_EXTENSION, pkg, { recursive: true });
else execFileSync(join(repo, "sh/build.sh"), ["extension", pkg], { cwd: repo, stdio: ["ignore", "ignore", "inherit"] });
process.env.PIRC_E2E_EXTENSION = pkg;
const relay = await startRelay(h);
const ask = process.env.PIRC_E2E_ASK || join(repo, "extension/test/ask-user-stand-in.ts");
const plan = process.env.PIRC_E2E_PLAN;
const subagents = process.env.PIRC_E2E_SUBAGENTS;
const pi = await startPi(h, relay, relay.cmd("add-host", "--label", "e2e-host"), "pi", [join(repo, "extension/test/show-things.ts"), ask, "builtin:mcp", ...(plan ? [plan] : []), ...(subagents ? [subagents] : [])], { mcp: { mcpServers: { "e2e-tools": { command: "true" } } } });

const frames: Frame[] = [];
const client = new RelayConnection({
  url: relay.url,
  role: "client",
  key: loadOrCreateKey(join(T, "client.key")),
  token: relay.cmd("add-client", "--label", "e2e-client"),
  label: "e2e-client",
  software: "pirc-e2e",
  onFrame: (f) => void frames.push(f),
});
h.onCleanup(() => client.stop());

let ref: SessionRef | undefined;
let ann: SessionAnnouncement | undefined;
const items: ConversationItem[] = [];
const uis: ExtensionUi[] = [];
const replies: SessionMessage[] = [];
function drain(): void {
  for (const f of frames.splice(0)) {
    if (f.body.case === "sessionList" || f.body.case === "sessionUpdated") {
      // pi's session: not pircd's own, which only starts agents.
      const pis = (f.body.case === "sessionList" ? f.body.value.sessions : [f.body.value.entry!]).filter((e) => e && !fromBinary(SessionAnnouncementSchema, e.payload).startsAgents);
      const e = pis[0];
      if (e) {
        ref = e.session;
        ann = fromBinary(SessionAnnouncementSchema, e.payload);
      }
    }
    if (f.body.case !== "routed") continue;
    const m = fromBinary(SessionMessageSchema, f.body.value.payload);
    if (m.body.case !== "event") replies.push(m);
    else if (m.body.value.body.case === "item") items.push(m.body.value.body.value);
    else if (m.body.value.body.case === "extensionUi") uis.push(m.body.value.body.value);
    else if (m.body.value.body.case === "announcement") ann = m.body.value.body.value;
  }
}
async function until<T>(what: string, pick: () => T | undefined, ms = 20_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    drain();
    const v = pick();
    if (v !== undefined) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}\n--- screen ---\n${pi.screen()}`);
    await sleep(100);
  }
}
function send(m: SessionMessage): void {
  assert.ok(client.send(create(FrameSchema, { body: { case: "routed", value: { session: ref!, payload: toBinary(SessionMessageSchema, m) } } })));
}
const reply = (id: string) => until(`the reply to ${id}`, () => replies.find((r) => (r.body.value as { requestId?: string }).requestId === id));

try {
  step("attach to pi's session");
  client.start();
  for (let i = 0; i < 100 && client.current.kind !== "ready"; i++) await sleep(100);
  assert.ok(client.send(create(FrameSchema, { body: { case: "subscribeSessions", value: {} } })));
  await until("the session", () => ref, 30_000);
  assert.ok(client.send(create(FrameSchema, { body: { case: "attach", value: { session: ref! } } })));
  await sleep(200);

  step("widgets and a status show as text; a drawn widget keeps up; the message comes, the hidden one does not");
  pi.keys("/show-things", "Enter");
  // With pi-subagents loaded, a widget keyed as its own is pi's alone.
  const shown = await until("the widgets", () => uis.findLast((u) => u.widgets.length === (subagents ? 1 : 2) && u.statuses.length === 1));
  assert.deepEqual(shown.statuses.map((s) => [s.key, s.text]), [["plan-mode", "plan mode"]]);
  const [todo, agents] = shown.widgets;
  assert.deepEqual([todo.key, todo.lines, todo.belowEditor], ["todo", ["Todo", "✔ read the schema", "▸ run the migration", "☐ update the API types"], false]);
  if (subagents) assert.equal(agents, undefined);
  else {
    assert.equal(agents.key, "agents");
    assert.equal(agents.belowEditor, true);
    assert.equal(agents.lines[0], "─".repeat(59));
    const tick = (u: ExtensionUi) => Number(/tick (\d+)/.exec(u.widgets.find((w) => w.key === "agents")?.lines[1] ?? "")?.[1] ?? -1);
    const first = tick(shown);
    await until("the drawn widget to move on", () => uis.find((u) => tick(u) > first));
  }
  const message = await until("the extension's message", () => items.find((i) => i.body.case === "extensionMessage"));
  assert.ok(message.entryId);
  assert.deepEqual(message.body.case === "extensionMessage" && [message.body.value.type, message.body.value.text], ["subagent-notify", "reviewer finished: 3 issues"]);
  send(create(SessionMessageSchema, { body: { case: "historyRequest", value: { requestId: "h1" } } }));
  const h1 = await reply("h1");
  assert.ok(h1.body.case === "history");
  assert.deepEqual(h1.body.value.items.filter((i) => i.body.case === "extensionMessage").map((i) => i.entryId), [message.entryId]);
  assert.deepEqual(h1.body.value.extensionUi?.widgets.map((w) => w.key), subagents ? ["todo"] : ["todo", "agents"]);
  pi.keys("/hide-things", "Enter");
  await until("the widgets gone", () => (uis.at(-1)!.widgets.length === 0 && uis.at(-1)!.statuses.length === 0 ? true : undefined));

  step("a questionnaire is asked of the client, and answered from it");
  send(create(SessionMessageSchema, { body: { case: "prompt", value: { requestId: "p1", text: "ask me" } } }));
  const q = await until("the questionnaire", () => ann?.questions.find((x) => x.kind === QuestionKind.QUESTIONNAIRE));
  assert.equal(ann!.questions.length, 1, "its own dialog is not asked as well");
  assert.equal(q.answerable, true);
  assert.deepEqual(q.items.map((i) => [i.header, i.multiSelect, i.options.map((o) => o.label)]), [["Caching", false, ["In memory", "Redis"]], ["Tests", true, ["Unit", "Integration"]]]);
  send(create(SessionMessageSchema, { body: { case: "answer", value: { requestId: "a0", questionId: q.id, value: { case: "questionnaire", value: { replies: [{ options: [0, 1] }, { options: [0] }] } } } } }));
  const refused = await reply("a0");
  assert.match(refused.body.case === "error" ? refused.body.value.message : "", /question 1 takes one option/);
  send(create(SessionMessageSchema, { body: { case: "answer", value: { requestId: "a1", questionId: q.id, note: "keep it small", value: { case: "questionnaire", value: { replies: [{ options: [1], note: "we run redis" }, { options: [0, 1], text: "and e2e" }] } } } } }));
  assert.equal((await reply("a1")).body.case, "accepted");
  const result = await until("the tool's result", () => items.find((i) => i.body.case === "toolResult" && i.body.value.text.includes("Redis")));
  const text = result.body.case === "toolResult" ? result.body.value.text : "";
  for (const said of ["Redis", "we run redis", "Unit", "Integration", "and e2e", "keep it small"]) assert.ok(text.includes(said), `${said} in ${text}`);
  await until("the question gone", () => (ann?.questions.length === 0 ? true : undefined));
  await until("the run to end", () => items.find((i) => i.body.case === "assistantMessage" && i.body.value.content.some((c) => c.body.value === "done" || String(c.body.value).includes("with the tool"))));

  step("dismissed, it is cancelled and the run stops");
  send(create(SessionMessageSchema, { body: { case: "prompt", value: { requestId: "p2", text: "ask me again" } } }));
  const q2 = await until("the second questionnaire", () => ann?.questions.find((x) => x.kind === QuestionKind.QUESTIONNAIRE && x.id !== q.id));
  send(create(SessionMessageSchema, { body: { case: "answer", value: { requestId: "a2", questionId: q2.id, value: { case: "dismissed", value: true } } } }));
  assert.equal((await reply("a2")).body.case, "accepted");
  await until("the question gone", () => (ann?.questions.length === 0 && !ann.working ? true : undefined));
  step("a message sent mid-turn, in a turn an extension's message started, is pi's with the client's request ID");
  pi.keys(`/notify-turn call bash ${JSON.stringify({ command: "sleep 3; echo slept" })}`, "Enter");
  await until("the extension's turn", () => (ann?.working ? true : undefined));
  for (const [id, delivery] of [["n1", 1], ["n2", 2]] as const) {
    send(create(SessionMessageSchema, { body: { case: "prompt", value: { requestId: id, text: `btw sizing ${id}`, delivery } } }));
    assert.equal((await reply(id)).body.case, "accepted");
  }
  for (const id of ["n1", "n2"]) {
    const u = await until(`pi's copy of ${id}`, () => items.find((i) => i.body.case === "userMessage" && i.body.value.text === `btw sizing ${id}`), 30_000);
    assert.equal(u.body.case === "userMessage" && u.body.value.requestId, id, `${id} carries its request ID`);
  }
  await until("the turn to end", () => (ann && !ann.working ? true : undefined), 30_000);

  // The /mcp manager is asked of clients only on the pi versions it was
  // checked against (index.ts, MCP_TESTED); on others it stays in pi's
  // terminal.
  const piAt = execFileSync("pi", ["--version"], { encoding: "utf8" }).trim();
  if (/^1\.1[0-2]\./.test(piAt)) {
    step("pi's /mcp manager, with no turn running, is asked of the client as a select and closed from it");
    pi.keys("/mcp", "Enter");
    const m = await until("the /mcp manager's menu", () => ann?.questions.find((x) => x.kind === QuestionKind.SELECT && x.answerable));
    console.log(`  /mcp on pi ${piAt}: ${JSON.stringify([m.title, m.options])}`);
    assert.equal(ann!.working, false, "a command's dialog runs with no turn");
    send(create(SessionMessageSchema, { body: { case: "answer", value: { requestId: "m1", questionId: m.id, value: { case: "dismissed", value: true } } } }));
    assert.equal((await reply("m1")).body.case, "accepted");
    await until("the manager closed", () => (ann?.questions.length === 0 ? true : undefined));
  } else {
    step(`pi ${piAt}, a version whose /mcp manager is not checked: it stays in pi's terminal, no select a client answers`);
    pi.keys("/mcp", "Enter");
    await until("the /mcp manager drawn", () => (/MCP servers/.test(pi.screen()) ? true : undefined));
    await sleep(1000);
    drain();
    assert.ok(!ann?.questions.some((x) => x.kind === QuestionKind.SELECT && x.answerable), `no answerable select: ${JSON.stringify(ann?.questions)}`);
    pi.keys("Escape");
    await until("the manager closed", () => (/MCP servers/.test(pi.screen()) ? undefined : true));
  }
  if (subagents) {
    step("pi-subagents' widgets, its agents and its FleetView, stay in pi's terminal; clients show its agents as children");
    const before = uis.length;
    send(create(SessionMessageSchema, { body: { case: "prompt", value: { requestId: "sa1", text: `call Agent ${JSON.stringify({ prompt: "slow", description: "e2e helper", subagent_type: "general-purpose", run_in_background: true })}` } } }));
    for (let i = 0; i < 200 && !/e2e helper/.test(pi.screen()); i++) await sleep(100);
    assert.match(pi.screen(), /e2e helper/, "pi draws its widgets");
    await sleep(2 * 1000);
    drain();
    const keys = new Set(uis.slice(before).flatMap((u) => u.widgets.map((w) => w.key)));
    assert.ok(!keys.has("agents") && !keys.has("fleet"), `no pi-subagents widget reaches clients: ${[...keys].join(", ")}`);

    step("the agent's conversation, from the session file pi-subagents keeps it in; its finished notice names it");
    // pi-subagents' record of it on the parent's branch, naming its file.
    const sessions = join(T, "pi-sessions");
    const record = await until("the agent's record, settled", () => {
      for (const f of readdirSync(sessions).filter((x) => x.endsWith(".jsonl"))) {
        for (const l of readFileSync(join(sessions, f), "utf8").split("\n")) {
          if (!l.includes('"subagents:record"')) continue;
          const d = JSON.parse(l).data;
          if (d.status !== "running" && d.status !== "queued" && d.sessionFile) return d as { id: string; sessionFile: string; status: string };
        }
      }
      return undefined;
    });
    const read: { id: string; kind: string; from?: number; text?: string }[] = [];
    const log = new ChildLog(record.id, record.sessionFile, { write: (es) => void read.push(...es.map((e: any) => ({ id: String(e.id), kind: String(e.kind?.case), ...(e.kind?.case === "user" ? { from: e.kind.value.from, text: e.kind.value.text } : {}) }))) });
    await log.open();
    assert.equal(log.task, "slow");
    assert.deepEqual(read[0], { id: read[0]!.id, kind: "user", from: 4, text: "slow" });
    assert.ok(read.every((e) => e.id.startsWith(`${record.id}/`)));
    assert.ok(read.some((e) => e.kind === "agent"), `its reply read: ${JSON.stringify(read)}`);
    const notice = await until("the finished notice", () => (drain(), items.find((i) => i.body.case === "extensionMessage" && i.body.value.childIds.length > 0)));
    assert.deepEqual(notice.body.case === "extensionMessage" && notice.body.value.childIds, [record.id]);
  }
  if (plan) {
    step("pi-plan-mode's question, drawn by pi-tui-kit, is asked of the client and answered from it");
    send(create(SessionMessageSchema, { body: { case: "prompt", value: { requestId: "p3", text: "/plan plan me a todo app" } } }));
    const q3 = await until("plan mode's questionnaire", () => ann?.questions.find((x) => x.kind === QuestionKind.QUESTIONNAIRE && x.title === "Where are todos kept?"));
    assert.equal(q3.answerable, true, "the kit is a version checked");
    assert.equal(ann!.questions.length, 1, "its own dialog is not asked as well");
    await sleep(500);
    send(create(SessionMessageSchema, { body: { case: "answer", value: { requestId: "a3", questionId: q3.id, note: "keep it small", value: { case: "questionnaire", value: { replies: [{ options: [1], note: "one user" }, { text: "a web page" }] } } } } }));
    assert.equal((await reply("a3")).body.case, "accepted");
    const r3 = await until("plan mode's result", () => items.find((i) => i.body.case === "toolResult" && i.body.value.text.includes("SQLite")));
    const t3 = r3.body.case === "toolResult" ? r3.body.value.text : "";
    for (const said of ["SQLite", "one user", "a web page", "keep it small"]) assert.ok(t3.includes(said), `${said} in ${t3}`);

    step("pi-plan-mode's plan-ready menu is asked as a select, and Implement here chosen from the client");
    const done = await until("the plan complete", () => items.find((i) => i.body.case === "toolResult" && i.body.value.text.includes("Keep todos in SQLite")));
    assert.ok(done);
    const menu = await until("the plan-ready menu", () => ann?.questions.find((x) => x.kind === QuestionKind.SELECT && x.title === "Proposed plan ready. What next?"));
    assert.deepEqual([menu.options, menu.answerable], [["Implement here", "Save for later", "Stay in Plan mode", "Discard plan and exit"], true]);
    send(create(SessionMessageSchema, { body: { case: "answer", value: { requestId: "a4", questionId: menu.id, value: { case: "option", value: 0 } } } }));
    assert.equal((await reply("a4")).body.case, "accepted");
    await until("the implementation run", () => items.find((i) => i.body.case === "assistantMessage" && i.body.value.content.some((c) => String(c.body.value).includes("implementing the plan"))));
    await until("the question gone", () => (ann?.questions.length === 0 ? true : undefined));
  }
  console.log("ok: other extensions end to end");
} finally {
  await h.close();
}
