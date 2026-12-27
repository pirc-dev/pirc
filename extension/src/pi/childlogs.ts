// A subagent's conversation, read from the session file pi-subagents saves
// it in (each agent's own pi session, one JSON entry a line, written as it
// works and kept after it ends), as the session model's log of that child:
// entries with its child id.
//
// A file can hold tens of megabytes, so it is never read whole: a log
// starts from the file's last part, follows what is added to it while the
// agent runs, and reads earlier parts only when a client asks for them
// (Older). Its first user message, the task the session gave the agent, is
// read from the file's start and marked as such (from 4).
//
// The child's entries keep pi's ids under the child's: "<child>/<id>", so
// that no two logs share one.
import { open } from "node:fs/promises";

import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import type { MessageInitShape } from "@bufbuild/protobuf";
import type { EntrySchema } from "@pirc/protocol/session";

import { historyItems } from "../convert.ts";
import { callEntryId, cutText, modelEntries } from "./items.ts";

/** What a log starts from: the file's last part. */
export const TAIL_BYTES = 256 * 1024;
/** What the log of an agent that has ended starts from: read before anyone asks, so less. */
export const ENDED_TAIL_BYTES = 64 * 1024;
/** Where the task is looked for: the file's first part. */
export const HEAD_BYTES = 256 * 1024;
/** An earlier part read for Older, doubled while it holds no whole entry. */
export const CHUNK_BYTES = 1024 * 1024;
export const CHUNK_MAX = 32 * 1024 * 1024;
/** The task as Child.task carries it. */
export const TASK_MAX = 16 * 1024;

type Raw = Record<string, unknown> & { id?: string; parentId?: string | null; type?: string };
type Init = MessageInitShape<typeof EntrySchema>;

/** A client's message to the agent, as it was sent: who sent it, and its key. */
export interface Sent {
  client: string;
  idempotencyKey: string;
}

export interface ChildLogOptions {
  /** Entries for the child's log, each linked to its parent; then its leaf. */
  write(entries: Init[], leaf: string): void;
  /** What it starts from, of the file's end: TAIL_BYTES unless said. */
  tail?: number;
  /** A client's message to the agent with this text, not seen in its log yet, taken. */
  sent?(text: string): Sent | undefined;
  log?(s: string): void;
}

const role = (e: Raw): string => {
  const m = e.message as { role?: unknown } | undefined;
  return e.type === "message" && typeof m?.role === "string" ? m.role : "";
};

// Whether pi's entry is a message the log shows: a place a part may start.
const isMessage = (e: Raw) => ["user", "assistant", "toolResult"].includes(role(e));

// The id of the last entry of the log pi's entry becomes, or "" when it
// becomes none: an assistant message's last tool call, else its own.
function lastOf(e: Raw): string {
  const r = role(e);
  if (r === "assistant") {
    const content = (e.message as { content?: unknown }).content;
    const calls = Array.isArray(content) ? content.filter((b): b is { type: string; id: string } => typeof b === "object" && b !== null && (b as { type?: unknown }).type === "toolCall" && typeof (b as { id?: unknown }).id === "string") : [];
    return calls.length ? callEntryId(e.id!, calls[calls.length - 1]!.id) : e.id!;
  }
  if (r === "user" || r === "toolResult") return e.id!;
  if (r === "custom") return (e.message as { display?: unknown }).display ? e.id! : "";
  if (e.type === "compaction" || e.type === "branch_summary") return e.id!;
  if (e.type === "custom_message") return e.display ? e.id! : "";
  return "";
}

