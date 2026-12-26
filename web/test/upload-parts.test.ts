// A file sent as Upload parts (core/upload.ts): in order, a few at once,
// read a part at a time; on from what the computer holds after a pause or
// a refusal saying where it stands; a refusal that does not pass, said.
import assert from "node:assert/strict";
import { test } from "node:test";

import { upload, type PartAnswer, type UploadFile, type UploadPart } from "../core/upload.ts";

const PART = 4;

function file(size: number, reads: [number, number][] = []): UploadFile {
  const bytes = Uint8Array.from({ length: size }, (_, i) => i % 251);
  return { ref: "r1", name: "clip.mp4", mediaType: "video/mp4", size, read: async (at, end) => (reads.push([at, end]), bytes.slice(at, end)) };
}

// A computer holding what comes in order, as pircd does: a part already
// held is taken again, one past what it holds is refused saying so.
function computer() {
  const c = { held: 0, parts: [] as UploadPart[], meta: [] as string[], inFlight: 0, most: 0 };
  const take = (p: UploadPart): PartAnswer => {
    c.parts.push(p);
    if (p.offset === 0n) {
      c.held = 0;
      c.meta.push(`${p.name} ${p.mediaType} ${p.size}`);
    }
    const at = Number(p.offset);
    if (at > c.held) return { ok: false, code: 1, message: `the upload has ${c.held} bytes: its next part starts there` };
    c.held = Math.max(c.held, at + p.data.length);
    return { ok: true };
  };
  return { c, take };
}

test("parts in order, up to four unanswered, each read as it goes; the first says what it is", async () => {
  const { c, take } = computer();
  const reads: [number, number][] = [];
  const helds: number[] = [];
  const r = await upload(file(18, reads), {
    part: PART,
    send: async (p) => {
      c.most = Math.max(c.most, ++c.inFlight);
      await new Promise((res) => setTimeout(res, 1));
      c.inFlight--;
      return take(p);
    },
    online: async () => {},
    held: (n) => helds.push(n),
  });
  assert.deepEqual(r, { ok: true });
  assert.deepEqual(c.parts.map((p) => Number(p.offset)), [0, 4, 8, 12, 16]);
  assert.deepEqual(c.parts.map((p) => p.last), [false, false, false, false, true]);
  assert.deepEqual(c.meta, ["clip.mp4 video/mp4 18"]);
  assert.equal(c.parts[1].name, "");
  assert.equal(c.most, 4);
  assert.deepEqual(reads, [[0, 4], [4, 8], [8, 12], [12, 16], [16, 18]]);
  assert.deepEqual(helds, [4, 8, 12, 16, 18]);
  assert.equal(c.held, 18);
});

test("an empty file is one last part", async () => {
  const { c, take } = computer();
  assert.deepEqual(await upload(file(0), { part: PART, send: async (p) => take(p), online: async () => {} }), { ok: true });
  assert.deepEqual(c.parts.map((p) => [Number(p.offset), p.data.length, p.last]), [[0, 0, true]]);
});

test("the channel dropping pauses it; back, it goes on from the last part answered, not afresh", async () => {
  const { c, take } = computer();
  let drop = true;
  const said: string[] = [];
  const r = await upload(file(20), {
    part: PART,
    // The third part's answer is lost with the channel, and what follows it.
    send: async (p) => (drop && p.offset >= 8n ? (p.offset === 8n && take(p), { ok: false, code: 4, message: "dropped" }) : take(p)),
    online: async () => {
      said.push("waiting");
      drop = false;
    },
    paused: (on) => said.push(on ? "paused" : "going"),
  });
  assert.deepEqual(r, { ok: true });
  assert.deepEqual(said, ["paused", "waiting", "going"]);
  // 8 again (its answer was lost), then on; never 0 again.
  assert.deepEqual(c.parts.map((p) => Number(p.offset)), [0, 4, 8, 8, 12, 16]);
  assert.deepEqual(c.meta, ["clip.mp4 video/mp4 20"]);
  assert.equal(c.held, 20);
});

test("refused as past what the computer holds: on from where it says", async () => {
  const { c, take } = computer();
  c.held = 0;
  // The computer lost what it had (kept 15 minutes): it says 0, and the
  // upload starts afresh, saying what it is again.
  let lost = false;
  const r = await upload(file(12), {
    part: PART,
    send: async (p) => {
      if (!lost && p.offset === 8n) {
        lost = true;
        c.held = 0;
      }
      return take(p);
    },
    online: async () => {},
  });
  assert.deepEqual(r, { ok: true });
  assert.deepEqual(c.parts.map((p) => Number(p.offset)), [0, 4, 8, 0, 4, 8]);
  assert.equal(c.meta.length, 2);
});

test("a refusal that does not pass is said, and nothing more is sent; a busy one is tried again", async () => {
  const sent: number[] = [];
  const room = await upload(file(12), {
    part: PART,
    send: async (p) => (sent.push(Number(p.offset)), p.offset === 0n ? { ok: false, code: 7, message: "no room for more uploads" } : { ok: true }),
    online: async () => {},
    flight: 1,
  });
  assert.deepEqual(room, { ok: false, why: "no room for more uploads" });
  assert.deepEqual(sent, [0]);
  const { take } = computer();
  let busy = 2;
  const waits: number[] = [];
  const r = await upload(file(8), {
    part: PART,
    send: async (p) => (busy-- > 0 ? { ok: false, code: 2, message: "a prompt naming it is with the agent" } : take(p)),
    online: async () => {},
    wait: async (ms) => void waits.push(ms),
    flight: 1,
  });
  assert.deepEqual(r, { ok: true });
  assert.equal(waits.length, 2);
});

test("stopped: nothing more is sent, said as stopped; the computer never back: why", async () => {
  const ac = new AbortController();
  const sent: number[] = [];
  const r = await upload(file(40), {
    part: PART,
    send: async (p) => {
      sent.push(Number(p.offset));
      if (p.offset === 4n) ac.abort();
      return { ok: true };
    },
    online: async () => {},
    signal: ac.signal,
    flight: 1,
  });
  assert.deepEqual(r, { ok: false, why: "stopped", stopped: true });
  assert.deepEqual(sent, [0, 4]);
  const gone = await upload(file(8), {
    part: PART,
    send: async () => ({ ok: false, code: 4, message: "not connected" }),
    online: async () => {
      throw new Error("the computer was out of reach for 15 minutes");
    },
  });
  assert.deepEqual(gone, { ok: false, why: "the computer was out of reach for 15 minutes" });
});
