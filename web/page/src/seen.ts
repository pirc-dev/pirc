// How far each session's chat has been read, by its conversation
// (markKey), so that one resumed in a new process keeps it: the time of its
// latest message when it was last open. A session whose latest message is
// newer, and which has stopped working, has news. Times are the host's, as
// the messages', so clocks that disagree do not matter.
//
// Where the computer keeps read marks (view.ts, readAt), they are the
// person's on every device: the page reads them, and tells the computer
// what it reads ("read"); until the computer's answer comes back, the
// page's own mark stands. Elsewhere the marks are this browser's alone.
import type { SessionView } from "../../core/view.ts";
import { markKey } from "../../core/conversation.ts";

const KEY = "pirc.seen";
// Kept for the most recently read sessions only.
const KEEP = 500;
// How long a mark sent to the computer stands without its answer.
export const SENT_MS = 15_000;
// The request that sets the computer's mark.
export const READ_REQUEST = "set_read";

function load(): Record<string, number> {
  try {
    return JSON.parse(localStorage.getItem(KEY) ?? "{}") as Record<string, number>;
  } catch {
    return {};
  }
}

function save(seen: Record<string, number>): void {
  const kept = Object.entries(seen).sort((a, b) => b[1] - a[1]).slice(0, KEEP);
  try {
    localStorage.setItem(KEY, JSON.stringify(Object.fromEntries(kept)));
  } catch {
    // Not kept; every session shows as read next time.
  }
}

// Told when a session is marked read, so that a list on screen beside the
// chat that read it moves it at once.
const listeners = new Set<() => void>();
export function onSeen(f: () => void): () => void {
  listeners.add(f);
  return () => listeners.delete(f);
}

// What sends a mark to a session's computer, the page's live layer:
// whether the computer took it.
type Send = (id: string, at: number) => Promise<boolean>;
let send: Send | undefined;
export function sendReadsWith(f: Send | undefined): void {
  send = f;
}

// Marks sent to computers and not yet back in readAt, by markKey.
const sent = new Map<string, { at: number; until: number }>();

// Whether the computer keeps the session's marks.
const shared = (s: SessionView) => s.readAt !== undefined && (s.requests?.includes(READ_REQUEST) ?? false);

// Told to the computer: never back, but to mark it unread. One the
// computer did not take is dropped, so that the session shows as it stands.
function share(s: SessionView, key: string, at: number, back: boolean, seen: Record<string, number>): void {
  if (!shared(s) || !send) return;
  const read = readOf(s, key, seen);
  if (read !== undefined && (back ? read === at : read >= at)) return;
  sent.set(key, { at, until: Date.now() + SENT_MS });
  void send(s.id, at).then((ok) => {
    if (ok || sent.get(key)?.at !== at) return;
    sent.delete(key);
    for (const f of listeners) f();
  });
}

function mark(s: SessionView, at: number, back: boolean): void {
  const key = markKey(s);
  const seen = load();
  share(s, key, at, back, seen);
  if (back || (seen[key] ?? -1) < at) {
    seen[key] = at;
    save(seen);
  }
  for (const f of listeners) f();
}

// Read up to `at`, its latest message's time.
export function markSeen(s: SessionView, at: number): void {
  mark(s, at, false);
}

// Marked unread from the list: read up to just before its latest message,
// so that it has news again, until it is next opened.
export function markUnseen(s: SessionView, at: number): void {
  mark(s, at - 1, true);
}

// How far a session has been read: the computer's mark, or the one this
// page sent it while that is on its way; this browser's own where the
// computer keeps none.
function readOf(s: SessionView, key: string, seen: Record<string, number>): number | undefined {
  if (!shared(s)) return seen[key];
  const x = sent.get(key);
  if (x && (x.at === s.readAt || x.until < Date.now())) sent.delete(key);
  else if (x) return x.at;
  return s.readAt;
}

// The sessions with news. One not seen here before counts as read up to
// its latest message once it has one (its history may still be loading),
// so that a first visit, or a session resumed in its terminal, marks
// nothing.
export function withNews(sessions: SessionView[]): Set<string> {
  const seen = load();
  const news = new Set<string>();
  let changed = false;
  for (const s of sessions) {
    const key = markKey(s);
    const read = readOf(s, key, seen);
    if (read === undefined) {
      if (!s.last) continue;
      seen[key] = s.last.at;
      changed = true;
    } else if (s.last && s.last.at > read && !s.working && !s.compacting) news.add(s.id);
  }
  if (changed) save(seen);
  return news;
}
