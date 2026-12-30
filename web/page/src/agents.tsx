// Each agent's mark, monochrome, drawn in the text's colour as Rex draws
// them: pi's pixel P and i, Claude Code's burst, Codex's knot,
// Antigravity's arch; an agent
// this page does not know gets a generic prompt mark, and one not known yet
// none. Which agent a session runs is agents-seen.ts's.
import { createContext, useContext } from "react";

import { agentInfo } from "@pirc/protocol/agents";

import type { SessionView } from "../../core/view.ts";

// Each mark and colour is the agent's entry in protocol/agents.json.

export { agentOf, bridged, forgetSeen, knownAgent, markOf, SEEN_MAX } from "./agents-seen.ts";
import { agentOf, bridged } from "./agents-seen.ts";

/** What to call it. */
export const agentName = (s: SessionView | undefined) => s?.sessionModel?.agent?.name || (s && bridged(s) ? s.piVersion : agentOf(s));

// An agent with a colour of its own: Claude Code's burst is Claude's
// orange. Its tile is that colour, the mark white; beside a title the
// mark is that colour. Others keep the text's colour on the ink tile.

/** An agent's tile: its colour, or ink with the page's colour on it. */
export function agentTile(agent: string): { className: string; style?: { backgroundColor: string } } {
  const colour = agentInfo(agent)?.colour;
  return colour ? { className: "text-white", style: { backgroundColor: colour } } : { className: "bg-ink text-paper" };
}

/** The props of an agent's mark beside text, with the classes given: its colour, or the class otherwise. */
export function agentText(agent: string, otherwise: string, classes: string): { className: string; style?: { color: string } } {
  const colour = agentInfo(agent)?.colour;
  return colour ? { className: classes, style: { color: colour } } : { className: `${classes} ${otherwise}` };
}

/** An agent's mark, the text's colour. */
export function AgentMark(p: { agent: string; className?: string }) {
  // Not known yet: none.
  if (!p.agent) return null;
  const m = agentInfo(p.agent)?.mark;
  if (!m)
    return (
      <svg viewBox="0 0 24 24" className={`fill-none stroke-current stroke-[2.2] ${p.className ?? "size-3.5"}`} aria-hidden="true">
        <path d="M5 7l5 5-5 5M12 18h7" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    );
  return (
    <svg viewBox={`0 0 ${m.w} ${m.h}`} className={`fill-current ${m.crisp ? "[shape-rendering:crispEdges]" : ""} ${p.className ?? "size-3.5"}`} aria-hidden="true">
      <path d={m.d} />
    </svg>
  );
}

/** The agent the chat on screen runs, by name, for the words its parts say ("pi asks", "Message Claude Code"). */
export const AgentName = createContext("pi");
export const useAgentName = () => useContext(AgentName);
