// Claude Code's past sessions from its transcripts' folders.
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { create } from "@bufbuild/protobuf";
import { ListPastSessionsSchema } from "@pirc/protocol/v2";

import { pastSessions, projectDir, queuedOf, titleOf } from "../src/claude/past.ts";

const root = mkdtempSync(join(tmpdir(), "pirc-claude-past-"));
function transcript(folder: string, id: string, lines: object[], mtime: number) {
  const dir = join(root, projectDir(folder));
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${id}.jsonl`);
  writeFileSync(path, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  utimesSync(path, mtime, mtime);
  return path;
}
const user = (text: unknown, extra = {}) => ({ type: "user", cwd: "/w/app", timestamp: "2026-12-01T10:00:00.000Z", message: { role: "user", content: text }, ...extra });
transcript("/w/app", "a1", [{ type: "custom-title", customTitle: "old name", sessionId: "a1" }, user("<local-command-caveat>x</local-command-caveat>", { isMeta: true }), user([{ type: "text", text: "fix the build\nplease" }]), { type: "custom-title", customTitle: "build fix", sessionId: "a1" }], 1_800_000_000);
transcript("/w/app", "a2", [user("<command-name>/model</command-name><command-args>opus</command-args>"), { type: "ai-title", aiTitle: "Model switch", sessionId: "a2" }], 1_800_000_500);
const other = transcript("/w/other", "b1", [{ ...user("hello"), cwd: "/w/other" }], 1_800_000_100);

test("newest first, a page at a time, each with its folder, first prompt and latest name", () => {
  const p1 = pastSessions(create(ListPastSessionsSchema, { max: 2 }), root);
  assert.deepEqual(p1.sessions?.map((s) => s.id), ["a2", "b1"]);
  assert.equal(p1.next, "1800000100000:b1");
  const p2 = pastSessions(create(ListPastSessionsSchema, { max: 2, cursor: p1.next }), root);
  assert.deepEqual(p2.sessions?.map((s) => [s.id, s.title, s.folder, s.firstPrompt]), [["a1", "build fix", "/w/app", "fix the build"]]);
  assert.equal(p2.next, "");
  assert.equal(p1.sessions?.[0].firstPrompt, "/model opus");
  assert.equal(p1.sessions?.[0].title, "Model switch");
});

test("one folder's only, and the running session left out", () => {
  const p = pastSessions(create(ListPastSessionsSchema, { folder: "/w/app" }), root, (id) => id === "a2");
  assert.deepEqual(p.sessions?.map((s) => s.id), ["a1"]);
  assert.equal(titleOf(other), undefined);
  assert.equal(titleOf(join(root, "missing.jsonl")), undefined);
});

test("Fable review round 3: folders that share a project directory are told apart by each session's own", () => {
  transcript("/w/my-app", "c1", [{ ...user("dash"), cwd: "/w/my-app" }], 1_800_000_200);
  transcript("/w/my/app", "c2", [{ ...user("slash"), cwd: "/w/my/app" }], 1_800_000_300);
  const p = pastSessions(create(ListPastSessionsSchema, { folder: "/w/my-app" }), root);
  assert.deepEqual(p.sessions?.map((s) => s.id), ["c1"]);
});

test("Fable review round 4: an unreadable transcript is listed without its head, not a failed listing", () => {
  const p = transcript("/w/locked", "z1", [user("x")], 1_800_000_400);
  chmodSync(p, 0o000);
  try {
    const got = pastSessions(create(ListPastSessionsSchema, { folder: "/w/locked" }), root);
    assert.deepEqual(got.sessions?.map((s) => s.id), ["z1"]);
  } finally {
    chmodSync(p, 0o600);
  }
});

test("queuedOf: the messages sent while a turn ran, oldest first, a prompt of blocks by its text", () => {
  const path = join(root, "queued.jsonl");
  writeFileSync(path, [
    { type: "user", timestamp: "2026-12-01T10:00:00.000Z", message: { role: "user", content: "typed" } },
    { type: "attachment", timestamp: "2026-12-01T10:00:09.000Z", attachment: { type: "queued_command", prompt: [{ type: "text", text: "second" }], timestamp: "2026-12-01T10:00:08.000Z" } },
    { type: "attachment", timestamp: "2026-12-01T10:00:05.000Z", attachment: { type: "queued_command", prompt: "first" } },
    { type: "attachment", timestamp: "2026-12-01T10:00:06.000Z", attachment: { type: "edited_text_file", prompt: "not one" } },
  ].map((l) => JSON.stringify(l)).join("\n") + "\n");
  assert.deepEqual(queuedOf(path), [
    { at: Date.parse("2026-12-01T10:00:05.000Z"), text: "first" },
    { at: Date.parse("2026-12-01T10:00:08.000Z"), text: "second" },
  ]);
  assert.deepEqual(queuedOf(join(root, "none.jsonl")), []);
});
