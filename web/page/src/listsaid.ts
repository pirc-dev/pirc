// What a screen reader is told of the sessions list: a row's name, with
// what matters first, and a host's or group's fold button, with its counts.
import { ago } from "./names.ts";

export type StatusOf = { on: boolean; compacting?: boolean; asks?: boolean; news?: boolean };

// A session's status in words.
export function statusSaid(p: StatusOf): string {
  return p.asks ? "Asks a question" : p.compacting ? "Compacting" : p.on ? "Working" : p.news ? "Finished since last opened" : "Idle";
}

// How long ago, in words, which would read "5m" as five metres: "5 minutes
// ago", "1 hour ago"; "now", a day or a date as shown.
export function agoSaid(at: number, now: number): string {
  return ago(at, now).replace(/^(\d+)([mh])$/, (_, n: string, u: string) => `${n} ${u === "m" ? "minute" : "hour"}${n === "1" ? "" : "s"} ago`);
}

// A host's or group's fold button: its name, then its counts (whether it
// is open, aria-expanded says).
export function foldSaid(name: string, c: { asking: number; fresh: number; working: number; sessions: number }): string {
  return [name, c.asking && `${c.asking} asking`, c.fresh && `${c.fresh} new`, c.working && `${c.working} working`, `${c.sessions} ${c.sessions === 1 ? "session" : "sessions"}`].filter(Boolean).join(", ");
}

// A row: its title, status and when, then where it is (its window, or
// where it runs for a search result), a mute, its cost and context; not in
// the order the row sets them out.
export function rowSaid(r: { title: string; status: StatusOf; at?: number; now: number; window?: string; where?: string; muted?: boolean; pinned?: boolean; hidden?: boolean; usage?: string }): string {
  return [r.title, statusSaid(r.status), r.at !== undefined && agoSaid(r.at, r.now), r.window, r.where, r.pinned && "Pinned", r.hidden && "Hidden", r.muted && "Notifications muted", r.usage].filter(Boolean).join(", ");
}
