// Answers a pi kept for repeats before the session model carried its
// sessions (pircd/carry.ts, keep): a repeat of one gets it and is not
// run; another client's, another session's, or a new request runs.
import assert from "node:assert/strict";
import { test } from "node:test";

import { create, fromJson, toBinary, type JsonValue } from "@bufbuild/protobuf";
import { SessionMessageSchema, type SessionMessage } from "@pirc/protocol";
import { PiFrameSchema } from "@pirc/protocol/local";

import { Carry } from "../src/pircd/carry.ts";

test("a repeat of a request a pi answered before the model is answered as it was, and not run", () => {
  const c = new Carry({ accountDir: "/nonexistent", instanceId: "pircd", computerName: "x", log: () => {}, ended: () => {} });
  const sent: { case: string }[] = [];
  const a = { instance: "i", send: (k: unknown) => void sent.push(k as { case: string }) };
  c.model.adapterConnected(a);
  for (const s of ["s", "t"]) c.model.adapterFrame(a, fromJson(PiFrameSchema, { snapshot: { sessionId: s, state: { info: { sessionId: s } } } }));
  const key = new Uint8Array(32).fill(9);
  const other = new Uint8Array(32).fill(8);
  const accepted = create(SessionMessageSchema, { body: { case: "accepted", value: { requestId: "n1" } } });
  c.keep([{ sessionId: "s", clientKey: key, requestId: "n1", message: toBinary(SessionMessageSchema, accepted) }]);
  const replies: string[] = [];
  const req = (session: string, k: Uint8Array, j: JsonValue) =>
    (c as unknown as { request: (i: string, s: string, k: Uint8Array, m: SessionMessage, d: (m: SessionMessage) => void) => void }).request("i", session, k, fromJson(SessionMessageSchema, j), (m) => replies.push(m.body.case === "error" ? `error ${m.body.value.message}` : String(m.body.case)));
  const commands = () => sent.filter((k) => k.case === "command").length;
  req("s", key, { prompt: { requestId: "n1", text: "again" } });
  assert.deepEqual([replies, commands()], [["accepted"], 0], "the kept answer, nothing run");
  req("s", other, { prompt: { requestId: "n1", text: "theirs" } });
  req("t", key, { prompt: { requestId: "n1", text: "elsewhere" } });
  req("s", key, { prompt: { requestId: "n2", text: "new" } });
  assert.equal(commands(), 3, `another client's, another session's and a new request run: ${replies}`);
});
