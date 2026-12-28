// What ⌘K's box offers and how typing narrows it (Palette.tsx): sessions
// waiting on the person first, then recent ones; what can be done to the
// open session; ways to move; and, once something is typed, every session,
// computer and setting that matches.
import type { SessionView } from "../../core/view.ts";
import { need, type Need } from "./activity.ts";

export interface Choice {
  key: string;
  // The heading it goes under.
  group: string;
  label: string;
  // After the label, smaller: where a session runs, a setting's value.
  sub?: string;
  // At the end: what a session needs, and in which tone.
  tag?: { text: string; tone: "attn" | "block" | "work" | "ink2" };
  // The keys that do the same, shown so that the box teaches them.
  keys?: string[];
  // Found by these too, beside the label and sub.
  words?: string;
  disabled?: boolean;
  run: () => void;
}

const NEED_TAG: Record<Need, Choice["tag"]> = {
  asking: { text: "Asking", tone: "attn" },
  failed: { text: "Failed", tone: "block" },
  working: { text: "Working", tone: "work" },
  done: { text: "New", tone: "ink2" },
};

export const needTag = (s: SessionView, news: boolean): Choice["tag"] => {
  const n = need(s, news);
  return n && NEED_TAG[n];
};

const recent = (s: SessionView) => s.last?.at ?? s.startedAt ?? 0;
const RANK: Record<Need, number> = { asking: 0, failed: 1, done: 2, working: 3 };

// With nothing typed: those waiting on the person (asking, then failed,
// then new), each most recent first, then the rest most recent first; not
// the one open, nor hidden ones; at most [limit].
export function waitingThenRecent(sessions: SessionView[], news: Set<string>, open: string | undefined, limit: number): SessionView[] {
  const waits = (s: SessionView) => {
    const n = need(s, news.has(s.id));
    return n && n !== "working" ? RANK[n] : 9;
  };
  return sessions
    .filter((s) => s.id !== open && !s.hidden)
    .sort((a, b) => waits(a) - waits(b) || recent(b) - recent(a))
    .slice(0, limit);
}

// How well a choice matches what is typed, or undefined if it does not:
// the label itself (best), then the label starting with it, then each word
// typed starting a word of its label, starting a word of the rest, or in
// it. Words are split as labels are, so "web-app" is two words.
export function score(c: Pick<Choice, "label" | "sub" | "words">, query: string): number | undefined {
  const q = query.trim().toLowerCase();
  if (!q) return 0;
  const label = c.label.toLowerCase();
  const text = [label, c.sub, c.words].filter(Boolean).join(" ").toLowerCase();
  const split = (t: string) => t.split(/[^\p{L}\p{N}]+/u);
  const own = split(label);
  const starts = split(text);
  let total = label === q ? 6 : label.startsWith(q) ? 3 : 0;
  const words = split(q).filter(Boolean);
  // Only signs typed: in it, or not.
  if (!words.length) return text.includes(q) ? total + 1 : undefined;
  for (const w of words) {
    if (own.some((x) => x.startsWith(w))) total += 3;
    else if (starts.some((x) => x.startsWith(w))) total += 2;
    else if (text.includes(w)) total += 1;
    else return undefined;
  }
  return total;
}

// The choices that match, by group in the order given, the best first in
// each.
export function narrow(choices: Choice[], query: string): Choice[] {
  if (!query.trim()) return choices;
  const scored = choices.map((c, i) => ({ c, i, s: score(c, query) })).filter((x) => x.s !== undefined);
  const groups = [...new Set(scored.map((x) => x.c.group))];
  return groups.flatMap((g) => scored.filter((x) => x.c.group === g).sort((a, b) => b.s! - a.s! || a.i - b.i).map((x) => x.c));
}
