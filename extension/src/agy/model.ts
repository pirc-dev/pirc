// One Antigravity CLI (agy) session on the session model (pirc.v2alpha1):
// the conversation's steps, as read from the CLI's own store (steps.ts), as
// ModelSession calls, and clients' commands as keys typed into the CLI's
// terminal, the only way in it has for another program. Pure of any file,
// process or pane: bridge.ts feeds it the steps and carries its keys, and
// tests do the same.
//
// The terminal is typed into only while what is typed cannot mix with the
// person's own typing or a dialog: a prompt only while no turn runs, nothing
// waits on an answer and the input line is empty; Esc only while a turn
// runs (while idle it starts the CLI's rewind); a choice by its number,
// only while the screen shows the choices it was read from.
import { create } from "@bufbuild/protobuf";
import { agent } from "@pirc/protocol/agents";
import type { MessageInitShape } from "@bufbuild/protobuf";
import type { Place } from "@pirc/protocol";
import type { Attachment, EntrySchema, Option, Request } from "@pirc/protocol/session";
import { AttachmentSchema, conversation, latestReply, OptionSchema } from "@pirc/protocol/session";

import { withAttachments, type Saved } from "../attachments.ts";
import { ANSWERED, ANSWERED_OUTSIDE, BUSY, FAILED, GONE, INVALID, ModelSession, NOT_OFFERED, pinPlace, Refused, WITHDRAWN, type Handler } from "../model/session.ts";
import { nextNumber, noticeText, plainText } from "../notice.ts";
import { cutText } from "../pi/items.ts";
import { placeInfo } from "../place.ts";
import { AGENTS, cursorLine, labelOf, type Panel, showsCommand, spawnedOf, TASKS, type Spawned } from "./agents.ts";
import { choices, footer, footerMode, footerModel, inputEmpty, MODES, type Choice, type Mode } from "./screen.ts";
import { STATUS, TYPE, type Call, type Step } from "./steps.ts";

const SELF = agent("agy");
export const AGENT = { id: SELF.id, name: SELF.name };

/** A model the CLI offers (agy models): its id and its name. */
export type Model = { id: string; name: string };
/** A command the CLI's terminal lists: kind 1 built in, 3 a skill, 4 a plugin's. */
export type AgyCommand = { name: string; description: string; kind: number; atComputer?: boolean; action?: string; setting?: string };

/** What the person set on a session, which every client shares. */
export type Marks = { muted?: boolean; pinned?: number; hidden?: boolean };
export interface MarkStore {
  read(sessionId: string): Marks | undefined;
  write(sessionId: string, marks: Marks): void;
}

/** The CLI's terminal: its screen as text, and keys. */
export interface Terminal {
  /** The screen, or undefined when the pane has gone; throws when it could not be read. */
  screen(): Promise<string | undefined>;
  /**
   * Text typed as one paste, then Enter; while a turn runs the CLI queues
   * it for after the turn. With `now`, Alt+M instead: sent at the turn's
   * next step.
   */
  type(text: string, now?: boolean): Promise<void>;
  /** A key: "escape", "enter", "up", "down", "btab" (Shift+Tab), "clear" (Ctrl+U, the input emptied), a digit, or "k". */
  key(k: string): Promise<void>;
}

export interface AgyOptions {
  version: string;
  emit: ConstructorParameters<typeof ModelSession>[0]["emit"];
  /** The CLI's terminal, when it runs in one PiRC can type into (Rex, tmux, herdr). */
  terminal?: Terminal;
  /** Why it cannot be typed into, when there is no terminal. */
  noTerminal?: string;
  /** Keeps a client's file where the CLI can read it (attachments.ts). */
  saveFile?: (sessionId: string, client: string, a: { name: string; mediaType: string; inline: Uint8Array; path: string }) => Saved;
  /**
   * Runs a model change: `/model` also saves the model as the CLI's
   * default for new sessions, which this puts back as it was.
   */
  keepDefault?: <T>(change: () => Promise<T>) => Promise<T>;
  launchId?: string;
  /** The conversation this one took the place of in the CLI (/clear, /resume, /fork). */
  replaces?: string;
  marks?: MarkStore;
  place?: () => Place | undefined;
  now?: () => number;
  /** The CLI's commands as its terminal lists them (commands.ts). */
  commands?: () => AgyCommand[];
  /**
   * Whether the CLI still holds this session's conversation. When it holds
   * another (a /clear, /resume or /fork typed, not seen yet), the session
   * in its place is settled first, this one ended, and it answers false:
   * what is typed now would go to that one.
   */
  holdsCli?: () => Promise<boolean>;
  /** A /clear typed from here: its new conversation is looked for at once. */
  switching?: () => void;
  /** How long a turn may show no step at work before the screen is asked whether it ended. */
  quietMs?: number;
  log?: (s: string) => void;
}

// A request open on a waiting step, with the choices it was read from.
type Open = { id: string; idx: number; choices: Choice[]; answered?: string; question: boolean; other?: string; multi?: boolean };

/** The longest prompt typed: the CLI takes it as one paste. */
export const PROMPT_MAX = 64 * 1024;

// How often the footer is read for the model while no turn runs.
const MODEL_EVERY_MS = 2000;
// How often, and how many times, a waiting step's screen is read for its
// choices before the dialog counts as one only the terminal answers.
const WAIT_EVERY = 150;
const WAIT_READS = 20;

export class AgySession {
  model!: ModelSession;
  private o: AgyOptions;
  private models: Model[] = [];
  private current = "";
  // The steps as last seen, by their index.
  private seen = new Map<number, Step>();
  private working = false;
  // A name given during a turn, typed as /rename once the CLI is idle.
  private renaming: string | undefined;
  private typingName = false;
  private turns = 0;
  private stopped = false;
  private failed = "";
  private stopping = false;
  private lastReply = "";
  private noticeNumber: bigint | undefined;
  // Each reply step's blocks as sent: their kinds, and the text of each.
  private live = new Map<number, { id: string; kinds: number[]; sent: string[] }>();
  // A reply's calls not yet matched with the tool step that runs each.
  private calls: { entry: string; call: Call }[] = [];
  // Each tool step's call entry.
  private toolCall = new Map<number, string>();
  // Prompts typed from here whose step the CLI has yet to write.
  private sent: { client: string; key: string; text: string; attachments: Attachment[]; delivery: number; id: string }[] = [];
  private open: Open | undefined;
  private checking: Promise<void> | undefined;
  private quietSince = 0;
  private modelReadAt = -Infinity;
  // The subagents its calls made, by their conversation: each one's entries
  // as written, and whether it ended.
  private subagents = new Map<string, Spawned & { call: string; startedAt: number; endedAt: number; stopped: boolean; written: Map<number, string> }>();
  // Its commands still running, by step: once the turn they ran in ends,
  // each is a background command, shown as a child.
  private background = new Map<number, { command: string; child: string; startedAt: number; endedAt: number; stopped: boolean }>();
  // The last command typed from here that may put another conversation in this one's place.
  private typed: "clear" | "fork" | undefined;
  // The mode the footer shows, once read.
  private mode: Mode | undefined;
  // Rewinds seen: a step index written again starts another generation of ids.
  private gen = 0;
  private queued = 0;
  // The CLI's conversation: "" until its first prompt makes one.
  private conversation = "";
  private readonly runTag = Math.random().toString(36).slice(2, 10);

  constructor(o: AgyOptions) {
    this.o = o;
  }

  private now(): number {
    return (this.o.now ?? Date.now)();
  }

  /** When a step was written: the CLI's own time, else now. */
  private atOf(s: Step): bigint {
    return BigInt(s.at ?? this.now());
  }

