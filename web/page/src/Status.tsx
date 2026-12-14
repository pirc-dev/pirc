// A session's status: asking, working, done or idle.
import { type StatusOf, statusSaid } from "./listsaid.ts";
import { asks } from "./title.ts";

export { asks };

// herdr's statuses, in its words: blocked (pi asks a question),
// working, done (finished since last opened here) and idle; here a
// question is in the accent colour, as something waiting for the person,
// not an error. Shown as characters in their colour, on a round badge.
export const tone = { asking: "text-accent", working: "text-work", done: "text-done", idle: "text-idle" };

// What each session counts as in the list's counts: one status each, the
// first that holds of asking, working and done, so that they add up.
export function counted(s: { questions?: unknown[]; sessionModel?: { status: number; waitingFor: number }; working: boolean; compacting: boolean }, news: boolean): "asking" | "working" | "done" | undefined {
  return asks(s) ? "asking" : s.working || s.compacting ? "working" : news ? "done" : undefined;
}

export function Status(p: StatusOf) {
  const label = statusSaid(p);
  const [symbol, color] =
    p.asks ? ["?", `${tone.asking} bg-accent-soft`]
    : p.on || p.compacting ? ["◐", `${tone.working} animate-pulse bg-work-wash`]
    : p.news ? ["✓", `${tone.done} bg-done-wash`]
    : ["○", `${tone.idle} bg-idle-wash`];
  return <span className={`grid size-8 shrink-0 place-items-center self-center rounded-full text-center font-mono text-base leading-none font-semibold ${color}`} title={label} aria-label={label} role="img">{symbol}</span>;
}
