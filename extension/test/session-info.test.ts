// pi's /session and /export for a client (pi/session-info.ts), and /copy's
// reply (protocol latestReply), and the three on the session model.
import { create } from "@bufbuild/protobuf";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";
import { EntrySchema, latestReply } from "@pirc/protocol/session";

import { branchJsonl, exportSession, runPi, sessionInfo, sessionInfoText } from "../src/pi/session-info.ts";
import { FakePi, user } from "./fake-pi.ts";

const u = (input: number, output: number, cacheRead: number, cacheWrite: number, cost: number) => ({ input, output, cacheRead, cacheWrite, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: cost } });

function pi() {
  const p = new FakePi();
  p.persist(user("hi"));
  p.persist({ role: "assistant", content: [{ type: "text", text: "a" }, { type: "toolCall", id: "c1", name: "read", arguments: {} }, { type: "toolCall", id: "c2", name: "ls", arguments: {} }], usage: u(100, 20, 300, 50, 0.5), stopReason: "toolUse", timestamp: 0 } as never);
  p.persist({ role: "toolResult", toolCallId: "c1", toolName: "read", content: [], isError: false, timestamp: 0 } as never);
  p.persist({ role: "assistant", content: [{ type: "text", text: "done" }], usage: u(10, 5, 0, 0, 0.25), stopReason: "stop", timestamp: 0 } as never);
  return p;
}

test("/session: pi's counts and totals, in its words", () => {
  const p = pi();
  p.sessionFile = "/sessions/x.jsonl";
  p.sessionName = "fix the bug";
  const sm = p.ctx().sessionManager;
  const s = sessionInfo(sm, { tokens: 420, contextWindow: 1000 });
  assert.deepEqual(s.messages, { total: 4, user: 1, assistant: 2, toolCalls: 2, toolResults: 1 });
  assert.deepEqual(s.tokens, { input: 110, output: 25, cacheRead: 300, cacheWrite: 50 });
  assert.equal(s.cost, 0.75);
  const text = sessionInfoText(s);
  assert.match(text, /^Name: fix the bug\nFile: \/sessions\/x\.jsonl\nID: /);
  assert.match(text, /Total: 4\nUser: 1\nAssistant: 2\nTools: 2 calls, 1 results/);
  assert.match(text, /Input: 460\n {2}Cached: 300 \(65\.2%\)\n {2}Uncached: 160 \(50 written to cache\)\nOutput: 25\nTotal: 485/);
  assert.match(text, /Context\n420 of 1,000 \(42\.0%\)/);
  assert.match(text, /Cost\nTotal: \$0\.750$/);
  assert.match(sessionInfoText({ ...s, file: undefined, cost: 0, context: { window: 1000 } }), /File: not saved yet[\s\S]*Window: 1,000 \(use not known until the next reply\)$/);
});

