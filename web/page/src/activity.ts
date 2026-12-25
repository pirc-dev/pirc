// Activity: the list as what needs the person, across every computer.
// Each session is in one place: asking, then a turn that failed and is not
// yet read, then working, then finished and not yet read (new); or quiet.
// The choices, how it groups and whether quiet sessions show, are kept in
// this browser until changed.
import type { SessionView } from "../../core/view.ts";
import { asks } from "./title.ts";

export type Need = "asking" | "failed" | "working" | "done";

export const NEEDS: Need[] = ["asking", "failed", "working", "done"];

// The error of a session's last turn, when that turn failed; empty when
// the agent gave none. Undefined while it works or once a turn did not fail.
export function failure(s: Pick<SessionView, "working" | "compacting" | "sessionModel" | "notice">): string | undefined {
  if (s.working || s.compacting) return undefined;
  const m = s.sessionModel;
  if (m) return m.status === 1 && m.stopReason === 3 ? m.error || (s.notice?.kind === "failed" ? s.notice.text : "") : undefined;
  return s.notice?.kind === "failed" ? s.notice.text : undefined;
}

export function need(s: SessionView, news: boolean): Need | undefined {
  if (asks(s)) return "asking";
  if (s.working || s.compacting) return "working";
  if (!news) return undefined;
  return failure(s) !== undefined ? "failed" : "done";
}

export interface ActivityChoice {
  on: boolean;
  // By what needs the person, or under their computers and groups.
  by: "need" | "place";
  // Quiet sessions listed too, after the rest.
  quiet: boolean;
}

const KEY = "pirc.sessions.activity";

export function loadActivity(): ActivityChoice {
  const none: ActivityChoice = { on: false, by: "need", quiet: false };
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? "null") as Partial<ActivityChoice> | null;
    return v ? { on: v.on === true, by: v.by === "place" ? "place" : "need", quiet: v.quiet === true } : none;
  } catch {
    return none;
  }
}

export function saveActivity(c: ActivityChoice): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(c));
  } catch {
    // Kept for this visit only.
  }
}

// What a working session is doing now, in a line: a command after "$", a
// file changed after "✎", anything else as the agent put it.
export function doingSaid(d: { kind: number; summary: string }): string {
  if (d.kind === 6) return `$ ${d.summary}`;
  if (d.kind >= 2 && d.kind <= 4) return `✎ ${d.summary}`;
  return d.summary;
}
