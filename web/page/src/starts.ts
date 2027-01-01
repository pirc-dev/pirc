// The agents this page has started and that have not connected yet: each
// shown at once as its own screen (Starting.tsx) and as a row in the list,
// from the moment the computer accepts the launch, until its session
// announces the launch's ID. The computer reports a launch itself only
// once it has waited a few seconds (PendingLaunch); until then this page's
// own record is all there is. Kept for this page's life, not stored.
import type { PendingLaunchView } from "../../core/model.ts";
import type { SessionView } from "../../core/view.ts";
import { hostOf } from "./beside.ts";

const WAITING = 1;

export interface Start {
  launchId: string;
  // The agent's ID and name, the folder and the name asked for.
  agent: string;
  agentName: string;
  folder: string;
  name: string;
  // The session requests about it go through, and its computer's name.
  via: string;
  host: string;
  // Where its window opens ("studio › agents").
  where: string;
  // When it was asked for (ms).
  at: number;
  // The ended session whose conversation it takes up once it connects.
  resume?: { sessionId: string; agentName: string };
}

const starts = new Map<string, Start>();
let list: Start[] = [];
const listeners = new Set<() => void>();

function changed(): void {
  list = [...starts.values()];
  for (const f of listeners) f();
}

export const startsStore = {
  add(s: Start): void {
    starts.set(s.launchId, s);
    changed();
  },
  remove(launchId: string): void {
    if (starts.delete(launchId)) changed();
  },
  get: (launchId: string): Start | undefined => starts.get(launchId),
  subscribe(f: () => void): () => void {
    listeners.add(f);
    return () => listeners.delete(f);
  },
  snapshot: (): Start[] => list,
};

/** The ID a start is opened by, as a chat's. */
export const startId = (launchId: string) => `launch:${launchId}`;
/** The launch an opened ID names, if it names one. */
export const launchOf = (id: string | undefined) => (id?.startsWith("launch:") ? id.slice("launch:".length) : undefined);

/** When the youngest launch startsOn leaves out would show, if any. */
export function nextShown(sessions: SessionView[], now = Date.now()): number | undefined {
  let at: number | undefined;
  for (const s of sessions) {
    for (const l of s.sessionModel?.pendingLaunches ?? s.pendingLaunches ?? []) {
      const due = l.openedAt + QUIET_MS;
      if (l.state === WAITING && due > now && (at === undefined || due < at)) at = due;
    }
  }
  return at;
}

/** What the computer reports of a launch, from whichever session of it knows it latest; with the session requests for it go through. */
export function reported(sessions: SessionView[], launchId: string): { launch: PendingLaunchView; via: SessionView } | undefined {
  let out: { launch: PendingLaunchView; via: SessionView } | undefined;
  for (const s of sessions) {
    for (const l of s.sessionModel?.pendingLaunches ?? s.pendingLaunches ?? []) {
      if (l.launchId === launchId && (!out || l.screenAt > out.launch.screenAt)) out = { launch: l, via: s };
    }
  }
  return out;
}

/** A start on a computer, this page's or reported by it, each once. */
export interface StartRow {
  launchId: string;
  agent: string;
  name: string;
  folder: string;
  at: number;
  launch?: PendingLaunchView;
}

// Most agents connect within this long: a launch still waiting younger
// than it shows only on the page that started it, not on every other.
export const QUIET_MS = 10_000;

/** The starts on a computer not yet connected: this page's, and those the computer reports once waiting QUIET_MS; oldest first. */
export function startsOn(host: string, sessions: SessionView[], mine: Start[], now = Date.now()): StartRow[] {
  const out = new Map<string, StartRow>();
  for (const s of mine) {
    if (s.host !== host || sessions.some((x) => x.launchId === s.launchId)) continue;
    out.set(s.launchId, { launchId: s.launchId, agent: s.agent, name: s.name, folder: s.folder, at: s.at });
  }
  for (const s of sessions) {
    if (hostOf(s) !== host) continue;
    for (const l of s.sessionModel?.pendingLaunches ?? s.pendingLaunches ?? []) {
      const had = out.get(l.launchId);
      if (!had && l.state === WAITING && now - l.openedAt < QUIET_MS) continue;
      if (had?.launch && had.launch.screenAt >= l.screenAt) continue;
      out.set(l.launchId, { launchId: l.launchId, agent: l.agent || had?.agent || "", name: l.name || had?.name || "", folder: l.folder || had?.folder || "", at: had?.at ?? l.openedAt, launch: l });
    }
  }
  return [...out.values()].sort((a, b) => a.at - b.at);
}
