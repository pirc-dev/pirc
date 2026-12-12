// What pircd does with a log besides applying events: trim it to a cap per
// path, and answer a page from what it holds.
import { create } from "@bufbuild/protobuf";
import assert from "node:assert/strict";
import { test } from "node:test";
import { applyPage, EntrySchema, PageSchema, pageFrom, path, SessionStateSchema, trim } from "../session.ts";

const chain = (n: number, prefix = "e", child = "", from = "") =>
  Array.from({ length: n }, (_, i) => create(EntrySchema, { id: `${prefix}${i + 1}`, parent: i ? `${prefix}${i}` : from, childId: child }));

test("trim keeps the newest of each path, the session's and each child's, and drops branches left", () => {
  const main = chain(6);
  const side = create(EntrySchema, { id: "b4", parent: "e3" });
  const kid = chain(4, "k", "c1");
  const s = create(SessionStateSchema, { entries: [...main, side, ...kid], leaf: "e6", childLeaves: { c1: "k4" } });
  trim(s, 2);
  assert.deepEqual(s.entries.map((e) => e.id).sort(), ["e5", "e6", "k3", "k4"]);
});

test("pageFrom answers only what it holds whole", () => {
  const s = create(SessionStateSchema, { entries: chain(6).slice(2), leaf: "e6" });
  // e3..e6 held: the 3 up to e5 are e3..e5, with more before.
  const p = pageFrom(s, "e5", 3)!;
  assert.deepEqual(p.entries.map((e) => e.id), ["e3", "e4", "e5"]);
  assert.equal(p.more, true);
  assert.equal(p.upto, "e5");
  // 4 up to e5 would need e2, not held: the adapter answers.
  assert.equal(pageFrom(s, "e5", 4), undefined);
  assert.equal(pageFrom(s, "e9", 1), undefined);
  assert.equal(pageFrom(s, "e5", 0), undefined);
  // From the first entry: no more.
  const all = create(SessionStateSchema, { entries: chain(3), leaf: "e3" });
  assert.equal(pageFrom(all, "e3", 10)!.more, false);
  assert.deepEqual(pageFrom(all, "e3", 10)!.entries.map((e) => e.id), ["e1", "e2", "e3"]);
});

test("trim to nothing keeps nothing", () => {
  const s = create(SessionStateSchema, { entries: chain(3), leaf: "e3" });
  trim(s, 0);
  assert.deepEqual(s.entries, []);
});

test("a path through a cycle of parents ends, with nothing missing", () => {
  const a = create(EntrySchema, { id: "a", parent: "b" });
  const b = create(EntrySchema, { id: "b", parent: "a" });
  const s = create(SessionStateSchema, { entries: [a, b], leaf: "b" });
  const p = path(s, "b");
  assert.deepEqual(p.entries.map((e) => e.id), ["a", "b"]);
  assert.equal(p.missing, "");
});

test("a page, by default, is a client's: an unexpanded child's entries are not kept", () => {
  const s = create(SessionStateSchema, { entries: chain(1), leaf: "e1" });
  applyPage(s, create(PageSchema, { upto: "k1", entries: chain(1, "k", "c1") }));
  assert.deepEqual(s.entries.map((e) => e.id), ["e1"]);
});
