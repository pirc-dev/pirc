// What other extensions run or watch beside a pi session, by a small
// contract on pi's event bus that any extension can follow: work started
// with `&`, a command waited on, a process watched until it exits. The
// session model shows each as a child of the session, a background task,
// which clients stop through the same bus. docs/design.md, "Background
// tasks from any extension", states the contract:
//
//   background:started  { id, title, detail?, startedAt?, canStop? }
//                       a task began, or changed: the same id again, what
//                       it leaves out as it was
//   background:ended    { id }
//   background:list     {}  asked by a listener: each extension sends
//                       background:started for every task it has now
//   background:stop     { id, requestId }  answered by the task's owner on
//                       background:stop:reply:<requestId> with
//                       { success: true }, or { success: false, error },
//                       with ended: true when it no longer has that task
//
// An id is unique across extensions: an extension prefixes its own name.
// An extension sends its tasks again when the session starts (a /reload's
// listener asks then, and drops what is not sent), and posts nothing after
// session_shutdown: pi refuses it.
import { randomUUID } from "node:crypto";

import type { Bus } from "../questions.ts";
import { Gone, type Ended, type Subagent } from "./subagents.ts";

// How long an extension may take to answer a stop.
export const STOP_WAIT_MS = 8000;
// After a session starts, how long extensions have to send their tasks
// again: one not sent by then has ended unheard of.
export const RESYNC_MS = 3000;
// The most tasks one session shows.
export const TASKS_MAX = 50;
// A child's id is its task's with this prefix: ids from extensions never
// meet pi-subagents' agents' ids.
const PREFIX = "bg:";
const TITLE_MAX = 200;
const DETAIL_MAX = 300;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown) => (typeof v === "string" ? v : "");
const ms = (v: unknown) => Math.max(0, Math.floor(Number(v) || 0));
// One line, at most max characters.
const line = (s: string, max: number) => {
  const first = s.trim().split("\n", 1)[0].trim();
  return first.length > max ? `${first.slice(0, max - 1)}…` : first;
};

export class Background {
  // By the task's own id.
  private kids = new Map<string, Subagent>();
  // The resync each task was last sent in.
  private seen = new Map<string, number>();
  private resyncs = 0;
  private resyncTimer: ReturnType<typeof setTimeout> | undefined;
  private bus: Bus | undefined;

  constructor(private readonly changed: () => void) {}

  /** The tasks running now, oldest first. */
  list(): Subagent[] {
    return [...this.kids.values()];
  }

  /** Listens on a copy of the extension's bus. What is listed stays: a
   * /reload keeps it until the session starts (sessionStarted). */
  listen(bus: Bus): () => void {
    this.bus = bus;
    const offs = [
      bus.on("background:started", (d) => this.started(d)),
      bus.on("background:ended", (d) => {
        if (isRecord(d)) this.remove(str(d.id));
      }),
    ];
    return () => {
      for (const off of offs) off();
      if (this.bus === bus) this.bus = undefined;
    };
  }

  /** A session started (or restarted after /reload): every extension is
   * asked for its tasks, and those none sends within RESYNC_MS are gone. */
  sessionStarted(): void {
    const bus = this.bus;
    if (!bus) return;
    const round = ++this.resyncs;
    try {
      bus.emit("background:list", {});
    } catch {
      return;
    }
    clearTimeout(this.resyncTimer);
    this.resyncTimer = setTimeout(() => {
      let dropped = false;
      for (const id of [...this.kids.keys()]) {
        if ((this.seen.get(id) ?? 0) >= round) continue;
        this.kids.delete(id);
        this.seen.delete(id);
        dropped = true;
      }
      if (dropped) this.changed();
    }, RESYNC_MS);
    this.resyncTimer.unref?.();
  }

  /** The session shut down: its bus takes no more posts. A /reload's tasks
   * stay listed for the next copy to confirm; any other ends them all. */
  shutdown(reason: string): void {
    this.bus = undefined;
    clearTimeout(this.resyncTimer);
    if (reason === "reload" || !this.kids.size) return;
    this.kids.clear();
    this.seen.clear();
    this.changed();
  }

  /** Asks the task's owner to stop it. */
  stop(childId: string): Promise<void> {
    const id = childId.startsWith(PREFIX) ? childId.slice(PREFIX.length) : "";
    const k = this.kids.get(id);
    if (!k) return Promise.reject(new Gone("that task has ended"));
    if (!k.canStop) return Promise.reject(new Error("this task is stopped at the computer"));
    const bus = this.bus;
    if (!bus) return Promise.reject(new Error("pi is reloading: try again in a moment"));
    return new Promise((resolve, reject) => {
      const requestId = randomUUID();
      let off: () => void;
      try {
        off = bus.on(`background:stop:reply:${requestId}`, (r) => {
          off();
          clearTimeout(timer);
          if (isRecord(r) && r.success === true) return resolve();
          const why = (isRecord(r) && str(r.error)) || "the extension running it refused";
          // Its owner no longer has it: an end not heard of.
          if (!this.kids.has(id) || (isRecord(r) && r.ended === true)) {
            this.remove(id);
            return reject(new Gone("that task has ended"));
          }
          reject(new Error(why));
        });
      } catch {
        return reject(new Error("pi is reloading: try again in a moment"));
      }
      const timer = setTimeout(() => {
        off();
        reject(new Error("the extension running it did not answer"));
      }, STOP_WAIT_MS);
      timer.unref?.();
      try {
        bus.emit("background:stop", { id, requestId });
      } catch {
        off();
        clearTimeout(timer);
        reject(new Error("pi is reloading: try again in a moment"));
      }
    });
  }

  message(_id: string, _text: string): Promise<void> {
    return Promise.reject(new Error("a background task takes no messages"));
  }

  private started(d: unknown): void {
    if (!isRecord(d)) return;
    const id = str(d.id);
    if (!id) return;
    const held = this.kids.get(id);
    if (!held && this.kids.size >= TASKS_MAX) return;
    this.seen.set(id, this.resyncs);
    this.kids.set(id, {
      id: `${PREFIX}${id}`,
      kind: 4,
      title: line(str(d.title), TITLE_MAX) || held?.title || "Background task",
      detail: typeof d.detail === "string" ? line(d.detail, DETAIL_MAX) : (held?.detail ?? ""),
      status: 2,
      model: "",
      canStop: d.canStop !== false,
      canMessage: false,
      startedAt: ms(d.startedAt) || held?.startedAt || 0,
    });
    this.changed();
  }

  private remove(id: string): void {
    this.seen.delete(id);
    if (this.kids.delete(id)) this.changed();
  }
}

/** Several sources of children as one: each child is its source's. */
export function children(...sources: { list(): Subagent[]; ended?(): Ended[]; stop(id: string): Promise<void>; message(id: string, text: string): Promise<void> }[]) {
  const owner = (id: string) => sources.find((s) => s.list().some((k) => k.id === id));
  return {
    list: () => sources.flatMap((s) => s.list()),
    ended: () => sources.flatMap((s) => s.ended?.() ?? []),
    stop: (id: string) => owner(id)?.stop(id) ?? Promise.reject(new Gone("that task has ended")),
    message: (id: string, text: string) => owner(id)?.message(id, text) ?? Promise.reject(new Gone("that task has ended")),
  };
}
