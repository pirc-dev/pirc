// What pi-subagents (github.com/tintinweb/pi-subagents) runs beside a pi
// session, read from its events on pi's event bus: each subagent the
// session started, and each SubagentWorkflow run as one task, until it
// ends. The session model shows them as the session's children, which
// clients stop and message through pi-subagents' own requests on the bus
// (its docs/rpc.md).
//
// A subagent another subagent or a workflow started is that one's part, as
// pi-subagents itself shows it: not a task of its own, and its spending is
// its owner's. pi-subagents may be loaded before or after PiRC, or not at
// all: what runs is asked for once listening starts and whenever
// pi-subagents says it is ready, and nothing answers when it is not there.
import { randomUUID } from "node:crypto";

import type { Bus } from "../questions.ts";

/** A task beside the session, as the session model's Child takes it. */
export interface Subagent {
  id: string;
  // 1 a subagent, 4 a background task (a workflow run).
  kind: number;
  title: string;
  detail: string;
  // 2 running, 5 queued for a free slot.
  status: number;
  model: string;
  canStop: boolean;
  canMessage: boolean;
  cost?: number;
  // Unix milliseconds; 0 when not known.
  startedAt: number;
  // pi-subagents' own record of it, for a subagent: where its conversation
  // is saved, the name it answers to, how many tools it called.
  sessionFile?: string;
  handle?: string;
  toolUses?: number;
}

/** A subagent that has ended, as its last event said. */
export interface Ended {
  id: string;
  title: string;
  detail: string;
  // How it ended: 1 finished, 2 stopped, 3 failed, 4 a limit.
  outcome: number;
  error: string;
  result: string;
  startedAt: number;
  endedAt: number;
  model: string;
  cost?: number;
  toolUses?: number;
  sessionFile: string;
  handle: string;
}

/** How pi-subagents' status for an agent that ended reads: 1 finished, 2 stopped, 3 failed, 4 a limit. */
export function outcomeOf(status: string): number {
  if (status === "error") return 3;
  if (status === "stopped") return 2;
  if (status === "aborted") return 4;
  return 1;
}

// The ended subagents kept, the newest.
export const ENDED_KEPT = 50;

// How long pi-subagents may take to answer a request: a stop waits for
// the agent's work to stop (its own default is 5 seconds).
export const STOP_WAIT_MS = 8000;
export const ANSWER_WAIT_MS = 3000;

const AGENT_EVENTS = ["subagents:created", "subagents:started", "subagents:steered", "subagents:compacted"];
const AGENT_ENDS = ["subagents:completed", "subagents:failed"];

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown) => (typeof v === "string" ? v : "");
const ms = (v: unknown) => Math.max(0, Math.floor(Number(v) || 0));
const costOf = (v: unknown): number | undefined => {
  const c = isRecord(v) && isRecord(v.cost) ? Number(v.cost.total) : NaN;
  return Number.isFinite(c) ? c : undefined;
};

/** The task ended before pi-subagents could act on it. */
export class Gone extends Error {}

// pi-subagents' words for an agent that is no longer running.
const ENDED = /^(Agent is not running|Agent not found)/;

// How often what runs is asked afresh while a subagent waits in the queue:
// one stopped there sends no event.
export const QUEUED_LOOK_MS = 15_000;

export class Subagents {
  private kids = new Map<string, Subagent>();
  // Subagents that ended while this process ran, oldest first.
  private gone = new Map<string, Ended>();
  // Each agent that is part of another's work (nested, or a workflow's),
  // by its id: the task it belongs to.
  private owner = new Map<string, string>();
  private bus: Bus | undefined;

  constructor(private readonly changed: () => void) {}

  /** The tasks running now, oldest first. */
  list(): Subagent[] {
    return [...this.kids.values()];
  }

  /** The subagents that ended while this process ran, oldest first. */
  ended(): Ended[] {
    return [...this.gone.values()];
  }

  listen(bus: Bus): () => void {
    this.bus = bus;
    const offs = [
      ...AGENT_EVENTS.map((ch) => bus.on(ch, (d) => this.agent(d))),
      ...AGENT_ENDS.map((ch) => bus.on(ch, (d) => this.agentEnded(d))),
      bus.on("subagents:usage", (d) => this.usage(d)),
      bus.on("subagents:workflow_started", (d) => this.workflow(d)),
      bus.on("subagents:workflow_settled", (d) => {
        if (isRecord(d)) this.remove(str(d.id));
      }),
      bus.on("subagents:ready", () => this.resync()),
      // The session shut down: every agent was stopped.
      bus.on("subagents:disposed", () => {
        this.owner.clear();
        this.gone.clear();
        if (!this.kids.size) return;
        this.kids.clear();
        this.changed();
      }),
    ];
    this.resync();
    const look = setInterval(() => {
      if (this.list().some((k) => k.status === 5)) this.resync();
    }, QUEUED_LOOK_MS);
    look.unref?.();
    return () => {
      clearInterval(look);
      for (const off of offs) off();
      if (this.bus === bus) this.bus = undefined;
    };
  }

