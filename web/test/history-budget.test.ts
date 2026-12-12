// A chat's history derived in the page (web/core/hosted/model.ts) is not
// cut at a channel frame's size: long tool output does not stop it at a
// few dozen items.
import assert from "node:assert/strict";
import { test } from "node:test";

import { create } from "@bufbuild/protobuf";
import { ComputerSchema, conversation, SessionStateSchema } from "@pirc/protocol/v2";

import { Derivation } from "../../extension/src/pircd/derive.ts";
import { BUDGET } from "../core/hosted/model.ts";

test("a history of 60 tool calls of 60 KB each comes whole", () => {
  const entries = [];
  let parent = "";
  for (let i = 0; i < 60; i++) {
    entries.push({ id: `c${i}`, parent, kind: { case: "call" as const, value: { name: "bash", input: "{}" } } });
    entries.push({ id: `r${i}`, parent: `c${i}`, kind: { case: "result" as const, value: { callId: `c${i}`, status: 3, output: String(i % 10).repeat(60_000) } } });
    parent = `r${i}`;
  }
  const s = create(SessionStateSchema, { leaf: parent, entries });
  const d = new Derivation("i", "s", { computer: () => create(ComputerSchema), budget: () => BUDGET }, 0n);
  const p = conversation(s);
  const { m, cut } = d.historyOf(s, "h1", 200, "", p.entries, false);
  const v = m.body.value as { items: unknown[]; truncated: boolean };
  assert.equal(cut, false);
  assert.equal(v.truncated, false);
  assert.equal(v.items.length, 120, "every call and its result");
});
