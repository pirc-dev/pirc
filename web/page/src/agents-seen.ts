// Which agent a session runs, for its mark and the words that name it, and
// each session's agent as last said, kept across loads (agents.tsx draws
// the marks).
import type { SessionView } from "../../core/view.ts";

// Each session's agent as last said, by session ID, kept across loads so
// that a session's mark is right before its computer says it again. The
// latest SEEN_MAX.
const SEEN_KEY = "pirc.agents.v1";
export const SEEN_MAX = 500;
let seen: Map<string, string> | undefined;
let saving: ReturnType<typeof setTimeout> | undefined;

function seenAgents(): Map<string, string> {
  if (seen) return seen;
  seen = new Map();
  try {
    const kept = JSON.parse(globalThis.localStorage?.getItem(SEEN_KEY) ?? "[]") as unknown;
    if (Array.isArray(kept)) for (const x of kept) if (Array.isArray(x) && typeof x[0] === "string" && typeof x[1] === "string") seen.set(x[0], x[1]);
  } catch {
    // Unreadable: none kept.
  }
  return seen;
}

function remember(session: string, agent: string): void {
  const m = seenAgents();
  if (m.get(session) === agent) return;
  m.delete(session);
  m.set(session, agent);
  while (m.size > SEEN_MAX) m.delete(m.keys().next().value!);
  clearTimeout(saving);
  saving = setTimeout(() => {
    try {
      globalThis.localStorage?.setItem(SEEN_KEY, JSON.stringify([...m]));
    } catch {
      // Not kept: said again next time.
    }
  }, 500);
}

/** Forgets what was kept, for tests: read again from storage. */
export function forgetSeen(): void {
  seen = undefined;
}

// A bridge to another agent says that agent's name where pi says its
// version (extension/src/agent/standin.ts), which is how a computer that
// does not speak the session model tells it.
const BRIDGES: Record<string, string> = { "Claude Code": "claude-code", Codex: "codex", Antigravity: "agy" };

/** The agent a bridge says it stands in for, by its id. */
export const bridged = (s: SessionView) => BRIDGES[s.piVersion];

/**
 * The agent a session runs, when known: as its computer says on the
 * session model; pi on a computer that speaks it without saying one, or
 * one that does not speak it, known once the session's history came
 * (its latest message) with no session model; else as last said here.
 */
export function knownAgent(s: SessionView | undefined): string | undefined {
  if (!s) return undefined;
  const said = s.sessionModel?.agent?.id ?? bridged(s);
  if (said) {
    remember(s.sessionId, said);
    return said;
  }
  if (s.sessionModel) return "pi";
  return seenAgents().get(s.sessionId) ?? (s.last ? "pi" : undefined);
}

/** The agent a session runs, by its id, for words: pi while not known. */
export const agentOf = (s: SessionView | undefined) => knownAgent(s) ?? "pi";

/** The agent whose mark a session shows: "" while not known, no mark. */
export const markOf = (s: SessionView | undefined) => knownAgent(s) ?? "";
