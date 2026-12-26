// Files on a session's computer for links in replies (core/files.ts): read
// in pieces, a few at a time, what a shorter piece left out asked for in
// order, read again once when the file changes, refusals in words; which
// links are files; how each kind of file is shown.
import assert from "node:assert/strict";
import { test } from "node:test";

import { beside, fenced, fileKind, fileRefusal, linkedFile, readFile, type FilePiece } from "../core/files.ts";

// A computer holding `data`, giving pieces of at most `piece` bytes.
function computer(data: Uint8Array, piece: number, o: { short?: number; mediaType?: string } = {}) {
  const asked: number[] = [];
  let inFlight = 0;
  let most = 0;
  const read = async (offset: number): Promise<FilePiece> => {
    asked.push(offset);
    inFlight++;
    most = Math.max(most, inFlight);
    await new Promise((r) => setTimeout(r, 1));
    inFlight--;
    // One piece shorter than the rest, as a smaller frame would give.
    const n = offset === o.short ? Math.floor(piece / 2) : piece;
    const end = Math.min(data.length, offset + n);
    return { ok: true, data: data.subarray(offset, end), size: data.length, mediaType: o.mediaType ?? "text/plain", more: end < data.length };
  };
  return { read, asked, most: () => most };
}

const bytes = (n: number) => Uint8Array.from({ length: n }, (_, i) => i % 251);

test("a file whole, its pieces four at a time", async () => {
  const data = bytes(10_000);
  const c = computer(data, 1000);
  const got: number[] = [];
  const r = await readFile(c.read, { got: (n) => got.push(n) });
  assert.ok(r.ok);
  assert.deepEqual(r.data, data);
  assert.equal(c.most(), 4);
  assert.equal(c.asked.length, 10);
  assert.equal(got.at(-1), 10_000);
});

test("a piece shorter than the first: what it left out is asked for after", async () => {
  const data = bytes(5000);
  const c = computer(data, 1000, { short: 2000 });
  const r = await readFile(c.read);
  assert.ok(r.ok);
  assert.deepEqual(r.data, data);
  assert.ok(c.asked.includes(2500));
});

test("a file that changes while it is read is read again, once; then it fails", async () => {
  const size = 3000;
  let calls = 0;
  const read = async (offset: number): Promise<FilePiece> => {
    calls++;
    // Grows after the first piece, every time.
    const s = offset === 0 ? size : size + 1;
    return { ok: true, data: new Uint8Array(Math.min(1000, s - offset)), size: s, mediaType: "", more: offset + 1000 < s };
  };
  const r = await readFile(read, { flight: 1 });
  assert.deepEqual(r, { ok: false, why: "The file changed while it was read." });
  assert.equal(calls, 4);
  // Grown once, after its first piece: the second read has it whole.
  let n = 0;
  const once = async (offset: number): Promise<FilePiece> => {
    const s = n++ === 0 ? 2000 : 2500;
    return { ok: true, data: new Uint8Array(Math.min(1000, s - offset)), size: s, mediaType: "", more: offset + 1000 < s };
  };
  const r2 = await readFile(once, { flight: 1 });
  assert.ok(r2.ok);
  assert.equal(r2.size, 2500);
});

test("refusals in words: an older computer is told to update", async () => {
  assert.deepEqual(await readFile(async () => ({ ok: false, code: 4, message: "no such file: /a" })), { ok: false, why: "No such file: /a" });
  assert.match(fileRefusal(8, "not offered by this agent"), /older than file links: update it/);
  const big = await readFile(async () => ({ ok: true, data: new Uint8Array(1), size: 100, mediaType: "", more: true }), { max: 10 });
  assert.equal(big.ok, false);
  // A later piece refused: its words.
  const later = await readFile(async (o) => (o === 0 ? { ok: true, data: new Uint8Array(10), size: 30, mediaType: "", more: true } : { ok: false, code: 1, message: "gone away" }));
  assert.deepEqual(later, { ok: false, why: "Gone away" });
});

test("which links are files", () => {
  assert.equal(linkedFile("/Users/me/src/game/MERGE-INSTRUCTIONS-README-AND-DELETE.md"), "/Users/me/src/game/MERGE-INSTRUCTIONS-README-AND-DELETE.md");
  assert.equal(linkedFile("file:///a/b%20c.md"), "/a/b c.md");
  assert.equal(linkedFile("src/a.ts:12"), "src/a.ts:12");
  assert.equal(linkedFile("/a/b.ts#L10"), "/a/b.ts");
  assert.equal(linkedFile("docs/My%20File.md"), "docs/My File.md");
  for (const web of ["https://pirc.dev", "mailto:a@b.c", "#top", "?q=1", "//example.com/x", undefined, ""]) assert.equal(linkedFile(web), undefined, String(web));
});

test("how a file is shown", () => {
  const text = new TextEncoder().encode("hello\n");
  assert.equal(fileKind("/a/README.md", "text/markdown", text), "markdown");
  assert.equal(fileKind("/a/x.ts", "application/octet-stream", text), "text");
  assert.equal(fileKind("/a/Makefile2", "application/octet-stream", text), "text");
  assert.equal(fileKind("/a/blob", "application/octet-stream", Uint8Array.of(0, 1, 2)), "other");
  assert.equal(fileKind("/a/bad", "application/octet-stream", Uint8Array.of(0xff, 0xfe, 0x41)), "other");
  assert.equal(fileKind("/a/p.png", "image/png", Uint8Array.of(0x89)), "image");
  assert.equal(fileKind("/a/d.pdf", "application/pdf", Uint8Array.of(0x25)), "pdf");
  // Cut inside a character at 8 KiB: still text.
  const long = new TextEncoder().encode("é".repeat(5000));
  assert.equal(fileKind("/a/notes", "application/octet-stream", long), "text");
});

test("a file as a code block, fenced past its own backticks; links beside a file", () => {
  assert.equal(fenced("a\n", "ts"), "```ts\na\n```\n");
  assert.equal(fenced("x ````` y", undefined), "``````\nx ````` y\n``````\n");
  assert.equal(beside("/w/docs/a.md", "b.md"), "/w/docs/b.md");
  assert.equal(beside("/w/docs/a.md:3", "../src/c.ts"), "/w/src/c.ts");
  assert.equal(beside("/a.md", "../../x"), "/x");
  assert.equal(beside("docs/a.md", "b.md"), "docs/b.md");
  assert.equal(beside("docs/a.md", "../../b.md"), "../b.md");
  assert.equal(beside("~/n/a.md", "../b.md"), "~/b.md");
  assert.equal(beside("a.md", "b.md"), "b.md");
  assert.equal(beside("/w/a.md", "/abs.md"), "/abs.md");
});