  private id(local: string): string {
    return `${this.runTag}.${this.gen}.${local}`;
  }

  private turnId(): string {
    return `t${this.turns}`;
  }

  private log(s: string): void {
    this.o.log?.(s);
  }

  // --- the session as found ------------------------------------------------------

  /** The session from its steps so far, with the CLI's models and the one in use. */
  // A session taken over from an older bridge keeps its ID, which need not
  // be its conversation's (one started pending), and its start.
  start(conv: { id: string; conversation?: string; folder: string; name?: string; model?: string; pending?: boolean; startedAt?: number }, steps: Step[], models: Model[]): void {
    this.models = models;
    this.current = conv.model ?? "";
    this.model = new ModelSession({ sessionId: conv.id, emit: this.o.emit, handler: this.handler(), now: this.o.now });
    // A CLI not yet given its first prompt has no conversation: the session
    // learns it then (conversationIs), and keeps its own ID.
    this.conversation = conv.pending ? "" : (conv.conversation ?? conv.id);
    // One that took another's place keeps that one's marks until it has its own.
    const marks = (this.conversation ? this.o.marks?.read(this.conversation) : undefined) ?? (this.o.replaces ? this.o.marks?.read(this.o.replaces) : undefined);
    this.model.info({
      agent: { ...AGENT, adapterVersion: this.o.version },
      name: conv.name ?? "",
      // The launch's ID names the conversation the CLI started with.
      launchId: this.o.replaces ? "" : (this.o.launchId ?? ""),
      replaces: this.o.replaces ?? "",
      folder: conv.folder,
      // The CLI resumes a conversation by its ID (agy --conversation).
      pastId: this.conversation,
      runsAt: 1,
      startedAt: BigInt(conv.startedAt || this.now()),
      state: { status: 1 },
      modelLabel: this.label(this.current),
      deliveries: [1, 2, 3],
      place: placeInfo(this.o.place?.()),
      muted: marks?.muted === true,
      pinned: marks?.pinned ?? 0,
      hidden: marks?.hidden === true,
    });
    this.settings();
    this.listCommands();
    // What is done is history; a step still at work comes live, as does a
    // turn under way.
    for (const s of [...steps].sort((a, b) => a.idx - b.idx)) this.step(s, true);
    const last = [...this.seen.values()].at(-1);
    if (last && (busy(last.status) || last.type === TYPE.user || (last.type === TYPE.tool && last.status === STATUS.done) || (last.type === TYPE.reply && !!last.calls?.length))) {
      // A turn under way when the bridge came.
      this.turns++;
      this.setWorking(true);
    }
    this.state();
    this.actions();
  }

  /** The conversation a session started without one has now. */
  conversationIs(id: string): void {
    if (this.conversation) return;
    this.conversation = id;
    this.model.infoChange({ pastId: id });
    const i = this.model.state.info;
    if (i?.muted || i?.pinned || i?.hidden) this.o.marks?.write(id, { muted: !!i.muted, pinned: i.pinned ?? 0, hidden: !!i.hidden });
  }

  /** The CLI's models, listed afresh. */
  setModels(models: Model[]): void {
    this.models = models;
    this.model.infoChange({ modelLabel: this.label(this.current) });
    this.settings();
  }

  /** Whether a turn runs or a step is at work: the store is read more often. */
  busy(): boolean {
    return this.working || [...this.seen.values()].some((s) => busy(s.status));
  }

  /** The terminal's place changed. */
  placeChanged(): void {
    if (this.model) this.model.infoChange({ place: placeInfo(this.o.place?.()) });
  }

  /** The model a reply was written by (the CLI's transcript says it). */
  modelSeen(id: string): void {
    if (!id || id === this.current) return;
    this.current = id;
    this.model.infoChange({ modelLabel: this.label(id) });
    this.settings();
  }

  private label(id: string): string {
    return this.models.find((m) => m.id === id)?.name ?? id;
  }

  // --- the steps ---------------------------------------------------------------

  /** Steps that changed since they were last given. */
  steps(changed: Step[]): void {
    for (const s of [...changed].sort((a, b) => a.idx - b.idx)) this.step(s, false);
    this.state();
  }

  private step(s: Step, past: boolean): void {
    let was = this.seen.get(s.idx);
    // A step index written again with other content: the CLI rewound.
    if (was && s.type === TYPE.user && (was.type !== TYPE.user || was.user !== s.user)) {
      this.rewound(s.idx);
      was = undefined;
    }
    this.seen.set(s.idx, s);
    if (s.type === TYPE.user) return this.user(s, was?.type === TYPE.user, past);
    if (s.type === TYPE.reply) return this.reply(s, past);
    if (s.type === TYPE.system) return;
    this.tool(s, past);
  }

  /** Steps from `from` on are gone from the CLI's store: it rewound to before them. */
  rewoundTo(from: number): void {
    if (![...this.seen.keys()].some((idx) => idx >= from)) return;
    this.rewound(from);
    this.state();
  }

  // The CLI rewound: what it did from step `from` on is no longer the
  // conversation. The log goes back to the last entry before it; what comes
  // next branches from there, the rest kept off the branch.
  private rewound(from: number, composerText = ""): void {
    let back = "";
    for (const e of this.model.state.entries) {
      if (e.childId) continue;
      const idx = Number(/\.[uacq](\d+)(?:[.:][\w.:]*)?$/.exec(e.id)?.[1] ?? NaN);
      if (idx < from) back = e.id;
    }
    this.model.move(back, { composerText });
    this.gen++;
    for (const idx of [...this.seen.keys()]) if (idx >= from) this.seen.delete(idx);
    for (const idx of [...this.live.keys()]) if (idx >= from) this.live.delete(idx);
    for (const idx of [...this.toolCall.keys()]) if (idx >= from) this.toolCall.delete(idx);
    this.calls = [];
  }

  private user(s: Step, again: boolean, past: boolean): void {
    const id = this.id(`u${s.idx}`);
    if (again || this.model.entry(id)) return;
    const text = cleanUser(s.user ?? "");
    if (!past) {
      this.turns++;
      this.stopped = false;
      this.failed = "";
      this.setWorking(true);
    }
    // The CLI sends what waited in its queue as one message, the texts a
    // line apart: each part is written as its own entry, a client's as
    // theirs and the rest as the person's.
    const parts = past ? [{ text, mine: undefined }] : this.partsOf(text);
    this.showQueue();
    parts.forEach((part, i) => {
      const [t, cut] = cutText(part.text);
      const m = part.mine;
      this.model.write([{ id: i ? `${id}.${i}` : id, turnId: this.turnId(), at: this.atOf(s), cut, kind: { case: "user", value: { text: t, attachments: m?.attachments ?? [], from: m ? 2 : 1, client: m?.client ?? "", idempotencyKey: m?.key ?? "", delivery: m?.delivery ?? 0 } } }]);
    });
    const lastFrom = parts.at(-1)?.mine ? 2 : 1;
    this.model.infoChange({ latest: { from: lastFrom, text: parts.map((p) => p.text).join("\n").slice(0, 300), at: this.atOf(s) } });
  }

