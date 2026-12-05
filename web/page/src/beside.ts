// Which running pi opens a new one (Launch.tsx), on the sessions page and
// in an ended session's place.
import type { SessionView } from "../../core/view.ts";

export const hostOf = (s: SessionView) => s.hostLabel || s.hostname;

// A machine's launcher (SessionView.startsAgents): the pi that starts agents
// there with none running, never listed as a session; gone, since when, as
// this page last saw it.
export type Launcher = { session: SessionView; offlineSince?: number };

// The sessions of a snapshot, and its launchers apart, one a machine; one
// seen before that is not in it stays, as gone since now.
export function apart(all: SessionView[], was: Launcher[], now: number): { sessions: SessionView[]; launchers: Launcher[] } {
  const live = all.filter((x) => x.startsAgents);
  const hosts = new Set(live.map(hostOf));
  const gone = was.filter((l) => !hosts.has(hostOf(l.session))).map((l) => (l.offlineSince ? l : { ...l, offlineSince: now }));
  return { sessions: all.filter((x) => !x.startsAgents), launchers: [...live.map((session) => ({ session })), ...gone] };
}

// The machines' launchers that are connected and can start agents.
export const connected = (launchers: Launcher[]) => launchers.filter((l) => !l.offlineSince && !l.session.launcherUnavailable).map((l) => l.session);

// The session a group's new pi opens beside: the most recent one that can.
export function launchable(sessions: SessionView[]): SessionView | undefined {
  return sessions.filter((s) => s.launcher).sort((a, b) => (b.last?.at ?? b.startedAt ?? 0) - (a.last?.at ?? a.startedAt ?? 0))[0];
}

// The one a new pi in an ended session's folder opens beside: one in its
// tmux session or herdr workspace, else one on its machine, else its
// machine's launcher; none on another machine, which has other folders.
export function besideEnded(was: SessionView, sessions: SessionView[], launchers: SessionView[] = []): SessionView | undefined {
  const host = sessions.filter((x) => x.id !== was.id && hostOf(x) === hostOf(was));
  return launchable(host.filter((x) => (x.place?.group ?? "") === (was.place?.group ?? ""))) ?? launchable(host) ?? launchers.find((l) => hostOf(l) === hostOf(was));
}

// Where a new pi can open from a list: in each tmux session or herdr
// workspace (or on its own, outside one) of each machine, beside the most
// recent pi there that can open one; the most recent first; then, last,
// each machine's launcher, the default only where no pi runs that could.
export function launchPlaces(sessions: SessionView[], launchers: SessionView[] = []): SessionView[] {
  const by = new Map<string, SessionView[]>();
  for (const s of sessions) {
    const key = `${hostOf(s)}\n${s.place?.group ?? ""}`;
    by.set(key, [...(by.get(key) ?? []), s]);
  }
  const at = (s: SessionView) => s.last?.at ?? s.startedAt ?? 0;
  const beside = [...by.values()].map(launchable).filter((s): s is SessionView => s !== undefined).sort((a, b) => at(b) - at(a));
  return [...beside, ...launchers];
}

// The machines of these sessions where no pi can open another: none runs
// in tmux or herdr, no extension gives a launcher, and none starts agents.
export function unlaunchable(sessions: SessionView[], launchers: SessionView[] = []): string[] {
  const can = new Set([...sessions.filter((s) => s.launcher), ...launchers.filter((l) => !l.launcherUnavailable)].map(hostOf));
  return [...new Set([...sessions, ...launchers].map(hostOf))].filter((h) => !can.has(h)).sort();
}

// Why each of these machines cannot start agents, where one of its pis or
// its launcher says (SessionView.launcherUnavailable).
export function unavailable(sessions: SessionView[], launchers: SessionView[] = []): Record<string, string> {
  const out: Record<string, string> = {};
  for (const s of [...launchers, ...sessions]) if (s.launcherUnavailable && !(hostOf(s) in out)) out[hostOf(s)] = s.launcherUnavailable;
  return out;
}