  /** The session shut down: its bus takes no more posts. */
  shutdown(): void {
    this.bus = undefined;
  }

  /** Stops a subagent; a workflow run is stopped at the computer. */
  async stop(id: string): Promise<void> {
    const k = this.kids.get(id);
    if (!k) throw new Gone("that task has ended");
    if (!k.canStop) throw new Error("a workflow run is stopped at the computer");
    await this.act("subagents:rpc:stop", { agentId: id }, STOP_WAIT_MS);
    // A queued agent stops with no event: gone once pi-subagents says so.
    this.remove(id);
  }

  /** Sends a running subagent a message (pi-subagents' steer). */
  async message(id: string, text: string): Promise<void> {
    const k = this.kids.get(id);
    if (!k) throw new Gone("that task has ended");
    if (!k.canMessage) throw new Error("a workflow run takes no messages");
    await this.act("subagents:rpc:steer", { agentId: id, message: text }, ANSWER_WAIT_MS);
  }

  // A request on an agent: one that has ended meanwhile is Gone.
  private async act(channel: string, body: Record<string, unknown>, wait: number): Promise<void> {
    try {
      await this.ask(channel, body, wait);
    } catch (e) {
      if (e instanceof Error && ENDED.test(e.message)) {
        this.remove(String(body.agentId));
        throw new Gone("that task has ended");
      }
      throw e;
    }
  }

  // A request on the bus, answered on its own reply channel: its data, or
  // pi-subagents' refusal.
  private ask(channel: string, body: Record<string, unknown>, wait: number): Promise<unknown> {
    return new Promise((resolve, reject) => this.request(channel, body, wait, (r) => (r instanceof Error ? reject(r) : resolve(r))));
  }

  // The same, its answer taken as it comes.
  private request(channel: string, body: Record<string, unknown>, wait: number, done: (data: unknown) => void): void {
    const bus = this.bus;
    if (!bus) return done(new Error("pi-subagents is not here"));
    const requestId = randomUUID();
    // A bus whose session has shut down refuses both: pi is reloading.
    let off: () => void;
    try {
      off = bus.on(`${channel}:reply:${requestId}`, (r) => {
        off();
        clearTimeout(timer);
        if (isRecord(r) && r.success === true) done(r.data);
        else done(new Error((isRecord(r) && str(r.error)) || "pi-subagents refused it"));
      });
    } catch {
      return done(new Error("pi is reloading: try again in a moment"));
    }
    const timer = setTimeout(() => {
      off();
      done(new Error("pi-subagents did not answer"));
    }, wait);
    timer.unref?.();
    try {
      bus.emit(channel, { requestId, ...body });
    } catch {
      off();
      clearTimeout(timer);
      done(new Error("pi is reloading: try again in a moment"));
    }
  }

  // What runs now, asked afresh: pi-subagents answers when it is loaded,
  // and not at all when it is not. Its answer is as things stood when it
  // was asked, a moment before it comes: a task whose events came in
  // between is as they say.
  private resync(): void {
    const ask = (channel: string, kind: number, read: (data: Record<string, unknown>) => void) => {
      const since = new Set<string>();
      this.since.add(since);
      this.request(channel, {}, ANSWER_WAIT_MS, (data) => {
        this.since.delete(since);
        if (data instanceof Error || !isRecord(data)) return;
        const before = new Map(this.kids);
        for (const k of this.list()) if (k.kind === kind && !since.has(k.id)) this.kids.delete(k.id);
        const was = this.recent;
        this.recent = since;
        read(data);
        this.recent = was;
        // What the answer does not carry, as it was: the spending and model
        // counted from usage.
        for (const [id, k] of this.kids) {
          const old = before.get(id);
          if (old && old !== k) this.kids.set(id, { ...k, model: k.model || old.model, cost: k.cost ?? old.cost });
        }
        this.changed();
      });
    };
    ask("subagents:rpc:list", 1, (data) => {
      // Oldest first, so that an agent's owner is known before it.
      const agents = (Array.isArray(data.agents) ? data.agents.filter(isRecord) : []).sort((a, b) => ms(a.startedAt) - ms(b.startedAt));
      for (const a of agents) {
        if (str(a.status) === "running" || str(a.status) === "queued") this.agent(a, false);
      }
    });
    ask("subagents:rpc:workflow_list", 4, (data) => {
      for (const w of Array.isArray(data.workflows) ? data.workflows.filter(isRecord) : []) if (str(w.status) === "running") this.workflow(w, false);
    });
  }

  // Each resync waiting for its answer: the tasks whose events came since
  // it asked. While an answer is read, the one it was asked with.
  private since = new Set<Set<string>>();
  private recent: Set<string> | undefined;

  // A task's event: newer than any answer still to come. An answer's
  // report of a task with newer events is passed over.
  private seen(id: string, tell: boolean): boolean {
    if (!tell) return !this.recent?.has(id);
    for (const s of this.since) s.add(id);
    return true;
  }

