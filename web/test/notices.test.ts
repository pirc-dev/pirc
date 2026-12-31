// Which of an agent's notices the page keeps beside the conversation
// (core/model.ts, SessionModel.notices): those a host says when it showed
// are in the chat at that moment, so only the rest stay above the box.
import assert from "node:assert/strict";
import { test } from "node:test";

import { create } from "@bufbuild/protobuf";
import { SessionStateSchema } from "@pirc/protocol/v2";

import { sessionModel } from "../core/model.ts";

test("a notice that says when it was shown is in the chat, not pinned beside it; one from an older host, without a time, stays beside it", () => {
  const state = create(SessionStateSchema, {
    info: { sessionId: "s" },
    panels: {
      notices: [
        { id: "n1", severity: 1, title: "", text: "shown at a moment", at: 1_700_000_000_000n },
        { id: "n2", severity: 2, title: "Old host", text: "no time" },
      ],
    },
  });
  assert.deepEqual(sessionModel(state).notices, [{ id: "n2", severity: 2, title: "Old host", text: "no time" }]);
});