// The lines of `buf`, each with its offset in the file (`at` the buffer's),
// parsed; `whole` when the buffer starts at a line's start.
function linesOf(buf: Buffer, at: number, whole: boolean): { lines: { e: Raw; at: number; end: number }[]; used: number } {
  const lines: { e: Raw; at: number; end: number }[] = [];
  let i = 0;
  if (!whole) {
    const nl = buf.indexOf(0x0a);
    if (nl < 0) return { lines, used: 0 };
    i = nl + 1;
  }
  let used = i;
  while (i < buf.length) {
    const nl = buf.indexOf(0x0a, i);
    if (nl < 0) break;
    const text = buf.toString("utf8", i, nl).trim();
    if (text) {
      try {
        const e = JSON.parse(text) as Raw;
        if (e && typeof e === "object" && typeof e.id === "string") lines.push({ e, at: at + i, end: at + nl + 1 });
      } catch {
        // A line pi did not finish, or not one of its entries.
      }
    }
    i = nl + 1;
    used = i;
  }
  return { lines, used };
}

async function readAt(file: string, from: number, to: number): Promise<{ buf: Buffer; size: number }> {
  const h = await open(file, "r");
  try {
    const size = (await h.stat()).size;
    const end = Math.min(to, size);
    if (end <= from) return { buf: Buffer.alloc(0), size };
    const buf = Buffer.alloc(end - from);
    const { bytesRead } = await h.read(buf, 0, buf.length, from);
    return { buf: buf.subarray(0, bytesRead), size };
  } finally {
    await h.close();
  }
}

