// A file on the computer for a client's link to it (ItemDetail part 6,
// pircd/reading.ts): read by pircd itself, a piece at a time, whatever the
// agent and whether or not its adapter is connected; any file the user can
// read, only regular ones, the session's folder for a relative path.
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import fsp from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, mock, test } from "node:test";

import { create, fromJson, type JsonValue } from "@bufbuild/protobuf";
import { PiFrameSchema } from "@pirc/protocol/local";
import { ComputerSchema, SessionCommandSchema } from "@pirc/protocol/v2";

import { FILE_READ_MS, FILE_READS, ModelHost } from "../src/pircd/model.ts";
import { filePath, filePiece, FileRefused, mediaTypeOf, type FilePiece } from "../src/pircd/reading.ts";

const pi = (j: JsonValue) => fromJson(PiFrameSchema, j);

function dir(): string {
  const d = mkdtempSync(join(tmpdir(), "pirc-files-"));
  after(() => rmSync(d, { recursive: true, force: true }));
  return d;
}

type Got = { rejected?: { code: number; message: string }; data?: Buffer; size?: bigint; mediaType?: string; more?: boolean; modifiedAt?: bigint };

function setup(o: { folder?: string; frameBytes?: number; filePiece?: typeof filePiece } = {}) {
  const m = new ModelHost({ pircdVersion: "dev", computer: () => create(ComputerSchema), log: () => {}, invalidCode: 4, epoch: "E", ...(o.frameBytes ? { frameBytes: () => o.frameBytes! } : {}), ...(o.filePiece ? { filePiece: o.filePiece } : {}) });
  const toAdapter: unknown[] = [];
  const a = { instance: "i", version: 5, send: (k: unknown) => void toAdapter.push(k) };
  m.adapterConnected(a);
  m.adapterFrame(a, pi({ snapshot: { sessionId: "s", state: { info: { sessionId: "s", folder: o.folder ?? "" } } } }));
  let n = 0;
  const ask = (ref: string, offset = 0): Promise<Got> => new Promise((answered) => {
    m.sessionCommand("i", "s", fromJson(SessionCommandSchema, { idempotencyKey: `k${n++}`, detail: { ref, part: 6, offset: String(offset) } }), {
      key: new Uint8Array(32).fill(7),
      name: "c",
      done: (r: { $typeName: string; code?: number; message?: string; body?: { case?: string; value?: { data: Uint8Array; size: bigint; mediaType: string; more: boolean; modifiedAt: bigint } } }) => {
        if (r.$typeName === "pirc.v2alpha1.Rejection") answered({ rejected: { code: r.code!, message: r.message! } });
        else if (r.body?.case === "detail") answered({ data: Buffer.from(r.body.value!.data), size: r.body.value!.size, mediaType: r.body.value!.mediaType, more: r.body.value!.more, modifiedAt: r.body.value!.modifiedAt });
        else answered({ rejected: { code: -1, message: String(r.body?.case) } });
      },
    } as never);
  });
  return { m, a, ask, toAdapter };
}

test("a file is read by pircd in pieces that fit a frame, with its size, and never reaches the adapter", async () => {
  const d = dir();
  const f = join(d, "notes.md");
  const body = Buffer.alloc(200 * 1024, 0x61);
  writeFileSync(f, body);
  // A self-hosted relay's small frame: the pieces are smaller.
  const { ask, toAdapter } = setup({ frameBytes: 160 * 1024 });
  const parts: Buffer[] = [];
  let at = 0;
  for (;;) {
    const g = (await ask(f, at));
    assert.equal(g.rejected, undefined);
    assert.equal(g.size, BigInt(body.length));
    assert.equal(g.mediaType, "text/markdown");
    assert.ok(g.data!.length <= 96 * 1024, `a piece of ${g.data!.length}`);
    parts.push(g.data!);
    at += g.data!.length;
    if (!g.more) break;
  }
  assert.ok(parts.length >= 3);
  assert.deepEqual(Buffer.concat(parts), body);
  assert.equal(toAdapter.filter((k) => (k as { case: string }).case === "command").length, 0);
});

