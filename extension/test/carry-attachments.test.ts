// Today's clients' files for a model session (pircd/carry.ts), as today's
// pis take them: a file sent again from offset 0 starts afresh, a prompt
// refused drops every file it named, and a client's files waiting count
// per session.
import assert from "node:assert/strict";
import { test } from "node:test";

import { fromJson, type JsonValue } from "@bufbuild/protobuf";
import { SessionMessageSchema, type SessionMessage } from "@pirc/protocol";
import { PiFrameSchema } from "@pirc/protocol/local";

import { Carry } from "../src/pircd/carry.ts";

function setup() {
  const c = new Carry({ accountDir: "/nonexistent", instanceId: "pircd", computerName: "x", log: () => {}, ended: () => {} });
  const sent: { case: string; value: { command: { body: { case: string; value: { attachments: { inline: Uint8Array }[] } } } } }[] = [];
  const a = { instance: "i", send: (k: unknown) => void sent.push(k as (typeof sent)[0]) };
  c.model.adapterConnected(a);
  for (const s of ["s", "t"]) c.model.adapterFrame(a, fromJson(PiFrameSchema, { snapshot: { sessionId: s, state: { info: { sessionId: s }, run: "r1" } } }));
  const key = new Uint8Array(32).fill(9);
  const replies: string[] = [];
  const req = (session: string, j: JsonValue) =>
    (c as unknown as { request: (i: string, s: string, k: Uint8Array, m: SessionMessage, d: (m: SessionMessage) => void) => void }).request("i", session, key, fromJson(SessionMessageSchema, j), (m) =>
      replies.push(m.body.case === "error" ? `error ${m.body.value.message}` : String(m.body.case)),
    );
  const b64 = (n: number) => Buffer.alloc(n, 1).toString("base64");
  const chunk = (id: string, offset: number, n: number, session = "s") => req(session, { attachmentChunk: { id, offset: String(offset), data: b64(n) } });
  const prompt = (rid: string, files: [string, number][], session = "s") => req(session, { prompt: { requestId: rid, text: "see", attachments: files.map(([id, size]) => ({ id, name: id, mimeType: "application/pdf", size: String(size) })) } });
  const prompts = () => sent.filter((k) => k.case === "command");
  return { chunk, prompt, prompts, replies };
}

test("a file sent again from offset 0 starts afresh", () => {
  const { chunk, prompt, prompts, replies } = setup();
  chunk("f1", 0, 1000);
  prompt("p1", [["f1", 2000]]);
  assert.deepEqual(replies, ["error f1 came incomplete"]);
  chunk("f1", 0, 1000);
  chunk("f1", 1000, 1000);
  prompt("p2", [["f1", 2000]]);
  assert.equal(prompts().length, 1);
  assert.equal(prompts()[0]!.value.command.body.value.attachments[0]!.inline.length, 2000);
});

test("a prompt refused drops every file it named", () => {
  const { chunk, prompt, prompts, replies } = setup();
  chunk("g1", 0, 1000);
  chunk("g2", 0, 6 << 20);
  prompt("p1", [["g1", 2000], ["g2", 6 << 20]]);
  assert.deepEqual(replies, ["error g1 came incomplete"]);
  // g2's 6 MiB no longer count: a 5 MiB file fits under the 10 MiB.
  chunk("h1", 0, 5 << 20);
  prompt("p2", [["h1", 5 << 20]]);
  assert.equal(prompts().length, 1);
});

test("a client's files waiting count per session; a piece out of order fails its file", () => {
  const { chunk, prompt, prompts, replies } = setup();
  chunk("a1", 0, 8 << 20, "s");
  chunk("b1", 0, 8 << 20, "t");
  prompt("pt", [["b1", 8 << 20]], "t");
  assert.equal(prompts().length, 1, "the other session's file does not count");
  chunk("c1", 0, 10);
  chunk("c1", 20, 10);
  prompt("pc", [["c1", 20]]);
  assert.deepEqual(replies, ["error its file's pieces came out of order"]);
});
