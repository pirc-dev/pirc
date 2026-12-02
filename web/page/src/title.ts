// The page's title, in the browser's tab, window and history: what is
// open, and before it how many sessions wait on the person, asking or with
// news, as the list counts them (Status.tsx, counted), so that a tab in the
// background says when pi is asking. "(2) docs · PiRC".

// The sessions asking something, or done with news unread (seen.ts).
export function waiting(sessions: { id: string; questions?: unknown[] }[], news: Set<string>): number {
  return sessions.filter((s) => s.questions?.length || news.has(s.id)).length;
}

// What is open: a chat's title, "Settings", a host's or a group's list,
// or every session's ("Sessions"); undefined for none (signing in).
export function pageTitle(open: string | undefined, waiting: number): string {
  return `${waiting > 0 ? `(${waiting}) ` : ""}${open ? `${open} · ` : ""}PiRC`;
}