  /** A user step's text as the clients' prompts and the person's text it is made of, taking the clients'. */
  private partsOf(text: string): { text: string; mine?: AgySession["sent"][number] }[] {
    const norm = (x: string) => x.replace(/\s+/g, " ").trim();
    // In plan mode the CLI writes a prompt as "/plan <prompt>".
    const bare = text.replace(/^\/plan\s+/, "");
    const whole = this.sent.find((x) => norm(x.text) === norm(text)) ?? this.sent.find((x) => norm(x.text) === norm(bare));
    if (whole) {
      this.sent = this.sent.filter((x) => x !== whole);
      return [{ text: norm(whole.text) === norm(text) ? text : whole.text, mine: whole }];
    }
    const out: { text: string; mine?: AgySession["sent"][number] }[] = [];
    let rest = text;
    let theirs = "";
    const at = (r: string) => this.sent.find((x) => r.startsWith(x.text) && (r.length === x.text.length || r[x.text.length] === "\n"));
    while (rest) {
      const m = at(rest);
      if (m) {
        if (theirs) out.push({ text: theirs.trimEnd() });
        theirs = "";
        out.push({ text: m.text, mine: m });
        this.sent = this.sent.filter((x) => x !== m);
        rest = rest.slice(m.text.length + 1);
        continue;
      }
      const nl = rest.indexOf("\n");
      theirs += nl < 0 ? rest : rest.slice(0, nl + 1);
      rest = nl < 0 ? "" : rest.slice(nl + 1);
    }
    if (theirs) out.push({ text: theirs.trimEnd() });
    return out.length ? out : [{ text }];
  }

  private reply(s: Step, past: boolean): void {
    const id = this.id(`a${s.idx}`);
    if (this.model.entry(id)) return;
    const thinking = s.thinking ?? "";
    const text = s.text ?? "";
    if (s.status === STATUS.generating && !past) {
      // Written as it grows: each block's new text.
      let l = this.live.get(s.idx);
      if (!l) {
        l = { id, kinds: [], sent: [] };
        this.live.set(s.idx, l);
        this.model.setReply(id, { turnId: this.turnId(), at: this.atOf(s), kind: { case: "agent", value: { model: this.current } } });
      }
      for (const [kind, all] of [[2, thinking], [1, text]] as const) {
        if (!all) continue;
        let b = l.kinds.indexOf(kind);
        if (b < 0) {
          b = l.kinds.length;
          l.kinds.push(kind);
          l.sent.push("");
        }
        const had = l.sent[b]!;
        if (all.length > had.length && all.startsWith(had)) {
          this.model.replyText(id, b, all.slice(had.length), kind);
          l.sent[b] = all;
        }
      }
      return;
    }
    if (busy(s.status)) return;
    // Done, stopped or failed: written whole.
    this.live.delete(s.idx);
    this.model.release(id);
    const blocks = [...(thinking ? [{ kind: 2, text: thinking }] : []), ...(text ? [{ kind: 1, text }] : [])];
    const calls = s.calls ?? [];
    const stopReason = s.status === STATUS.cancelled ? 3 : s.status === STATUS.error ? 5 : calls.length ? 2 : 1;
    if (blocks.length) {
      const cut = blocks.some((b) => cutText(b.text)[1]);
      this.model.write(
        [{ id, turnId: past ? "" : this.turnId(), at: this.atOf(s), cut, kind: { case: "agent", value: { blocks: blocks.map((b) => ({ kind: b.kind, text: cutText(b.text)[0] })), model: this.current, stopReason } } }],
        { endReply: id },
      );
      if (text) {
        this.lastReply = text;
        this.model.infoChange({ latest: { from: 0, text: text.slice(0, 300), at: this.atOf(s) } });
      }
    } else if (this.model.reply(id)) this.model.setReply(id, undefined);
    calls.forEach((c, n) => {
      const entry = this.id(`c${s.idx}.${n}`);
      this.calls.push({ entry, call: c });
      this.model.write([callEntry(entry, c, past ? "" : this.turnId(), this.atOf(s))]);
      if (!past && s.status === STATUS.done) this.model.setTool(entry, { status: 2, cancellable: true, turnId: this.turnId() });
    });
  }

  private tool(s: Step, past: boolean): void {
    let entry = this.toolCall.get(s.idx);
    if (!entry) {
      const next = this.calls.shift();
      if (next) entry = next.entry;
      else {
        // A step with no call seen for it: its own.
        entry = this.id(`c${s.idx}`);
        this.model.write([callEntry(entry, { id: "", name: "tool", args: JSON.stringify(s.args ?? {}) }, past ? "" : this.turnId(), this.atOf(s))]);
      }
      this.toolCall.set(s.idx, entry);
    }
    const result = `${entry}:r`;
    if (this.model.entry(result)) return;
    if (s.status === STATUS.waiting) {
      void this.waiting(s);
      return;
    }
    if (this.open?.idx === s.idx) this.closeOpen();
    if (busy(s.status)) {
      if (!past) this.model.setTool(entry, { status: 2, cancellable: true, turnId: this.turnId() });
      const command = typeof s.args?.CommandLine === "string" ? s.args.CommandLine : "";
      if (command && !this.background.has(s.idx)) this.background.set(s.idx, { command, child: "", startedAt: this.now(), endedAt: 0, stopped: false });
      if (!this.working) this.backgrounded();
      return;
    }
    const bg = this.background.get(s.idx);
    if (bg) {
      this.background.delete(s.idx);
      if (bg.child) {
        bg.endedAt = this.now();
        this.backgroundChild(bg, s.status === STATUS.done ? (bg.stopped ? 2 : 1) : s.status === STATUS.cancelled ? 2 : 3);
      }
    }
    const status = s.status === STATUS.done ? 3 : s.status === STATUS.cancelled ? 5 : 4;
    const out = s.status === STATUS.error && s.error ? s.error : (s.output ?? "");
    const exit = /Command exited with code (-?\d+)/.exec(out);
    const [output, outputCut] = cutText(out);
    this.model.write(
      [{ id: result, turnId: past ? "" : this.turnId(), at: this.atOf(s), kind: { case: "result", value: { callId: entry, status: exit && exit[1] !== "0" ? 4 : status, output, outputCut, ...(exit ? { exitCode: Number(exit[1]) } : {}) } } }],
      { endTools: [entry] },
    );
    const call = this.model.entry(entry);
    if (s.status === STATUS.done && call?.kind.case === "call" && call.kind.value.name === "invoke_subagent") {
      const made = spawnedOf(call.kind.value.input, out);
      if (made) this.spawned(made, entry);
    }
  }

  // --- subagents -------------------------------------------------------------------------

  private spawned(made: Spawned, call: string): void {
    if (this.subagents.has(made.conversation)) return;
    this.subagents.set(made.conversation, { ...made, call, startedAt: this.now(), endedAt: 0, stopped: false, written: new Map() });
    this.child(made.conversation);
  }

  private child(id: string): void {
    const k = this.subagents.get(id)!;
    this.model.child({
      id,
      kind: 1,
      title: k.role || "Subagent",
      detail: k.type,
      task: k.task.slice(0, 16 * 1024),
      state: k.endedAt ? { status: 1, stopReason: k.stopped ? 2 : 1 } : { status: 2 },
      canStop: !k.endedAt && !!this.o.terminal,
      hasEntries: true,
      startedAt: BigInt(k.startedAt),
      endedAt: BigInt(k.endedAt),
    });
  }

  // The commands still running once their turn ended: background ones.
  private backgrounded(): void {
    for (const [idx, b] of this.background) {
      if (b.child) continue;
      b.child = `bg.${idx}`;
      this.backgroundChild(b, 0);
    }
  }

  private backgroundChild(b: { command: string; child: string; startedAt: number; endedAt: number }, stopReason: number): void {
    const first = b.command.split("\n")[0]!;
    this.model.child({
      id: b.child,
      kind: 3,
      title: first.length > 80 ? `${first.slice(0, 79)}…` : first,
      detail: b.command.slice(0, 4096),
      state: b.endedAt ? { status: 1, stopReason } : { status: 2 },
      canStop: !b.endedAt && !!this.o.terminal,
      startedAt: BigInt(b.startedAt),
      endedAt: BigInt(b.endedAt),
    });
  }

