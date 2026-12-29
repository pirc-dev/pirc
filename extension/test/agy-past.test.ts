// The Antigravity CLI's past conversations, from its summaries table as
// the CLI 1.6 keeps it.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { agyPastSessions, folderOf, timeOf } from "../src/agy/past.ts";

function home(rows: [string, string, string, number, string, string, number?, number?][], stores: string[]): string {
  const h = mkdtempSync(join(tmpdir(), "agy-past-"));
  mkdirSync(join(h, "conversations"));
  for (const id of stores) writeFileSync(join(h, "conversations", `${id}.db`), "");
  const db = new DatabaseSync(join(h, "conversation_summaries.db"));
  db.exec("CREATE TABLE `conversation_summaries` (`conversation_id` text,`title` text NOT NULL DEFAULT \"\",`preview` text NOT NULL DEFAULT \"\",`step_count` integer NOT NULL DEFAULT 0,`last_modified_time` datetime NOT NULL,`workspace_uris` text NOT NULL,`status` text NOT NULL DEFAULT \"\",`nesting_depth` integer NOT NULL DEFAULT 0,`non_top_level` numeric NOT NULL DEFAULT false, PRIMARY KEY (`conversation_id`))");
  const ins = db.prepare("insert into conversation_summaries (conversation_id, title, preview, step_count, last_modified_time, workspace_uris, nesting_depth, non_top_level) values (?, ?, ?, ?, ?, ?, ?, ?)");
  for (const [id, title, preview, steps, at, uris, depth = 0, nonTop = 0] of rows) ins.run(id, title, preview, steps, at, uris, depth, nonTop);
  db.close();
  return h;
}

test("the CLI's times and folders as it keeps them", () => {
  assert.equal(timeOf("2026-12-29 10:32:11.442867+00:00"), Date.UTC(2026, 11, 29, 10, 32, 11, 442));
  assert.equal(timeOf("not a time"), 0);
  assert.equal(folderOf('["file:///w/a%20b","file:///other"]'), "/w/a b");
  assert.equal(folderOf("[]"), "");
  assert.equal(folderOf("not json"), "");
});

test("past conversations: newest first, in the folder asked, with no subagent's, none without its store, and not the one followed", async () => {
  const A = "aaaaaaaa-0000-4000-8000-000000000001", B = "bbbbbbbb-0000-4000-8000-000000000002", C = "cccccccc-0000-4000-8000-000000000003", D = "dddddddd-0000-4000-8000-000000000004", E = "eeeeeeee-0000-4000-8000-000000000005";
  const h = home(
    [
      [A, "Clouds", "how do clouds form", 4, "2026-12-29 09:00:00.000000+00:00", '["file:///w"]'],
      [B, "Rain", "and rain?", 8, "2026-12-29 10:00:00.000000+00:00", '["file:///w"]'],
      [C, "Elsewhere", "x", 2, "2026-12-29 11:00:00.000000+00:00", '["file:///other"]'],
      [D, "A subagent's", "y", 2, "2026-12-29 12:00:00.000000+00:00", '["file:///w"]', 1, 1],
      [E, "Store gone", "z", 2, "2026-12-29 13:00:00.000000+00:00", '["file:///w"]'],
    ],
    [A, B, C, D],
  );
  const all = await agyPastSessions({ folder: "", max: 0, cursor: "" }, h);
  assert.deepEqual(all.sessions!.map((s) => s.id), [C, B, A]);
  const here = await agyPastSessions({ folder: "/w", max: 0, cursor: "" }, h, (id) => id === B);
  assert.deepEqual(here.sessions!.map((s) => [s.id, s.title, s.folder, s.firstPrompt, s.messages]), [[A, "Clouds", "/w", "how do clouds form", 4]]);
  const first = await agyPastSessions({ folder: "", max: 2, cursor: "" }, h);
  assert.deepEqual(first.sessions!.map((s) => s.id), [C, B]);
  const second = await agyPastSessions({ folder: "", max: 2, cursor: first.next! }, h);
  assert.deepEqual([second.sessions!.map((s) => s.id), second.next], [[A], ""]);
  assert.equal(all.agent, "agy");
});
