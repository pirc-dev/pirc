// End to end with real agents, by hand (not in sh/check.sh: it costs model
// time and needs logins): a real pi on a real model and a real Claude Code,
// each with PiRC, on a self-hosted Go relay with the session model on, and a
// v2 client driving both through pircd. After each step the client's
// conversation, rebuilt from what pircd sent it (snapshot, changes, older
// pages), is compared with what the agent saved in its own session file.
//
//   node --experimental-transform-types --no-warnings extension/test/real-agents-e2e.ts [pi] [claude] [resume]
//
// resume: a copy of a long Claude Code transcript (PIRC_REAL_CLAUDE_TRANSCRIPT)
// resumed, no prompt sent: every call since its last compaction reaches the
// client, paged in. Not run unless named.
//
// approval: a real Claude Code with PiRC on a fake model (fake-anthropic.ts),
// no login and no cost, in a folder of its own (CLAUDE_CONFIG_DIR): its
// permission prompt must reach the client as a question, and the client's
// answer run the command. sh/check.sh runs this one. Not run unless named.
//
// codex: a real Codex terminal on a real `codex app-server`, both on a fake
// model (fake-openai.ts) in a CODEX_HOME of their own, followed by PiRC's
// bridge: a prompt from the client, Codex's approval answered there, a turn
// stopped there, and Codex quit there. sh/check.sh runs this one. Not run
// unless named.
//
// Needs go, tmux, pi and claude on PATH; pi's login for the model's
// provider in ~/.pi/agent/auth.json (copied into the test pi's own folder,
// that provider only); Claude Code signed in. Claude Code runs with
// --setting-sources local, so the person's own hooks and plugins stay out;
// its transcript goes under ~/.claude/projects as any session's does.
//
// PIRC_REAL_PI_MODEL (default zai/glm-5.3-flash), PIRC_REAL_CLAUDE_MODEL
// (default haiku). Leaves nothing running.
import { create, fromBinary, fromJson, toBinary, type JsonValue } from "@bufbuild/protobuf";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { load as loadNoise } from "@pirc/e2e/noise";
import { applyEvent, applyPage, applySnapshot, conversation, emptyState, rows, type Entry, type SessionState } from "@pirc/protocol/session";
import { ClientFrameSchema, HostFrameSchema, type HostFrame, type SessionInfo } from "@pirc/protocol/v2";
import { ChannelFrameSchema, FrameSchema, type SessionEntry } from "@pirc/protocol/v1alpha2";

import { Harness, noRex, repo, sleep, startHostedRelay, startPi, step, withoutRex } from "../../test/harness.ts";
import { pircdSettings } from "../src/config.ts";
import { PID_FILE, pircdPaths, readRecord } from "../src/pircd/files.ts";
import { accountFolder, alice, computer, phone, v1, version } from "./account-fixture.ts";
import { channel, device, signUp } from "./hosted-kit.ts";
import { fakeAnthropic } from "./fake-anthropic.ts";
import { fakeOpenAI } from "./fake-openai.ts";

const want = process.argv.slice(2);
const runPi = !want.length || want.includes("pi");
const runClaude = !want.length || want.includes("claude");
const runResume = want.includes("resume");
const runApproval = want.includes("approval");
const runCodex = want.includes("codex");
const PI_MODEL = process.env.PIRC_REAL_PI_MODEL || "zai/glm-5.3-flash";
const CLAUDE_MODEL = process.env.PIRC_REAL_CLAUDE_MODEL || "haiku";

const h = new Harness();
const noise = await loadNoise();
// A hosted account: the phone signs it up; the computer and alice, the
// client here, are on its list.
const relay = await startHostedRelay(h);
const list = version(2n, [phone, computer, alice]);
const phoneDev = await signUp(relay.origin, list);
h.onCleanup(() => phoneDev.conn.stop());
const { config: folder } = accountFolder([{ counter: 1n, bytes: v1 }, { counter: 2n, bytes: list }], relay.origin);
const config = join(folder, "host.json");
const T = h.dir;
// What pircd starts each agent with, a restart too: the arguments the
// test starts it with (the PiRC under test, the test's own folders).
const agents = {
  pi: { args: ["-ne", "-e", join(repo, "extension"), "-ns", "-np", "-nc", "--model", PI_MODEL, "--session-dir", join(T, "pi-sessions")] },
  "claude-code": { args: ["--setting-sources", "local", "--plugin-dir", join(repo, "claude-code/plugin"), "--model", CLAUDE_MODEL] },
};
writeFileSync(config, JSON.stringify({ pircd: true, model: true, pircdIdleSeconds: 30, pircdSocketDir: join(folder, "run"), pircdStateDir: join(folder, "state"), label: "e2e-real", agents }));
// The pircd an agent started here, stopped at the end: nothing else stops it
// before its idle time.
h.onCleanup(() => {
  const rec = readRecord(join(pircdPaths(config, pircdSettings(config)).stateDir, PID_FILE));
  if (!rec?.pid) return;
  try {
    process.kill(rec.pid, "SIGTERM");
  } catch {
    // Gone already.
  }
});
const pircdLog = () => {
  try {
    return readFileSync(join(pircdPaths(config, pircdSettings(config)).stateDir, "pircd.log"), "utf8");
  } catch {
    return "";
  }
};

// --- the client ---------------------------------------------------------

const a = device(relay.origin, "alice");
h.onCleanup(() => a.conn.stop());
const json = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? String(x) : x));

// The channel to pircd's endpoint, opened again when pircd comes back.
type Channel = Awaited<ReturnType<typeof channel>>;
let ch: Channel | undefined;
let taken = 0;
const sessions = new Map<string, SessionInfo>();
const gone = new Set<string>();

// What the v2 client holds of each session it subscribed to.
interface Held {
  ref: { instance: string; session: string };
  s: SessionState;
  parts: SessionState[];
  snapshots: number;
}
const held = new Map<string, Held>();
const replies = new Map<bigint, HostFrame>();
let seq = 1n;
const keyOf = (r: { instance: string; session: string }) => `${r.instance}/${r.session}`;

function endpoint(): string | undefined {
  const live = new Map<string, SessionEntry>();
  for (const f of a.frames) {
    if (f.body.case === "sessionList") for (const e of f.body.value.sessions) live.set(e.session!.sessionId, e);
    if (f.body.case === "sessionUpdated" && f.body.value.entry) live.set(f.body.value.entry.session!.sessionId, f.body.value.entry);
    if (f.body.case === "sessionEnded") live.delete(f.body.value.session!.sessionId);
  }
  return [...live.values()].find((e) => e.hostInstanceId)?.hostInstanceId;
}

async function connect(): Promise<void> {
  const host = await until("pircd's endpoint", () => endpoint(), 90_000);
  ch = await channel(noise, a, host, list);
  taken = 0;
  await until("v2 offered", () => ch!.client.frames.some((f) => f.body.case === "listState" && f.body.value.models.includes(2)), 10_000);
  sendV2({ hello: { models: [2], minor: 6 } });
  await until("listed", () => ch!.client.frames.some((f) => f.body.case === "v2" && fromBinary(HostFrameSchema, f.body.value).body.case === "listed"), 20_000);
}

