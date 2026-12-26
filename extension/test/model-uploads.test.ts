// pircd's uploads (pircd/model.ts): written to disk as their parts come,
// carried on after a pause from the last part answered, kept 15 minutes
// after their last part, refused when the disk has no room, and passed to
// the adapter as a file's path from local version 5, inline before it.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, mock, test } from "node:test";

import { create, fromJson, type JsonValue } from "@bufbuild/protobuf";
import { PiFrameSchema } from "@pirc/protocol/local";
import { ComputerSchema, SessionCommandSchema } from "@pirc/protocol/v2";

import { INLINE_MAX, ModelHost, UPLOAD_IDLE_MS, UPLOAD_MAX, UPLOADS_HELD } from "../src/pircd/model.ts";

const pi = (j: JsonValue) => fromJson(PiFrameSchema, j);

function setup(o: { version?: number; free?: number; dir?: string } = {}) {
  const dir = o.dir ?? mkdtempSync(join(tmpdir(), "pirc-uploads-"));
  after(() => rmSync(dir, { recursive: true, force: true }));
  let now = 1_000_000;
  const toAdapter: { case: string; value: Record<string, unknown> }[] = [];
  const m = new ModelHost({ pircdVersion: "dev", computer: () => create(ComputerSchema), log: () => {}, invalidCode: 4, epoch: "E", uploadsDir: () => dir, diskFree: () => o.free ?? 2 ** 40, now: () => now });
  const a = { instance: "i", version: o.version, send: (k: unknown) => void toAdapter.push(k as (typeof toAdapter)[0]) };
  m.adapterConnected(a);
  m.adapterFrame(a, pi({ snapshot: { sessionId: "s", state: { info: { sessionId: "s" } } } }));
  const log: string[] = [];
  const from = {
    key: new Uint8Array(32).fill(7),
    name: "c",
    done: (r: { $typeName: string; code?: number; message?: string; body?: { case?: string; value?: { code?: number } } }) =>
      void log.push(r.$typeName === "pirc.v2alpha1.Rejection" ? `rejected ${r.code}: ${r.message}` : r.body?.case === "rejection" ? `rejected ${r.body.value?.code}` : String(r.body?.case)),
  };
  const part = (ref: string, offset: number, data: Buffer, size: number, x: { last?: boolean; key?: string; mediaType?: string } = {}) =>
    m.sessionCommand("i", "s", fromJson(SessionCommandSchema, { ...(x.key ? { idempotencyKey: x.key } : {}), upload: { ref, offset: String(offset), size: String(size), data: data.toString("base64"), last: !!x.last, name: "f.bin", mediaType: x.mediaType ?? "video/mp4" } }), from as never);
  const prompt = (key: string, attachments: JsonValue[]) => m.sessionCommand("i", "s", fromJson(SessionCommandSchema, { idempotencyKey: key, prompt: { text: "see", attachments } }), from as never);
  const commands = () => toAdapter.filter((k) => k.case === "command").map((k) => k.value as { id: bigint; command: { body: { value: { attachments: { ref: string; path: string; inline: Uint8Array }[] } } } });
  const reply = (id: bigint) => m.adapterFrame(a, pi({ commandReply: { id: String(id), reply: { accepted: { entryId: "e" } } } }));
  const refuse = (id: bigint) => m.adapterFrame(a, pi({ commandReply: { id: String(id), reply: { rejection: { code: 2, message: "busy" } } } }));
  return { m, dir, log, part, prompt, commands, reply, refuse, tick: (ms: number) => (now += ms) };
}

const bytes = (n: number, fill: number) => Buffer.alloc(n, fill);

test("parts in flight together, one sent again, one past the bytes held: the upload carries on from its last part", () => {
  const { dir, log, part } = setup();
  const size = 4 * 1000;
  // Four sent without waiting; the connection drops before the replies.
  for (let i = 0; i < 3; i++) part("r", i * 1000, bytes(1000, i + 1), size);
  // The client, back, sends its last part not answered again, then one
  // past what is held by mistake, then the rest.
  part("r", 2000, bytes(1000, 3), size);
  part("r", 3500, bytes(500, 9), size);
  part("r", 3000, bytes(1000, 4), size, { last: true });
  assert.deepEqual(log.slice(0, 4), ["accepted", "accepted", "accepted", "accepted"]);
  assert.match(log[4]!, /^rejected 1: the upload has 3000 bytes/);
  assert.equal(log[5], "accepted");
  const [u] = readdirSync(dir);
  const data = readFileSync(join(dir, u!, ".part"));
  assert.deepEqual([...data.subarray(0, 1)], [1]);
  assert.deepEqual([data.length, data[1000], data[2000], data[3999]], [4000, 2, 3, 4]);
});