export class ChildLog {
  // The file's bytes the log holds: from `start` (the first line converted)
  // to `end` (after the last whole line read). -1 until opened.
  private start = -1;
  private end = 0;
  // The log's newest entry, the next one's parent.
  private leaf = "";
  // Each tool call's entry, by pi's call id: a result read later finds it.
  private calls = new Map<string, string>();
  private taskId = "";
  /** The task the session gave the agent, at most TASK_MAX. */
  task = "";
  /** The newest entry of the agent's with text: its reply. */
  lastReply = "";
  /** Whether the log reaches the file's start. */
  whole = false;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    readonly childId: string,
    readonly file: string,
    private readonly o: ChildLogOptions,
  ) {}

  private prefix(id: string): string {
    return `${this.childId}/${id}`;
  }

  // One read at a time, in the order asked; a failed one is logged.
  private serial<T>(f: () => Promise<T>): Promise<T | undefined> {
    const p = this.queue.then(f).catch((e: unknown) => {
      this.o.log?.(`subagent log ${this.childId}: ${e instanceof Error ? e.message : String(e)}`);
      return undefined;
    });
    this.queue = p;
    return p;
  }

  /** Reads the task and the file's last part; then follows it (grow). */
  open(): Promise<unknown> {
    return this.serial(async () => {
      if (this.start >= 0) return;
      const head = await readAt(this.file, 0, HEAD_BYTES);
      const first = linesOf(head.buf, 0, true).lines.find((l) => role(l.e) === "user");
      if (first) {
        this.taskId = this.prefix(first.e.id!);
        const content = (first.e.message as { content?: unknown }).content;
        const text = typeof content === "string" ? content : Array.isArray(content) ? content.map((b) => (typeof b === "object" && b !== null && (b as { type?: unknown }).type === "text" ? String((b as { text?: unknown }).text ?? "") : "")).join("") : "";
        this.task = cutText(text, TASK_MAX)[0];
      }
      const from = Math.max(0, head.size - (this.o.tail ?? TAIL_BYTES));
      const { buf } = await readAt(this.file, from, head.size);
      const { lines } = linesOf(buf, from, from === 0);
      const part = this.part(lines);
      this.start = part ? part.at : head.size;
      this.end = lines.length ? lines[lines.length - 1]!.end : from;
      this.whole = from === 0 && part?.parent === "";
      if (part) {
        this.leaf = "";
        this.convert(part.lines, part.parent, true);
      }
    });
  }

  /** Reads what the agent added to its file since. */
  grow(): Promise<unknown> {
    return this.serial(async () => {
      if (this.start < 0) return;
      const { buf } = await readAt(this.file, this.end, Number.MAX_SAFE_INTEGER);
      if (!buf.length) return;
      const { lines, used } = linesOf(buf, this.end, true);
      this.end += used;
      if (lines.length) this.convert(lines.map((l) => l), this.leaf, true);
    });
  }

  /** Reads a part of the entries before those held: true when some came. */
  older(): Promise<boolean> {
    return this.serial(async () => {
      if (this.start <= 0 || this.whole) return false;
      for (let size = CHUNK_BYTES; size <= CHUNK_MAX; size *= 2) {
        const from = Math.max(0, this.start - size);
        const { buf } = await readAt(this.file, from, this.start);
        const { lines } = linesOf(buf, from, from === 0);
        const part = this.part(lines);
        if (!part && from > 0) continue;
        if (!part) {
          this.start = 0;
          this.whole = true;
          return false;
        }
        this.start = part.at;
        this.whole = from === 0 && part.parent === "";
        this.convert(part.lines, part.parent, false);
        return part.lines.some((l) => lastOf(l.e) !== "");
      }
      return false;
    }).then((x) => x ?? false);
  }

  // The lines of a part, from its first message whose parent is known: an
  // entry of the part, or none (the log's start). The lines before it are
  // an earlier part's. Undefined when no message's is.
  private part(lines: { e: Raw; at: number; end: number }[]): { lines: { e: Raw; at: number }[]; parent: string; at: number } | undefined {
    const byId = new Map(lines.map((l) => [l.e.id!, l.e]));
    const parentOf = (e: Raw): string | undefined => {
      let p = e.parentId ?? null;
      for (let i = 0; p && i < 10_000; i++) {
        const r = byId.get(p);
        if (!r) return undefined;
        const last = lastOf(r);
        if (last) return this.prefix(last);
        p = r.parentId ?? null;
      }
      return p ? undefined : "";
    };
    for (let i = 0; i < lines.length; i++) {
      const e = lines[i]!.e;
      if (!isMessage(e)) continue;
      const parent = parentOf(e);
      if (parent !== undefined) return { lines: lines.slice(i), parent, at: lines[i]!.at };
    }
    return undefined;
  }

  // pi's entries as the log's, written: each after `parent`. `newest` when
  // they come after those held, so the leaf follows them.
  private convert(lines: { e: Raw }[], parent: string, newest: boolean): void {
    const raw = lines.map(({ e }) => {
      const x: Raw = { ...e, id: this.prefix(e.id!), parentId: typeof e.parentId === "string" ? this.prefix(e.parentId) : null };
      if (typeof e.firstKeptEntryId === "string") x.firstKeptEntryId = this.prefix(e.firstKeptEntryId);
      return x;
    });
    const kept = new Map(raw.filter((e) => e.type === "compaction").map((e) => [e.id!, String(e.firstKeptEntryId ?? "")]));
    const items = historyItems(raw as unknown as SessionEntry[]);
    const resultCall = new Map(items.flatMap((c) => (c.body.case === "toolResult" ? [[c.entryId, c.body.value.toolCallId] as const] : [])));
    const entries = modelEntries(items, parent, (id) => kept.get(id) ?? "");
    if (!entries.length) return;
    for (const e of entries) {
      const k = e.kind;
      if (k.case === "call") this.calls.set(e.id.slice(e.id.indexOf("#") + 1), e.id);
      if (k.case === "result" && !k.value.callId) k.value.callId = this.calls.get(resultCall.get(e.id) ?? "") ?? "";
      if (k.case === "user") {
        if (e.id === this.taskId) k.value.from = 4;
        else {
          const sent = newest ? this.o.sent?.(k.value.text) : undefined;
          if (sent) Object.assign(k.value, { from: 2, client: sent.client, idempotencyKey: sent.idempotencyKey });
        }
      }
      // Its images' bytes are not offered: refs pi's session would answer.
      if (k.case === "user") for (const a of k.value.attachments) a.ref = "";
      if (k.case === "result") for (const a of k.value.images) a.ref = "";
      if (k.case === "custom") for (const a of k.value.images) a.ref = "";
      if (newest && k.case === "agent" && k.value.blocks.some((b) => b.kind === 1 && b.text.trim())) this.lastReply = e.id;
    }
    if (newest) this.leaf = entries[entries.length - 1]!.id;
    this.o.write(entries, this.leaf || entries[entries.length - 1]!.id);
  }
}