async function drain(): Promise<void> {
  if (!ch) return;
  if (ch.closed()) {
    ch = undefined;
    return;
  }
  await ch.pump();
  const fs = ch.client.frames;
  for (; taken < fs.length; taken++) {
    const f = fs[taken]!;
    if (f.body.case === "v2") take(fromBinary(HostFrameSchema, f.body.value));
  }
}

function take(f: HostFrame): void {
  const b = f.body;
  if (b.case === "session") {
    sessions.set(keyOf(b.value.ref!), b.value.info!);
    gone.delete(keyOf(b.value.ref!));
  } else if (b.case === "gone") gone.add(keyOf(b.value.ref!));
  else if (b.case === "snapshot") {
    const x = held.get(keyOf(b.value.ref!));
    if (!x) return;
    x.parts.push(b.value.state!);
    if (b.value.more) return;
    const [first, ...rest] = x.parts.splice(0);
    for (const p of rest) first!.entries.push(...p.entries);
    x.s = applySnapshot(x.s, first!);
    x.snapshots++;
  } else if (b.case === "changes") {
    const x = held.get(keyOf(b.value.ref!));
    if (x) for (const e of b.value.events) applyEvent(x.s, e, { allChildren: false });
  } else if (b.case === "reply") replies.set(b.value.clientSeq, f);
}

async function until<V>(what: string, pick: () => V | undefined | false, ms = 60_000): Promise<V> {
  const deadline = Date.now() + ms;
  for (;;) {
    await drain();
    const v = pick();
    if (v !== undefined && v !== false) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(150);
  }
}
const sendV2 = (f: JsonValue) => ch!.client.send(create(ChannelFrameSchema, { body: { case: "v2", value: toBinary(ClientFrameSchema, fromJson(ClientFrameSchema, f)) } }));

async function ask(x: Held, body: JsonValue, what: string): Promise<HostFrame> {
  const n = seq++;
  sendV2({ send: { clientSeq: String(n), ref: x.ref, ...(body as object) } });
  return until(what, () => replies.get(n), 30_000);
}

async function command(x: Held, body: JsonValue, what: string): Promise<void> {
  const r = await ask(x, { command: { idempotencyKey: `k${seq}`, ...(body as object) } }, what);
  const v = r.body.case === "reply" ? r.body.value.result : undefined;
  assert.ok(v?.case === "command" && v.value.body.case === "accepted", `${what}: ${json(v)}`);
}

// A request to the computer: its reply's result.
async function computerAsk(body: JsonValue, what: string, ms = 60_000) {
  const n = seq++;
  sendV2({ send: { clientSeq: String(n), computer: { idempotencyKey: `c${n}`, ...(body as object) } } });
  const r = await until(what, () => replies.get(n), ms);
  return r.body.case === "reply" ? r.body.value.result : undefined;
}

// Restarts a session from the client: the new session, announced with the
// launch's ID, on the same saved session.
async function restarted(x: Held, what: string): Promise<string> {
  const pastId = x.s.info?.pastId;
  assert.ok(pastId, `${what}: the session says what resumes it`);
  const v = await computerAsk({ restart: x.ref }, what);
  assert.ok(v?.case === "computer" && v.value.body.case === "launched" && v.value.body.value.launchId, `${what}: ${json(v)}`);
  const launchId = v.value.body.value.launchId;
  const k = await until(`${what}: the new session`, () => [...sessions].find(([kk, info]) => !gone.has(kk) && info.launchId === launchId)?.[0], 90_000);
  assert.equal(sessions.get(k)?.pastId, pastId, `${what}: on the same saved session`);
  assert.ok(gone.has(keyOf(x.ref)) || keyOf(x.ref) !== k, `${what}: the old one ended`);
  return k;
}

// Everything of the path pircd and the adapter can give, paged in.
async function fill(x: Held): Promise<void> {
  for (let i = 0; i < 50; i++) {
    const { missing } = conversation(x.s);
    if (!missing) return;
    const r = await ask(x, { older: { upto: missing, limit: 200 } }, `older before ${missing}`);
    const v = r.body.case === "reply" ? r.body.value.result : undefined;
    if (v?.case !== "older") throw new Error(`older ${missing}: ${json(v)}`);
    applyPage(x.s, v.value);
  }
  throw new Error("the path never ended");
}

// The session working in `folder`, as the v2 list says.
const sessionIn = (dir: string) =>
  until(`the session in ${dir}`, () => {
    for (const [k, info] of sessions) if (!gone.has(k) && info.folder === dir) return k;
    return undefined;
  }, 90_000);

async function subscribe(k: string): Promise<Held> {
  const [instance, session] = k.split("/") as [string, string];
  const ref = { instance, session };
  const x: Held = { ref, s: emptyState(), parts: [], snapshots: 0 };
  held.set(k, x);
  await ask(x, { subscribe: {} }, "subscribed");
  await until("the snapshot", () => x.snapshots > 0);
  return x;
}

// Answers what the agent asks with the first "allow" it offers.
const answered = new Set<string>();
async function answerRequests(x: Held): Promise<void> {
  for (const r of x.s.requests) {
    const k = `${r.id}@${r.revision}`;
    if (answered.has(k) || r.kind.case !== "permission") continue;
    answered.add(k);
    const o = r.kind.value.options.find((o) => o.kind === 1) ?? r.kind.value.options.find((o) => o.kind === 2);
    if (o) await command(x, { answer: { requestId: r.id, revision: r.revision, optionId: o.id } }, `answer ${r.title}`);
  }
}

const status = (x: Held) => x.s.info?.state?.status ?? 0;
const quiet = (x: Held) => !x.s.live?.replies.length && !Object.keys(x.s.live?.tools ?? {}).length;

// Waits for the turn to start and end, answering permissions on the way.
async function turn(x: Held, what: string, ms = 180_000): Promise<void> {
  await until(`${what}: working`, () => status(x) === 2 || status(x) === 3, 30_000).catch(() => undefined);
  const deadline = Date.now() + ms;
  for (;;) {
    await drain();
    await answerRequests(x);
    if (status(x) === 1 && quiet(x)) break;
    if (Date.now() > deadline) throw new Error(`${what}: no end of turn; state ${json(x.s.info?.state)}`);
    await sleep(200);
  }
  // What the agent saves after the turn's end.
  await sleep(1500);
  await drain();
}

// --- what each agent saved ---------------------------------------------------

type Row = string;
const norm = (t: string) => t.replace(/\s+/g, " ").trim();

function piSaved(file: string, leaf?: string): Row[] {
  const lines = readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, any>);
  const byId = new Map(lines.filter((l) => l.id).map((l) => [l.id as string, l]));
  const last = leaf ?? [...lines].reverse().find((l) => l.type === "message" || l.type === "compaction")?.id;
  const path: Record<string, any>[] = [];
  for (let id = last; id; id = byId.get(id)?.parentId) path.unshift(byId.get(id)!);
  const out: Row[] = [];
  for (const l of path) {
    if (l.type === "compaction") out.push("compacted");
    if (l.type !== "message") continue;
    const m = l.message;
    const parts = typeof m.content === "string" ? [{ type: "text", text: m.content }] : (m.content ?? []);
    if (m.role === "user") out.push(`user: ${norm(parts.filter((p: any) => p.type === "text").map((p: any) => p.text).join("\n"))}`);
    else if (m.role === "assistant") {
      const text = norm(parts.filter((p: any) => p.type === "text").map((p: any) => p.text).join("\n"));
      if (text) out.push(`agent: ${text}`);
      for (const p of parts) if (p.type === "toolCall") out.push(`call ${p.id}`);
    } else if (m.role === "toolResult") out.push(`result ${m.toolCallId}`);
  }
  return out;
}

