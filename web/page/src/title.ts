// The page's title, in the browser's tab, window and history: what is
// open, and before it how many sessions wait on the person, asking or with
// news, as the list counts them (Status.tsx, counted), so that a tab in the
// background says when pi is asking. "(2) docs · PiRC".

// The sessions asking something, or done with news unread (seen.ts).
export function waiting(sessions: { id: string; questions?: unknown[] }[], news: Set<string>): number {
  return sessions.filter((s) => s.questions?.length || news.has(s.id)).length;
}

// Those waiting, as the empty chat pane lists them: the ones asking
// first, then those with news, each the most recent first.
export function waitingList<S extends { id: string; questions?: unknown[]; last?: { at: number } }>(sessions: S[], news: Set<string>): S[] {
  const recent = (a: S, b: S) => (b.last?.at ?? 0) - (a.last?.at ?? 0);
  return [...sessions.filter((s) => s.questions?.length).sort(recent), ...sessions.filter((s) => !s.questions?.length && news.has(s.id)).sort(recent)];
}

// "2 sessions are waiting for you".
export function waitingSaid(n: number): string {
  return n === 1 ? "1 session is waiting for you" : `${n} sessions are waiting for you`;
}

// What is open: a chat's title, "Settings", a host's or a group's list,
// or every session's ("Sessions"); undefined for none (signing in).
export function pageTitle(open: string | undefined, waiting: number): string {
  return `${waiting > 0 ? `(${waiting}) ` : ""}${open ? `${open} · ` : ""}PiRC`;
}
