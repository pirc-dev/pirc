// A bridge taking another's session over on the same instance (agy's
// --takeover, pircd/agy-find.ts): pircd moves the session to the new link,
// and what the old one says about it as it goes, or its going, ends nothing.
import assert from "node:assert/strict";
import { test } from "node:test";

import { create, fromJson, type JsonValue } from "@bufbuild/protobuf";
import { ErrorCode } from "@pirc/protocol";
import { PiFrameSchema } from "@pirc/protocol/local";
import { ComputerSchema } from "@pirc/protocol/v2";
import { ADAPTER_GRACE_MS, ModelHost } from "../src/pircd/model.ts";

const pi = (j: JsonValue) => fromJson(PiFrameSchema, j);

test("a session taken over on its instance stays when the old link ends it and closes", async () => {
  const kinds: string[] = [];
  const model = new ModelHost({ pircdVersion: "dev", computer: () => create(ComputerSchema), log: () => {}, epoch: "E", invalidCode: ErrorCode.INVALID, onSession: (e) => void kinds.push(e.kind) });
  const old = { instance: "i", version: 4, send: () => {} };
  model.adapterConnected(old);
  model.adapterFrame(old, pi({ snapshot: { sessionId: "s", state: { info: { sessionId: "s", state: { status: 1 } } } } }));
  const next = { instance: "i", version: 4, send: () => {} };
  model.adapterConnected(next);
  model.adapterFrame(next, pi({ snapshot: { sessionId: "s", state: { info: { sessionId: "s", state: { status: 1 } } } } }));
  // The old bridge, stopped, says the session ended, and goes.
  model.adapterFrame(old, pi({ events: { sessionId: "s", events: [{ ended: { reason: 1 } }] } }));
  model.adapterClosed(old);
  await new Promise((r) => setTimeout(r, ADAPTER_GRACE_MS + 300));
  assert.deepEqual(kinds, ["new", "resync"]);
  assert.deepEqual(model.held().map((h) => [h.instance, h.session]), [["i", "s"]]);
});