function claudeSaved(file: string): Row[] {
  const lines = readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, any>);
  const out: Row[] = [];
  // One reply comes as a line per block, under one message id.
  let step = "";
  let text: string[] = [];
  let calls: string[] = [];
  const flush = () => {
    if (text.length && norm(text.join("\n"))) out.push(`agent: ${norm(text.join("\n"))}`);
    for (const c of calls) out.push(`call ${c}`);
    text = [];
    calls = [];
    step = "";
  };
  for (const l of lines) {
    if (l.isSidechain || l.isMeta || (l.type !== "user" && l.type !== "assistant")) continue;
    const c = l.message?.content;
    if (l.type === "assistant") {
      if (l.message.id !== step) flush();
      step = l.message.id;
      for (const b of c ?? []) {
        if (b.type === "text") text.push(b.text);
        if (b.type === "tool_use") calls.push(b.id);
      }
      continue;
    }
    flush();
    if (typeof c === "string") {
      if (!c.startsWith("<")) out.push(`user: ${norm(c)}`);
    } else
      for (const b of c ?? []) {
        if (b.type === "tool_result") out.push(`result ${b.tool_use_id}`);
        else if (b.type === "text" && !b.text.startsWith("<") && !b.text.startsWith("[Request interrupted")) out.push(`user: ${norm(b.text)}`);
      }
  }
  flush();
  return out;
}

// The client's conversation in the same rows, with the agent's own ids.
function shown(x: Held, callId: (e: string) => string): Row[] {
  const out: Row[] = [];
  for (const e of conversation(x.s).entries) {
    const k = e.kind;
    if (k.case === "user") out.push(`user: ${norm(k.value.text)}`);
    else if (k.case === "agent") {
      const t = norm(k.value.blocks.filter((b) => b.kind === 1).map((b) => b.text).join("\n"));
      if (t) out.push(`agent: ${t}`);
    } else if (k.case === "call") out.push(`call ${callId(e.id)}`);
    else if (k.case === "result") out.push(`result ${callId(k.value.callId)}`);
    else if (k.case === "compacted") out.push("compacted");
  }
  return out;
}

function same(what: string, client: Row[], saved: Row[]): void {
  if (json(client) === json(saved)) {
    console.log(`  ${what}: the same ${client.length} rows`);
    return;
  }
  const n = Math.max(client.length, saved.length);
  const lines: string[] = [];
  for (let i = 0; i < n; i++) if (client[i] !== saved[i]) lines.push(`  #${i}\n    client: ${client[i]?.slice(0, 160)}\n    saved:  ${saved[i]?.slice(0, 160)}`);
  throw new Error(`${what}: the client's conversation differs from the agent's file\n${lines.slice(0, 12).join("\n")}`);
}

// Nothing the client shows as running once a turn ended.
function settled(x: Held, what: string): void {
  const running = rows(x.s).rows.filter((r) => r.running).map((r) => r.entry.id);
  assert.deepEqual(running, [], `${what}: shown running after the turn`);
  assert.equal(x.s.requests.length, 0, `${what}: requests left open`);
}

const findEntry = (x: Held, pred: (e: Entry) => boolean) => conversation(x.s).entries.find(pred);

// --- pi -------------------------------------------------------------------

async function piRun(): Promise<void> {
  step(`pi on ${PI_MODEL}`);
  const pi = await startPi(h, undefined, "", "pi", [], { config, env: { PIRC_SERVICE_MANAGER: "none" }, model: { id: PI_MODEL, authFrom: join(homedir(), ".pi/agent/auth.json") } });
  if (!ch) await connect();
  const k = await sessionIn(pi.work);
  let x = await subscribe(k);
  const sessions = join(T, "pi-sessions");
  const file = () => {
    const all = readdirSync(sessions, { recursive: true }).map(String).filter((f) => f.endsWith(".jsonl")).map((f) => join(sessions, f));
    return all.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0]!;
  };
  const piCall = (id: string) => id.split("#")[1] ?? id;
  const check = async (what: string, leaf?: string) => {
    await fill(x);
    settled(x, what);
    same(what, shown(x, piCall), piSaved(file(), leaf));
  };

  step("pi: a prompt with tools");
  await command(x, { prompt: { text: "Use the write tool to create notes.txt containing the word alpha. Then use the bash tool to run `cat notes.txt`. Then reply with one short sentence." } }, "prompt 1");
  await turn(x, "prompt 1");
  await check("after tools");

  step("pi: two more turns");
  await command(x, { prompt: { text: "Use bash to run `ls` and tell me how many files there are, in one sentence." } }, "prompt 2");
  await turn(x, "prompt 2");
  await command(x, { prompt: { text: "Reply with just the word ok." } }, "prompt 3");
  await turn(x, "prompt 3");
  await check("three turns");

  step("pi: stopped while a tool runs");
  await command(x, { prompt: { text: "Use bash to run `sleep 40`, then say done." } }, "prompt 4");
  await until("the sleep running", () => Object.values(x.s.live?.tools ?? {}).some((t) => t.status === 2), 120_000);
  await command(x, { action: { id: "stop" } }, "stop");
  await turn(x, "stopped");
  await check("after a stop");

  step("pi: go back to the second prompt and ask something else");
  const second = findEntry(x, (e) => e.kind.case === "user" && e.kind.value.text.startsWith("Use bash to run `ls`"));
  assert.ok(second, "the second prompt shown");
  await command(x, { action: { id: "navigate", entryId: second.id } }, "navigate");
  await until("the leaf moved", () => x.s.leaf !== conversation(x.s).entries.at(-1)?.id || conversation(x.s).entries.length < 6, 30_000).catch(() => undefined);
  await sleep(1000);
  await drain();
  await command(x, { prompt: { text: "Reply with just the word branched." } }, "prompt 5");
  await turn(x, "prompt 5");
  await check("after going back");
  assert.ok(!findEntry(x, (e) => e.kind.case === "user" && e.kind.value.text.startsWith("Reply with just the word ok")), "the left branch is off the path");

  step("pi: compact");
  await command(x, { action: { id: "compact" } }, "compact");
  await until("compacted", () => findEntry(x, (e) => e.kind.case === "compacted"), 180_000);
  await turn(x, "compaction", 60_000);
  await check("after compaction");

  step("pi: pircd restarts; the client opens its channel again and resyncs");
  const pid = readRecord(join(pircdPaths(config, pircdSettings(config)).stateDir, PID_FILE))?.pid;
  assert.ok(pid && pid > 0, "pircd's pid");
  process.kill(pid);
  await until("the channel closed", () => !ch || ch.closed() !== undefined, 30_000);
  ch = undefined;
  await sleep(1000);
  await connect();
  const k2 = await sessionIn(pi.work);
  x = await subscribe(k2);
  await check("after pircd restarted");

  step("pi: renamed from the client; its tmux window takes the name");
  await command(x, { action: { id: "rename", text: "pi renamed" } }, "rename pi");
  const piTmux = (...a: string[]) => execFileSync("tmux", ["-L", pi.tmuxSession, ...a], { encoding: "utf8", env: withoutRex(process.env) }).trim();
  await until("the window renamed", () => piTmux("list-windows", "-a", "-F", "#{window_name}") === "pi renamed", 15_000);

  step("pi: restarted from the client, in its pane, on the same session");
  const before = shown(x, piCall);
  const k3 = await restarted(x, "restart pi");
  x = await subscribe(k3);
  await fill(x);
  assert.deepEqual(shown(x, piCall), before, "the same conversation after the restart");
  assert.equal(piTmux("list-windows", "-a", "-F", "#{window_name}"), "pi renamed", "in the same window");
  await command(x, { prompt: { text: "Reply with just the word back." } }, "prompt after restart");
  await turn(x, "prompt after restart");
  await check("after a restart");

  step("pi: moved to another tmux session, running on");
  piTmux("new-session", "-d", "-s", "elsewhere");
  const g = await computerAsk({ groups: {} }, "groups");
  const there = g?.case === "computer" && g.value.body.case === "groups" ? g.value.body.value.groups.find((y) => y.kind === "tmux" && y.name === "elsewhere") : undefined;
  assert.ok(there, `the other session listed: ${json(g)}`);
  const moved = await computerAsk({ move: { ...x.ref, group: there.id } }, "move pi");
  assert.ok(moved?.case === "computer" && moved.value.body.case === "launched" && moved.value.body.value.launchId === "", `moved running: ${json(moved)}`);
  assert.match(piTmux("list-windows", "-a", "-F", "#{session_name} #{window_name}"), /^elsewhere pi renamed$/m);
  assert.ok(!gone.has(keyOf(x.ref)), "the same session runs on");

  step("pi: quit and resume (a new adapter on the same session)");
  // In its window, in the session it moved to.
  piTmux("send-keys", "-t", "=elsewhere:pi renamed", "C-c");
  await sleep(300);
  piTmux("send-keys", "-t", "=elsewhere:pi renamed", "C-d");
  await until("pi's session gone", () => gone.has(keyOf(x.ref)), 30_000);
  console.log("  (resume with pi -c is not driven here: startPi starts a new session)");
}