  /** The subagents the bridge reads the conversations of. */
  subagentIds(): string[] {
    return [...this.subagents.keys()];
  }

  /** Whether a subagent still works, as the CLI's summaries say. */
  subagentRunning(id: string, running: boolean): void {
    const k = this.subagents.get(id);
    if (!k || running === !k.endedAt) return;
    k.endedAt = running ? 0 : this.now();
    this.child(id);
  }

  /** A subagent's steps, its log's entries once each is done. */
  subagentSteps(id: string, steps: Step[]): void {
    const k = this.subagents.get(id);
    if (!k) return;
    for (const st of [...steps].sort((a, b) => a.idx - b.idx)) {
      if (busy(st.status) || st.type === TYPE.system) continue;
      const sig = `${st.status}.${st.text?.length ?? 0}.${st.output?.length ?? 0}`;
      if (k.written.get(st.idx) === sig) continue;
      k.written.set(st.idx, sig);
      const at = BigInt(this.now());
      const base = `k.${id}.${st.idx}`;
      const out: MessageInitShape<typeof EntrySchema>[] = [];
      if (st.type === TYPE.user) {
        const [t, cut] = cutText(cleanUser(st.user ?? ""));
        out.push({ id: base, at, cut, kind: { case: "user", value: { text: t, from: 4 } } });
      } else if (st.type === TYPE.reply) {
        const blocks = [...(st.thinking ? [{ kind: 2, text: cutText(st.thinking)[0] }] : []), ...(st.text ? [{ kind: 1, text: cutText(st.text)[0] }] : [])];
        if (blocks.length) out.push({ id: base, at, kind: { case: "agent", value: { blocks, stopReason: st.calls?.length ? 2 : 1 } } });
        (st.calls ?? []).forEach((c, n) => out.push(callEntry(`${base}.c${n}`, c, "", at)));
      } else {
        const callId = `${base}.call`;
        out.push(callEntry(callId, { id: "", name: "tool", args: JSON.stringify(st.args ?? {}) }, "", at));
        const [output, outputCut] = cutText(st.status === STATUS.error && st.error ? st.error : (st.output ?? ""));
        out.push({ id: `${base}.r`, at, kind: { case: "result", value: { callId, status: st.status === STATUS.done ? 3 : st.status === STATUS.cancelled ? 5 : 4, output, outputCut } } });
      }
      if (out.length && !this.model.entry(out[0]!.id!)) this.model.write(out, { childId: id });
    }
  }

  // Stops a subagent at work as its terminal does: in the /agents panel,
  // with the cursor on its line, "k".
  private async stopSubagent(id: string): Promise<void> {
    const k = this.subagents.get(id);
    if (!k) throw new Refused(GONE, "that task has ended");
    if (k.endedAt) throw new Refused(GONE, "that subagent has ended");
    const label = labelOf(k);
    k.stopped = true;
    try {
      await this.killInPanel(AGENTS, "that subagent", (r) => r.label === label && r.active, async (read) => !!(await read((s) => AGENTS.rows(s).some((r) => r.label === label && !r.active))));
    } catch (e) {
      k.stopped = false;
      throw e;
    }
    this.subagentRunning(id, false);
  }

  // Stops a background command as its terminal does: in the /tasks panel,
  // with the cursor on its line, "k"; the store then says it ended.
  private async stopBackground(id: string): Promise<void> {
    const b = [...this.background.values()].find((x) => x.child === id);
    if (!b || b.endedAt) throw new Refused(GONE, "that command has ended");
    b.stopped = true;
    try {
      await this.killInPanel(TASKS, "that command", (r) => r.active && showsCommand(r.label, b.command), async () => {
        for (let i = 0; i < 40 && !b.endedAt; i++) await new Promise((r) => setTimeout(r, 100));
        return !!b.endedAt;
      });
    } catch (e) {
      b.stopped = false;
      throw e;
    }
  }

  // Opens a panel, takes its cursor to the one row `pick` names, presses
  // "k", and waits for `ended`; the panel is closed after with Esc, only
  // while it shows (Esc otherwise stops the turn).
  private async killInPanel(panel: Panel, what: string, pick: (r: { label: string; active: boolean }) => boolean, ended: (read: (until: (s: string) => boolean) => Promise<string | undefined>) => Promise<boolean>): Promise<void> {
    const t = this.o.terminal;
    if (!t) throw new Refused(NOT_OFFERED, this.o.noTerminal ?? "Antigravity's terminal cannot be typed into from here");
    if (this.open) throw new Refused(BUSY, "Antigravity is waiting on an answer");
    let screen = await t.screen();
    if (screen === undefined) throw new Refused(GONE, "Antigravity's terminal has gone");
    if (AGENTS.shown(screen) || TASKS.shown(screen)) throw new Refused(BUSY, "Antigravity's terminal shows a panel: close it there first");
    if (choices(screen).length) throw new Refused(BUSY, "Antigravity's terminal shows a choice: answer it there first");
    if (inputEmpty(screen) === false) throw new Refused(BUSY, "something is typed in Antigravity's terminal and not sent: send or clear it there first");
    if (footer(screen) === "working" && !this.working) throw new Refused(BUSY, "Antigravity's terminal has a menu or dialog open: close it there first");
    const read = async (until: (s: string) => boolean): Promise<string | undefined> => {
      for (let i = 0; i < 20; i++) {
        const s = await t.screen();
        if (s !== undefined && until(s)) return s;
        await new Promise((r) => setTimeout(r, 100));
      }
      return undefined;
    };
    await t.type(panel.command);
    try {
      screen = await read(panel.shown);
      if (!screen) throw new Refused(FAILED, `Antigravity's ${panel.command} panel did not open`);
      const target = () => panel.rows(screen!).filter(pick);
      const one = () => {
        const n = target().length;
        if (n !== 1) throw new Refused(FAILED, n ? `the ${panel.command} panel shows several like ${what}: stop it there` : `the ${panel.command} panel does not show ${what} at work`);
        return target()[0]!.line;
      };
      for (let i = 0; i < 40 && cursorLine(screen) !== one(); i++) {
        const at = cursorLine(screen);
        await t.key(at >= 0 && at < one() ? "down" : "up");
        screen = (await t.screen()) ?? screen;
      }
      if (cursorLine(screen) !== one()) throw new Refused(FAILED, `the ${panel.command} panel's cursor did not reach it: stop it there`);
      await t.key("k");
      if (!(await ended(read))) throw new Refused(FAILED, `Antigravity did not stop it: stop it in its ${panel.command} panel`);
    } finally {
      const s = await t.screen();
      if (s && panel.shown(s)) await t.key("escape");
    }
  }

  // --- what waits on the person ---------------------------------------------------------

