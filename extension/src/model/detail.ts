// ItemDetail's part 4: an attachment's bytes, a piece at a time, each well
// within a frame.
import { create } from "@bufbuild/protobuf";
import type { SessionCommand, SessionReply } from "@pirc/protocol/session";
import { SessionReplySchema } from "@pirc/protocol/session";

import { GONE, NOT_OFFERED, Refused } from "./session.ts";

export const DETAIL_PIECE = 512 * 1024;

/** The ref an attachment's bytes are asked for by, or a refusal. */
export function bytesAsked(c: SessionCommand): { ref: string; offset: number } {
  if (c.body.case !== "detail" || c.body.value.part !== 4) throw new Refused(NOT_OFFERED, "not offered by this agent");
  return { ref: c.body.value.ref, offset: Number(c.body.value.offset) };
}

/** The piece of `data` from `offset`; undefined data is a ref not held. */
export function bytesReply(data: Uint8Array | undefined, mediaType: string, offset: number): SessionReply {
  if (!data) throw new Refused(GONE, "that is no longer here");
  if (offset < 0 || offset > data.length) throw new Refused(GONE, "past the end");
  const end = Math.min(data.length, offset + DETAIL_PIECE);
  return create(SessionReplySchema, { body: { case: "detail", value: { data: data.subarray(offset, end), mediaType, more: end < data.length } } });
}