// --- Claude Code ----------------------------------------------------------

async function claudeRun(): Promise<void> {
  step(`Claude Code on ${CLAUDE_MODEL}`);
  execFileSync("bash", [join(repo, "claude-code/build.sh")], { stdio: "inherit" });
  const work = join(T, "claude-work");
  mkdirSync(work);
  const sock = `pirc-real-${process.pid}-claude`;
  const tmux = (...a: string[]) => execFileSync("tmux", ["-L", sock, ...a], { encoding: "utf8", env: withoutRex(process.env) });
  const env = { REX_SERVER: noRex(T), PIRC_CONFIG: config, PIRC_SERVICE_MANAGER: "none", PIRC_LOG: join(T, "claude-pirc.log") };
  // The pane first, kept when what runs in it exits, so its last screen can be read.
  tmux("-f", "/dev/null", "new-session", "-d", "-s", sock, "-x", "160", "-y", "45", "-c", work);
  tmux("set-option", "-g", "remain-on-exit", "on");
  tmux("respawn-pane", "-k", "-t", `=${sock}:`, "-c", work, "env", ...Object.entries(env).map(([k, v]) => `${k}=${v}`), "claude", "--setting-sources", "local", "--plugin-dir", join(repo, "claude-code/plugin"), "--model", CLAUDE_MODEL, "-n", "pirc-real-e2e");
  h.onCleanup(() => {
    let up = true;
    try {
      tmux("has-session", "-t", `=${sock}`);
    } catch {
      up = false;
    }
    if (up) tmux("kill-server");
  });
  const screen = () => tmux("capture-pane", "-p", "-t", `=${sock}:`);
  const keys = (...k: string[]) => void tmux("send-keys", "-t", `=${sock}:`, ...k);
  // A folder it has not seen asks to be trusted, at the computer.
  const k = await (async () => {
    const deadline = Date.now() + 90_000;
    for (;;) {
      if (!ch && endpoint()) await connect();
      await drain();
      const found = [...sessions].find(([kk, info]) => !gone.has(kk) && info.folder === work)?.[0];
      if (found) return found;
      // Its first choice is "No, exit".
      if (/Yes, I trust this folder/.test(screen())) {
        keys("Down");
        await sleep(300);
        keys("Enter");
      }
      if (Date.now() > deadline || /Pane is dead/.test(screen())) throw new Error(`Claude Code's session never came\n${screen()}`);
      await sleep(1000);
    }
  })();
  let x = await subscribe(k);
  const callOf = (id: string) => (id.includes(".c.") ? id.slice(id.indexOf(".c.") + 3) : id).replace(/:r$/, "");
  const transcript = () => {
    const dir = join(homedir(), ".claude/projects", work.replace(/[^A-Za-z0-9]/g, "-"));
    const all = readdirSync(dir).filter((f) => f.endsWith(".jsonl")).map((f) => join(dir, f));
    return all.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0]!;
  };
  const check = async (what: string) => {
    await fill(x);
    settled(x, what);
    same(what, shown(x, callOf), claudeSaved(transcript()));
  };

  step("Claude: a prompt with tools, permissions answered from the client");
  await command(x, { prompt: { text: "Create a file hello.txt containing the word hi with the Write tool, then run `cat hello.txt` with Bash. Then reply in one short sentence." } }, "prompt 1");
  await turn(x, "prompt 1");
  await check("after tools");

  // Signed in with a claude.ai plan: Claude Code's cost is no bill, and none is sent.
  console.log(`  context ${x.s.info?.contextPercent}%, cost ${json(x.s.info?.cost)}`);
  assert.equal(x.s.info?.cost, undefined, "no cost on a subscription");

  step("Claude: parallel calls");
  await command(x, { prompt: { text: "In a single message, call Bash twice in parallel: `echo one` and `echo two`. Then reply with just the word done." } }, "prompt 2");
  await turn(x, "prompt 2");
  await check("after parallel calls");

  step("Claude: stopped while a tool runs");
  await command(x, { prompt: { text: "Run exactly this with the Bash tool, in the foreground, not in the background: `for i in $(seq 40); do sleep 1; done`. Then say done." } }, "prompt 3");
  await until("the sleep running", () => Object.values(x.s.live?.tools ?? {}).some((t) => t.status === 2) || x.s.requests.length > 0, 120_000);
  await answerRequests(x);
  await until("the sleep running", () => Object.values(x.s.live?.tools ?? {}).some((t) => t.status === 2), 60_000);
  await command(x, { action: { id: "stop" } }, "stop");
  await turn(x, "stopped");
  await fill(x);
  settled(x, "after a stop");
  const cancelled = conversation(x.s).entries.filter((e) => e.kind.case === "result" && e.kind.value.status === 5);
  console.log(`  after a stop: ${cancelled.length} call(s) ended cancelled`);
  // Claude Code saves a result for a call cut off too; the client shows it
  // cancelled.
  same("after a stop", shown(x, callOf), claudeSaved(transcript()));

  step("Claude: a turn after the stop");
  await command(x, { prompt: { text: "Reply with just the word again." } }, "prompt 4");
  await turn(x, "prompt 4");
  await check("after the stop and a turn");

  step("Claude: renamed from the client");
  console.log(`  named ${json(x.s.info?.name)} at first`);
  await command(x, { action: { id: "rename", text: "Renamed From PiRC" } }, "rename");
  await until("the new name", () => x.s.info?.name === "Renamed From PiRC", 15_000);
  const titles = readFileSync(transcript(), "utf8").split("\n").filter((l) => l.includes('"custom-title"')).map((l) => JSON.parse(l).customTitle);
  console.log(`  Claude Code's titles: ${json(titles)}`);
  assert.equal(titles.at(-1), "Renamed From PiRC", "Claude Code kept the name");
  await command(x, { prompt: { text: "Reply with just the word ok." } }, "prompt r");
  await turn(x, "prompt r");
  assert.equal(x.s.info?.name, "Renamed From PiRC", "the name after a turn");

  step("Claude: its tmux window took the name");
  await until("the window renamed", () => tmux("list-windows", "-F", "#{window_name}").trim() === "Renamed From PiRC", 15_000);

  step("Claude: a wait-then-read call, which Claude Code may refuse to pass on, still shows");
  await command(x, { prompt: { text: "Run exactly this with the Bash tool, in the foreground: `sleep 2; cat /etc/hosts`. Then reply with just the word done." } }, "prompt wait-read");
  await turn(x, "prompt wait-read");
  await sleep(2000);
  await drain();
  {
    const all = JSON.stringify(x.s, (_k, v) => (typeof v === "bigint" ? String(v) : v));
    const said = all.includes("sleep 2; cat /etc/hosts"), withheld = all.includes("not shown: Claude Code did not let PiRC pass this on");
    console.log(`  the call shown with its command: ${said}; with its words left out: ${withheld}`);
    assert.ok(said || withheld, "the call shows");
  }

  step("Claude: renamed from the client while a turn runs");
  await command(x, { prompt: { text: "Run exactly this with the Bash tool, in the foreground: `sleep 20`. Then reply with just the word done." } }, "prompt busy");
  await until("the sleep running", () => Object.values(x.s.live?.tools ?? {}).some((t) => t.status === 2) || x.s.requests.length > 0, 120_000);
  await answerRequests(x);
  const r0 = Date.now();
  const busyRename = await ask(x, { command: { idempotencyKey: `k${seq}`, action: { id: "rename", text: "Renamed While Busy" } } }, "rename while busy");
  console.log(`  rename while busy answered after ${Date.now() - r0} ms: ${json(busyRename.body.case === "reply" ? busyRename.body.value.result : busyRename.body)}`.slice(0, 400));
  console.log(`  name now ${json(x.s.info?.name)}`);
  assert.ok(Date.now() - r0 < 10_000, "a rename while busy is answered at once");
  assert.equal(x.s.info?.name, "Renamed While Busy", "shown at once");
  console.log(`  effort ${json(x.s.settings?.settings.find((v) => v.id === "effort")?.current)}, label ${json(x.s.info?.effortLabel)}`);
  await turn(x, "prompt busy");
  await sleep(3000);
  await drain();
  const titles2 = readFileSync(transcript(), "utf8").split("\n").filter((l) => l.includes('"custom-title"')).map((l) => JSON.parse(l).customTitle);
  console.log(`  after the turn: name ${json(x.s.info?.name)}; Claude Code's last title ${json(titles2.at(-1))}`);
  assert.equal(x.s.info?.name, "Renamed While Busy", "the name after a busy rename");
  assert.equal(titles2.at(-1), "Renamed While Busy", "Claude Code kept the busy rename");

  step("Claude: a question, shown to the client and answered there");
  await command(x, { prompt: { text: "Call the AskUserQuestion tool once to ask me: pick A or B (options A and B). Then reply with just the letter I picked." } }, "prompt q");
  const q = await until("the question", () => x.s.requests.find((r) => r.kind.case !== "permission"), 120_000);
  console.log(`  request ${q.kind.case}: ${q.title}; session state ${json(x.s.info?.state)}`);
  assert.equal(x.s.info?.state?.status, 3, "the session waits for the person");
  const qs = q.kind.case === "form" ? q.kind.value.questions : [];
  const b = qs[0]?.options.find((o) => /^B$/.test(o.label));
  assert.ok(b, `no option B in ${json(q.kind)}`);
  await command(x, { answer: { requestId: q.id, revision: q.revision, fields: [{ questionId: qs[0]!.id, optionIds: [b.id] }] } }, "answer q");
  await turn(x, "prompt q");
  const said = conversation(x.s).entries.filter((e) => e.kind.case === "agent").at(-1);
  console.log(`  replied: ${json(said?.kind.value)}`.slice(0, 200));

  step("Claude: a background shell, stopped from the client");
  // A sleep no other program runs, so that its process can be looked for.
  const nap = `sleep ${600 + (process.pid % 300)}.5`;
  const napping = () => {
    try {
      return execFileSync("pgrep", ["-f", `^${nap.replace(".", "\\.")}$`], { encoding: "utf8" }).trim() !== "";
    } catch {
      return false;
    }
  };
  await command(x, { prompt: { text: `Run exactly \`${nap}\` with the Bash tool with run_in_background set to true. Do not wait for it. Then reply with just the word started.` } }, "prompt 5");
  await turn(x, "prompt 5");
  const shell = await until("the shell, a child that stops", () => x.s.children.find((c) => c.kind === 3 && c.canStop && c.state?.status === 2), 30_000);
  assert.ok(napping(), `${nap} is not running`);
  const age = Date.now() - Number(shell.startedAt);
  assert.ok(age >= 0 && age < 180_000, `the shell started ${age} ms ago`);
  console.log(`  child ${shell.id}: ${shell.title} (${shell.detail})`);
  await command(x, { child: { childId: shell.id, change: 1 } }, "stop the shell");
  await until("the shell gone for the client", () => !x.s.children.some((c) => c.id === shell.id), 30_000);
  await until(`${nap} ended`, () => !napping(), 30_000);
  // Stopped from here, the plugin's call is none of the model's.
  assert.ok(!conversation(x.s).entries.some((e) => e.kind.case === "call" && e.kind.value.name === "TaskStop"), "a TaskStop call was shown");
  await command(x, { prompt: { text: "Reply with just the word fine." } }, "prompt 6");
  await turn(x, "prompt 6");
  await check("after a background shell was stopped");

  step("Claude: restarted from the client, in its pane, on the same session");
  const beforeRestart = shown(x, callOf);
  const k2 = await restarted(x, "restart Claude");
  x = await subscribe(k2);
  await fill(x);
  assert.deepEqual(shown(x, callOf), beforeRestart, "the same conversation after the restart");
  await check("after a restart");
  await command(x, { prompt: { text: "Reply with just the word back." } }, "prompt after restart");
  await turn(x, "prompt after restart");
  await check("after a restart");

  step("Claude: quit; its session ends for the client");
  const t0 = Date.now();
  keys("C-c");
  await sleep(300);
  keys("C-c");
  const up = () => tmux("display-message", "-p", "-t", `=${sock}:`, "#{pane_dead}").trim() !== "1";
  await until("Claude Code exited", () => !up(), 30_000);
  const exited = Date.now() - t0;
  await until("Claude's session gone", () => gone.has(keyOf(x.ref)), 60_000);
  console.log(`  exited after ${exited} ms; gone for the client after ${Date.now() - t0} ms`);
}

