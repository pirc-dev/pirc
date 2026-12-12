// A photo too big to come with its message, read from the computer piece
// by piece (session.proto, ItemDetail part 4 by its ref; each Detail says
// whether there is more).
import type { PhotoRef } from "./model.ts";

/** The most of one photo read: a computer saying more forever stops here. */
export const PHOTO_MAX = 32 << 20;

/** A session model command and its reply, in Protocol Buffers' JSON form. */
export type ModelCall = (session: string, command: Record<string, unknown>) => Promise<{ ok: true; reply: unknown } | { ok: false; code: string; message: string }>;

/** The photo's bytes and type, or undefined when the computer does not give them whole. */
export async function readPhoto(model: ModelCall, session: string, p: PhotoRef): Promise<{ data: Uint8Array; type: string } | undefined> {
  const parts: Uint8Array[] = [];
  let offset = 0;
  let type = p.mediaType;
  for (;;) {
    const r = await model(session, { detail: { ref: p.ref, part: 4, offset: String(offset) } });
    if (!r.ok) return undefined;
    const d = (r.reply as { detail?: { data?: string; mediaType?: string; more?: boolean } }).detail;
    if (!d) return undefined;
    const data = d.data ? Uint8Array.from(atob(d.data), (c) => c.charCodeAt(0)) : new Uint8Array();
    if (d.mediaType) type = d.mediaType;
    parts.push(data);
    offset += data.length;
    if (!d.more) break;
    if (!data.length || offset > PHOTO_MAX) return undefined;
  }
  if (!offset) return undefined;
  const data = new Uint8Array(offset);
  let at = 0;
  for (const x of parts) {
    data.set(x, at);
    at += x.length;
  }
  return { data, type };
}
