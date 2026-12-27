// pi loads parts of itself only when first needed (a model provider's
// code, from its bundle's chunks). When pi is updated on disk while a
// session runs, the running pi asks for chunks the update renamed, and its
// model call fails with Node's "Cannot find module '<chunk>' imported from
// <chunk>": both in the same chunks folder. Clients get a plain sentence
// instead, since only a restart, on the new pi, gets past it.
const MISSING_CHUNK = /^Cannot find module '([^']*\/chunks\/)[^'/]+\.js' imported from '?([^']*\/chunks\/)[^'/]+\.js'?$/;

export const PI_UPDATED = "pi was updated while this session ran; restart it to continue: Restart pi, in this session's menu";

/** The model's error as clients show it: a sentence for pi updated under the session, else as pi gave it. */
export function explainError(text: string): string {
  const m = MISSING_CHUNK.exec(text.trim());
  return m && m[1] === m[2] ? PI_UPDATED : text;
}