// Claude Code in a tmux pane of its own, in `work`, with these arguments.
async function claudeIn(work: string, args: string[], tag: string) {
  execFileSync("bash", [join(repo, "claude-code/build.sh")], { stdio: "inherit" });
  const sock = `pirc-real-${process.pid}-${tag}`;
  const tmux = (...a: string[]) => execFileSync("tmux", ["-L", sock, ...a], { encoding: "utf8", env: withoutRex(process.env) });
  const env = { REX_SERVER: noRex(T), PIRC_CONFIG: config, PIRC_SERVICE_MANAGER: "none", PIRC_LOG: join(T, `${tag}-pirc.log`) };
  tmux("-f", "/dev/null", "new-session", "-d", "-s", sock, "-x", "160", "-y", "45", "-c", work);
  tmux("set-option", "-g", "remain-on-exit", "on");
  tmux("respawn-pane", "-k", "-t", `=${sock}:`, "-c", work, "env", ...Object.entries(env).map(([k, v]) => `${k}=${v}`), "claude", "--setting-sources", "local", "--plugin-dir", join(repo, "claude-code/plugin"), "--model", CLAUDE_MODEL, ...args);
  h.onCleanup(() => {
    let up = true;
    try {
      tmux("has-session", "-t", `=${sock}`);
    } catch {
      up = false;
    }
    if (up) tmux("kill-server");
  });
  const screen = () => tmux("capture-pane", "-p", "-t", `=${sock}:`);
  const keys = (...k: string[]) => void tmux("send-keys", "-t", `=${sock}:`, ...k);
  const deadline = Date.now() + 90_000;
  for (;;) {
    if (!ch && endpoint()) await connect();
    await drain();
    const found = [...sessions].find(([kk, info]) => !gone.has(kk) && info.folder === work)?.[0];
    if (found) return { k: found, keys, screen };
    if (/Yes, I trust this folder/.test(screen())) {
      keys("Down");
      await sleep(300);
      keys("Enter");
    }
    if (Date.now() > deadline || /Pane is dead/.test(screen())) throw new Error(`Claude Code's session never came\n${screen()}`);
    await sleep(1000);
  }
}

