// The page's title, in the browser's tab, window and history: what is
// open, and before it how many sessions wait on the person, asking or with
// news, as the list counts them (Status.tsx, counted), so that a tab in the
// background says when pi is asking. "(2) docs · PiRC".

/**
 * Whether a session asks the person something: a question held, or, on the
 * session model, its state waiting on a request (a session not watched is
 * held by its info alone, without its requests).
 */
export const asks = (s: { questions?: unknown[]; sessionModel?: { status: number; waitingFor: number } }) => Boolean(s.questions?.length) || (s.sessionModel?.status === 3 && s.sessionModel.waitingFor === 1);

// The sessions asking something, or done with news unread (seen.ts).
export function waiting(sessions: ({ id: string } & Parameters<typeof asks>[0])[], news: Set<string>): number {
  return sessions.filter((s) => asks(s) || news.has(s.id)).length;
}

// Those waiting, as the empty chat pane lists them: the ones asking
// first, then those with news, each the most recent first.
export function waitingList<S extends { id: string; last?: { at: number } } & Parameters<typeof asks>[0]>(sessions: S[], news: Set<string>): S[] {
  const recent = (a: S, b: S) => (b.last?.at ?? 0) - (a.last?.at ?? 0);
  return [...sessions.filter((s) => asks(s)).sort(recent), ...sessions.filter((s) => !asks(s) && news.has(s.id)).sort(recent)];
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