  // A step waiting on the person: its choices as the terminal lists them.
  private async waiting(s: Step): Promise<void> {
    const w = s.waiting;
    const question = !!w?.question;
    // The CLI records the wait a moment before it draws the dialog: the
    // screen is read again until its choices show, for a while.
    let listed: Choice[] = [];
    for (let n = 0; this.o.terminal && n < WAIT_READS; n++) {
      if (n) await new Promise((r) => setTimeout(r, WAIT_EVERY));
      if (this.seen.get(s.idx)?.status !== STATUS.waiting) return;
      try {
        const screen = await this.o.terminal.screen();
        listed = screen ? choices(screen) : [];
      } catch (e) {
        this.log(`reading the terminal: ${(e as Error).message}`);
      }
      if (listed.length) break;
    }
    if (this.seen.get(s.idx)?.status !== STATUS.waiting) return;
    const sig = listed.map((c) => `${c.key}${c.label}`).join("|");
    if (this.open && this.open.idx === s.idx && this.open.choices.map((c) => `${c.key}${c.label}`).join("|") === sig) return;
    if (this.open) this.closeOpen();
    const id = `${this.id(`q${s.idx}`)}.${sig.length}${listed.length}`;
    const atComputer = !this.o.terminal || !listed.length;
    const call = this.callOf(s.idx);
    if (question) {
      const other = listed.find((c) => /^write.?in/i.test(c.label));
      const opts = listed.filter((c) => c !== other);
      // Several are taken where the list has tick boxes.
      const multi = listed.some((c) => c.ticked !== undefined);
      const text = w!.question!.text || "Antigravity has a question";
      this.open = { id, idx: s.idx, choices: listed, question: true, other: other?.key, multi };
      this.model.request({
        id, title: text, blocking: true, atComputer,
        kind: { case: "form", value: { questions: [{ id: "q0", text, kind: !opts.length ? 1 : multi ? 5 : 4, other: (!!other && !multi) || !opts.length, required: true, options: opts.map((c) => opt(c.key, c.label, 0)) }] } },
      });
      this.notify(3, text);
    } else {
      const command = w?.tool === "command" || call?.name === "run_command";
      const target = w?.target || argOf(call, "CommandLine") || argOf(call, "Path") || argOf(call, "TargetFile") || w?.tool || "";
      const title = command ? "Allow Antigravity to run a command?" : w?.tool === "write_file" || w?.tool === "edit_file" || /file/.test(call?.name ?? "") ? "Allow Antigravity to change a file?" : `Allow Antigravity to use ${call?.name ?? w?.tool ?? "a tool"}?`;
      this.open = { id, idx: s.idx, choices: listed, question: false };
      this.model.request({
        id, title, blocking: true, atComputer,
        kind: { case: "permission", value: { subject: command ? 1 : /file/.test(w?.tool ?? call?.name ?? "") ? 2 : 6, target, reason: w?.text ?? "", options: listed.map((c) => opt(c.key, c.label, optionKind(c.label))) } },
      });
      this.notify(4, `${title} ${target}`);
    }
    this.state();
  }

  private callOf(idx: number): Call | undefined {
    const entry = this.toolCall.get(idx);
    const e = entry ? this.model.entry(entry) : undefined;
    if (e?.kind.case !== "call") return undefined;
    return { id: "", name: e.kind.value.name, args: e.kind.value.input };
  }

  private closeOpen(): void {
    const o = this.open;
    if (!o) return;
    this.open = undefined;
    if (o.answered !== undefined) this.model.closeRequest(o.id, ANSWERED, o.answered);
    else this.model.closeRequest(o.id, this.stopping ? WITHDRAWN : ANSWERED_OUTSIDE);
    this.state();
  }

  // --- turns ------------------------------------------------------------------------

  /** The CLI's Stop hook: the turn ended. */
  turnEnded(): void {
    if (this.working) this.endTurn();
  }

  /**
   * Checks, while a turn runs with no step at work for a while, whether the
   * terminal shows it ended: the CLI runs no hook when a turn is stopped
   * or a tool refused.
   */
  tick(): Promise<void> {
    if (!this.working && this.renaming !== undefined && !this.typingName) void this.typeName();
    if (!this.working && this.o.terminal && !this.checking && this.now() - this.modelReadAt >= MODEL_EVERY_MS) return this.readModel();
    if (!this.working || !this.o.terminal || this.checking) return Promise.resolve();
    const active = [...this.seen.values()].some((s) => busy(s.status));
    if (active) {
      this.quietSince = 0;
      return Promise.resolve();
    }
    const now = this.now();
    if (!this.quietSince) this.quietSince = now;
    if (now - this.quietSince < (this.o.quietMs ?? 1500)) return Promise.resolve();
    this.checking = (async () => {
      try {
        const screen = await this.o.terminal!.screen();
        if (screen === undefined) return;
        if (footer(screen) === "idle" && ![...this.seen.values()].some((s) => busy(s.status))) this.endTurn();
      } catch (e) {
        this.log(`reading the terminal: ${(e as Error).message}`);
      } finally {
        this.checking = undefined;
      }
    })();
    return this.checking;
  }

  /**
   * The model the terminal's footer shows, while no turn runs: the one in
   * use before any reply says, and one changed with /model in the terminal.
   */
  private readModel(): Promise<void> {
    this.modelReadAt = this.now();
    this.checking = (async () => {
      try {
        const screen = await this.o.terminal!.screen();
        const name = screen && footer(screen) === "idle" ? footerModel(screen, this.models.map((m) => m.name)) : undefined;
        const id = name && this.models.find((m) => m.name === name)?.id;
        if (id) this.modelSeen(id);
        const mode = screen && footer(screen) === "idle" ? footerMode(screen) : undefined;
        if (mode && mode !== this.mode) {
          this.mode = mode;
          this.settings();
        }
      } catch (e) {
        this.log(`reading the terminal: ${(e as Error).message}`);
      } finally {
        this.checking = undefined;
      }
    })();
    return this.checking;
  }

  private endTurn(): void {
    const last = [...this.seen.values()].at(-1);
    if (last?.status === STATUS.cancelled || (last?.status === STATUS.error && /denied|declined/i.test(last.error ?? ""))) this.stopped = true;
    else if (last?.status === STATUS.error) this.failed = last.error ?? "the turn failed";
    this.stopping = false;
    this.quietSince = 0;
    // A call still open ends cancelled, a reply still streaming stopped.
    const tools = this.model.state.live?.tools ?? {};
    const at = BigInt(this.now());
    const openCalls = Object.keys(tools).filter((id) => this.model.entry(id) && !this.model.entry(`${id}:r`));
    if (openCalls.length) this.model.write(openCalls.map((callId) => ({ id: `${callId}:r`, turnId: tools[callId]!.turnId, at, kind: { case: "result" as const, value: { callId, status: 5 } } })), { endTools: openCalls });
    for (const id of Object.keys(this.model.state.live?.tools ?? {})) this.model.setTool(id, undefined);
    for (const r of [...(this.model.state.live?.replies ?? [])]) {
      this.model.release(r.id);
      if (r.kind.case === "agent" && r.kind.value.blocks.length) {
        this.model.write([{ id: r.id, turnId: r.turnId, at: r.at, kind: { case: "agent", value: { blocks: r.kind.value.blocks.map((b) => ({ kind: b.kind, text: b.text })), model: r.kind.value.model, stopReason: 3 } } }], { endReply: r.id });
      } else this.model.setReply(r.id, undefined);
    }
    this.live.clear();
    this.calls = [];
    if (this.open) this.closeOpen();
    if (this.failed) this.notify(2, `The turn failed: ${this.failed}`);
    else if (!this.stopped && this.lastReply) this.notify(1, this.lastReply);
    this.lastReply = "";
    this.setWorking(false);
  }

  // The name given during a turn, once nothing runs: kept while the
  // terminal is busy (something typed, a question open), dropped when it
  // cannot be typed at all.
  private async typeName(): Promise<void> {
    const name = this.renaming;
    if (name === undefined) return;
    this.typingName = true;
    try {
      const t = await this.idleTerminal("rename");
      if (this.renaming !== name || this.working) return;
      this.renaming = undefined;
      await t.type(`/rename ${name}`);
    } catch (e) {
      if (!(e instanceof Refused && e.code === BUSY) && this.renaming === name) this.renaming = undefined;
    } finally {
      this.typingName = false;
    }
  }