test("an upload is kept 15 minutes after its last part, then gone with its file", () => {
  const { dir, log, part, tick } = setup();
  part("r", 0, bytes(10, 1), 30);
  tick(14 * 60_000);
  part("r", 10, bytes(10, 2), 30);
  assert.deepEqual(log, ["accepted", "accepted"]);
  tick(UPLOAD_IDLE_MS + 1);
  part("r", 20, bytes(10, 3), 30, { last: true });
  assert.match(log[2]!, /^rejected 1: the computer holds no such upload/);
  assert.deepEqual(readdirSync(dir), []);
});

test("a first part the disk has no room for is refused, saying so; nothing is written", () => {
  const { dir, log, part } = setup({ free: 300 << 20 });
  part("r", 0, bytes(10, 1), 100 << 20);
  assert.match(log[0]!, /^rejected 1: the computer's disk has 300 MiB free, not enough for 100 MiB/);
  assert.deepEqual(readdirSync(dir), []);
  // Room for it beside what is kept free.
  part("r", 0, bytes(10, 1), 10 << 20);
  assert.equal(log[1], "accepted");
});

test("an upload is 512 MiB at most", () => {
  const { log, part } = setup();
  part("a", 0, bytes(10, 1), UPLOAD_MAX);
  part("b", 0, bytes(10, 1), UPLOAD_MAX + 1);
  assert.equal(log[0], "accepted");
  assert.match(log[1]!, /^rejected 1: an upload is 512 MiB at most/);
});

test("from local version 5 a file goes as its path, a photo inline; a client's own path is dropped; done, the file goes", () => {
  const { dir, log, part, prompt, commands, reply } = setup({ version: 5 });
  part("v", 0, bytes(30, 5), 30, { last: true });
  part("p", 0, bytes(20, 6), 20, { last: true, mediaType: "image/png" });
  prompt("k1", [
    { ref: "v", name: "f.bin", mediaType: "video/mp4", size: "30" },
    { ref: "p", name: "p.png", mediaType: "image/png", size: "20" },
    { name: "x", mediaType: "text/plain", size: "1", path: "/etc/passwd" },
  ]);
  const [c] = commands();
  const [v, p, x] = c!.command.body.value.attachments;
  assert.ok(v!.path.startsWith(dir) && v!.inline.length === 0);
  assert.deepEqual(readFileSync(v!.path), bytes(30, 5));
  assert.deepEqual([p!.path, Buffer.from(p!.inline)], ["", bytes(20, 6)]);
  assert.equal(x!.path, "");
  reply(c!.id);
  assert.ok(!existsSync(v!.path));
  assert.deepEqual(readdirSync(dir), []);
  assert.deepEqual(log.slice(-1), ["accepted"]);
});

test("before local version 5 files go inline, 20 MiB at most", () => {
  const { log, part, prompt, commands } = setup();
  part("v", 0, bytes(30, 5), 30, { last: true });
  prompt("k1", [{ ref: "v", name: "f.bin", mediaType: "video/mp4", size: "30" }]);
  const [v] = commands()[0]!.command.body.value.attachments;
  assert.deepEqual([v!.path, Buffer.from(v!.inline)], ["", bytes(30, 5)]);
  // Past what goes inline: refused, saying to update.
  const n = INLINE_MAX + 1;
  for (let o = 0; o < n; o += 512 << 10) part("w", o, bytes(Math.min(512 << 10, n - o), 1), n, { last: o + (512 << 10) >= n });
  prompt("k2", [{ ref: "w", name: "w.bin", mediaType: "video/mp4", size: String(n) }]);
  assert.match(log.at(-1)!, /^rejected 1: this agent's PiRC takes 20 MiB of attachments at most: update it/);
});

test("offset 0 again starts afresh: the earlier file goes", () => {
  const { dir, log, part } = setup();
  part("r", 0, bytes(10, 1), 30);
  const [first] = readdirSync(dir);
  part("r", 0, bytes(10, 2), 30);
  assert.deepEqual(log, ["accepted", "accepted"]);
  const now = readdirSync(dir);
  assert.equal(now.length, 1);
  assert.notEqual(now[0], first);
  assert.deepEqual(readFileSync(join(dir, now[0]!, ".part")), bytes(10, 2));
});

test("an empty last part at the next offset finishes the upload", () => {
  const { log, part, prompt, commands } = setup({ version: 5 });
  part("r", 0, bytes(10, 1), 10);
  part("r", 10, bytes(0, 0), 10, { last: true });
  prompt("k", [{ ref: "r", name: "f.bin", mediaType: "video/mp4", size: "10" }]);
  assert.deepEqual(log, ["accepted", "accepted"]);
  assert.equal(commands().length, 1);
});

test("a prompt refused keeps its uploads for a resend; while one is with the agent, it is not named again or restarted; whole ones make room by count", () => {
  const { dir, log, part, prompt, commands, refuse, reply } = setup({ version: 5 });
  part("v", 0, bytes(10, 5), 10, { last: true });
  prompt("k1", [{ ref: "v", name: "f.bin", mediaType: "video/mp4", size: "10" }]);
  prompt("k2", [{ ref: "v", name: "f.bin", mediaType: "video/mp4", size: "10" }]);
  part("v", 0, bytes(10, 6), 10);
  assert.match(log[1]!, /^rejected 2: a prompt with the upload v is with the agent/);
  assert.match(log[2]!, /^rejected 2: a prompt with this upload is with the agent/);
  refuse(commands()[0]!.id);
  prompt("k3", [{ ref: "v", name: "f.bin", mediaType: "video/mp4", size: "10" }]);
  assert.equal(commands().length, 2);
  reply(commands()[1]!.id);
  assert.deepEqual(readdirSync(dir), []);
  // As many whole uploads as are held, and one more: the oldest goes.
  for (let i = 0; i <= UPLOADS_HELD; i++) part(`w${i}`, 0, bytes(1, 1), 1, { last: true });
  assert.equal(log.at(-1), "accepted");
  assert.equal(readdirSync(dir).length, UPLOADS_HELD);
  prompt("k4", [{ ref: "w0", name: "f", mediaType: "video/mp4", size: "1" }]);
  assert.equal(commands().at(-1)!.command.body.value.attachments[0]!.path, "", "w0 was dropped: no path");
});

test("a photo too big to go inline goes by its path from local version 5", () => {
  const { part, prompt, commands } = setup({ version: 5 });
  const n = INLINE_MAX + 1;
  for (let o = 0; o < n; o += 512 << 10) part("p", o, bytes(Math.min(512 << 10, n - o), 1), n, { last: o + (512 << 10) >= n, mediaType: "image/png" });
  prompt("k", [{ ref: "p", name: "p.png", mediaType: "image/png", size: String(n) }]);
  const [p] = commands()[0]!.command.body.value.attachments;
  assert.ok(p!.path && p!.inline.length === 0);
});

test("idle uploads go with no command to notice them; what an earlier pircd left goes at the first upload", () => {
  const root = mkdtempSync(join(tmpdir(), "pirc-uploads-"));
  const old = join(root, "u-old");
  const recent = join(root, "u-recent");
  for (const d of [old, recent]) {
    mkdirSync(d);
    writeFileSync(join(d, ".part"), "x");
  }
  const long = (Date.now() - UPLOAD_IDLE_MS - 60_000) / 1000;
  utimesSync(old, long, long);
  utimesSync(join(old, ".part"), long, long);
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const { dir, part, tick } = setup({ dir: root });
    part("r", 0, bytes(10, 1), 30);
    assert.deepEqual(readdirSync(dir).filter((x) => x !== "u-recent").length, 1);
    assert.ok(!existsSync(old) && existsSync(recent));
    tick(UPLOAD_IDLE_MS + 1);
    mock.timers.tick(60_000);
    assert.deepEqual(readdirSync(dir), ["u-recent"]);
  } finally {
    mock.timers.reset();
  }
});
