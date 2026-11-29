// Which running pi opens a new one (Launch.tsx), on the sessions page and
// in an ended session's place.
import type { SessionView } from "../../core/view.ts";

export const hostOf = (s: SessionView) => s.hostLabel || s.hostname;

// The session a group's new pi opens beside: the most recent one that can.
export function launchable(sessions: SessionView[]): SessionView | undefined {
  return sessions.filter((s) => s.launcher).sort((a, b) => (b.last?.at ?? b.startedAt ?? 0) - (a.last?.at ?? a.startedAt ?? 0))[0];
}

// The one a new pi in an ended session's folder opens beside: one in its
// tmux session or herdr workspace, else one on its machine; none on
// another machine, which has other folders.
export function besideEnded(was: SessionView, sessions: SessionView[]): SessionView | undefined {
  const host = sessions.filter((x) => x.id !== was.id && hostOf(x) === hostOf(was));
  return launchable(host.filter((x) => (x.place?.group ?? "") === (was.place?.group ?? ""))) ?? launchable(host);
}

// Where a new pi can open from a list: in each tmux session or herdr
// workspace (or on its own, outside one) of each machine, beside the most
// recent pi there that can open one; the most recent first. A new pi opens
// only beside a running one, so a machine where none can is in none.
export function launchPlaces(sessions: SessionView[]): SessionView[] {
  const by = new Map<string, SessionView[]>();
  for (const s of sessions) {
    const key = `${hostOf(s)}\n${s.place?.group ?? ""}`;
    by.set(key, [...(by.get(key) ?? []), s]);
  }
  const at = (s: SessionView) => s.last?.at ?? s.startedAt ?? 0;
  return [...by.values()].map(launchable).filter((s): s is SessionView => s !== undefined).sort((a, b) => at(b) - at(a));
}

// The machines of these sessions where no pi can open another: none runs
// in tmux or herdr, and no extension gives a launcher.
export function unlaunchable(sessions: SessionView[]): string[] {
  const can = new Set(sessions.filter((s) => s.launcher).map(hostOf));
  return [...new Set(sessions.map(hostOf))].filter((h) => !can.has(h)).sort();
}