  private setWorking(on: boolean): void {
    if (this.working === on) return;
    this.working = on;
    if (!on) this.backgrounded();
    if (!on && this.renaming !== undefined && !this.typingName) void this.typeName();
    this.quietSince = 0;
    this.state();
    this.actions();
  }

  private state(): void {
    if (!this.model) return;
    const open = this.model.state.requests.filter((r) => r.blocking);
    const state = open.length
      ? { status: 3, waitingFor: open[0]!.atComputer ? 2 : 1, waitingText: open[0]!.title, turn: this.working }
      : this.working
        ? { status: 2 }
        : { status: 1, stopReason: this.turns ? (this.stopped ? 2 : this.failed ? 3 : 1) : 0, error: this.failed };
    this.model.infoChange({ state, openRequests: this.model.state.requests.length });
  }

  private settings(): void {
    this.model.settings({
      settings: [
        {
          id: "model", name: "Model", category: 1, scope: 1, kind: 1, known: !!this.current, current: this.current,
          values: this.models.map((m) => ({ id: m.id, label: m.name, reasoning: true, images: true })),
        },
        {
          // Shift+Tab steps through the modes at the terminal; the footer names the one in use.
          id: "mode", name: "Mode", category: 3, scope: 1, kind: 1, known: this.mode !== undefined, current: this.mode ?? "",
          values: MODES.map((m) => ({ id: m, label: MODE_LABEL[m] })),
        },
      ],
    });
  }

  private actions(): void {
    const info = this.model.state.info;
    this.model.actions({
      actions: [
        { id: "stop", label: "Stop", available: this.working && !!this.o.terminal, unavailableReason: !this.o.terminal ? (this.o.noTerminal ?? "") : this.working ? "" : "nothing is running" },
        { id: "copy", label: "Copy last reply", available: true },
        { id: "rewind", label: "Rewind", takes: [1], available: !!this.o.terminal && !this.working, unavailableReason: !this.o.terminal ? (this.o.noTerminal ?? "") : this.working ? "stop the turn first" : "" },
        // Rename is taken during a turn too, and typed once it ends.
        ...TYPED.map((t) => ({ id: t.id, label: t.label, takes: t.id === "rename" ? [2] : [], available: !!this.o.terminal && (!this.working || t.id === "rename"), unavailableReason: !this.o.terminal ? (this.o.noTerminal ?? "") : this.working && t.id !== "rename" ? "stop the turn first" : "" })),
        { id: "mute", label: "Mute", available: !info?.muted },
        { id: "unmute", label: "Unmute", available: !!info?.muted },
        { id: "pin", label: "Pin", available: true },
        { id: "unpin", label: "Unpin", available: !!info?.pinned },
        { id: "hide", label: "Hide", available: !info?.hidden },
        { id: "unhide", label: "Unhide", available: !!info?.hidden },
      ],
    });
  }

  private mark(change: Marks): void {
    const i = this.model.state.info;
    try {
      if (this.conversation) this.o.marks?.write(this.conversation, { muted: !!i?.muted, pinned: i?.pinned ?? 0, hidden: !!i?.hidden, ...change });
    } catch (e) {
      throw new Refused(FAILED, `could not keep it: ${e instanceof Error ? e.message : String(e)}`);
    }
    this.model.infoChange(change);
    this.actions();
  }

  private notify(kind: number, text: string): void {
    this.noticeNumber = nextNumber(this.noticeNumber, this.now());
    this.model.infoChange({ notice: { number: this.noticeNumber, kind, text: noticeText(plainText(text)) } });
  }

  /** The conversation has gone: its terminal closed (1), or another took its place in the CLI. */
  ended(reason = 1, replacedBy = ""): void {
    if (this.model) this.model.ended(reason, replacedBy);
  }

  /**
   * Why the CLI holds another conversation now: 2 cleared, 3 resumed, 6
   * forked. What was typed from here says, else whether the other holds a
   * prompt already (a /clear's does not).
   */
  endingAs(hasPrompt: boolean): number {
    if (this.typed === "clear") return 2;
    if (this.typed === "fork") return 6;
    return hasPrompt ? 3 : 2;
  }

  // --- clients' commands ------------------------------------------------------------------

  // The terminal, ready for a line: no turn, nothing waiting, nothing typed.
  // What clients sent that waits in the CLI's queue: the CLI also holds
  // what was typed at the computer, which is not listed.
  private showQueue(): void {
    const waiting = this.sent.filter((x) => x.delivery > 1);
    this.model.queue({ entries: waiting.map((x) => ({ id: x.id, text: x.text, delivery: x.delivery, editable: false, client: x.client })), complete: false });
  }

