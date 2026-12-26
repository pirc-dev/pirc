// The "/" menu of the composer: which of a session's commands match what is
// typed, and what choosing one does. The session's list says how each runs
// from here (session.proto, Command): as itself, as an action, by setting a
// setting, or only in the terminal.
import { rank } from "./fuzzy.ts";

export interface CommandView {
  // Without the leading slash.
  name: string;
  description?: string;
  // What it takes after its name, as the agent words it ("<instructions>").
  hint?: string;
  atComputer?: boolean;
  // The action that does the same from here, and what that action takes
  // (1 a message, 2 text, 3 a past session; none else).
  action?: string;
  takes?: number;
  // The setting it sets ("model", "effort").
  setting?: string;
}

// What is being looked up: the name typed so far after a "/" that starts
// the box, while no space follows it; none else.
export function slashQuery(text: string): string | undefined {
  return /^\/(\S*)$/.exec(text)?.[1];
}

// The commands matching `query`: those that run from here first, then those
// only for the terminal; each part best match first, or by name with no
// query.
export function commandMenu(commands: CommandView[], query: string): CommandView[] {
  const sorted = [...commands].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const found = rank(query, sorted, (c) => c.name).map((r) => r.item);
  return [...found.filter((c) => !c.atComputer), ...found.filter((c) => c.atComputer)];
}

// What choosing a command does: fill the box with "/name " for its
// arguments, send it as it is, open the picker its action takes, open its
// setting's sheet, or nothing, as it runs only in the terminal.
export type Choice = { kind: "fill" } | { kind: "send" } | { kind: "pick"; takes: number } | { kind: "setting"; id: string } | { kind: "terminal" };

export function choiceOf(c: CommandView): Choice {
  if (c.atComputer) return { kind: "terminal" };
  if (c.setting) return { kind: "setting", id: c.setting };
  if (c.action) {
    if (c.takes === 1 || c.takes === 3) return { kind: "pick", takes: c.takes };
    return c.takes === 2 ? { kind: "fill" } : { kind: "send" };
  }
  return { kind: "fill" };
}

// pi's /copy from what the chat shows: the last finished reply with text,
// or that ended its turn, its text blocks joined; undefined when there is
// none or it is empty (protocol latestReply, from the conversation).
export function latestReplyText(items: readonly { kind: string; blocks?: { kind: string; text: string }[]; streaming?: boolean; stop?: string }[]): string | undefined {
  for (let i = items.length - 1; i >= 0; i--) {
    const x = items[i];
    if (x.kind !== "assistant" || x.streaming) continue;
    const text = (x.blocks ?? []).filter((b) => b.kind === "text").map((b) => b.text).join("");
    if (x.stop !== "stop" && !text.trim()) continue;
    return text.trim() || undefined;
  }
  return undefined;
}

// Whether typed text is a command the page runs itself, not sent: /copy
// where the session lists the "copy" action (pi's /copy).
export function runsHere(text: string, actions: readonly { id: string }[]): "copy" | undefined {
  return text.trim() === "/copy" && actions.some((a) => a.id === "copy") ? "copy" : undefined;
}
