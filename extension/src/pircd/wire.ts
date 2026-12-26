// Frames on the local socket between a pi and pircd: a 4-byte big-endian
// length, then the message (proto/pirc/local/v1alpha1/local.proto).
import { create, fromBinary, toBinary, type MessageInitShape } from "@bufbuild/protobuf";
import type { Socket } from "node:net";

import { PiFrameSchema, PircdFrameSchema, type PiFrame, type PircdFrame } from "@pirc/protocol/local";

// The local link's versions pircd speaks: 1, pircd's life only; 2, the
// sessions carried; 3, launching; 4, the session model; 5, files by path
// (local.proto). An adapter offers 4 and on only when it speaks the model
// (LinkOptions.maxVersion).
export const LOCAL_MIN_VERSION = 1;
export const LOCAL_MAX_VERSION = 5;
// What a pi offers unless it speaks the model.
export const LOCAL_LEGACY_MAX_VERSION = 3;
// The minor version of pirc.v2alpha1 this pircd applies (PircdWelcome.minor).
export const MODEL_MINOR = 6;
// Above the largest local frame, a prompt with its 20 MiB of attachments
// inline (model.ts INLINE_MAX), with room to spare.
export const FRAME_LIMIT = 32 * 1024 * 1024;

export type PiFrameKind = MessageInitShape<typeof PiFrameSchema>["kind"];
export type PircdFrameKind = MessageInitShape<typeof PircdFrameSchema>["kind"];

export function encodePi(kind: PiFrameKind): Buffer {
  return frame(toBinary(PiFrameSchema, create(PiFrameSchema, { kind })));
}

export function encodePircd(kind: PircdFrameKind): Buffer {
  return frame(toBinary(PircdFrameSchema, create(PircdFrameSchema, { kind })));
}

function frame(body: Uint8Array): Buffer {
  const out = Buffer.allocUnsafe(4 + body.length);
  out.writeUInt32BE(body.length, 0);
  out.set(body, 4);
  return out;
}

/** Calls `on` with each whole frame read from a socket; a bad frame closes it. */
export function readFrames<T>(socket: Socket, decode: (b: Uint8Array) => T, on: (f: T) => void, bad: (why: string) => void): void {
  let buf: Buffer = Buffer.alloc(0);
  socket.on("data", (chunk: Buffer) => {
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    while (buf.length >= 4) {
      const n = buf.readUInt32BE(0);
      if (n > FRAME_LIMIT) {
        bad(`a frame of ${n} bytes`);
        socket.destroy();
        return;
      }
      if (buf.length < 4 + n) break;
      const body = buf.subarray(4, 4 + n);
      buf = buf.subarray(4 + n);
      let f: T;
      try {
        f = decode(body);
      } catch (e) {
        bad(`a frame that does not decode: ${(e as Error).message}`);
        socket.destroy();
        return;
      }
      on(f);
      if (socket.destroyed) return;
    }
  });
}

export const decodePi = (b: Uint8Array): PiFrame => fromBinary(PiFrameSchema, b);
export const decodePircd = (b: Uint8Array): PircdFrame => fromBinary(PircdFrameSchema, b);

/** The highest version both ranges hold, or undefined. */
export function chooseVersion(min: number, max: number, ourMin = LOCAL_MIN_VERSION, ourMax = LOCAL_MAX_VERSION): number | undefined {
  const v = Math.min(max, ourMax);
  return v >= Math.max(min, ourMin) ? v : undefined;
}
