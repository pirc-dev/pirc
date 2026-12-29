// A session's background tasks (the session model's children) in words for
// people: a readable name, what it is and how it stands, and the line that
// says how many. The app's are app/lib/ui/running.dart, and say the same.
import { createContext } from "react";
import type { ChildView } from "../../core/model.ts";
import type { ChatView } from "../../core/view.ts";

const KINDS = ["", "Subagent", "Teammate", "Background shell", "Background task", "Monitor"];

export const kindOf = (c: ChildView) => KINDS[c.kind] || "Background task";

// Working, waiting, compacting and starting are under way; idle has ended,
// as its stop reason says.
export const running = (c: ChildView) => c.status >= 2 && c.status <= 5;
export const failed = (c: ChildView) => c.status === 1 && c.stopReason === 3;

const stateOf = (c: ChildView) => (c.status === 3 ? "waiting" : running(c) ? "running" : failed(c) ? "failed" : "done");

const URL_ = /https?:\/\/([^/\s]+)\S*/g;
const ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/;

// A command as its program and first argument, each by its last part:
// "S=/tmp/x; tail -f /var/log/app.log" is "tail app.log". Leading
// assignments and flags are left out.
function commandName(command: string): string {
  const words = command.split(/[\s;&|]+/).filter((w) => w && !ASSIGN.test(w) && w !== "cd" && w !== "env");
  if (!words.length) return command;
  const last = (w: string) => {
    const bare = w.replace(/['"]/g, "");
    return bare.split("/").filter(Boolean).at(-1) ?? bare;
  };
  const arg = words.slice(1).find((w) => !w.startsWith("-"));
  return arg === undefined ? last(words[0]) : `${last(words[0])} ${last(arg)}`;
}

// Whether a detail says more than the title: not when the title is it, or
// the start of it.
export const saysMore = (detail: string, title: string) => !!detail && !detail.startsWith(title.replace(/…$/, ""));

/**
 * A task's name for people: its description, a web address in it as its
 * site; a background shell with no description (its title only the start
 * of its command) as its program and first argument; else what it is.
 */
export function taskName(c: ChildView): string {
  const command = c.kind === 3 && !!c.detail && !saysMore(c.detail, c.title);
  const base = command ? commandName(c.detail) : c.title;
  const name = base
    .replace(URL_, (_m, host: string, at: number) => (["on", "at", "from", "to", "in"].includes(base.slice(0, at).trimEnd().split(" ").at(-1)!.toLowerCase()) ? host : `on ${host}`))
    .replace(/…/g, "")
    .trim();
  if (!name) return kindOf(c);
  return command ? name : name[0].toUpperCase() + name.slice(1);
}

/** How long for, in words: "for 5 min", "for 2 h", "for 4 days". */
export function forHow(ms: number): string {
  const min = Math.floor(ms / 60_000);
  if (min < 1) return "for under a minute";
  if (min < 60) return `for ${min} min`;
  const h = Math.floor(min / 60);
  if (h < 48) return `for ${h} h`;
  return `for ${Math.floor(h / 24)} days`;
}

/** What it is and how it stands: "Monitor · running for 2 h", how long when known. */
export function taskStatus(c: ChildView, now = Date.now()): string {
  const state = stateOf(c);
  const how = running(c) && c.startedAt ? `${state} ${forHow(now - c.startedAt)}` : state;
  return [kindOf(c), c.model, how].filter(Boolean).join(" · ");
}

/** The line above the box: how many run, and how many failed. */
export function tasksLine(children: ChildView[]): string {
  const r = children.filter(running).length;
  const f = children.filter(failed).length;
  const n = r > 0 ? r : f;
  const head = `${n} background ${n === 1 ? "task" : "tasks"} ${r > 0 ? "running" : "failed"}`;
  return r > 0 && f > 0 ? `${head} · ${f} failed` : head;
}

export const stopped = (c: ChildView) => c.status === 1 && c.stopReason === 2;

/** How a subagent stands, for its header: "Running for 2 min", "Failed". */
export function childState(c: ChildView, now = Date.now()): { text: string; tone: "run" | "bad" | "quiet" } {
  if (running(c)) return { text: c.startedAt ? `Running ${forHow(now - c.startedAt)}` : "Running", tone: "run" };
  if (failed(c)) return { text: "Failed", tone: "bad" };
  if (stopped(c)) return { text: "Stopped", tone: "quiet" };
  return { text: "Finished", tone: "quiet" };
}

/** How the box and its notes call it: its name when short, else what it is. */
export const callOf = (c: ChildView, name: string) => (name.length <= 24 ? name : c.kind === 2 ? "the teammate" : "the subagent");

/**
 * Beside the chat (a laptop, a tablet): the open session's subagents under
 * its row in the list, each opening its chat; which one is open.
 */
export const SideChildren = createContext<{ open: (sessionId: string, childId: string) => void; selected?: string } | undefined>(undefined);

/** Those of a session's children with chats of their own: running first, then the newest. */
export const chatChildren = (all: ChildView[]) =>
  all.filter((c) => !c.parentId && c.hasEntries && (c.kind === 1 || c.kind === 2)).reverse().sort((a, b) => Number(running(b)) - Number(running(a)));

/** A subagent's name: what it was asked to do, else what it is addressed by. */
export const childName = (c: ChildView) => (c.title.trim() ? taskName(c) : c.handle || taskName(c));

/** What the box says while it runs and takes messages; none otherwise. */
export function boxWords(c: ChildView, name: string): { placeholder: string; hint: string } | undefined {
  if (!running(c) || !c.canMessage) return undefined;
  return { placeholder: `Message ${name}`, hint: "It reads it after the step it is on" };
}

/** In the box's place once it has ended, or while it takes no messages. */
export function endedWords(c: ChildView, call: string, parent: string): string {
  const it = call[0].toUpperCase() + call.slice(1);
  if (running(c)) return `${it} is working. It takes no messages.`;
  if (failed(c)) return `${it} failed${c.error ? `: ${c.error}` : ""}. ${parent} was told.`;
  if (stopped(c)) return `${it} was stopped. ${parent} was told.`;
  return `${it} has finished. Its answer went to ${parent}.`;
}

/**
 * The log split for drawing: what the parent asked it apart, the rest as
 * they are. The task is the log's first entry when the log reaches back to
 * it; else the child's copy of it, where it has one.
 */
export function splitLog(chat: ChatView | undefined, task?: string): { asked: string | undefined; rest: ChatView | undefined } {
  if (!chat) return { asked: task || undefined, rest: undefined };
  const first = chat.items[0];
  if (first?.kind === "user" && !chat.earlier && !chat.truncated) return { asked: first.text, rest: { ...chat, items: chat.items.slice(1) } };
  return { asked: task || undefined, rest: chat };
}

/** The fold over a session's ended subagents: how many, by how they ended. */
export function foldWords(ended: ChildView[]): string {
  const f = ended.filter(failed).length;
  const s = ended.filter(stopped).length;
  const done = ended.length - f - s;
  return [done && `${done} finished`, s && `${s} stopped`, f && `${f} failed`].filter(Boolean).join(" · ");
}

/** Sessions whose ended subagents are unfolded, until the page reloads. */
export const unfolded = new Set<string>();
