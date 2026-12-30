// The agents PiRC knows, in one list (agents.json): each one's id, the
// name clients show, its mark, its own colour if it has one, whether a
// bridge stands in for it (saying its name where pi says its version,
// extension/src/agent/standin.ts), and the action that reloads it. The
// web app, pircd and the adapters read it from here; the mobile app keeps
// a copy (app/lib/core/agents.dart) that its tests hold to this file.
import list from "./agents.json" with { type: "json" };

export type AgentInfo = {
  id: string;
  name: string;
  bridged: boolean;
  /** Its mark: an SVG path on a w by h box, crisp for pixel art. */
  mark: { w: number; h: number; d: string; crisp: boolean };
  /** Its own colour, as #rrggbb; none keeps the text's. */
  colour?: string;
  /** The action id that reloads it; none when it cannot be. */
  reload?: string;
};

export const AGENTS: readonly AgentInfo[] = list;

const BY_ID = new Map(AGENTS.map((a) => [a.id, a]));

/** An agent by its id, if known. */
export const agentInfo = (id: string | undefined): AgentInfo | undefined => (id === undefined ? undefined : BY_ID.get(id));

/** An agent known here, by its id; throws for one that is not in the list. */
export function agent(id: string): AgentInfo {
  const a = BY_ID.get(id);
  if (!a) throw new Error(`no agent ${id} in protocol/agents.json`);
  return a;
}

/** The agents bridges stand in for, by the name each says in pi's version's place. */
export const BRIDGED: ReadonlyMap<string, string> = new Map(AGENTS.filter((a) => a.bridged).map((a) => [a.name, a.id]));

/** The actions that reload an agent, pi's first. */
export const RELOADS: readonly string[] = AGENTS.flatMap((a) => (a.reload ? [a.reload] : []));
