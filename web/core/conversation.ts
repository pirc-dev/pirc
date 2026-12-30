// A session's conversation: its computer and the agent's own session ID,
// which a quit and a resume (claude --resume, pi --session) keep, while the
// process, and with it the chat's ID (viewId), is new.
import type { SessionView } from "./view.ts";

type Held = Pick<SessionView, "id" | "sessionId" | "startedAt" | "replaces">;

// The conversation a session holds; undefined where its agent gave no ID.
export function conversationOf(s: Held): string | undefined {
  if (!s.sessionId) return undefined;
  const at = s.id.indexOf("-");
  return `${at < 0 ? s.id : s.id.slice(0, at)} ${s.sessionId}`;
}

// What a session's read mark and draft are kept by: its conversation, so
// that a resumed one keeps them; its chat ID where its agent gave no ID.
export function markKey(s: Held): string {
  return conversationOf(s) ?? s.id;
}

// Of two processes running the same conversation, the one started later;
// the later in the list where neither says.
const newer = (a: Held, than: Held) => (a.startedAt ?? 0) >= (than.startedAt ?? 0);

// One session per conversation, the newest, in the list's order.
export function onePerConversation<T extends Held>(sessions: T[]): T[] {
  const newest = new Map<string, T>();
  for (const s of sessions) {
    const c = conversationOf(s);
    if (c === undefined) continue;
    const had = newest.get(c);
    if (!had || newer(s, had)) newest.set(c, s);
  }
  return sessions.filter((s) => {
    const c = conversationOf(s);
    return c === undefined || newest.get(c) === s;
  });
}

// The session a chat of [was] should show now: the newest running its
// conversation, where that is another process; else the one that took its
// place (a clear that started another process); else undefined.
export function followed<T extends Held>(was: Held, sessions: T[]): T | undefined {
  const c = conversationOf(was);
  let best: T | undefined;
  if (c !== undefined) for (const s of sessions) if (conversationOf(s) === c && (!best || newer(s, best))) best = s;
  if (best && best.id !== was.id) return best;
  return sessions.find((s) => s.replaces === was.id);
}