test("/export: JSONL of the branch where asked, HTML through pi --export, paths the session folder's", async () => {
  const p = pi();
  p.folder = mkdtempSync(join(tmpdir(), "export-"));
  const sm = p.ctx().sessionManager;
  const ran: string[][] = [];
  const run = async (args: string[]): Promise<void> => {
    ran.push(args);
    assert.ok(existsSync(args[1]!), "the copy is there while pi reads it");
  };
  const jsonl = await exportSession(sm, "out/s.jsonl", run);
  assert.equal(jsonl, join(p.folder, "out/s.jsonl"));
  const lines = readFileSync(jsonl, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(lines[0].type, "session");
  assert.equal(lines.length, 5);
  assert.deepEqual(lines.slice(1).map((l) => l.parentId), [null, ...lines.slice(1, -1).map((l) => l.id)]);
  assert.equal(readFileSync(jsonl, "utf8"), branchJsonl(sm).replace(/"timestamp":"[^"]*"/, `"timestamp":"${lines[0].timestamp}"`));
  assert.equal(ran.length, 0, "JSONL is written here");
  await assert.rejects(exportSession(sm, "", run), /not saved yet/);
  p.sessionFile = join(p.folder, "2026_abc.jsonl");
  writeFileSync(p.sessionFile, "");
  assert.equal(await exportSession(sm, "", run), join(p.folder, "pi-session-2026_abc.html"));
  assert.equal(await exportSession(sm, '"my file.html" extra', run), join(p.folder, "my file.html"));
  // An unclosed quote names no path, as pi takes it.
  assert.equal(await exportSession(sm, '"my file.html', run), join(p.folder, "pi-session-2026_abc.html"));
  const abs = join(p.folder, "abs", "x.html");
  assert.equal(await exportSession(sm, abs, run), abs);
  // Each from a copy of the session, named as its file, gone afterwards;
  // never the file pi is writing to.
  assert.equal(ran.length, 4);
  for (const a of ran) {
    assert.equal(a[0], "--export");
    assert.notEqual(a[1], p.sessionFile);
    assert.equal(basename(a[1]!), "2026_abc.jsonl");
    assert.equal(existsSync(a[1]!), false);
  }
  await assert.rejects(exportSession(sm, "", async () => { throw new Error("no such theme"); }), /no such theme/);
});

test("/copy takes the last reply with text or that ended its turn, as pi does", () => {
  const e = (id: string, kind: any, aside = false) => create(EntrySchema, { id, kind, aside });
  const agent = (texts: string[], stopReason: number, thinking = "") => ({ case: "agent", value: { stopReason, blocks: [...(thinking ? [{ kind: 2, text: thinking }] : []), ...texts.map((text) => ({ kind: 1, text }))] } });
  assert.equal(latestReply([]), undefined);
  assert.equal(latestReply([e("1", agent(["one ", "two"], 1, "hmm"))]), "one two");
  assert.equal(latestReply([e("1", agent(["kept"], 1)), e("2", agent([], 2)), e("3", { case: "user", value: { text: "hi" } })]), "kept", "a reply only calling tools is passed over");
  assert.equal(latestReply([e("1", agent(["kept"], 1)), e("2", agent(["aside"], 1), true)]), "kept", "an aside is not the conversation's");
  assert.equal(latestReply([e("1", agent(["kept"], 1)), e("2", agent([" "], 1))]), undefined, "a reply that ended its turn empty is the last");
});

test("pi --export run for real: its arguments after the command, its last line of complaint without pi's prefix", async () => {
  const dir = mkdtempSync(join(tmpdir(), "runpi-"));
  const ok = runPi(["sh", "-c", 'printf "%s\\n" "$@" > "$0"', join(dir, "args")]);
  await ok(["--export", "a b.jsonl", "out.html"]);
  assert.equal(readFileSync(join(dir, "args"), "utf8"), "--export\na b.jsonl\nout.html\n");
  await assert.rejects(runPi(["sh", "-c", 'echo warming up >&2; echo "Error: File not found: x" >&2; exit 1'])([]), { message: "File not found: x" });
});

test("/export's HTML: of the branch the session is on, not the one written last", async () => {
  const p = pi();
  p.folder = mkdtempSync(join(tmpdir(), "export-"));
  p.sessionFile = join(p.folder, "s.jsonl");
  writeFileSync(p.sessionFile, "");
  const sm = p.ctx().sessionManager;
  // Gone back to the first reply: pi's leaf is there, in memory only.
  const live = p.entries[1]!.id;
  (sm as { getLeafId: () => string | null }).getLeafId = () => live;
  let copy = "";
  await exportSession(sm, "", async (args) => void (copy = readFileSync(args[1]!, "utf8")));
  const lines = copy.trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(lines[0].type, "session");
  assert.equal(lines.at(-1).id, live, "pi opens a file at its last entry");
  assert.deepEqual(new Set(lines.slice(1).map((l) => l.id)), new Set(p.entries.map((e) => e.id)), "every entry kept");
});

test("pi --export that takes too long is stopped, and says so", async () => {
  await assert.rejects(runPi(["sh", "-c", "sleep 5"], 100)([]), { message: "pi --export took too long (over 0 s)" });
});