async function resumeRun(): Promise<void> {
  const from = process.env.PIRC_REAL_CLAUDE_TRANSCRIPT;
  if (!from) throw new Error("resume needs PIRC_REAL_CLAUDE_TRANSCRIPT, a Claude Code transcript to copy");
  step(`Claude: a long session resumed (${statSync(from).size} bytes of transcript)`);
  const work = join(T, "claude-resume");
  mkdirSync(work);
  const old = JSON.parse(readFileSync(from, "utf8").split("\n", 1)[0]!).sessionId as string | undefined;
  const id = randomUUID();
  const dir = join(homedir(), ".claude/projects", work.replace(/[^A-Za-z0-9]/g, "-"));
  mkdirSync(dir, { recursive: true });
  h.onCleanup(() => rmSync(dir, { recursive: true, force: true }));
  const text = readFileSync(from, "utf8");
  writeFileSync(join(dir, `${id}.jsonl`), old ? text.split(old).join(id) : text);
  const { k, keys } = await claudeIn(work, ["--resume", id], "resume");
  const x = await subscribe(k);
  const before = conversation(x.s).entries.length;
  await fill(x);
  const entries = conversation(x.s).entries;
  // The calls Claude Code holds: those since the last compaction.
  const lines = text.split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, any>);
  const since = lines.slice(lines.findLastIndex((l) => l.subtype === "compact_boundary") + 1);
  const calls = since.filter((l) => l.type === "assistant" && !l.isSidechain).flatMap((l) => (l.message?.content ?? []).filter((b: any) => b.type === "tool_use").map((b: any) => b.id as string));
  const held = new Set(entries.flatMap((e) => (e.kind.case === "call" ? [e.id.slice(e.id.indexOf(".c.") + 3)] : [])));
  const lost = calls.filter((c) => !held.has(c));
  console.log(`  ${before} entries at first, ${entries.length} paged in; ${calls.length - lost.length} of ${calls.length} calls since the last compaction`);
  assert.deepEqual(lost.slice(0, 10), [], `calls the client never got (${lost.length})`);
  assert.equal(x.s.info?.historyPartial, false, "said to be partial");
  // What Claude sent the person (SendUserFile, which only a session followed
  // from another device has): a card, each image fetched by its ref.
  // Claude Code may keep calls from before the boundary: each card is one
  // of the transcript's calls, and each such call in the history has one.
  const sentIds = new Set(lines.filter((l) => l.type === "assistant" && !l.isSidechain).flatMap((l) => (l.message?.content ?? []).filter((b: any) => b.type === "tool_use" && b.name === "SendUserFile").map((b: any) => b.id as string)));
  const cards = entries.filter((e) => e.kind.case === "custom" && e.kind.value.label === "Sent to you");
  const sentHeld = [...held].filter((id) => sentIds.has(id));
  for (const c of cards) if (c.kind.case === "custom") console.log(`  card: ${json({ markdown: c.kind.value.markdown, images: c.kind.value.images.map((i) => [i.ref, Number(i.size), i.inline.length]) })}`);
  console.log(`  ${sentIds.size} SendUserFile call(s) in the transcript, ${sentHeld.length} in the history, ${cards.length} card(s)`);
  assert.equal(cards.length, sentHeld.length, "a card for each SendUserFile in the history");
  for (const c of cards) {
    if (c.kind.case !== "custom") continue;
    for (const img of c.kind.value.images) {
      let got = img.inline.length;
      for (let more = !got; more; ) {
        const r = await ask(x, { command: { idempotencyKey: `k${seq}`, detail: { ref: img.ref, part: 4, offset: String(got) } } }, "an image's bytes");
        const v = r.body.case === "reply" ? r.body.value.result : undefined;
        if (v?.case !== "command" || v.value.body.case !== "detail") throw new Error(`${img.ref}: ${json(v)}`);
        got += v.value.body.value.data.length;
        more = v.value.body.value.more;
      }
      assert.equal(got, Number(img.size), `${img.ref} whole`);
      console.log(`  ${img.ref}: ${got} bytes`);
    }
  }
  keys("C-c");
  await sleep(300);
  keys("C-c");
  await until("the resumed session gone", () => gone.has(k), 60_000);
}

// --- Claude Code's permission prompts, on a fake model ----------------------