  private agent(d: unknown, tell = true): void {
    if (!isRecord(d)) return;
    const id = str(d.id);
    if (!id) return;
    if (!this.seen(id, tell)) return;
    const parent = str(d.parentAgentId);
    const workflow = str(d.workflowId);
    if (parent || workflow) {
      this.owner.set(id, workflow || this.owner.get(parent) || parent);
      return;
    }
    const held = this.kids.get(id);
    const status = str(d.status);
    // Ended, by its status, before its end event: ended from now, so that
    // it is never neither running nor ended.
    if (status && status !== "running" && status !== "queued") return held?.kind === 1 && tell ? this.agentEnded(d) : this.remove(id, tell);
    // An event may carry only some fields (the steer_subagent tool's
    // carries the id and message alone): the rest are as held.
    const k: Subagent = {
      id,
      kind: 1,
      title: str(d.description) || str(d.type) || held?.title || "Subagent",
      detail: str(d.type) || held?.detail || "",
      status: status === "queued" ? 5 : status === "running" ? 2 : (held?.status ?? 2),
      model: held?.model ?? "",
      canStop: true,
      canMessage: true,
      // Its spending with every agent below it.
      cost: costOf(d.usage) ?? held?.cost,
      startedAt: ms(d.startedAt) || held?.startedAt || 0,
      sessionFile: str(d.sessionFile) || held?.sessionFile,
      handle: str(d.alias) || str(d.handle) || held?.handle,
      toolUses: typeof d.toolUses === "number" ? d.toolUses : held?.toolUses,
    };
    if (!k.sessionFile) delete k.sessionFile;
    if (!k.handle) delete k.handle;
    if (k.toolUses === undefined) delete k.toolUses;
    this.kids.set(id, k);
    if (tell) this.changed();
  }

  private agentEnded(d: unknown): void {
    if (!isRecord(d)) return;
    const id = str(d.id);
    if (this.owner.delete(id)) return;
    // Agents below it end before it does, or are let go with it.
    for (const [nested, task] of this.owner) if (task === id) this.owner.delete(nested);
    const held = this.kids.get(id);
    // Ended already by its status: its end event adds what it says.
    const was = this.gone.get(id);
    const k = held?.kind === 1 ? held : was;
    if (k) {
      this.gone.delete(id);
      this.gone.set(id, {
        id,
        title: str(d.description) || k.title,
        detail: str(d.type) || k.detail,
        outcome: outcomeOf(str(d.status)),
        error: str(d.error) || was?.error || "",
        result: str(d.result) || was?.result || "",
        startedAt: ms(d.startedAt) || k.startedAt,
        endedAt: ms(d.completedAt) || was?.endedAt || Date.now(),
        model: k.model,
        cost: costOf(d.usage) ?? k.cost,
        toolUses: typeof d.toolUses === "number" ? d.toolUses : k.toolUses,
        sessionFile: str(d.sessionFile) || k.sessionFile || "",
        handle: str(d.alias) || str(d.handle) || k.handle || "",
      });
      while (this.gone.size > ENDED_KEPT) this.gone.delete(this.gone.keys().next().value!);
    }
    this.remove(id);
  }

  private workflow(d: unknown, tell = true): void {
    if (!isRecord(d)) return;
    const id = str(d.id);
    if (!id || !this.seen(id, tell) || (str(d.status) && str(d.status) !== "running")) return;
    const name = str(d.name);
    const held = this.kids.get(id);
    this.kids.set(id, {
      id,
      kind: 4,
      title: str(d.description) || name || "Workflow",
      detail: name ? `Workflow ${name}` : "Workflow",
      status: 2,
      model: "",
      canStop: false,
      canMessage: false,
      cost: held?.cost,
      startedAt: ms(d.startedAt),
    });
    if (tell) this.changed();
  }

  // A message any agent spent on: its task's model, when the task's own,
  // and the task's spending so far.
  private usage(d: unknown): void {
    if (!isRecord(d)) return;
    const id = str(d.id);
    const task = this.taskOf(str(d.workflowId) || str(d.parentAgentId) || id);
    const k = this.kids.get(task);
    if (!k) return;
    const spent = costOf(d.usage);
    const model = task === id ? str(d.model) : "";
    if (spent === undefined && (!model || model === k.model)) return;
    this.kids.set(task, { ...k, model: model || k.model, cost: spent === undefined ? k.cost : (k.cost ?? 0) + spent });
    this.changed();
  }

  // The task an agent's work counts to: up its owners to one listed.
  private taskOf(id: string): string {
    for (let i = 0; i < 64 && !this.kids.has(id); i++) {
      const up = this.owner.get(id);
      if (!up) break;
      id = up;
    }
    return id;
  }

  private remove(id: string, tell = true): void {
    if (tell) this.seen(id, tell);
    if (!this.kids.delete(id)) return;
    if (tell) this.changed();
  }
}
