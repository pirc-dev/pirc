import assert from "node:assert/strict";
import { test } from "node:test";

import { readPhoto, type ModelCall } from "../core/photos.ts";

const photo = { ref: "p1", mediaType: "image/jpeg", name: "a.jpg", size: 5 };
const b64 = (s: string) => Buffer.from(s).toString("base64");

test("a photo read piece by piece, from each piece's end, until no more", async () => {
  const asked: unknown[] = [];
  const pieces: Record<string, { data: string; more: boolean }> = { "0": { data: b64("abc"), more: true }, "3": { data: b64("de"), more: false } };
  const model: ModelCall = async (session, cmd) => {
    asked.push([session, cmd]);
    const off = (cmd.detail as { offset: string }).offset;
    return { ok: true, reply: { detail: { ...pieces[off], mediaType: "image/jpeg" } } };
  };
  const got = await readPhoto(model, "s1", photo);
  assert.equal(Buffer.from(got!.data).toString(), "abcde");
  assert.equal(got!.type, "image/jpeg");
  assert.deepEqual(asked, [["s1", { detail: { ref: "p1", part: 4, offset: "0" } }], ["s1", { detail: { ref: "p1", part: 4, offset: "3" } }]]);
});

test("a refusal, an empty piece that says more, or nothing at all, is no photo", async () => {
  assert.equal(await readPhoto(async () => ({ ok: false, code: "NOT_FOUND", message: "not held" }), "s", photo), undefined);
  let n = 0;
  assert.equal(await readPhoto(async () => (n++, { ok: true, reply: { detail: { more: true } } }), "s", photo), undefined);
  assert.equal(n, 1, "it stops at once rather than asking forever");
  assert.equal(await readPhoto(async () => ({ ok: true, reply: { detail: { more: false } } }), "s", photo), undefined);
});

test("the session model names a user message no person sent, and the photos to fetch, sent or received", async () => {
  const { create } = await import("@bufbuild/protobuf");
  const { SessionStateSchema } = await import("@pirc/protocol/v2");
  const { sessionModel } = await import("../core/model.ts");
  const s = create(SessionStateSchema, {
    leaf: "e4",
    entries: [
      { id: "e1", kind: { case: "user", value: { text: "hi", from: 2 } } },
      { id: "e2", parent: "e1", kind: { case: "user", value: { text: "Task done", from: 3 } } },
      { id: "e3", parent: "e2", kind: { case: "user", value: { text: "look", attachments: [{ name: "p.png", mediaType: "image/png", size: 99_000n, ref: "photo:p.png" }] } } },
      // What the agent sent the person: the image that came whole needs no fetch.
      { id: "e4", parent: "e3", kind: { case: "custom", value: { label: "Sent to you", markdown: "The mockups", images: [{ name: "a.png", mediaType: "image/png", size: 2_000_000n, ref: "photo:sent-a.png" }, { name: "b.png", mediaType: "image/png", size: 3n, inline: new Uint8Array([1, 2, 3]), ref: "photo:sent-b.png" }] } } },
    ],
  });
  const m = sessionModel(s);
  assert.equal(m.usage, undefined, "no usage said, none shown");
  assert.deepEqual(m.noPerson, ["e2"]);
  assert.deepEqual(m.photos, { e3: [{ ref: "photo:p.png", mediaType: "image/png", name: "p.png", size: 99_000 }], e4: [{ ref: "photo:sent-a.png", mediaType: "image/png", name: "a.png", size: 2_000_000 }] });
});

test("the session model's usage: context with no cost for a subscription, and cost when counted", async () => {
  const { create } = await import("@bufbuild/protobuf");
  const { SessionStateSchema } = await import("@pirc/protocol/v2");
  const { sessionModel } = await import("../core/model.ts");
  assert.deepEqual(sessionModel(create(SessionStateSchema, { usage: { contextTokens: 300_000n, contextWindow: 1_000_000n } })).usage, { contextWindow: 1_000_000, contextTokens: 300_000 });
  assert.deepEqual(sessionModel(create(SessionStateSchema, { usage: { contextTokens: 0n, contextWindow: 200_000n, cost: 1.5 } })).usage, { contextWindow: 200_000, cost: 1.5 }, "unknown right after a compaction");
  assert.equal(sessionModel(create(SessionStateSchema, { usage: { contextTokens: 5n, contextWindow: 0n } })).usage, undefined, "no window, no model to measure against");
});