async function approvalRun(): Promise<void> {
  step("Claude Code on a fake model: a permission prompt answered from the client");
  execFileSync("bash", [join(repo, "claude-code/build.sh")], { stdio: "inherit" });
  const work = join(T, "approval-work");
  const home = join(T, "approval-claude");
  mkdirSync(work);
  mkdirSync(home);
  const marker = join(work, "approved-marker");
  const fake = await fakeAnthropic("touch approved-marker");
  h.onCleanup(() => fake.close());
  // Claude Code's own folder: its first-run screens passed, the folder
  // trusted, the fake key approved (by its last 20 characters).
  const key = "sk-ant-pirc-e2e-fake-key-000000000000";
  writeFileSync(join(home, ".claude.json"), JSON.stringify({
    hasCompletedOnboarding: true,
    theme: "dark",
    customApiKeyResponses: { approved: [key.slice(-20)], rejected: [] },
    projects: { [work]: { hasTrustDialogAccepted: true } },
  }));
  const sock = `pirc-approval-${process.pid}`;
  const tmux = (...a: string[]) => execFileSync("tmux", ["-L", sock, ...a], { encoding: "utf8", env: withoutRex(process.env) });
  const env = {
    REX_SERVER: noRex(T), PIRC_CONFIG: config, PIRC_SERVICE_MANAGER: "none", PIRC_LOG: join(T, "approval-pirc.log"),
    CLAUDE_CONFIG_DIR: home, ANTHROPIC_BASE_URL: fake.url, ANTHROPIC_API_KEY: key,
  };
  tmux("-f", "/dev/null", "new-session", "-d", "-s", sock, "-x", "160", "-y", "45", "-c", work);
  tmux("set-option", "-g", "remain-on-exit", "on");
  h.onCleanup(() => {
    try {
      tmux("has-session", "-t", `=${sock}`);
    } catch {
      return;
    }
    tmux("kill-server");
  });
  // Default mode: the Bash call asks (auto mode would judge it itself).
  tmux("respawn-pane", "-k", "-t", `=${sock}:`, "-c", work, "env", ...Object.entries(env).map(([k, v]) => `${k}=${v}`),
    "claude", "--setting-sources", "local", "--plugin-dir", join(repo, "claude-code/plugin"), "--model", "claude-haiku-5-5", "--permission-mode", "default", "-n", "pirc-approval-e2e");
  const screen = () => tmux("capture-pane", "-p", "-t", `=${sock}:`);
  const k = await (async () => {
    const deadline = Date.now() + 90_000;
    for (;;) {
      if (!ch && endpoint()) await connect();
      await drain();
      const found = [...sessions].find(([kk, info]) => !gone.has(kk) && info.folder === work)?.[0];
      if (found) return found;
      if (Date.now() > deadline || /Pane is dead/.test(screen())) throw new Error(`Claude Code's session never came\n${screen()}\n${fake.requests.join("\n")}`);
      await sleep(500);
    }
  })();
  const x = await subscribe(k);
  await command(x, { prompt: { text: "make the marker" } }, "the prompt");
  // The dialog at the terminal, and the same question at the client.
  const req = await until("the permission prompt at the client", () => x.s.requests.find((r) => r.kind.case === "permission"), 60_000)
    .catch((e) => { throw new Error(`${(e as Error).message}\n--- screen ---\n${screen()}\n--- state ---\n${json(x.s.info?.state)}`); });
  assert.match(screen(), /Do you want to proceed\?/, "the terminal shows the dialog too");
  assert.match(req.title, /Bash/, `the question names the tool: ${req.title}`);
  assert.notEqual(x.s.info?.state?.waitingText, undefined);
  await answerRequests(x);
  await until("the command run, on the client's answer", () => existsSync(marker), 30_000)
    .catch((e) => { throw new Error(`${(e as Error).message}\n--- screen ---\n${screen()}`); });
  await until("the question closed", () => !x.s.requests.some((r) => r.id === req.id), 20_000);
  await until("the dialog gone from the terminal", () => !/Do you want to proceed\?/.test(screen()), 20_000)
    .catch((e) => { throw new Error(`${(e as Error).message}\n--- screen ---\n${screen()}\n--- model requests ---\n${fake.requests.join("\n")}`); });
  await until("the result back at the model", () => fake.requests.some((r) => r.includes("after-tool")), 30_000)
    .catch((e) => { throw new Error(`${(e as Error).message}\n--- screen ---\n${screen()}\n--- model requests ---\n${fake.requests.join("\n")}`); });
  console.log("  the prompt reached the client, and its answer ran the command");

  // Rewind, fork and clone, from the client, through Claude Code's own swap.
  await until("the turn over", () => status(x) === 1, 30_000);
  await command(x, { prompt: { text: "second prompt" } }, "the second prompt");
  await until("the second reply", () => status(x) === 1 && conversation(x.s).entries.filter((e) => e.kind.case === "user").length === 2, 30_000);
  const second = conversation(x.s).entries.filter((e) => e.kind.case === "user")[1]!;
  await command(x, { action: { id: "rewind", entryId: second.id } }, "rewind").catch((e) => { throw new Error(`${(e as Error).message}\n--- screen ---\n${screen()}`); });
  await until("back to before the second prompt", () => !conversation(x.s).entries.some((e) => e.id === second.id), 20_000);
  assert.equal(conversation(x.s).entries.filter((e) => e.kind.case === "user").length, 1, "one prompt left");
  // Claude Code's own conversation lost it too: what it sends the model next.
  const before = fake.requests.length;
  await command(x, { prompt: { text: "third prompt" } }, "the third prompt");
  await until("the third reply", () => fake.requests.length > before && status(x) === 1, 30_000);
  assert.ok(!fake.bodies.at(-1)!.includes("second prompt"), "the model no longer sees the rewound prompt");
  assert.ok(fake.bodies.at(-1)!.includes("third prompt"));
  console.log("  rewound from the client: gone at the client and from what Claude Code sends the model");

  // A fork from the first prompt: a new session in this process, holding
  // what came before it.
  const first = conversation(x.s).entries.find((e) => e.kind.case === "user")!;
  const old = k;
  await command(x, { action: { id: "fork", entryId: first.id } }, "fork");
  const forked = await until("the forked session", () => [...sessions].find(([kk, info]) => kk !== old && !gone.has(kk) && info.folder === work)?.[0], 30_000);
  const y = await subscribe(forked);
  assert.equal(conversation(y.s).entries.filter((e) => e.kind.case === "user").length, 0, "the fork holds what came before the first prompt");
  console.log("  forked from the client: a new session");
}

// --- Codex, on a fake model ------------------------------------------------

