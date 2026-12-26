// A file on the computer for a client's link to it (ItemDetail part 6,
// pircd/reading.ts): read by pircd itself, a piece at a time, whatever the
// agent and whether or not its adapter is connected; any file the user can
// read, only regular ones, the session's folder for a relative path.
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { create, fromJson, type JsonValue } from "@bufbuild/protobuf";
import { PiFrameSchema } from "@pirc/protocol/local";
import { ComputerSchema, SessionCommandSchema } from "@pirc/protocol/v2";

import { ModelHost } from "../src/pircd/model.ts";
import { filePath, filePiece, FileRefused, mediaTypeOf } from "../src/pircd/reading.ts";

const pi = (j: JsonValue) => fromJson(PiFrameSchema, j);

function dir(): string {
  const d = mkdtempSync(join(tmpdir(), "pirc-files-"));
  after(() => rmSync(d, { recursive: true, force: true }));
  return d;
}

type Got = { rejected?: { code: number; message: string }; data?: Buffer; size?: bigint; mediaType?: string; more?: boolean };

function setup(o: { folder?: string; frameBytes?: number } = {}) {
  const m = new ModelHost({ pircdVersion: "dev", computer: () => create(ComputerSchema), log: () => {}, invalidCode: 4, epoch: "E", ...(o.frameBytes ? { frameBytes: () => o.frameBytes! } : {}) });
  const toAdapter: unknown[] = [];
  const a = { instance: "i", version: 5, send: (k: unknown) => void toAdapter.push(k) };
  m.adapterConnected(a);
  m.adapterFrame(a, pi({ snapshot: { sessionId: "s", state: { info: { sessionId: "s", folder: o.folder ?? "" } } } }));
  const ask = (ref: string, offset = 0): Got => {
    let got: Got = {};
    m.sessionCommand("i", "s", fromJson(SessionCommandSchema, { idempotencyKey: `k${offset}`, detail: { ref, part: 6, offset: String(offset) } }), {
      key: new Uint8Array(32).fill(7),
      name: "c",
      done: (r: { $typeName: string; code?: number; message?: string; body?: { case?: string; value?: { data: Uint8Array; size: bigint; mediaType: string; more: boolean } } }) => {
        if (r.$typeName === "pirc.v2alpha1.Rejection") got = { rejected: { code: r.code!, message: r.message! } };
        else if (r.body?.case === "detail") got = { data: Buffer.from(r.body.value!.data), size: r.body.value!.size, mediaType: r.body.value!.mediaType, more: r.body.value!.more };
        else got = { rejected: { code: -1, message: String(r.body?.case) } };
      },
    } as never);
    return got;
  };
  return { m, a, ask, toAdapter };
}

test("a file is read by pircd in pieces that fit a frame, with its size, and never reaches the adapter", () => {
  const d = dir();
  const f = join(d, "notes.md");
  const body = Buffer.alloc(200 * 1024, 0x61);
  writeFileSync(f, body);
  // A self-hosted relay's small frame: the pieces are smaller.
  const { ask, toAdapter } = setup({ frameBytes: 160 * 1024 });
  const parts: Buffer[] = [];
  let at = 0;
  for (;;) {
    const g = ask(f, at);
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

test("a whole frame's piece where the relay takes whole frames", () => {
  const d = dir();
  const f = join(d, "big.bin");
  writeFileSync(f, Buffer.alloc(2 << 20, 1));
  const g = setup().ask(f);
  assert.equal(g.data!.length, 896 * 1024);
  assert.equal(g.more, true);
  assert.equal(g.mediaType, "application/octet-stream");
});

test("a relative path is the session's folder's; ~/ the home folder's; file: URLs and :line endings are taken", () => {
  const d = dir();
  mkdirSync(join(d, "src"));
  writeFileSync(join(d, "src", "a.ts"), "export {}\n");
  const { ask } = setup({ folder: d });
  assert.equal(ask("src/a.ts").data!.toString(), "export {}\n");
  assert.equal(ask(`file://${join(d, "src", "a.ts")}`).data!.toString(), "export {}\n");
  assert.equal(ask("src/a.ts:12").data!.toString(), "export {}\n");
  assert.equal(ask(`${join(d, "src", "a.ts")}:12:3`).data!.toString(), "export {}\n");
  assert.equal(filePath("~/x/y.md", "", "/home/u"), "/home/u/x/y.md");
  assert.equal(filePath("x/y.md", "/w"), "/w/x/y.md");
  // No folder to be relative to.
  const none = setup().ask("src/a.ts");
  assert.equal(none.rejected?.code, 1);
  assert.match(none.rejected!.message, /names no folder/);
});

test("refusals: no such file 4; a folder, a FIFO, an unreadable file and past the end 1, each saying why", () => {
  const d = dir();
  const { ask } = setup();
  const missing = ask(join(d, "nope.md"));
  assert.deepEqual([missing.rejected?.code, missing.rejected?.message], [4, `no such file: ${join(d, "nope.md")}`]);
  // A line ending on a file that does not exist names the path as asked.
  assert.equal(ask(join(d, "nope.md:3")).rejected?.message, `no such file: ${join(d, "nope.md:3")}`);
  assert.deepEqual([ask(d).rejected?.code, ask(d).rejected?.message], [1, `${d} is a folder`]);
  const fifo = join(d, "pipe");
  execFileSync("mkfifo", [fifo]);
  // Opened without waiting for a writer: refused at once, not hung.
  assert.deepEqual(ask(fifo).rejected, { code: 1, message: `${fifo} is not a regular file` });
  const secret = join(d, "secret");
  writeFileSync(secret, "x");
  chmodSync(secret, 0);
  if (process.getuid?.() !== 0) assert.deepEqual(ask(secret).rejected, { code: 1, message: `the computer's user may not read ${secret}` });
  writeFileSync(join(d, "short"), "abc");
  assert.match(ask(join(d, "short"), 4).rejected!.message, /past the end/);
  assert.equal(ask(join(d, "short"), 3).data!.length, 0);
  assert.equal(ask("").rejected?.code, 1);
});

test("any file the user can read, through a link too: no rule narrows it", () => {
  const d = dir();
  const other = dir();
  writeFileSync(join(other, "elsewhere.txt"), "far");
  symlinkSync(join(other, "elsewhere.txt"), join(d, "link"));
  const { ask } = setup({ folder: d });
  assert.equal(ask("link").data!.toString(), "far");
  assert.equal(ask(join(other, "elsewhere.txt")).data!.toString(), "far");
});

test("read while the adapter reconnects", () => {
  const d = dir();
  writeFileSync(join(d, "f.txt"), "still here");
  const { m, a, ask } = setup();
  m.adapterClosed?.(a as never);
  assert.equal(ask(join(d, "f.txt")).data?.toString(), "still here");
});

test("media types by name", () => {
  assert.equal(mediaTypeOf("/a/B.PNG"), "image/png");
  assert.equal(mediaTypeOf("/a/doc.pdf"), "application/pdf");
  assert.equal(mediaTypeOf("/a/x.ts"), "application/octet-stream");
  assert.throws(() => filePiece("file://host/%zz", "", 0, 10), FileRefused);
});
