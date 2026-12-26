// A file sent to a session's computer as Upload parts (session.proto,
// Upload), read a part at a time so that the page never holds it whole:
// parts in order, a few on their way at once, each answered. The bytes the
// computer holds, as answered in order from the start, are where it goes
// on from after a pause (the channel to the computer dropped) or a part
// refused as past what it holds ("the upload has N bytes"). Offset 0
// starts it afresh, with what it is.

/** A part's data: session.proto's cap on a part, and what older computers take. */
export const UPLOAD_PART = 256 * 1024;
/** Parts sent before the first of them is answered, at most. */
export const UPLOAD_FLIGHT = 4;

/** An Upload command's fields, as session.proto has them. */
export interface UploadPart {
  ref: string;
  offset: bigint;
  data: Uint8Array;
  last: boolean;
  size: bigint;
  name: string;
  mediaType: string;
}

/**
 * A part's answer: taken, or refused with session.proto's rejection code
 * and why. Code 4 (unavailable) is also the channel dropping before the
 * answer, or no channel: a pause.
 */
export type PartAnswer = { ok: true } | { ok: false; code: number; message: string };

export interface UploadFile {
  ref: string;
  name: string;
  mediaType: string;
  size: number;
  /** The bytes from `at` up to `end`. */
  read(at: number, end: number): Promise<Uint8Array>;
}

export interface UploadOptions {
  /** Sends a part, in the order called; its answer. */
  send(part: UploadPart): Promise<PartAnswer>;
  /** Resolves once a channel to the computer is back; rejects with why, giving up. */
  online(signal: AbortSignal): Promise<void>;
  /** The bytes the computer holds, from the start, as they rise (or fall back). */
  held?(n: number): void;
  /** Paused, waiting for the computer, or going again. */
  paused?(on: boolean): void;
  /** A wait before trying again, after a refusal that passes (busy). */
  wait?(ms: number, signal: AbortSignal): Promise<void>;
  signal?: AbortSignal;
  part?: number;
  flight?: number;
}

export type UploadResult = { ok: true } | { ok: false; why: string; stopped?: boolean };

const HELD = /the upload has (\d+) bytes/;
/** Refusals to go on from what the computer says it holds, in a row, before giving up. */
const RESTARTS_MAX = 5;
/** A busy upload's tries, and the wait between them. */
const BUSY_MAX = 30;
const BUSY_MS = 2000;
const UNAVAILABLE = 4;
const BUSY = 2;

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const t = setTimeout(done, ms);
    function done() {
      clearTimeout(t);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done);
  });

/** Sends the file whole, or says why not. Stopped by its signal: why "stopped". */
export async function upload(f: UploadFile, o: UploadOptions): Promise<UploadResult> {
  const signal = o.signal ?? new AbortController().signal;
  const part = o.part ?? UPLOAD_PART;
  const flight = Math.max(1, o.flight ?? UPLOAD_FLIGHT);
  const wait = o.wait ?? sleep;
  const stopped: UploadResult = { ok: false, why: "stopped", stopped: true };
  let held = 0;
  let restarts = 0;
  let busy = 0;
  let lastRestart = -1;
  for (;;) {
    if (signal.aborted) return stopped;
    const r = await pass(held);
    if (signal.aborted) return stopped;
    if (r.ok) return { ok: true };
    if (r.code === UNAVAILABLE) {
      o.paused?.(true);
      try {
        await o.online(signal);
      } catch (e) {
        if (signal.aborted) return stopped;
        return { ok: false, why: (e as Error).message };
      }
      if (signal.aborted) return stopped;
      o.paused?.(false);
      continue;
    }
    const m = HELD.exec(r.message);
    if (m && Number(m[1]) <= f.size) {
      const n = Number(m[1]);
      // The same place again and again: the computer is not taking it.
      restarts = n === lastRestart ? restarts + 1 : 1;
      lastRestart = n;
      if (restarts > RESTARTS_MAX) return { ok: false, why: r.message };
      held = n;
      o.held?.(held);
      continue;
    }
    if (r.code === BUSY && ++busy <= BUSY_MAX) {
      await wait(BUSY_MS, signal);
      continue;
    }
    return { ok: false, why: r.message || `${f.name} was refused` };
  }

  // From `from` to the end: parts sent in order, up to `flight` unanswered.
  async function pass(from: number): Promise<{ ok: true } | { ok: false; code: number; message: string }> {
    const queue: { end: number; answer: Promise<PartAnswer> }[] = [];
    let at = from;
    let sentAll = false;
    for (;;) {
      while (!sentAll && queue.length < flight) {
        if (signal.aborted) return { ok: false, code: 0, message: "stopped" };
        const end = Math.min(f.size, at + part);
        let data: Uint8Array;
        try {
          data = await f.read(at, end);
        } catch {
          return { ok: false, code: 1, message: `${f.name} could not be read` };
        }
        const first = at === 0;
        const answer = o.send({
          ref: f.ref, offset: BigInt(at), data, last: end >= f.size,
          size: first ? BigInt(f.size) : 0n, name: first ? f.name : "", mediaType: first ? f.mediaType : "",
        });
        queue.push({ end, answer });
        at = end;
        sentAll = at >= f.size;
      }
      const next = queue.shift();
      if (!next) return { ok: true };
      const a = await next.answer;
      if (!a.ok) return a;
      held = next.end;
      o.held?.(held);
    }
  }
}