async function codexRun(): Promise<void> {
  step("Codex on a fake model: a prompt, an approval, a stop and a quit, all from the client");
  const out = join(T, "codex-bridge");
  execFileSync("bash", [join(repo, "codex/build.sh"), "", out], { cwd: repo, stdio: "inherit" });
  const work = join(T, "codex-work");
  const home = join(T, "codex-home");
  const codexHome = join(home, "codex");
  const sockFile = join(codexHome, "app-server-control", "app-server-control.sock");
  mkdirSync(join(codexHome, "app-server-control"), { recursive: true });
  mkdirSync(work);
  const marker = join(work, "approved-marker");
  let slow = 0;
  const fake = await fakeOpenAI({ trigger: "make the marker", command: "touch approved-marker", slow: () => slow });
  h.onCleanup(() => fake.close());
  // On request, in a read-only sandbox: a command asked to run outside it
  // waits for the person.
  writeFileSync(join(codexHome, "config.toml"), [
    'model = "stand-in"', 'model_provider = "standin"', 'approval_policy = "on-request"', 'sandbox_mode = "read-only"', "check_for_update_on_startup = false", "",
    "[model_providers.standin]", 'name = "stand-in"', `base_url = "${fake.url}"`, 'wire_api = "responses"', "request_max_retries = 0", "stream_max_retries = 0", "",
    `[projects."${work}"]`, 'trust_level = "trusted"', "",
  ].join("\n"));
  const env: NodeJS.ProcessEnv = { ...withoutRex(process.env), CODEX_HOME: codexHome, HOME: home, PIRC_CONFIG: config, PIRC_SERVICE_MANAGER: "none", PIRC_LOG: join(T, "codex-pirc.log"), PLUGIN_DATA: join(home, "plugin"), REX_SERVER: noRex(T) };
  for (const k of ["TMUX", "TMUX_PANE", "TMUX_TMPDIR", "PIRC_LAUNCH", "HERDR_ENV", "HERDR_PANE_ID", "HERDR_SOCKET_PATH"]) delete env[k];
  const { spawn } = await import("node:child_process");
  const { openSync } = await import("node:fs");
  const server = spawn("codex", ["app-server", "--listen", `unix://${sockFile}`], { env, cwd: work, stdio: ["ignore", openSync(join(home, "server.log"), "w"), openSync(join(home, "server.err"), "w")] });
  h.onCleanup(() => void (server.exitCode === null && server.signalCode === null && server.kill("SIGTERM")));
  for (let i = 0; i < 100 && !existsSync(sockFile); i++) await sleep(100);
  assert.ok(existsSync(sockFile), "codex app-server listens");
  const sock = `pirc-codex-${process.pid}`;
  const tmux = (...a: string[]) => execFileSync("tmux", ["-L", sock, "-f", "/dev/null", ...a], { encoding: "utf8", env });
  h.onCleanup(() => {
    try {
      tmux("has-session", "-t", `=${sock}`);
    } catch {
      return;
    }
    tmux("kill-server");
  });
  // A first turn saves the thread, which the bridge follows by its id.
  tmux("new-session", "-d", "-s", sock, "-x", "160", "-y", "45", "-c", work, ...["CODEX_HOME", "HOME", "PIRC_CONFIG"].flatMap((k) => ["-e", `${k}=${env[k]}`]), "codex", "Reply only READY.");
  const screen = () => tmux("capture-pane", "-p", "-t", `=${sock}:`);
  const terminal = Number(tmux("display-message", "-p", "-t", `=${sock}:`, "#{pane_pid}").trim());
  const walk = (p: string): string[] => (existsSync(p) ? readdirSync(p, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(p, e.name)) : [join(p, e.name)])) : []);
  let thread = "";
  for (let i = 0; i < 300 && !thread; i++, await sleep(200)) thread = /([0-9a-f-]{36})\.jsonl$/.exec(walk(join(codexHome, "sessions")).find((f) => f.endsWith(".jsonl")) ?? "")?.[1] ?? "";
  assert.ok(thread, `the terminal's thread is saved\n${screen()}`);
  const bridge = spawn(process.execPath, [join(out, "bridge.mjs"), thread], { env, cwd: work, stdio: ["ignore", openSync(join(home, "bridge.out"), "w"), openSync(join(home, "bridge.err"), "w")] });
  h.onCleanup(() => void (bridge.exitCode === null && bridge.signalCode === null && bridge.kill("SIGTERM")));
  const why = (e: unknown) => new Error(`${(e as Error).message}\n--- screen ---\n${screen()}\n--- model requests ---\n${fake.requests.join("\n")}\n--- bridge ---\n${(() => { try { return readFileSync(join(home, "bridge.err"), "utf8").slice(-2000); } catch { return ""; } })()}`);
  const k = await (async () => {
    const deadline = Date.now() + 90_000;
    for (;;) {
      if (!ch && endpoint()) await connect();
      await drain();
      const found = [...sessions].find(([kk, info]) => !gone.has(kk) && info.folder === work)?.[0];
      if (found) return found;
      if (Date.now() > deadline) throw why(new Error("Codex's session never came"));
      await sleep(500);
    }
  })();
  const x = await subscribe(k);

  // A prompt from the client; Codex's approval, at the terminal and the client.
  await command(x, { prompt: { text: "make the marker" } }, "the prompt").catch((e) => { throw why(e); });
  const req = await until("the approval at the client", () => x.s.requests.find((r) => r.kind.case === "permission"), 60_000).catch((e) => { throw why(e); });
  assert.match(screen(), /Would you like to run the following command\?/, "the terminal shows the approval too");
  await answerRequests(x);
  await until("the command run, on the client's answer", () => existsSync(marker), 30_000).catch((e) => { throw why(e); });
  await until("the approval closed", () => !x.s.requests.some((r) => r.id === req.id), 20_000).catch((e) => { throw why(e); });
  await until("the turn over", () => status(x) === 1, 30_000).catch((e) => { throw why(e); });
  assert.ok(fake.requests.some((r) => r.includes("after-call")), "the command's output went back to the model");
  console.log("  the approval reached the client, and its answer ran the command");

  // A turn stopped from the client while the model has not answered.
  slow = 60_000;
  await command(x, { prompt: { text: "take your time" } }, "the slow prompt").catch((e) => { throw why(e); });
  await until("the slow turn working", () => status(x) === 2, 30_000).catch((e) => { throw why(e); });
  await command(x, { action: { id: "stop" } }, "stop").catch((e) => { throw why(e); });
  await until("the turn stopped", () => status(x) === 1, 30_000).catch((e) => { throw why(e); });
  slow = 0;
  console.log("  a turn stopped from the client");

  // Rewind from the client: Codex's thread/revert, back to before a prompt.
  await command(x, { prompt: { text: "second prompt" } }, "the second prompt").catch((e) => { throw why(e); });
  const said = () => conversation(x.s).entries.filter((e) => e.kind.case === "user");
  await until("the second prompt's turn over", () => status(x) === 1 && said().some((e) => e.kind.case === "user" && e.kind.value.text === "second prompt"), 30_000).catch((e) => { throw why(e); });
  const second = said().find((e) => e.kind.case === "user" && e.kind.value.text === "second prompt")!;
  await command(x, { action: { id: "rewind", entryId: second.id } }, "rewind").catch((e) => { throw why(e); });
  await until("back to before the second prompt", () => !said().some((e) => e.id === second.id), 20_000).catch((e) => { throw why(e); });
  const sent = fake.bodies.length;
  await command(x, { prompt: { text: "third prompt" } }, "the third prompt").catch((e) => { throw why(e); });
  await until("the third prompt's turn over", () => fake.bodies.length > sent && status(x) === 1, 30_000).catch((e) => { throw why(e); });
  const last = fake.bodies.slice(sent).find((b) => b.includes("third prompt")) ?? "";
  assert.ok(last && !last.includes("second prompt"), "the model no longer sees the rewound prompt");
  console.log("  rewound from the client: gone at the client and from what Codex sends the model");

  // Quit from the client: the terminal's Codex exits, and the session goes.
  await command(x, { action: { id: "quit" } }, "quit").catch((e) => { throw why(e); });
  const alive = () => {
    try {
      process.kill(terminal, 0);
      return /Pane is dead/.test(screen()) ? false : true;
    } catch {
      return false;
    }
  };
  await until("the terminal's Codex gone", () => !alive() || !/OpenAI Codex/.test(screen()), 30_000).catch((e) => { throw why(e); });
  await until("the session gone at the client", () => gone.has(k), 120_000).catch((e) => { throw why(e); });
  console.log("  Codex quit from the client");
}

let code = 1;
try {
  await a.ready();
  a.conn.send(create(FrameSchema, { body: { case: "subscribeSessions", value: {} } }));
  if (runPi) await piRun();
  if (runClaude) await claudeRun();
  if (runResume) await resumeRun();
  if (runApproval) await approvalRun();
  if (runCodex) await codexRun();
  code = 0;
  console.log("ok");
} catch (e) {
  console.error(e);
  console.error(`--- pircd's log (tail) ---\n${pircdLog().split("\n").slice(-40).join("\n")}`);
} finally {
  await h.close();
  process.exit(code);
}