test("a whole frame's piece where the relay takes whole frames", async () => {
  const d = dir();
  const f = join(d, "big.bin");
  writeFileSync(f, Buffer.alloc(2 << 20, 1));
  const g = (await setup().ask(f));
  assert.equal(g.data!.length, 896 * 1024);
  assert.equal(g.more, true);
  assert.equal(g.mediaType, "application/octet-stream");
});

test("a relative path is the session's folder's; ~/ the home folder's; file: URLs and :line endings are taken", async () => {
  const d = dir();
  mkdirSync(join(d, "src"));
  writeFileSync(join(d, "src", "a.ts"), "export {}\n");
  const { ask } = setup({ folder: d });
  assert.equal((await ask("src/a.ts")).data!.toString(), "export {}\n");
  assert.equal((await ask(`file://${join(d, "src", "a.ts")}`)).data!.toString(), "export {}\n");
  assert.equal((await ask("src/a.ts:12")).data!.toString(), "export {}\n");
  assert.equal((await ask(`${join(d, "src", "a.ts")}:12:3`)).data!.toString(), "export {}\n");
  assert.equal(filePath("~/x/y.md", "", "/home/u"), "/home/u/x/y.md");
  assert.equal(filePath("x/y.md", "/w"), "/w/x/y.md");
  // No folder to be relative to.
  const none = (await setup().ask("src/a.ts"));
  assert.equal(none.rejected?.code, 1);
  assert.match(none.rejected!.message, /names no folder/);
});

test("refusals: no such file 4; a folder, a FIFO and an unreadable file 1, each saying why; past the end empty", async () => {
  const d = dir();
  const { ask } = setup();
  const missing = (await ask(join(d, "nope.md")));
  assert.deepEqual([missing.rejected?.code, missing.rejected?.message], [4, `no such file: ${join(d, "nope.md")}`]);
  // A line ending on a file that does not exist names the path as asked.
  assert.equal((await ask(join(d, "nope.md:3"))).rejected?.message, `no such file: ${join(d, "nope.md:3")}`);
  assert.deepEqual([(await ask(d)).rejected?.code, (await ask(d)).rejected?.message], [1, `${d} is a folder`]);
  const fifo = join(d, "pipe");
  execFileSync("mkfifo", [fifo]);
  // Opened without waiting for a writer: refused at once, not hung.
  assert.deepEqual((await ask(fifo)).rejected, { code: 1, message: `${fifo} is not a regular file` });
  const secret = join(d, "secret");
  writeFileSync(secret, "x");
  chmodSync(secret, 0);
  if (process.getuid?.() !== 0) assert.deepEqual((await ask(secret)).rejected, { code: 1, message: `the computer's user may not read ${secret}` });
  writeFileSync(join(d, "short"), "abc");
  // Past the end: an empty piece with the size now, which tells a client
  // that asked at an offset it had from a longer file to start again.
  const past = await ask(join(d, "short"), 4);
  assert.deepEqual([past.rejected, past.data!.length, past.size, past.more], [undefined, 0, 3n, false]);
  assert.equal((await ask(join(d, "short"), 3)).data!.length, 0);
  assert.equal((await ask("")).rejected?.code, 1);
});

test("any file the user can read, through a link too: no rule narrows it", async () => {
  const d = dir();
  const other = dir();
  writeFileSync(join(other, "elsewhere.txt"), "far");
  symlinkSync(join(other, "elsewhere.txt"), join(d, "link"));
  const { ask } = setup({ folder: d });
  assert.equal((await ask("link")).data!.toString(), "far");
  assert.equal((await ask(join(other, "elsewhere.txt"))).data!.toString(), "far");
});

test("read while the adapter reconnects", async () => {
  const d = dir();
  writeFileSync(join(d, "f.txt"), "still here");
  const { m, a, ask } = setup();
  m.adapterClosed?.(a as never);
  assert.equal((await ask(join(d, "f.txt"))).data?.toString(), "still here");
});

