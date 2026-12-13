// A computer request's reply as today's clients read it (carry.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { create } from "@bufbuild/protobuf";
import { ComputerReplySchema } from "@pirc/protocol/v2";

import { computerReplyV1 } from "../src/pircd/carry.ts";

test("past sessions: each by its file to resume and by the ID it had while it ran", () => {
  const r = create(ComputerReplySchema, {
    body: {
      case: "pastSessions",
      value: {
        sessions: [
          { id: "/s/2026-12-13T10-00-00-000Z_aaaa.jsonl", sessionId: "aaaa", title: "pi's", folder: "/w", messages: 3 },
          { id: "bbbb", title: "Claude Code's", folder: "/w" },
        ],
        next: "",
      },
    },
  });
  const m = computerReplyV1("l1", r);
  assert.ok(m.body.case === "pastSessions");
  assert.deepEqual(m.body.value.sessions.map((s) => [s.path, s.sessionId]), [["/s/2026-12-13T10-00-00-000Z_aaaa.jsonl", "aaaa"], ["bbbb", "bbbb"]]);
});
