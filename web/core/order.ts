// The order of sessions under a host or group: a fixed one, so that a row
// moves only when its session starts, ends or changes window, never with
// its activity. By window, as the terminal numbers them; those in none
// after, oldest first.
import type { SessionView } from "./view.ts";

// When each working session's turn started, as this client saw it: the
// user's message that started it (or a later one, steering it), else its
// latest message when first seen working. Not the latest message itself,
// which the turn's replies move, and the row with them. Host times, as
// every other time in the list.
export class Starts {
  private starts = new Map<string, number>();

  // Called with every list of sessions; returns the working ones' starts.
  update(sessions: SessionView[]): Map<string, number> {
    const next = new Map<string, number>();
    for (const s of sessions) {
      if (!(s.working || s.compacting) || !s.last) continue;
      const before = this.starts.get(s.id);
      const start = before === undefined ? s.last.at : s.last.who === "user" ? Math.max(before, s.last.at) : before;
      next.set(s.id, start);
    }
    this.starts = next;
    return next;
  }
}

// Numbers ascending, none last.
const up = (x = Infinity, y = Infinity) => (x === y ? 0 : x - y);

export function compare(title: (s: SessionView) => string) {
  return (a: SessionView, b: SessionView): number =>
    up(a.place?.windowNumber, b.place?.windowNumber) ||
    up(a.startedAt, b.startedAt) ||
    title(a).localeCompare(title(b)) ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

// The session n opens: the next one waiting for the reader after the one
// open, round to the first. Those asking a question come first, then those
// finished since last open, each in the list's order.
export function nextWaiting(sessions: SessionView[], news: Set<string>, order: (a: SessionView, b: SessionView) => number, open?: string): SessionView | undefined {
  const asking = sessions.filter((s) => s.questions?.length).sort(order);
  const done = sessions.filter((s) => !s.questions?.length && news.has(s.id)).sort(order);
  const waiting = [...asking, ...done];
  const at = waiting.findIndex((s) => s.id === open);
  return waiting[(at + 1) % waiting.length];
}

// The pinned ones, in their places (view.ts, pinned).
export function pinnedOf(sessions: SessionView[]): SessionView[] {
  return sessions.filter((s) => s.pinned).sort((a, b) => a.pinned! - b.pinned! || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

// The place that puts a pinned session at index `to` among the others
// (`places`, the other pinned ones' places, ascending): halfway between its
// new neighbours, half the first's before them all, and a second after the
// last's after them all. Always above 0, which unpins.
export function pinPlace(places: number[], to: number): number {
  const before = places[to - 1];
  const after = places[to];
  if (before === undefined && after === undefined) return Date.now();
  if (before === undefined) return after / 2;
  if (after === undefined) return before + 1000;
  return (before + after) / 2;
}