test("media types by name", async () => {
  assert.equal(mediaTypeOf("/a/B.PNG"), "image/png");
  assert.equal(mediaTypeOf("/a/doc.pdf"), "application/pdf");
  assert.equal(mediaTypeOf("/a/x.ts"), "application/octet-stream");
  await assert.rejects(filePiece("file://host/%zz", "", 0, 10), FileRefused);
});

test("a line range after the name is taken off too; a file changed shows in its time", async () => {
  const d = dir();
  const f = join(d, "a.ts");
  writeFileSync(f, "one\n");
  const { ask } = setup();
  assert.equal((await ask(`${f}:10-20`)).data!.toString(), "one\n");
  const first = await ask(f);
  utimesSync(f, new Date(), new Date(Date.now() + 5_000));
  const later = await ask(f);
  assert.equal(later.size, first.size);
  assert.notEqual(later.modifiedAt, first.modifiedAt, "a rewrite of the same size is seen by its time");
});

test("a file cut short while it is read: the next piece is empty with the new size", async () => {
  const d = dir();
  const f = join(d, "log.txt");
  writeFileSync(f, Buffer.alloc(3 << 20, 0x62));
  const { ask } = setup();
  const first = await ask(f);
  assert.equal(first.size, BigInt(3 << 20));
  truncateSync(f, 1 << 20);
  const next = await ask(f, first.data!.length * 2);
  assert.deepEqual([next.rejected, next.data!.length, next.size], [undefined, 0, BigInt(1 << 20)]);
});

test("a file that reports no size (Linux's /proc) is read to its end", { skip: !existsSync("/proc/self/status") }, async () => {
  const g = await setup().ask("/proc/self/status");
  assert.ok(g.data!.length > 0);
  assert.equal(g.size, BigInt(g.data!.length));
  assert.equal(g.more, false);
});

test("a read that never ends: times out, keeps its slot, and the next reads are refused busy rather than queued", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  after(() => mock.timers.reset());
  const ends: ((p: FilePiece) => void)[] = [];
  const stuck = () => new Promise<FilePiece>((ok) => void ends.push(ok));
  const { ask } = setup({ filePiece: stuck });
  const held = Array.from({ length: FILE_READS }, () => ask("/cloud/only.pdf"));
  const busy = await ask("/a.txt");
  assert.equal(busy.rejected?.code, 2);
  mock.timers.tick(FILE_READ_MS);
  for (const g of await Promise.all(held)) {
    assert.equal(g.rejected?.code, 3);
    assert.match(g.rejected!.message, /only in the cloud/);
  }
  assert.equal((await ask("/a.txt")).rejected?.code, 2, "a read past its time still holds its slot");
  ends[0]!({ data: new Uint8Array([1]), size: 1, mediaType: "text/plain", more: false, modifiedAt: 1 });
  await new Promise((r) => setImmediate(r));
  ends.length = 0;
  const after1 = ask("/b.txt");
  assert.equal(ends.length, 1, "a slot given back when the read ended");
  ends[0]!({ data: new Uint8Array([2]), size: 1, mediaType: "text/plain", more: false, modifiedAt: 1 });
  assert.deepEqual([...(await after1).data!], [2]);
});

test("a FIFO or a device is refused before it is opened, not after", async () => {
  const d = dir();
  const fifo = join(d, "pipe");
  execFileSync("mkfifo", [fifo]);
  const opened: string[] = [];
  const real = fsp.open;
  mock.method(fsp, "open", (path: string, ...rest: never[]) => (opened.push(String(path)), (real as (...a: unknown[]) => unknown)(path, ...rest)));
  syncBuiltinESMExports();
  try {
    await assert.rejects(filePiece(fifo, "", 0, 10), { message: `${fifo} is not a regular file` });
    await assert.rejects(filePiece("/dev/null", "", 0, 10), { message: "/dev/null is not a regular file" });
    assert.deepEqual(opened, []);
    writeFileSync(join(d, "f"), "x");
    await filePiece(join(d, "f"), "", 0, 10);
    assert.deepEqual(opened, [join(d, "f")], "the spy sees opens");
  } finally {
    mock.restoreAll();
    syncBuiltinESMExports();
  }
});