  // The CLI's own /rewind: its picker lists the prompts, oldest first, the
  // cursor on "(current)" below them; Up once per prompt back from the end
  // reaches this one, checked by its words before Enter. The CLI puts the
  // prompt back in its input: emptied there, it goes to the client's composer.
  private async rewind(entryId: string): Promise<void> {
    const e = this.model.entry(entryId);
    const idx = Number(/\.u(\d+)$/.exec(entryId)?.[1] ?? NaN);
    if (!e || e.kind.case !== "user" || !Number.isFinite(idx)) throw new Refused(INVALID, "a message you sent, please");
    const said = conversation(this.model.state).entries.filter((x) => x.kind.case === "user");
    const at = said.findIndex((x) => x.id === entryId);
    if (at < 0) throw new Refused(GONE, "that message is not in the conversation now");
    const words = e.kind.value.text;
    const t = await this.idleTerminal("rewind");
    await t.type("/rewind");
    let screen: string | undefined;
    for (let i = 0; i < 30 && !(screen && rewindRows(screen)); i++) {
      await new Promise((r) => setTimeout(r, 100));
      screen = await t.screen();
    }
    const close = async () => {
      const s = await t.screen();
      if (s && rewindRows(s)) await t.key("escape");
    };
    if (!screen || !rewindRows(screen)) {
      await close();
      throw new Refused(FAILED, "Antigravity's /rewind did not open");
    }
    for (let i = 0; i < said.length - at; i++) await t.key("up");
    screen = (await t.screen()) ?? "";
    const picked = rewindRows(screen)?.find((r) => r.selected)?.text ?? "";
    if (!sameStart(picked, words)) {
      await close();
      throw new Refused(FAILED, "Antigravity's /rewind does not list that message where PiRC looked: rewind at the computer");
    }
    await t.key("enter");
    for (let i = 0; i < 30; i++) {
      const s = await t.screen();
      if (s && !rewindRows(s)) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    await t.key("clear");
    this.rewound(idx, words);
    this.state();
  }

  private async idleTerminal(what: string, duringTurn = false): Promise<Terminal> {
    const t = this.o.terminal;
    if (!t) throw new Refused(NOT_OFFERED, this.o.noTerminal ?? "Antigravity's terminal cannot be typed into from here");
    if (this.working && !duringTurn) throw new Refused(BUSY, `Antigravity is working: ${what} once the turn ends`);
    if (this.open) throw new Refused(BUSY, "Antigravity is waiting on an answer");
    // Refused as gone, pircd sends it to the session in this one's place.
    if (this.o.holdsCli && !(await this.o.holdsCli())) throw new Refused(GONE, "another conversation has taken this one's place in Antigravity");
    const screen = await t.screen();
    if (screen === undefined) throw new Refused(GONE, "Antigravity's terminal has gone");
    // The footer says "esc to cancel" while a menu or dialog is open too.
    if (footer(screen) === "working" && !duringTurn) throw new Refused(BUSY, this.working ? `Antigravity is working: ${what} once the turn ends` : "Antigravity's terminal has a menu or dialog open: close it there first");
    if (choices(screen).length) throw new Refused(BUSY, "Antigravity's terminal shows a choice: answer it there first");
    if (inputEmpty(screen) === false) throw new Refused(BUSY, "something is typed in Antigravity's terminal and not sent: send or clear it there first");
    return t;
  }

  // A mode set by Shift+Tab, as many times as the footer says it takes,
  // checked on the footer after.
  private async setMode(value: string): Promise<void> {
    const want = MODES.find((m) => m === value);
    if (!want) throw new Refused(INVALID, "no such mode");
    const t = await this.idleTerminal("change it");
    const screen = await t.screen();
    const now = screen ? footerMode(screen) : undefined;
    if (!now) throw new Refused(FAILED, "Antigravity's terminal does not show its mode");
    const steps = (MODES.indexOf(want) - MODES.indexOf(now) + MODES.length) % MODES.length;
    for (let i = 0; i < steps; i++) await t.key("btab");
    await new Promise((r) => setTimeout(r, 300));
    const after = await t.screen();
    const got = after ? footerMode(after) : undefined;
    if (got) this.mode = got;
    this.settings();
    if (got !== want) throw new Refused(FAILED, `Antigravity's terminal shows ${got ? MODE_LABEL[got] : "no mode"}: change it there`);
  }

  /** What the session used, from the CLI's store: its context and its tokens. */
  usage(u: { context: bigint; window: bigint; input: bigint; output: bigint; cacheRead: bigint } | undefined): void {
    if (!u || !this.model) return;
    this.model.usage({ contextTokens: u.context, contextWindow: u.window, currency: "", wholeSession: true, inputTokens: u.input, outputTokens: u.output, cacheReadTokens: u.cacheRead });
  }

  /** The CLI's commands, listed afresh. */
  listCommands(): void {
    const list = this.o.commands?.();
    if (!list || !this.model) return;
    this.model.commands({ commands: list.map((c) => ({ name: c.name, description: c.description, kind: c.kind, atComputer: !!c.atComputer || !this.o.terminal, action: c.action ?? "", setting: c.setting ?? "" })) });
  }

  private handler(): Handler {
    return {
      other: async (c) => {
        if (c.body.case !== "child") throw new Refused(NOT_OFFERED, "not offered by this agent");
        const { childId, change } = c.body.value;
        if (change !== 1) throw new Refused(NOT_OFFERED, "Antigravity's subagents and commands take no messages");
        return childId.startsWith("bg.") ? this.stopBackground(childId) : this.stopSubagent(childId);
      },
      prompt: async (p, client, key) => {
        if (p.command) {
          if (p.attachments.length) throw new Refused(INVALID, "a command takes no files");
          const line = `/${p.command}${p.text.trim() ? ` ${p.text.trim()}` : ""}`;
          if (/[\p{Cc}]/u.test(line)) throw new Refused(INVALID, "one line, please");
          const t = await this.idleTerminal("run it");
          // /effort, as /model, saves the CLI's default too.
          if (p.command === "fork" || p.command === "branch") this.typed = "fork";
          if (p.command === "clear" || p.command === "new") this.typed = "clear";
          const run = () => t.type(line);
          await (p.command === "effort" && this.o.keepDefault ? this.o.keepDefault(run) : run());
          return;
        }
        if (!p.text.trim() && !p.attachments.length) throw new Refused(INVALID, "an empty prompt");
        // While a turn runs the CLI queues a prompt for after it (Enter), or
        // sends it at the turn's next step (Alt+M): queue and steer.
        if (p.delivery > 3) throw new Refused(NOT_OFFERED, "Antigravity takes a prompt now, into the turn under way, or after it");
        if (p.attachments.length && !this.o.saveFile) throw new Refused(NOT_OFFERED, "Antigravity takes text only here");
        const t = await this.idleTerminal("send it", true);
        const now = this.working && p.delivery === 2;
        let files: Saved[];
        try {
          files = p.attachments.map((at) => this.o.saveFile!(this.model.sessionId, client, at));
        } catch (e) {
          throw new Refused(INVALID, e instanceof Error ? e.message : String(e));
        }
        const text = withAttachments(p.text.trim(), files);
        if (text.length > PROMPT_MAX) throw new Refused(INVALID, "too long for Antigravity's terminal");
        const mine = { client, key, text: cleanUser(text), attachments: files.map(fileShown), delivery: this.working ? (now ? 2 : 3) : 1, id: `q${++this.queued}` };
        this.sent.push(mine);
        try {
          await t.type(text, now);
        } catch (e) {
          this.sent = this.sent.filter((x) => x !== mine);
          this.showQueue();
          throw new Refused(FAILED, (e as Error).message);
        }
        this.showQueue();
      },
      answer: async (a, r, client) => {
        const o = this.open;
        if (!o || o.id !== r.id) throw new Refused(GONE, "that question is no longer open");
        if (o.answered !== undefined) throw new Refused(BUSY, "an answer to that is already on its way");
        const t = this.o.terminal;
        if (!t || !o.choices.length) throw new Refused(NOT_OFFERED, "this is answered at the computer");
        // Only while the terminal still shows the choices it was read from.
        const screen = await t.screen();
        const now = screen ? choices(screen) : [];
        if (now.map((c) => `${c.key}${c.label}`).join("|") !== o.choices.map((c) => `${c.key}${c.label}`).join("|")) throw new Refused(GONE, "the terminal no longer shows that question");
        let key: string;
        let text = "";
        if (a.dismiss) {
          const no = o.question ? undefined : [...o.choices].reverse().find((c) => optionKind(c.label) >= 4);
          if (!no) throw new Refused(NOT_OFFERED, "this is answered at the computer");
          key = no.key;
        } else if (o.question && o.multi) {
          // Each box ticked or not as asked, by its number, then Enter.
          const f = a.fields.find((x) => x.questionId === "q0");
          const picked = new Set(f?.optionIds ?? []);
          if ((f?.text ?? "").trim()) throw new Refused(NOT_OFFERED, "that question takes its choices only from here");
          if (!picked.size) throw new Refused(INVALID, "no answer");
          for (const k of picked) if (!now.some((c) => c.key === k && c.ticked !== undefined)) throw new Refused(INVALID, "no such choice");
          const toggle = now.filter((c) => c.ticked !== undefined && c.ticked !== picked.has(c.key)).map((c) => c.key);
          o.answered = client;
          try {
            for (const k of toggle) await t.key(k);
            const after = await t.screen();
            const shown = after ? choices(after) : [];
            if (!shown.every((c) => c.ticked === undefined || c.ticked === picked.has(c.key))) throw new Error("the terminal did not tick the boxes as asked: answer it there");
            await t.key("enter");
          } catch (e) {
            o.answered = undefined;
            throw new Refused(FAILED, (e as Error).message);
          }
          return;
        } else if (o.question) {
          const f = a.fields.find((x) => x.questionId === "q0");
          const picked = f?.optionIds ?? [];
          if (picked.length > 1) throw new Refused(INVALID, "one answer, please");
          if (picked.length) {
            if (!o.choices.some((c) => c.key === picked[0])) throw new Refused(INVALID, "no such choice");
            key = picked[0]!;
          } else {
            text = (f?.text ?? "").trim();
            if (!text) throw new Refused(INVALID, "no answer");
            if (!o.other) throw new Refused(NOT_OFFERED, "that question takes one of its choices");
            if (/[\p{Cc}]/u.test(text)) throw new Refused(INVALID, "one line, please");
            key = o.other;
          }
        } else {
          if (!o.choices.some((c) => c.key === a.optionId)) throw new Refused(INVALID, "no such choice");
          key = a.optionId;
        }
        o.answered = a.dismiss ? "" : client;
        if (!o.question && optionKind(o.choices.find((c) => c.key === key)?.label ?? "") >= 4) this.stopping = true;
        try {
          await t.key(key);
          if (text) await t.type(text);
        } catch (e) {
          o.answered = undefined;
          throw new Refused(FAILED, (e as Error).message);
        }
      },
      setSetting: async (id, value) => {
        if (id === "mode") return this.setMode(value);
        if (id !== "model") throw new Refused(NOT_OFFERED, "no such setting");
        if (!this.models.some((m) => m.id === value)) throw new Refused(INVALID, "no such model");
        const t = await this.idleTerminal("change it");
        const change = () => t.type(`/model ${value}`);
        await (this.o.keepDefault ? this.o.keepDefault(change) : change());
        this.current = value;
        this.model.infoChange({ modelLabel: this.label(value) });
        this.settings();
      },
      action: async (a) => {
        switch (a.id) {
          case "stop": {
            const t = this.o.terminal;
            if (!t) throw new Refused(NOT_OFFERED, this.o.noTerminal ?? "no terminal");
            if (!this.working) throw new Refused(NOT_OFFERED, "nothing is running");
            // Esc while idle starts the CLI's rewind: only while the screen says a turn runs.
            const screen = await t.screen();
            if (!screen || footer(screen) !== "working") throw new Refused(NOT_OFFERED, "nothing is running");
            this.stopping = true;
            await t.key("escape");
            return;
          }
          case "rewind":
            return this.rewind(a.entryId);
          case "quit":
          case "clear":
          case "compact":
          case "rename": {
            if (a.id === "rename") {
              const name = a.text.trim();
              if (!name) throw new Refused(INVALID, "a name, please");
              if (/[\p{Cc}]/u.test(name)) throw new Refused(INVALID, "one line, please");
              if (!this.o.terminal) throw new Refused(NOT_OFFERED, this.o.noTerminal ?? "Antigravity's terminal cannot be typed into from here");
              if (this.working) {
                // Named now; typed once the turn ends.
                this.renaming = name;
                this.model.infoChange({ name });
                return;
              }
              const t = await this.idleTerminal("rename");
              this.renaming = undefined;
              await t.type(`/rename ${name}`);
              this.model.infoChange({ name });
              return;
            }
            const t = await this.idleTerminal(a.id === "quit" ? "quit" : a.id);
            if (a.id === "clear") this.typed = "clear";
            await t.type(`/${a.id === "quit" ? "exit" : a.id}`);
            if (a.id === "clear") this.o.switching?.();
            return;
          }
          case "copy": {
            // A client copies the reply it shows; one that asks gets its text.
            const text = latestReply(conversation(this.model.state).entries);
            if (!text) throw new Refused(GONE, "there is no reply to copy");
            return text;
          }
          case "mute":
          case "unmute":
            return this.mark({ muted: a.id === "mute" });
          case "pin":
          case "unpin":
            return this.mark({ pinned: a.id === "pin" ? pinPlace(a.pinned, () => this.now()) : 0 });
          case "hide":
          case "unhide":
            return this.mark({ hidden: a.id === "hide" });
        }
        throw new Refused(NOT_OFFERED, "no such action");
      },
    };
  }
}

/** The rows of the CLI's /rewind picker, or undefined when it is not shown. */
export function rewindRows(screen: string): { text: string; selected: boolean }[] | undefined {
  const lines = screen.split("\n");
  const top = lines.findIndex((l) => l.trim() === "Rewind Conversation");
  if (top < 0) return undefined;
  const rows: { text: string; selected: boolean }[] = [];
  for (const l of lines.slice(top + 1)) {
    if (/^\s*Keyboard:/.test(l)) break;
    // A prompt's row; its time sits below it, indented further.
    const m = /^(> |  )(\S.*)$/.exec(l.trimEnd());
    if (m) rows.push({ text: m[2]!, selected: m[1] === "> " });
  }
  return rows;
}

// Whether a row the CLI may have cut is the start of these words.
function sameStart(row: string, words: string): boolean {
  const a = row.replace(/(…|\.\.\.)$/, "").trim();
  const b = words.split("\n")[0]!.trim();
  return !!a && (b.startsWith(a) || a.startsWith(b));
}

// The actions run by typing the CLI's own command.
const TYPED = [
  { id: "quit", label: "Quit" },
  { id: "clear", label: "Clear" },
  { id: "compact", label: "Compact" },
  { id: "rename", label: "Rename" },
] as const;

const MODE_LABEL: Record<Mode, string> = { auto: "Auto", plan: "Plan", default: "Default", "accept-edits": "Accept edits" };

// --- the CLI's steps as entries ---------------------------------------------------------

function busy(status: number): boolean {
  return status === STATUS.pending || status === STATUS.running || status === STATUS.generating || status === STATUS.waiting;
}

/** The person's words in a user step: what the CLI adds around them taken off. */
export function cleanUser(text: string): string {
  const m = /<USER_REQUEST>\n?([\s\S]*?)\n?<\/USER_REQUEST>/.exec(text);
  return (m ? m[1]! : text).trim();
}

function argOf(c: Call | undefined, k: string): string {
  if (!c) return "";
  try {
    const v = (JSON.parse(c.args) as Record<string, unknown>)[k];
    return typeof v === "string" ? v : "";
  } catch {
    return "";
  }
}

// The CLI's tools as the model's kinds: 1 read, 2 edit, 5 search, 6
// execute, 8 fetch, 10 other, 11 ask, 12 start an agent.
const KIND: Record<string, number> = {
  run_command: 6,
  read_file: 1,
  list_dir: 1,
  view_file: 1,
  write_file: 2,
  edit_file: 2,
  search_web: 8,
  read_url_content: 8,
  grep_search: 5,
  find_by_name: 5,
  ask_question: 11,
  invoke_subagent: 12,
};

/** A call's entry: its name, kind, a line saying what it does, and its input. */
export function callEntry(id: string, c: Call, turnId: string, at: bigint): MessageInitShape<typeof EntrySchema> {
  let args: Record<string, unknown> = {};
  try {
    args = JSON.parse(c.args) as Record<string, unknown>;
  } catch {
    // Not JSON: shown as it is.
  }
  const s = (k: string) => (typeof args[k] === "string" ? (args[k] as string) : "");
  const path = s("Path") || s("TargetFile") || s("AbsolutePath") || s("DirectoryPath");
  const summary = s("CommandLine") || path || s("Query") || s("Url") || s("toolSummary") || c.name;
  const [input, inputCut] = cutText(c.args);
  return {
    id, turnId, at,
    kind: { case: "call", value: { name: c.name, kind: KIND[c.name] ?? 10, summary: summary.slice(0, 500), input, inputCut, paths: path ? [path] : [], description: s("toolSummary") } },
  };
}

// An option's kind from the terminal's words: 1 allow once, 2 for the
// session, 3 always, 4 reject, 6 reject and stop (the CLI stops the turn on
// a refusal).
export function optionKind(label: string): number {
  if (/^no\b/i.test(label)) return 6;
  if (/persist|settings\.json/i.test(label)) return 3;
  if (/conversation|session/i.test(label)) return 2;
  if (/^yes\b/i.test(label)) return 1;
  return 0;
}

function opt(id: string, label: string, kind: number): Option {
  return create(OptionSchema, { id, label, kind });
}

function fileShown(f: Pick<Saved, "name" | "mimeType" | "size">): Attachment {
  return create(AttachmentSchema, { name: f.name, mediaType: f.mimeType, size: BigInt(f.size) });
}

export type { Request };
