// pircd's side of the session model (pirc.v2alpha1; docs/design.md, the
// agent-neutral session model): what the adapters send over the local link
// at version 4 (Manifest, Snapshot, Events, CommandReply, HistoryPage), held
// per session with the reducer every holder shares, numbered, kept in a
// window, and served to the clients that said hello on a channel
// (channel.proto): the computer and its sessions, subscriptions with
// catching up, children expanded, older entries, commands with the first
// answer winning, resends answered once, and uploads.
//
// Transport-free: a channel is anything that sends HostFrames in a
// session's turn (channel.ts's Channel), an adapter anything that takes
// PircdFrames (a connection to pircd's socket).
import { randomBytes } from "node:crypto";
import { closeSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, statfsSync, statSync, writeSync } from "node:fs";
import { join } from "node:path";

import { clone, create, equals, toBinary, type MessageInitShape } from "@bufbuild/protobuf";
import type { Manifest, PiFrame } from "@pirc/protocol/local";
import {
  applyEvent,
  CommandSchema,
  DoingSchema,
  EntrySchema,
  findEntry,
  pageFrom,
  path,
  ComputerSchema,
  HostFrameSchema,
  RejectionSchema,
  SessionCommandSchema,
  SessionReplySchema,
  SessionEventSchema,
  SessionInfoSchema,
  SessionStateSchema,
  type Child,
  type ClientFrame,
  type ClientHello,
  type Command,
  type Computer,
  type ComputerReply,
  type ComputerRequest,
  type Doing,
  type ListPastSessions,
  type PastSessions,
  PastSessionsSchema,
  type Entry,
  type HostFrame,
  type Page,
  type Rejection,
  type Send,
  type SessionCommand,
  type SessionEvent,
  type SessionInfo,
  type SessionReply,
  type SessionState,
} from "@pirc/protocol/v2";

import { FileRefused, filePiece, type FilePiece } from "./reading.ts";
import type { ReadMarks } from "./reads.ts";
import type { PircdFrameKind } from "./wire.ts";
import { MODEL_MINOR } from "./wire.ts";
import { attachmentsBase } from "../attachments.ts";

/** The session model's version (ListState.models, HostWelcome.model). */
export const MODEL = 2;
/** Sessions subscribed at once on one channel. */
export const MAX_SUBSCRIPTIONS = 8;
// What pircd keeps of a session's log (the rest an Older brings): the
// latest of each path within a count and bytes, the session's and each
// child's. Entries never change, so nothing kept is ever stale.
export const HELD_ENTRIES = 1000;
export const HELD_BYTES = 8 << 20;
const CHILD_HELD_ENTRIES = 500;
const CHILD_HELD_BYTES = 2 << 20;
// Entries' encoded sizes: an entry never changes.
const sizes = new WeakMap<Entry, number>();
export const sizeOf = (e: Entry) => {
  let n = sizes.get(e);
  if (n === undefined) sizes.set(e, (n = toBinary(EntrySchema, e).length));
  return n;
};

/**
 * The latest entries of the path ending at `leaf` within `count` and
 * `bytes` (at least one), oldest first.
 */
function latest(s: SessionState, leaf: string, bytes: number, count: number): Entry[] {
  const all = path(s, leaf).entries;
  let from = all.length;
  let size = 0;
  while (from > 0 && all.length - from < count) {
    const n = sizeOf(all[from - 1]!);
    if (from < all.length && size + n > bytes) break;
    size += n;
    from--;
  }
  return all.slice(from);
}

/**
 * Keeps the latest of each path (the session's within `bytes` and
 * `count`, each child's within its own), and drops every other entry:
 * branches left, and what is older. An Older brings any of it back.
 */
function trimLog(s: SessionState, bytes: number, count: number, childBytes: number, childCount: number): void {
  const keep = new Set<Entry>(latest(s, s.leaf, bytes, count));
  for (const leaf of Object.values(s.childLeaves)) for (const e of latest(s, leaf, childBytes, childCount)) keep.add(e);
  // A new array: the reducer indexes it afresh.
  if (keep.size !== s.entries.length) s.entries = s.entries.filter((e) => keep.has(e));
}
export const WINDOW_EVENTS = 1024;
export const WINDOW_BYTES = 4 << 20;
const WINDOW_EVENTS_MAX = 64 * 1024;
/** And at most this many bytes, however few events that is. */
export const WINDOW_BYTES_MAX = 16 << 20;
/** How long a command's reply is kept for a resend under its idempotency key. */
export const DEDUPE_MS = 10 * 60_000;
/** An upload, a device's uploads waiting for a prompt together, and a prompt's attachments together, at most. */
export const UPLOAD_MAX = 512 << 20;
/** What a prompt's attachments passed inline (photos, and every file to an adapter below LOCAL_FILES) come to at most. */
export const INLINE_MAX = 20 << 20;
/** How long an upload is kept after its last part, for the rest of its parts or its prompt. */
export const UPLOAD_IDLE_MS = 15 * 60_000;
/** What the computer's disk keeps free beside the uploads it holds. */
export const DISK_SPARE = 256 << 20;
/** The local version from which an adapter takes a file as its path (Attachment.path). */
export const LOCAL_FILES = 5;
/** ItemDetail's part for a file on the computer, which pircd reads itself (reading.ts). */
export const FILE_PART = 6;
/** Files read at once, at most: a file that does not answer holds one of Node's few file threads. */
export const FILE_READS = 2;
/** How long a piece of a file may take to read. */
export const FILE_READ_MS = 20_000;
/** A device's uploads held at once, at most. */
export const UPLOADS_HELD = 64;
/** How often a session's info may change for what it is doing (SessionInfo.doing), at most. */
export const DOING_MS = 2_000;
const DOING_CHARS = 200;
/** How long an instance's sessions stay after its adapter's connection closes: a reload connects again. */
export const ADAPTER_GRACE_MS = 2_000;
// What one HostFrame may hold, below the channel's frame cap with room for
// its framing.
const FRAME_ROOM = (1 << 20) - 64 * 1024;
/** An Upload command's data, at most: what a frame holds less room for the command's other fields. */
export const UPLOAD_PART_MAX = FRAME_ROOM - 64 * 1024;
const FRAME_SPARE = 64 * 1024;
const CLOSED_KEPT = 256;
// How long a page of older entries for today's clients is waited for.
const HISTORY_WAIT_MS = 10_000;
// How long a catalogue has to connect and say which agent it lists.
export const CATALOGUE_MS = 30_000;
const ENDED_KEPT = 1024;

// Rejection codes (session.proto).
export const INVALID = 1;
export const BUSY = 2;
export const TIMED_OUT = 3;
export const GONE = 4;
export const CONFLICT = 6;
export const TOO_MANY = 7;
export const NOT_OFFERED = 8;

// Snapshot reasons (channel.proto).
export const NEW = 1;
export const EPOCH = 2;
export const WINDOW = 3;
export const SLOW = 4;
export const ADAPTER = 5;
// Reasons that say pircd could not place the client's copy.
const UNPLACED = new Set([EPOCH, SLOW, ADAPTER]);
export const NEWER = 6;
/** A subscriber gets a Snapshot of reason 6 at most this often per session. */
export const NEWER_MS = 5_000;

/**
 * The event kinds and entry kinds added after 2.0, by the minor that added
 * them (ClientHello.minor): a client of an older minor gets the session
 * whole in their place (Snapshot reason 6). None yet.
 */
export const EVENT_MINOR: Record<string, number> = {};
export const ENTRY_MINOR: Record<string, number> = {};

/**
 * Actions whose result comes back as Accepted.text, which a client of a
 * minor before TEXT_MINOR does not read: it is offered them at_computer,
 * rather than as a command that would do nothing it can see.
 */
export const TEXT_ACTIONS: ReadonlySet<string> = new Set(["pi/session", "pi/export", "copy"]);
export const TEXT_MINOR = 6;

/**
 * Children that ended stay, with how they ended (Child.ended_at, a
 * subagent's log): a client of a minor before ENDED_MINOR showed every
 * child as running or failed, and is not sent one that ended; it is told
 * one it saw has gone (ChildRemoved).
 */
export const ENDED_MINOR = 7;
const endedChild = (c: Child | undefined) => !!c && c.state?.status === 1;

// The commands as a client of `minor` is offered them.
function commandsFor(commands: Command[], minor: number): Command[] {
  if (minor >= TEXT_MINOR || !commands.some((x) => TEXT_ACTIONS.has(x.action))) return commands;
  return commands.map((x) => {
    if (!TEXT_ACTIONS.has(x.action)) return x;
    const y = clone(CommandSchema, x);
    y.action = "";
    y.setting = "";
    y.atComputer = true;
    return y;
  });
}

function minorOf(e: SessionEvent): number {
  const b = e.body;
  let minor = EVENT_MINOR[b.case ?? ""] ?? 0;
  if (b.case === "appended") for (const x of b.value.entries) minor = Math.max(minor, ENTRY_MINOR[x.kind.case ?? ""] ?? 0);
  return minor;
}

export interface SessionChange {
  kind: "new" | "resync" | "events" | "ended";
  instance: string;
  session: string;
  state: SessionState;
  events?: SessionEvent[];
  reason?: number;
  replacedBy?: string;
  // New or resync: the newest notice already pushed, as the adapter kept it
  // (local Pushed), so a pircd that restarts pushes a notice once.
  pushed?: bigint;
  // Events: the entries appended (these objects, in `events`) that pircd
  // held already (an adapter may send an entry again), which are not new.
  repeated?: Set<Entry>;
}

/** An adapter's connection to pircd at local version 4. */
export interface AdapterLink {
  readonly instance: string;
  /** The local version the adapter connected at; 4 when unset. */
  readonly version?: number;
  send(kind: PircdFrameKind): void;
}

/** What the model needs of a channel (channel.ts's Channel). */
export interface ModelChannel {
  readonly state: string;
  readonly client: { signingKey: Uint8Array } | undefined;
  sendV2(key: string, f: HostFrame, change?: boolean, covered?: boolean): boolean;
  // A session whole, made when its turn comes (Channel.sendWhole); sent
  // at once where there is no queue.
  sendWhole?(key: string, make: () => HostFrame[]): boolean;
  close(code: number): void;
}

export interface ModelOptions {
  pircdVersion: string;
  // The computer as clients see it (computer.proto), made afresh.
  computer: () => Computer;
  // A client's computer request (launch, check a folder, past sessions,
  // resume): its reply, or a rejection.
  computerRequest?: (r: ComputerRequest, client: string) => Promise<ComputerReply | Rejection>;
  log: (line: string) => void;
  // A session's command, accepted by its agent.
  accepted?: (instance: string, session: string, cmd: SessionCommand) => void;
  // The most bytes a client's frame may take where they go (a self-hosted
  // relay's smallest frame); a frame then has room within it.
  frameBytes?: () => number;
  // The most a session's snapshot takes in all where nothing paces its
  // parts (a self-hosted relay, which closes a client that has more than a
  // few frames queued): its latest entries within it, the rest an Older away.
  snapshotBytes?: () => number | undefined;
  // The adapters' manifests changed (one connected, said which agent it
  // runs, or went): the computer is made again.
  agentsChanged?: () => void;
  // Starts an agent's catalogue (Manifest.catalogue_command) to list its
  // past sessions while none of its sessions runs; false if it has none.
  catalogue?: (agent: string) => boolean;
  // Lists an agent's saved sessions with none of its adapters connected,
  // by reading them itself; undefined where it cannot, for that agent.
  listSaved?: (list: ListPastSessions) => Promise<PastSessions | Rejection> | undefined;
  // Where uploads are written as their parts come, and the bytes free on
  // its disk; by default under the attachments' directory (attachments.ts).
  uploadsDir?: () => string;
  diskFree?: (dir: string) => number;
  // Reads a piece of a file (reading.ts).
  filePiece?: typeof filePiece;
  // What happens to a session, for today's clients (derive.ts): it came
  // (new), the adapter sent it whole again (resync), its events (with the
  // state after them), it ended.
  onSession?: (e: SessionChange) => void;
  epoch?: string;
  now?: () => number;
  // The ErrorCode a channel is closed with for a frame out of place.
  invalidCode: number;
  // How far the person has read each session (SessionInfo.read_at); unset,
  // pircd keeps no read marks and refuses Read, 8.
  reads?: ReadMarks;
}

interface Window {
  seq: bigint;
  event: SessionEvent;
  size: number;
}

interface Held {
  key: string;
  instance: string;
  session: string;
  adapter: AdapterLink;
  state: SessionState;
  seq: bigint;
  // The window holds the events after base; a client at base or later is
  // caught up from it.
  base: bigint;
  // The seq of the adapter's latest snapshot after the first: a position
  // before it is answered with reason 5.
  reset: bigint;
  window: Window[];
  windowBytes: number;
  // The bytes and count of entries held, to trim only when over.
  heldBytes: number;
  // Requests closed lately, and answers with the agent by request.
  closed: Set<string>;
  answering: Map<string, bigint>;
  // What its info says it is doing, when that last changed, and the change
  // waiting for DOING_MS to pass.
  doing?: Doing;
  doingAt?: number;
  doingTimer?: NodeJS.Timeout;
}

interface Sub {
  expanded: Set<string>;
  // The last Snapshot of reason 6, and the one waiting to follow it: the
  // session's events wait meanwhile, and it covers them.
  newerAt?: number;
  newer?: NodeJS.Timeout;
}

interface Client {
  ch: ModelChannel;
  name: string;
  keyHex: string;
  minor: number;
  subs: Map<string, Sub>;
  // Sessions unsubscribed whose changes may still be on their way: a
  // subscribe to one comes whole, as to one subscribed.
  left: Set<string>;
  // The reason of each snapshot waiting its turn, decided when it is made:
  // one that says pircd cannot place the client's position (2, 4, 5)
  // stays over a later one that could.
  reasons: Map<string, number>;
}

// Where a command's reply goes: a SessionReply from the adapter, or
// pircd's own Rejection.
type Waiter = (r: SessionReply | Rejection) => void;

/** Who sent a command: its device's signing key and name, and where the reply goes. */
export interface Sender {
  key: Uint8Array;
  name: string;
  done: Waiter;
}

interface Pending {
  held: Held;
  // The link it went to: only that one answers it.
  adapter: AdapterLink;
  // Its id with the adapter.
  id: bigint;
  waiters: Waiter[];
  dedupe?: string;
  answer?: string;
  uploads?: string[];
  // What was asked, and by whom, for the session in its place: an agent
  // that refuses it as gone, once another session has taken its place,
  // did not run it.
  cmd: SessionCommand;
  from: Sender;
}

interface Upload {
  // Its own directory, the bytes so far in `.part`; open while parts come.
  dir: string;
  fd: number | undefined;
  // A prompt naming it is with the adapter: it stays until that settles.
  prompting?: boolean;
  received: number;
  size: number;
  name: string;
  mediaType: string;
  done: boolean;
  at: number;
}

const diskFree = (dir: string) => {
  const s = statfsSync(dir);
  return s.bavail * s.bsize;
};
const mib = (n: number) => `${Math.floor(n / (1 << 20))} MiB`;

const keyOf = (instance: string, session: string) => `${instance}\n${session}`;
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");

/** A client's name on the channel: the first 8 bytes of its device's signing key, in hex. */
export function clientName(signingKey: Uint8Array): string {
  return hex(signingKey.subarray(0, 8));
}

type HostBody = MessageInitShape<typeof HostFrameSchema>["body"];
type ReplyResult = NonNullable<Extract<HostBody, { case: "reply" }>["value"]["result"]>;

function host(body: HostBody): HostFrame {
  return create(HostFrameSchema, { body });
}

function rejection(code: number, message: string): Rejection {
  return create(RejectionSchema, { code, message });
}

// How long a replaced session's agent may still answer what it was asked.
const REPLACED_ANSWER_MS = 5000;

export class ModelHost {
  readonly epoch: string;
  private readonly sessions = new Map<string, Held>();
  // Sessions ended, with the seq they ended at: one that comes back
  // numbers on from there, so a client's old position is never taken as
  // one of its new life.
  private readonly ended = new Map<string, bigint>();
  // An ended session's key, to the session that took its place.
  private readonly replaced = new Map<string, string>();
  private readonly clients = new Map<ModelChannel, Client>();
  private readonly adapters = new Map<string, AdapterLink>();
  // Every link of an instance open now; `adapters` has its latest.
  private readonly links = new Map<string, Set<AdapterLink>>();
  // Snapshots in parts, until their last, by the link sending them and
  // the session: its state so far and the pushed number it gave.
  private readonly partial = new Map<AdapterLink, Map<string, { state: SessionState; pushed: bigint }>>();
  private readonly gone = new Map<string, NodeJS.Timeout>();
  // A link that came back: the sessions of its instance it does not send
  // again within the grace ended while it was down.
  private readonly confirming = new Map<AdapterLink, NodeJS.Timeout>();
  private readonly pending = new Map<bigint, Pending>();
  private readonly history = new Map<bigint, { c?: Client; clientSeq: bigint; key: string; adapter: AdapterLink; done?: (p: Page | undefined) => void }>();
  private readonly replies = new Map<string, { reply: SessionReply; at: number }>();
  private readonly waiting = new Map<string, Pending>();
  private readonly uploads = new Map<string, Upload>();
  // Drops idle uploads while any is held; and whether this process swept
  // what an earlier one left.
  private uploadTimer: NodeJS.Timeout | undefined;
  private uploadsSwept = false;
  // Files being read now (file).
  private reading = 0;
  private readonly manifests = new Map<AdapterLink, Manifest>();
  private readonly past = new Map<bigint, { adapter: AdapterLink; agent: string; done: (r: PastSessions | Rejection) => void }>();
  // Past-session lists waiting for an agent's catalogue to connect.
  private readonly cataloguing = new Map<string, { list: ListPastSessions; done: (r: PastSessions | Rejection) => void; timer: NodeJS.Timeout }[]>();
  // Ids for the adapters, from pircd's start in milliseconds times 65,536:
  // a late reply to the pircd before never matches one of this one.
  private nextId = BigInt(Date.now()) << 16n;
  private readonly now: () => number;

  constructor(private readonly o: ModelOptions) {
    this.epoch = o.epoch ?? randomBytes(8).toString("hex");
    this.now = o.now ?? Date.now;
  }

  // --- Adapters -----------------------------------------------------------

  /** An adapter greeted at version 4: its instance's sessions stay. */
  adapterConnected(a: AdapterLink): void {
    this.adapters.set(a.instance, a);
    this.links.set(a.instance, (this.links.get(a.instance) ?? new Set()).add(a));
    clearTimeout(this.gone.get(a.instance));
    this.gone.delete(a.instance);
    if (![...this.sessions.values()].some((h) => h.instance === a.instance)) return;
    const t = setTimeout(() => {
      this.confirming.delete(a);
      if (this.adapters.get(a.instance) !== a) return;
      const open = this.links.get(a.instance);
      for (const h of [...this.sessions.values()]) if (h.instance === a.instance && h.adapter !== a && !open?.has(h.adapter) && !this.coming(h)) this.end(h, 0, "");
    }, ADAPTER_GRACE_MS);
    t.unref?.();
    this.confirming.set(a, t);
  }

  /** An adapter's connection closed: its sessions go unless its instance connects again soon. */
  adapterClosed(a: AdapterLink): void {
    // What went to this link is settled even when its instance connected
    // again first (a reload): the new link never answers it.
    clearTimeout(this.confirming.get(a));
    this.confirming.delete(a);
    if (this.manifests.delete(a)) this.o.agentsChanged?.();
    // A snapshot in parts it did not finish is no one's.
    this.partial.delete(a);
    for (const [id, q] of this.past) {
      if (q.adapter !== a) continue;
      this.past.delete(id);
      q.done(rejection(GONE, "the agent's adapter went before answering"));
    }
    // The session may live on (a reload): sent again, they go to its next
    // link, and end() answers them GONE if it does not.
    for (const [id, p] of this.pending) {
      if (p.adapter !== a) continue;
      this.pending.delete(id);
      this.settle(p, create(SessionReplySchema, { body: { case: "rejection", value: rejection(BUSY, "the session's agent is reconnecting: send it again in a moment") } }), false);
    }
    for (const [id, q] of this.history) {
      if (q.adapter !== a) continue;
      this.history.delete(id);
      if (q.done) q.done(undefined);
      else if (q.c) this.reject(q.c, q.clientSeq, q.key, BUSY, "the session's agent is reconnecting: ask again in a moment");
    }
    const open = this.links.get(a.instance);
    open?.delete(a);
    if (!open?.size) this.links.delete(a.instance);
    // Another link of the instance still open (two at once, a reload):
    // it is the instance's now, and what this one held goes after the
    // grace unless a snapshot moved it there.
    const other = open?.size ? [...open].at(-1) : undefined;
    if (other) {
      if (this.adapters.get(a.instance) === a) this.adapters.set(a.instance, other);
      const t = setTimeout(() => {
        for (const h of [...this.sessions.values()]) if (h.adapter === a && !this.coming(h)) this.end(h, 0, "");
      }, ADAPTER_GRACE_MS);
      t.unref?.();
      return;
    }
    if (this.adapters.get(a.instance) !== a) return;
    this.adapters.delete(a.instance);
    const t = setTimeout(() => {
      this.gone.delete(a.instance);
      if (this.adapters.has(a.instance)) return;
      for (const h of [...this.sessions.values()]) if (h.instance === a.instance) this.end(h, 0, "");
    }, ADAPTER_GRACE_MS);
    t.unref?.();
    this.gone.set(a.instance, t);
  }

  /** A local frame of version 4 from an adapter. */
  adapterFrame(a: AdapterLink, f: PiFrame): void {
    const k = f.kind;
    switch (k.case) {
      case "manifest": {
        this.manifests.set(a, k.value);
        this.o.agentsChanged?.();
        const id = k.value.agent?.id ?? "";
        const waiting = this.cataloguing.get(id);
        if (waiting) {
          this.cataloguing.delete(id);
          for (const w of waiting) {
            clearTimeout(w.timer);
            this.askPast(a, w.list, w.done);
          }
        }
        return;
      }
      case "pastSessionsReply": {
        const q = this.past.get(k.value.id);
        if (!q || q.adapter !== a) return;
        this.past.delete(k.value.id);
        const r = k.value.result;
        if (r.case === "rejected") return q.done(r.value);
        const out = r.case === "sessions" ? clone(PastSessionsSchema, r.value) : create(PastSessionsSchema);
        out.agent = q.agent;
        return q.done(out);
      }
      case "snapshot": {
        const key = keyOf(a.instance, k.value.sessionId);
        const part = k.value.state;
        if (!part) return this.o.log(`adapter ${a.instance}: a snapshot of ${k.value.sessionId} with no state`);
        const mine = this.partial.get(a) ?? new Map<string, { state: SessionState; pushed: bigint }>();
        let held = mine.get(key);
        if (held) held.state.entries.push(...part.entries);
        else held = { state: part, pushed: 0n };
        if (k.value.pushed) held.pushed = k.value.pushed;
        if (k.value.more) {
          mine.set(key, held);
          return void this.partial.set(a, mine);
        }
        mine.delete(key);
        if (!mine.size) this.partial.delete(a);
        return this.snapshot(a, k.value.sessionId, held.state, held.pushed);
      }
      case "events": {
        const h = this.sessions.get(keyOf(a.instance, k.value.sessionId));
        if (!h || h.adapter !== a) return this.o.log(`adapter ${a.instance}: events of ${k.value.sessionId} before its snapshot`);
        return this.events(h, k.value.events);
      }
      case "commandReply": {
        const p = this.pending.get(k.value.id);
        if (!p || p.adapter !== a) return;
        this.pending.delete(k.value.id);
        const reply = k.value.reply ?? (create(SessionReplySchema, { body: { case: "accepted", value: {} } }));
        // Refused as gone by an agent whose session another has taken the
        // place of: it was not run, and goes to that one.
        const n = reply.body.case === "rejection" && reply.body.value.code === GONE && !this.sessions.has(p.held.key) ? this.successor(p.held.key) : undefined;
        if (n) {
          const waiters = p.waiters;
          p.waiters = [];
          this.settle(p, reply, true);
          return this.run(n, p.cmd, { ...p.from, done: (r) => { for (const w of waiters.slice(1)) w(r); p.from.done(r); } });
        }
        return this.settle(p, reply, true);
      }
      case "historyPage": {
        const q = this.history.get(k.value.id);
        if (!q || q.adapter !== a) return;
        this.history.delete(k.value.id);
        const page = k.value.page ?? { $typeName: "pirc.v2alpha1.Page", upto: "", entries: [], more: false };
        if (q.done) return q.done(page.entries.length ? page : undefined);
        if (!q.c) return;
        // No entries: the adapter does not hold `upto` (an earlier run's).
        if (!page.entries.length) return this.reject(q.c, q.clientSeq, q.key, GONE, "the agent no longer has that entry");
        return this.reply(q.c, q.clientSeq, q.key, { case: "older", value: this.fit(page) });
      }
    }
  }

  private snapshot(a: AdapterLink, sessionId: string, state: SessionState, pushed = 0n): void {
    const key = keyOf(a.instance, sessionId);
    const doing = doingOf(state);
    this.stamp(sessionId, state.info, doing);
    let h = this.sessions.get(key);
    if (!h) {
      const from = (this.ended.get(key) ?? -1n) + 1n;
      h = { key, instance: a.instance, session: sessionId, adapter: a, state, seq: from, base: from, reset: from, window: [], windowBytes: 0, heldBytes: 0, closed: new Set(), answering: new Map(), doing, doingAt: this.now() };
      this.sessions.set(key, h);
      this.ended.delete(key);
      this.trim(h, true);
      for (const c of this.live()) this.entry(c, h);
      this.o.onSession?.({ kind: "new", instance: h.instance, session: h.session, state: h.state, pushed });
      return;
    }
    // Taken over by another link: what went to the one before for it is
    // answered there no more.
    if (h.adapter !== a) {
      for (const [id, p] of this.pending) {
        if (p.held !== h || p.adapter !== h.adapter) continue;
        this.pending.delete(id);
        this.settle(p, create(SessionReplySchema, { body: { case: "rejection", value: rejection(BUSY, "the session's agent reconnected: send it again") } }), false);
      }
      for (const [id, q] of this.history) {
        if (q.key !== h.key || q.adapter !== h.adapter) continue;
        this.history.delete(id);
        if (q.done) q.done(undefined);
        else if (q.c) this.reject(q.c, q.clientSeq, q.key, BUSY, "the session's agent reconnected: ask again");
      }
    }
    h.adapter = a;
    h.doing = doing;
    h.doingAt = this.now();
    clearTimeout(h.doingTimer);
    h.doingTimer = undefined;
    const infoChanged = !equals(SessionInfoSchema, h.state.info ?? create(SessionInfoSchema), state.info ?? create(SessionInfoSchema));
    h.state = state;
    h.seq++;
    h.base = h.seq;
    h.reset = h.seq;
    h.window = [];
    h.windowBytes = 0;
    this.trim(h, true);
    // An answer the agent took, or one gone with a link, holds nothing up now.
    for (const [id, cmd] of [...h.answering]) if (!this.pending.has(cmd) || !state.requests.some((r) => r.id === id)) h.answering.delete(id);
    for (const c of this.live()) {
      if (infoChanged) this.entry(c, h);
      if (c.subs.has(key)) this.whole(c, h, ADAPTER);
    }
    this.o.onSession?.({ kind: "resync", instance: h.instance, session: h.session, state: h.state, pushed });
  }

  // pircd's copy kept to the latest of each path (HELD_ENTRIES,
  // HELD_BYTES); the rest is the adapter's, an Older away. Done when what
  // is held is over what the session's path alone may keep, or always.
  private trim(h: Held, always = false): void {
    const s = h.state;
    if (always) h.heldBytes = s.entries.reduce((n, e) => n + sizeOf(e), 0);
    const children = Object.keys(s.childLeaves).length;
    if (!always && s.entries.length <= HELD_ENTRIES + children * CHILD_HELD_ENTRIES && h.heldBytes <= HELD_BYTES + children * CHILD_HELD_BYTES) return;
    trimLog(s, HELD_BYTES, HELD_ENTRIES, CHILD_HELD_BYTES, CHILD_HELD_ENTRIES);
    h.heldBytes = s.entries.reduce((n, e) => n + sizeOf(e), 0);
  }

  private events(h: Held, events: SessionEvent[]): void {
    const numbered: Window[] = [];
    let info = false;
    let ended: SessionEvent["body"] | undefined;
    let repeated: Set<Entry> | undefined;
    for (const e of events) {
      const b = e.body;
      if (b.case === "info") this.stamp(h.session, b.value, this.doingNow(h, b.value));
      h.seq++;
      if (b.case === "appended") {
        for (const x of b.value.entries) {
          if (findEntry(h.state, x.id)) (repeated ??= new Set()).add(x);
          else h.heldBytes += sizeOf(x);
        }
      }
      applyEvent(h.state, e, { allChildren: true });
      // A request asked again (a new revision) takes a new answer.
      if (b.case === "request") h.answering.delete(b.value.id);
      if (b.case === "requestClosed") {
        h.answering.delete(b.value.requestId);
        h.closed.add(b.value.requestId);
        if (h.closed.size > CLOSED_KEPT) h.closed.delete(h.closed.values().next().value!);
      }
      if (b.case === "info") info = true;
      if (b.case === "ended") ended = b;
      const w = { seq: h.seq, event: e, size: toBinary(SessionEventSchema, e).length };
      numbered.push(w);
      h.window.push(w);
      h.windowBytes += w.size;
    }
    while (h.window.length > WINDOW_EVENTS_MAX || (h.window.length > 1 && h.windowBytes > WINDOW_BYTES_MAX) || (h.window.length > WINDOW_EVENTS && h.windowBytes - h.window[0]!.size >= WINDOW_BYTES)) {
      const w = h.window.shift()!;
      h.windowBytes -= w.size;
      h.base = w.seq;
    }
    this.trim(h);
    // An event over a frame (many entries at once) goes as the session
    // whole, and a position before it can be caught up only so.
    const big = numbered.some((w) => w.size > this.room());
    if (big) {
      h.window = [];
      h.windowBytes = 0;
      h.base = h.seq;
      h.reset = h.seq;
    }
    for (const c of this.live()) {
      const sub = c.subs.get(h.key);
      if (sub && big) this.whole(c, h, ADAPTER);
      else if (sub) this.changes(c, h, sub, numbered);
      if (info && !ended) this.entry(c, h);
    }
    this.o.onSession?.({ kind: "events", instance: h.instance, session: h.session, state: h.state, events, repeated });
    if (ended?.case === "ended") this.end(h, ended.value.reason, ended.value.replacedBy);
    else this.doingCheck(h);
  }

  // What the session is doing, told in its info when it changes, at most
  // every DOING_MS: a change sooner waits, and the latest goes then.
  private doingCheck(h: Held): void {
    if (h.doingTimer) return;
    const doing = doingOf(h.state);
    if (sameDoing(doing, h.doing)) return;
    const wait = this.doingWait(h, doing, h.state.info);
    if (wait <= 0) return this.doingSend(h);
    h.doingTimer = setTimeout(() => {
      h.doingTimer = undefined;
      if (this.sessions.get(h.key) === h) this.doingSend(h);
    }, wait);
    h.doingTimer.unref?.();
  }

  // How long a change to `doing` waits: none once DOING_MS has passed, nor
  // for a session no longer working to say it does nothing.
  private doingWait(h: Held, doing: Doing | undefined, info: SessionInfo | undefined): number {
    if (!doing && info?.state?.status !== 2) return 0;
    return (h.doingAt ?? 0) + DOING_MS - this.now();
  }

  // What an info from the adapter says the session is doing: the change
  // waiting, when it may go now, else what was told before.
  private doingNow(h: Held, info: SessionInfo): Doing | undefined {
    const doing = doingOf(h.state);
    if (sameDoing(doing, h.doing) || this.doingWait(h, doing, info) > 0) return h.doing;
    h.doing = doing;
    h.doingAt = this.now();
    return doing;
  }

  private doingSend(h: Held): void {
    const doing = doingOf(h.state);
    if (!h.state.info || sameDoing(doing, h.doing)) return;
    h.doing = doing;
    h.doingAt = this.now();
    const info = clone(SessionInfoSchema, h.state.info);
    info.doing = doing;
    this.events(h, [create(SessionEventSchema, { body: { case: "info", value: info } })]);
  }

  // A session ends: every client is told, and sends to it are refused.
  private end(h: Held, reason: number, replacedBy: string): void {
    this.sessions.delete(h.key);
    // The session in its place: of the same instance most often; an agent
    // that runs one adapter per session (Antigravity's) has it in another.
    let to = replacedBy ? h.instance : "";
    if (replacedBy && ![...this.sessions.values()].some((x) => x.instance === h.instance && x.session === replacedBy)) {
      to = [...this.sessions.values()].find((x) => x.session === replacedBy)?.instance ?? h.instance;
    }
    clearTimeout(h.doingTimer);
    this.o.onSession?.({ kind: "ended", instance: h.instance, session: h.session, state: h.state, reason, replacedBy });
    this.ended.set(h.key, h.seq);
    if (this.ended.size > ENDED_KEPT) this.ended.delete(this.ended.keys().next().value!);
    if (replacedBy) {
      this.replaced.set(h.key, replacedBy);
      if (this.replaced.size > ENDED_KEPT) this.replaced.delete(this.replaced.keys().next().value!);
    }
    for (const c of this.live()) {
      c.subs.delete(h.key);
      c.left.delete(h.key);
      c.reasons.delete(h.key);
      c.ch.sendV2(h.key, host({ case: "gone", value: { ref: { instance: h.instance, session: h.session }, reason, replacedBy: replacedBy ? { instance: to, session: replacedBy } : undefined } }));
    }
    // Replaced, its agent still answers what it was asked (the request that
    // replaced it, most often), for a while; ended, nothing more comes.
    const gone = (id: bigint, p: Pending) => {
      if (this.pending.get(id) !== p) return;
      this.pending.delete(id);
      this.settle(p, create(SessionReplySchema, { body: { case: "rejection", value: rejection(GONE, "the session has ended") } }), false);
    };
    for (const [id, p] of this.pending) {
      if (p.held !== h) continue;
      if (replacedBy) setTimeout(() => gone(id, p), REPLACED_ANSWER_MS).unref?.();
      else gone(id, p);
    }
    for (const [id, q] of this.history) {
      if (q.key !== h.key) continue;
      this.history.delete(id);
      if (q.done) q.done(undefined);
      else if (q.c) this.reject(q.c, q.clientSeq, q.key, GONE, "the session has ended");
    }
  }

  /**
   * The page of a session's path up to `upto`, which pircd does not hold,
   * from its adapter (for today's clients' history, derive.ts); undefined
   * if none came.
   */
  older(instance: string, session: string, upto: string, limit: number): Promise<Page | undefined> {
    const h = this.sessions.get(keyOf(instance, session));
    // Its link closed (a reload's gap): none to ask, and no waiting.
    if (!h || !this.linked(h)) return Promise.resolve(undefined);
    const id = ++this.nextId;
    return new Promise((done) => {
      const t = setTimeout(() => {
        if (this.history.delete(id)) done(undefined);
      }, HISTORY_WAIT_MS);
      t.unref?.();
      this.history.set(id, { clientSeq: 0n, key: h.key, adapter: h.adapter, done: (p) => (clearTimeout(t), done(p)) });
      h.adapter.send({ case: "historyRequest", value: { id, sessionId: session, upto, limit } });
    });
  }

  // A page cut to its latest entries that fit a frame (at least one): the
  // client asks again for the rest.
  private fit(p: Page): Page {
    let size = 0;
    let from = p.entries.length;
    while (from > 0 && (from === p.entries.length || size + sizeOf(p.entries[from - 1]!) + 6 <= this.room())) size += sizeOf(p.entries[--from]!) + 6;
    if (!from) return p;
    return { ...p, entries: p.entries.slice(from), more: true };
  }

  // The most a frame to a client takes here.
  private room(): number {
    const max = this.o.frameBytes?.();
    return max === undefined ? FRAME_ROOM : Math.max(64 * 1024, Math.min(FRAME_ROOM, max - FRAME_SPARE));
  }

  // Whether an open link of the session's instance is part way through
  // sending it whole.
  private coming(h: Held): boolean {
    for (const l of this.links.get(h.instance) ?? []) if (this.partial.get(l)?.has(h.key)) return true;
    return false;
  }

  // Whether the link a session is on is open.
  private linked(h: Held): boolean {
    return this.links.get(h.instance)?.has(h.adapter) === true;
  }

  /** A session's state as pircd holds it. */
  state(instance: string, session: string): SessionState | undefined {
    return this.sessions.get(keyOf(instance, session))?.state;
  }

  /** Every session held. */
  held(): { instance: string; session: string; state: SessionState }[] {
    return [...this.sessions.values()].map((h) => ({ instance: h.instance, session: h.session, state: h.state }));
  }

  /** The manifests of the adapters connected, each once. */
  agents(): Manifest[] {
    return [...this.manifests.values()];
  }

  /** The manifest of an agent instance's adapter, while it is connected. */
  manifestOf(instance: string): Manifest | undefined {
    const a = this.adapters.get(instance);
    return a ? this.manifests.get(a) : undefined;
  }

  /** Whether one of this agent's adapters is connected now. */
  running(agent: string): boolean {
    for (const m of this.manifests.values()) if (m.agent?.id === agent) return true;
    return false;
  }

  /**
   * An agent's past sessions: asked of one of its adapters, or of its
   * catalogue, started for it, when none is connected.
   */
  pastSessions(list: ListPastSessions): Promise<PastSessions | Rejection> {
    return new Promise((done) => {
      for (const [a, m] of this.manifests) if (m.agent?.id === list.agent && this.adapters.get(a.instance) === a) return this.askPast(a, list, done);
      const saved = this.o.listSaved?.(list);
      if (saved) return void saved.then(done);
      if (!this.o.catalogue?.(list.agent)) return done(rejection(NOT_OFFERED, `${list.agent}'s past sessions are listed only while one of its sessions runs`));
      const timer = setTimeout(() => {
        const w = this.cataloguing.get(list.agent);
        const at = w?.findIndex((x) => x.timer === timer) ?? -1;
        if (at >= 0) w!.splice(at, 1);
        done(rejection(INVALID, `${list.agent}'s catalogue did not answer`));
      }, CATALOGUE_MS);
      timer.unref?.();
      const w = this.cataloguing.get(list.agent) ?? [];
      w.push({ list, done, timer });
      this.cataloguing.set(list.agent, w);
    });
  }

  private askPast(a: AdapterLink, list: ListPastSessions, done: (r: PastSessions | Rejection) => void): void {
    const id = ++this.nextId;
    this.past.set(id, { adapter: a, agent: list.agent, done });
    a.send({ case: "pastSessionsRequest", value: { id, list } });
  }

  // --- Frames for clients ---------------------------------------------------

  private live(): Client[] {
    const out: Client[] = [];
    for (const [ch, c] of this.clients) {
      if (ch.state === "closed") this.clients.delete(ch);
      else out.push(c);
    }
    return out;
  }

  private entry(c: Client, h: Held): void {
    c.ch.sendV2(h.key, host({ case: "session", value: { ref: { instance: h.instance, session: h.session }, info: h.state.info } }));
  }

  // Whether an event goes to a subscriber: a child's Appended and Moved
  // only once it expanded that child.
  private shown(sub: Sub, e: SessionEvent): boolean {
    const b = e.body;
    if (b.case === "appended" || b.case === "moved") return !b.value.childId || sub.expanded.has(b.value.childId);
    return true;
  }

  // What of a numbered event a subscriber is sent: the event, or, for a
  // child's Appended it is not shown that carries Live, that Live alone
  // (Live goes to every subscriber); nothing for the rest.
  private sent(sub: Sub, w: Window): { event: SessionEvent; size: number } | undefined {
    if (this.shown(sub, w.event)) return w;
    const b = w.event.body;
    if (b.case !== "appended" || !b.value.live) return undefined;
    const event = create(SessionEventSchema, { body: { case: "live", value: b.value.live } });
    return { event, size: toBinary(SessionEventSchema, event).length };
  }

  // The session whole for a subscriber, made when its turn comes: its
  // subscription then, if it still has one.
  private whole(c: Client, h: Held, reason: number): void {
    const was = c.reasons.get(h.key);
    if (was === undefined || !UNPLACED.has(was) || UNPLACED.has(reason)) c.reasons.set(h.key, reason);
    // The session as held then: one that ended and came back is the new one.
    const make = () => {
      const sub = c.subs.get(h.key);
      const now = this.sessions.get(h.key);
      const r = c.reasons.get(h.key) ?? reason;
      c.reasons.delete(h.key);
      return sub && now ? this.snapshotFrames(now, sub, r, c.minor) : [];
    };
    if (c.ch.sendWhole) c.ch.sendWhole(h.key, make);
    else for (const f of make()) c.ch.sendV2(h.key, f);
  }

  // Numbered events for a subscriber: as changes, or, when one is of a
  // later minor than the client knows, the session whole, at most every
  // NEWER_MS, the events between waiting for it.
  private changes(c: Client, h: Held, sub: Sub, numbered: Window[]): void {
    if (sub.newer) return;
    if (!numbered.some((w) => { const x = this.sent(sub, w); return x && minorOf(x.event) > c.minor; })) {
      for (const f of this.changeFrames(h, sub, numbered, c.minor)) c.ch.sendV2(h.key, f, true);
      return;
    }
    const whole = () => {
      sub.newer = undefined;
      const now = this.sessions.get(h.key);
      if (now !== h || c.subs.get(h.key) !== sub || !this.clients.has(c.ch)) return;
      sub.newerAt = this.now();
      this.whole(c, h, NEWER);
    };
    const wait = sub.newerAt === undefined ? 0 : sub.newerAt + NEWER_MS - this.now();
    if (wait <= 0) return whole();
    sub.newer = setTimeout(whole, wait);
    sub.newer.unref?.();
  }

  // Changes frames for numbered events: each frame's seq is its last
  // event's, the events a subscriber is not shown counted but left out.
  private changeFrames(h: Held, sub: Sub, numbered: Window[], minor: number): HostFrame[] {
    const out: HostFrame[] = [];
    let events: SessionEvent[] = [];
    let size = 0;
    let seq = 0n;
    const flush = () => {
      if (events.length) out.push(host({ case: "changes", value: { ref: { instance: h.instance, session: h.session }, seq, events } }));
      events = [];
      size = 0;
    };
    for (const w of numbered) {
      const x = this.sent(sub, w);
      if (!x) {
        if (events.length) seq = w.seq;
        continue;
      }
      if (events.length && size + x.size > this.room()) flush();
      const b = x.event.body;
      events.push(b.case === "commands" && minor < TEXT_MINOR
        ? create(SessionEventSchema, { body: { case: "commands", value: { commands: commandsFor(b.value.commands, minor) } } })
        : b.case === "child" && minor < ENDED_MINOR && endedChild(b.value)
          ? create(SessionEventSchema, { body: { case: "childRemoved", value: { childId: b.value.id } } })
          : x.event);
      size += x.size;
      seq = w.seq;
    }
    flush();
    return out;
  }

  // The session whole for a subscriber, its expanded children's logs with
  // it, cut into parts when over a frame.
  private snapshotFrames(h: Held, sub: Sub, reason: number, minor: number): HostFrame[] {
    const ref = { instance: h.instance, session: h.session };
    const state = clone(SessionStateSchema, h.state);
    if (state.commands) state.commands.commands = commandsFor(state.commands.commands, minor);
    if (minor < ENDED_MINOR) state.children = state.children.filter((c) => !endedChild(c));
    // Each expanded child's log, an empty leaf for a child with none yet:
    // the client keeps holding it.
    state.childLeaves = {};
    for (const id of sub.expanded) {
      if (id in h.state.childLeaves) state.childLeaves[id] = h.state.childLeaves[id]!;
      else if (h.state.children.some((x) => x.id === id)) state.childLeaves[id] = "";
    }
    state.entries = state.entries.filter((e) => !e.childId || e.childId in state.childLeaves);
    const most = this.o.snapshotBytes?.();
    if (most !== undefined) {
      const children = Object.keys(state.childLeaves).length;
      trimLog(state, Math.floor(most / 2), HELD_ENTRIES, Math.floor(most / 2 / Math.max(1, children)), CHILD_HELD_ENTRIES);
    }
    const frame = (s: SessionState, more: boolean) => host({ case: "snapshot", value: { ref, epoch: this.epoch, seq: h.seq, reason, state: s, more } });
    if (toBinary(HostFrameSchema, frame(state, false)).length <= this.room()) return [frame(state, false)];
    // Parts: the first with everything but the entries, then the entries,
    // each part's as many as fit.
    const all = state.entries;
    const first = clone(SessionStateSchema, state);
    first.entries = [];
    const parts: SessionState[] = [first];
    let cur = first;
    let size = toBinary(SessionStateSchema, first).length;
    for (const e of all) {
      const n = sizeOf(e) + 6;
      // The first part may hold none: what it carries besides is large.
      if (size + n > this.room() && (cur === first || cur.entries.length)) {
        cur = create(SessionStateSchema);
        parts.push(cur);
        size = 0;
      }
      cur.entries.push(e);
      size += n;
    }
    return parts.map((s, i) => frame(s, i < parts.length - 1));
  }

  /** The frames that bring a stale subscriber up to date (channel.ts, Channel.stale). */
  stale(ch: ModelChannel, instance: string, session: string, reason: number): HostFrame[] {
    const c = this.clients.get(ch);
    const h = this.sessions.get(keyOf(instance, session));
    const key = keyOf(instance, session);
    // This snapshot is the one due, of reason 4: no reason waits for another.
    c?.reasons.delete(key);
    const sub = h && c?.subs.get(h.key);
    if (!h || !sub) return [];
    return this.snapshotFrames(h, sub, reason, c!.minor);
  }

  private reply(c: Client, clientSeq: bigint, key: string, result: ReplyResult): void {
    c.ch.sendV2(key, host({ case: "reply", value: { clientSeq, result } }));
  }

  private reject(c: Client, clientSeq: bigint, key: string, code: number, message: string): void {
    this.reply(c, clientSeq, key, { case: "rejected", value: rejection(code, message) });
  }

  // --- Clients --------------------------------------------------------------

  /** A client's v2 frame on a channel (ChannelHost.v2): its hello first. */
  clientFrame(ch: ModelChannel, f: ClientFrame): void {
    if (f.body.case === "hello") return this.hello(ch, f.body.value);
    const c = this.clients.get(ch);
    if (!c || f.body.case !== "send") return ch.close(this.o.invalidCode);
    this.send(c, f.body.value);
  }

  private hello(ch: ModelChannel, h: ClientHello): void {
    if (!h.models.includes(MODEL) || !ch.client) return ch.close(this.o.invalidCode);
    const c: Client = { ch, name: clientName(ch.client.signingKey), keyHex: hex(ch.client.signingKey), minor: h.minor, subs: new Map(), left: new Set(), reasons: new Map() };
    this.clients.set(ch, c);
    ch.sendV2("", host({ case: "welcome", value: { model: MODEL, epoch: this.epoch, pircdVersion: this.o.pircdVersion, minor: MODEL_MINOR, client: c.name } }));
    ch.sendV2("", host({ case: "computer", value: this.o.computer() }));
    for (const s of this.sessions.values()) this.entry(c, s);
    ch.sendV2("", host({ case: "listed", value: {} }));
  }

  /** The computer changed: every v2 client gets it whole. */
  /** A session's notice went to the phones: its adapter keeps the number (local Pushed). */
  pushed(instance: string, session: string, number: bigint): void {
    this.sessions.get(keyOf(instance, session))?.adapter.send({ case: "pushed", value: { sessionId: session, number } });
  }

  computerChanged(): void {
    const comp = this.o.computer();
    for (const c of this.live()) c.ch.sendV2("", host({ case: "computer", value: clone(ComputerSchema, comp) }));
  }

  private send(c: Client, s: Send): void {
    const b = s.body;
    if (b.case === "computer") return this.computer(c, s.clientSeq, b.value);
    if (!b.case || !s.ref) return c.ch.close(this.o.invalidCode);
    const key = keyOf(s.ref.instance, s.ref.session);
    const h = this.sessions.get(key);
    if (b.case === "unsubscribe") {
      if (c.subs.delete(key)) c.left.add(key);
      c.reasons.delete(key);
      return this.reply(c, s.clientSeq, key, { case: "done", value: {} });
    }
    if (!h) {
      // An action on a session another took the place of (a /clear, say)
      // is for the one the list shows in its place now.
      const n = b.case === "command" && b.value.body.case === "action" ? this.successor(key) : undefined;
      if (n && b.case === "command") return this.command(c, s.clientSeq, n, b.value);
      return this.reject(c, s.clientSeq, key, GONE, this.ended.has(key) ? "the session has ended" : "no such session");
    }
    switch (b.case) {
      case "subscribe":
        return this.subscribe(c, s.clientSeq, h, b.value.from);
      case "expand": {
        const sub = c.subs.get(key);
        if (!sub) return this.reject(c, s.clientSeq, key, INVALID, "the session is not subscribed on this channel");
        if (!b.value.on) {
          sub.expanded.delete(b.value.childId);
          return this.reply(c, s.clientSeq, key, { case: "done", value: {} });
        }
        const childId = b.value.childId;
        if (!h.state.children.some((x) => x.id === childId)) return this.reject(c, s.clientSeq, key, INVALID, "no such child");
        sub.expanded.add(childId);
        this.reply(c, s.clientSeq, key, { case: "done", value: {} });
        // The latest of its path that fit a frame; the client asks for the rest (Older).
        const leaf = h.state.childLeaves[childId] ?? "";
        const { entries } = this.fit({ $typeName: "pirc.v2alpha1.Page", upto: leaf, entries: path(h.state, leaf).entries, more: false });
        // A snapshot due covers it: it has the child's log too.
        c.ch.sendV2(key, host({ case: "childLog", value: { ref: s.ref, childId, seq: h.seq, entries, leaf } }), false, true);
        return;
      }
      case "older": {
        const { upto, limit } = b.value;
        if (!upto || limit < 1) return this.reject(c, s.clientSeq, key, INVALID, "an Older names the entry it lacks, and a limit");
        // What pircd holds answers it; else the adapter.
        const held = pageFrom(h.state, upto, limit);
        if (held) return this.reply(c, s.clientSeq, key, { case: "older", value: this.fit(held) });
        if (!this.linked(h)) return this.reject(c, s.clientSeq, key, BUSY, "the session's agent is reconnecting: ask again in a moment");
        const id = ++this.nextId;
        this.history.set(id, { c, clientSeq: s.clientSeq, key, adapter: h.adapter });
        h.adapter.send({ case: "historyRequest", value: { id, sessionId: h.session, upto, limit } });
        return;
      }
      case "command":
        return this.command(c, s.clientSeq, h, b.value);
    }
  }

  private subscribe(c: Client, clientSeq: bigint, h: Held, from: { epoch: string; seq: bigint } | undefined): void {
    const was = c.subs.get(h.key);
    if (!was && c.subs.size >= MAX_SUBSCRIPTIONS) return this.reject(c, clientSeq, h.key, TOO_MANY, `${MAX_SUBSCRIPTIONS} sessions are subscribed on this channel`);
    const again = !!was || c.left.delete(h.key);
    const sub: Sub = { expanded: new Set() };
    c.subs.set(h.key, sub);
    this.reply(c, clientSeq, h.key, { case: "done", value: {} });
    const caught = !!from && from.epoch === this.epoch && from.seq >= h.base && from.seq <= h.seq;
    const reason = !from || !from.epoch ? NEW : from.epoch !== this.epoch ? EPOCH : from.seq > h.seq ? NEW : from.seq < h.reset ? ADAPTER : WINDOW;
    // Subscribed already: changes on their way may be past its position,
    // and would come twice; the session whole covers them, for the reason
    // its position gives.
    if (again) return this.whole(c, h, caught ? NEW : reason);
    if (caught) return this.changes(c, h, sub, h.window.filter((w) => w.seq > from.seq));
    this.whole(c, h, reason);
  }

  private command(c: Client, clientSeq: bigint, h: Held, cmd: SessionCommand): void {
    this.run(h, cmd, {
      key: c.ch.client!.signingKey,
      name: c.name,
      done: (r) => {
        if (c.ch.state === "closed") return;
        if (r.$typeName === "pirc.v2alpha1.Rejection") this.reply(c, clientSeq, h.key, { case: "rejected", value: r });
        else this.reply(c, clientSeq, h.key, { case: "command", value: r });
      },
    });
  }

  /**
   * A command for a session from a client of either protocol (today's
   * clients' through derive.ts): checked, run once per device and
   * idempotency key, the first answer to a request winning; the reply goes
   * to `from.done` once.
   */
  sessionCommand(instance: string, session: string, cmd: SessionCommand, from: Sender): void {
    const key = keyOf(instance, session);
    const h = this.sessions.get(key) ?? (cmd.body.case === "action" ? this.successor(key) : undefined);
    if (!h) return from.done(rejection(GONE, this.ended.has(key) ? "the session has ended" : "no such session"));
    this.run(h, cmd, from);
  }

  /**
   * The live session that took an ended one's place, through any that
   * took its place in turn. Found by its ID: an agent that runs one
   * adapter per session (Antigravity's) has it in another instance, which
   * may have come only after the end.
   */
  private successor(key: string): Held | undefined {
    const seen = new Set<string>();
    for (let k = key; !seen.has(k); ) {
      seen.add(k);
      const to = this.replaced.get(k);
      if (to === undefined) return undefined;
      const instance = k.slice(0, k.indexOf("\n"));
      const live = this.sessions.get(keyOf(instance, to)) ?? [...this.sessions.values()].find((x) => x.session === to);
      if (live) return live;
      const next = [...this.replaced.keys()].find((x) => x.slice(x.indexOf("\n") + 1) === to);
      if (next === undefined) return undefined;
      k = next;
    }
    return undefined;
  }

  private run(h: Held, cmd: SessionCommand, from: Sender): void {
    const asked = { cmd, from };
    const accepted = this.o.accepted;
    if (accepted) {
      const given = cmd;
      const done = from.done;
      from = { ...from, done: (r) => {
        if (r.$typeName !== "pirc.v2alpha1.Rejection" && r.body.case !== "rejection") accepted(h.instance, h.session, given);
        done(r);
      } };
    }
    const keyHex = hex(from.key);
    // A client's key within its session: today's clients' request IDs, which
    // pircd's keys carry, are a session's own, as each pi kept them.
    const dedupe = cmd.idempotencyKey ? `${keyHex}\n${h.key}\n${cmd.idempotencyKey}` : undefined;
    // A command with no key gets one: the adapter keeps replies by it.
    if (!cmd.idempotencyKey && cmd.body.case !== "upload") {
      cmd = clone(SessionCommandSchema, cmd);
      cmd.idempotencyKey = randomBytes(16).toString("hex");
    }
    const no = (code: number, why: string) => from.done(rejection(code, why));
    this.expire();
    if (dedupe) {
      let done = this.replies.get(dedupe);
      // An upload's part answered only while the upload still holds it
      // (not dropped, made room for, restarted): else it is taken afresh.
      if (done && cmd.body.case === "upload") {
        const u = cmd.body.value;
        const held = this.uploads.get(`${keyHex}\n${u.ref}`);
        if (!held || held.received < Number(u.offset) + u.data.length) {
          this.replies.delete(dedupe);
          done = undefined;
        }
      }
      if (done) return from.done(done.reply);
      const p = this.waiting.get(dedupe);
      if (p) return void p.waiters.push(from.done);
    }
    const b = cmd.body;
    // A prompt that reached the agent already (its reply lost with an
    // adapter that restarted): its entry is there, under the same key.
    if (b.case === "prompt" && cmd.idempotencyKey) {
      const e = h.state.entries.find((x) => x.kind.case === "user" && x.kind.value.idempotencyKey === cmd.idempotencyKey && (x.kind.value.client === from.name || x.kind.value.client === ""));
      if (e) {
        for (const a of b.value.attachments) if (a.ref && !this.uploads.get(`${keyHex}\n${a.ref}`)?.prompting) this.dropUpload(`${keyHex}\n${a.ref}`);
        return from.done(create(SessionReplySchema, { body: { case: "accepted", value: { entryId: e.id } } }));
      }
    }
    if (b.case === "upload") return this.upload(keyHex, dedupe, b.value, from.done);
    if (b.case === "read") return this.read(h, b.value.at, from.done);
    if (b.case === "detail" && b.value.part === FILE_PART) return this.file(h, b.value.ref, b.value.offset, from.done);
    // Its link closed and none took it over yet (a reload's grace): the
    // client sends it again, not kept under its key.
    if (!this.linked(h)) return no(BUSY, "the session's agent is reconnecting: send it again in a moment");
    let answer: string | undefined;
    let uploads: string[] | undefined;
    if (b.case === "answer") {
      const a = b.value;
      const req = h.state.requests.find((r) => r.id === a.requestId);
      if (!req) return no(h.closed.has(a.requestId) ? CONFLICT : INVALID, h.closed.has(a.requestId) ? "already answered" : "no such request");
      if (req.atComputer) return no(NOT_OFFERED, "this request is answered at the computer");
      if (a.revision !== req.revision) return no(CONFLICT, "the request changed: answer its new revision");
      if (h.answering.has(a.requestId)) return no(BUSY, "another answer is with the agent: send yours again if the request stays open");
      answer = a.requestId;
    }
    if (b.case === "prompt" && b.value.attachments.some((x) => x.ref || x.path)) {
      // A copy, each file inline or by its path: the client's own stays as
      // it sent it. Only pircd names a path.
      cmd = clone(SessionCommandSchema, cmd);
      const p = cmd.body.value as { attachments: { ref: string; mediaType: string; inline: Uint8Array; path: string }[] };
      const files = (h.adapter.version ?? 4) >= LOCAL_FILES;
      // Together within UPLOAD_MAX: a device's uploads held are.
      let inline = 0;
      uploads = [];
      for (const att of p.attachments) {
        att.path = "";
        if (!att.ref) continue;
        const k = `${keyHex}\n${att.ref}`;
        const u = this.uploads.get(k);
        // Not held (gone after its prompt ran, or with a restart): the
        // adapter answers a key it carried out, and refuses any other.
        if (!u) continue;
        if (!u.done) return no(INVALID, `the upload ${att.ref} is not whole yet`);
        if (u.prompting) return no(BUSY, `a prompt with the upload ${att.ref} is with the agent: send yours again once it is answered`);
        const file = join(u.dir, ".part");
        // A photo goes inline, for the model to see, unless only its path
        // has room; any other file by its path.
        if (files && (!att.mediaType.startsWith("image/") || inline + u.size > INLINE_MAX)) att.path = file;
        else {
          inline += u.size;
          if (inline > INLINE_MAX) return no(INVALID, `this agent's PiRC takes ${INLINE_MAX >> 20} MiB of attachments at most: update it for more`);
          try {
            att.inline = readFileSync(file);
          } catch (e) {
            this.dropUpload(k);
            return no(INVALID, `the upload ${att.ref} is gone: send it again (${e instanceof Error ? e.message : String(e)})`);
          }
        }
        uploads.push(k);
      }
      for (const k of uploads) {
        const u = this.uploads.get(k)!;
        u.prompting = true;
        u.at = this.now();
      }
    }
    const id = ++this.nextId;
    const p: Pending = { held: h, adapter: h.adapter, id, waiters: [from.done], dedupe, answer, uploads, ...asked };
    this.pending.set(id, p);
    if (dedupe) this.waiting.set(dedupe, p);
    if (answer) h.answering.set(answer, id);
    h.adapter.send({ case: "command", value: { id, sessionId: h.session, clientKey: from.key, client: from.name, command: cmd } });
  }

  // --- Read marks -------------------------------------------------------------

  // A session's read mark is its conversation's: the agent's session ID,
  // which a resume keeps, else its ID here.
  private static readKey(session: string, info: SessionInfo | undefined): string {
    return info?.sessionId || session;
  }

  // The info as clients get it: with what the session is doing, and its
  // read mark, one seeded at its latest message (or 1, before one) the
  // first time it is seen.
  private stamp(session: string, info: SessionInfo | undefined, doing: Doing | undefined): void {
    if (!info) return;
    info.doing = doing;
    const reads = this.o.reads;
    if (!reads) return;
    const key = ModelHost.readKey(session, info);
    let at = reads.get(key);
    if (at === undefined) {
      at = info.latest?.at || 1n;
      reads.set(key, at);
    }
    info.readAt = at;
  }

  // Read up to `at`: every session of the conversation told, as an info
  // event, so that each client's list and every channel's copy have it.
  private read(h: Held, at: bigint, done: Waiter): void {
    const reads = this.o.reads;
    if (!reads) return done(rejection(NOT_OFFERED, "this computer keeps no read marks"));
    if (at < 1n) return done(rejection(INVALID, "a read mark is a message's time"));
    const key = ModelHost.readKey(h.session, h.state.info);
    if (reads.set(key, at)) {
      for (const x of [...this.sessions.values()]) {
        if (!x.state.info || ModelHost.readKey(x.session, x.state.info) !== key) continue;
        const info = clone(SessionInfoSchema, x.state.info);
        info.readAt = at;
        this.events(x, [create(SessionEventSchema, { body: { case: "info", value: info } })]);
      }
    }
    done(create(SessionReplySchema, { body: { case: "accepted", value: {} } }));
  }

  // A piece of a file on the computer (ItemDetail part 6), read here for a
  // session of any agent; not kept for a resend, as reading it again does
  // no harm.
  private file(h: Held, ref: string, offset: bigint, done: Waiter): void {
    if (this.reading >= FILE_READS) return done(rejection(BUSY, "the computer is reading other files"));
    this.reading++;
    let answered = false;
    const answer = (r: SessionReply | Rejection) => {
      if (answered) return;
      answered = true;
      clearTimeout(timer);
      done(r);
    };
    const timer = setTimeout(() => answer(rejection(TIMED_OUT, `${ref} took over ${FILE_READ_MS / 1000} s to read: it may be only in the cloud, or on a disk that does not answer`)), FILE_READ_MS);
    timer.unref?.();
    let reading: Promise<FilePiece>;
    try {
      reading = (this.o.filePiece ?? filePiece)(ref, h.state.info?.folder ?? "", Number(offset), Math.max(32 * 1024, this.room() - 64 * 1024));
    } catch (e) {
      reading = Promise.reject(e);
    }
    // The read's slot is given back when the read ends, not at its time
    // out: one that never ends keeps it, and later ones are refused busy
    // rather than waiting behind it.
    reading.then(
      (p) => answer(create(SessionReplySchema, { body: { case: "detail", value: { data: p.data, mediaType: p.mediaType, more: p.more, size: BigInt(p.size), modifiedAt: BigInt(p.modifiedAt) } } })),
      (e) => answer(e instanceof FileRefused ? rejection(e.code, e.message) : rejection(INVALID, `the file could not be read: ${(e as Error).message}`)),
    ).finally(() => this.reading--);
  }

  // A command's reply, to every send that waits on it; kept for a resend
  // when something ran (from the adapter, not a rejection).
  private settle(p: Pending, reply: SessionReply, fromAdapter: boolean): void {
    if (p.dedupe) this.waiting.delete(p.dedupe);
    const ran = fromAdapter && reply.body.case !== "rejection";
    // An answer that did not get through lets the next one go, unless a
    // later answer holds the request now.
    if (p.answer && !ran && p.held.answering.get(p.answer) === p.id) p.held.answering.delete(p.answer);
    if (ran && p.dedupe) this.replies.set(p.dedupe, { reply, at: this.now() });
    for (const k of p.uploads ?? []) {
      const u = this.uploads.get(k);
      if (!u) continue;
      u.prompting = false;
      u.at = this.now();
      if (ran) this.dropUpload(k);
    }
    for (const w of p.waiters) w(reply);
  }

  // A part of an upload, written to its file as it comes. Parts come in
  // order; one already held (sent again, its reply lost) is accepted
  // again, and offset 0 starts the upload afresh.
  private upload(keyHex: string, dedupe: string | undefined, u: { ref: string; offset: bigint; data: Uint8Array; last: boolean; size: bigint; name: string; mediaType: string }, done: Waiter): void {
    const key = `${keyHex}\n${u.ref}`;
    const bad = (why: string) => done(rejection(INVALID, why));
    const accepted = () => {
      const reply = create(SessionReplySchema, { body: { case: "accepted", value: {} } });
      if (dedupe) this.replies.set(dedupe, { reply, at: this.now() });
      done(reply);
    };
    if (!u.ref || u.data.length > UPLOAD_PART_MAX) return bad(`an upload's parts are ${UPLOAD_PART_MAX / 1024} KiB at most`);
    let held = this.uploads.get(key);
    if (u.offset === 0n) {
      if (u.size > BigInt(UPLOAD_MAX)) return bad(`an upload is ${UPLOAD_MAX >> 20} MiB at most`);
      if (held?.prompting) return done(rejection(BUSY, "a prompt with this upload is with the agent: start it again once it is answered"));
      // A device's uploads waiting for their prompt, together, each by the
      // size it declared, and by count: no more than one prompt takes. The
      // oldest unfinished ones (a client's abandoned sends) make room, then
      // the oldest whole ones no prompt has with the agent, only when that
      // makes enough.
      this.dropUpload(key);
      const mine = [...this.uploads].filter(([k]) => k.startsWith(`${keyHex}\n`));
      const over = mine.reduce((n, [, x]) => n + x.size, 0) + Number(u.size) - UPLOAD_MAX;
      const many = mine.length + 1 - UPLOADS_HELD;
      if (over > 0 || many > 0) {
        const go: string[] = [];
        let freed = 0;
        for (const [k, x] of [...mine.filter(([, x]) => !x.done), ...mine.filter(([, x]) => x.done && !x.prompting)]) {
          if (freed >= over && go.length >= many) break;
          go.push(k);
          freed += x.size;
        }
        if (freed < over || go.length < many) return done(rejection(TOO_MANY, `uploads waiting for a prompt are ${UPLOAD_MAX >> 20} MiB at most together: send the prompt first`));
        for (const k of go) this.dropUpload(k);
      }
      let dir: string | undefined;
      try {
        const root = this.o.uploadsDir?.() ?? join(attachmentsBase(), ".pircd");
        mkdirSync(root, { recursive: true, mode: 0o700 });
        this.sweepUploads(root);
        // What the other uploads still have to write, beside this one.
        let coming = Number(u.size);
        for (const x of this.uploads.values()) coming += x.size - x.received;
        const free = (this.o.diskFree ?? diskFree)(root);
        if (free - coming < DISK_SPARE) return bad(`the computer's disk has ${mib(free)} free, not enough for ${mib(Number(u.size))}`);
        dir = mkdtempSync(join(root, "u-"));
        held = { dir, fd: openSync(join(dir, ".part"), "wx", 0o600), received: 0, size: Number(u.size), name: u.name, mediaType: u.mediaType, done: false, at: this.now() };
      } catch (e) {
        if (dir) rmSync(dir, { recursive: true, force: true });
        return bad(`the computer cannot save the upload: ${e instanceof Error ? e.message : String(e)}`);
      }
      this.uploads.set(key, held);
      this.uploadTimer ??= this.idleUploads();
    }
    if (!held) return bad("the computer holds no such upload: send it again from offset 0");
    if (u.offset > 0n && u.data.length > 0 && Number(u.offset) + u.data.length <= held.received) {
      held.at = this.now();
      return accepted();
    }
    if (held.done || Number(u.offset) !== held.received) return bad(`the upload has ${held.received} bytes: its next part starts there`);
    if (held.received + u.data.length > held.size) return bad("more than the upload's size");
    try {
      for (let n = 0; n < u.data.length; ) n += writeSync(held.fd!, u.data, n);
    } catch (e) {
      this.dropUpload(key);
      return bad((e as NodeJS.ErrnoException).code === "ENOSPC" ? "the computer's disk is full" : `the computer cannot save the upload: ${e instanceof Error ? e.message : String(e)}`);
    }
    held.received += u.data.length;
    held.at = this.now();
    if (u.last) {
      if (held.received !== held.size) return bad("the upload's parts do not add up to its size");
      const fd = held.fd!;
      held.fd = undefined;
      held.done = true;
      try {
        closeSync(fd);
      } catch (e) {
        this.dropUpload(key);
        return bad(`the computer cannot save the upload: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    accepted();
  }

  // An upload let go, its file gone.
  private dropUpload(key: string): void {
    const u = this.uploads.get(key);
    if (!u) return;
    this.uploads.delete(key);
    try {
      if (u.fd !== undefined) closeSync(u.fd);
      rmSync(u.dir, { recursive: true, force: true });
    } catch (e) {
      this.o.log(`upload: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // Idle uploads dropped every minute while any is held, with no command
  // needed to notice them.
  private idleUploads(): NodeJS.Timeout {
    const t = setTimeout(() => {
      this.uploadTimer = undefined;
      this.expireUploads();
      if (this.uploads.size) this.uploadTimer = this.idleUploads();
    }, 60_000);
    t.unref();
    return t;
  }

  private expireUploads(): void {
    const idle = this.now() - UPLOAD_IDLE_MS;
    for (const [k, u] of this.uploads) if (u.at < idle && !u.prompting) this.dropUpload(k);
  }

  // What an earlier pircd left (it stopped, or handed over, holding
  // uploads), gone once idle as long as its own would be.
  private sweepUploads(root: string): void {
    if (this.uploadsSwept) return;
    this.uploadsSwept = true;
    const held = new Set([...this.uploads.values()].map((u) => u.dir));
    for (const name of readdirSync(root)) {
      const dir = join(root, name);
      if (!name.startsWith("u-") || held.has(dir)) continue;
      try {
        const at = Math.max(statSync(dir).mtimeMs, statSync(join(dir, ".part"), { throwIfNoEntry: false })?.mtimeMs ?? 0);
        if (Date.now() - at > UPLOAD_IDLE_MS) rmSync(dir, { recursive: true, force: true });
      } catch {
        // Gone already, or another's to sweep.
      }
    }
  }

  private expire(): void {
    const old = this.now() - DEDUPE_MS;
    for (const [k, r] of this.replies) {
      if (r.at >= old) break;
      this.replies.delete(k);
    }
    this.expireUploads();
  }

  private computer(c: Client, clientSeq: bigint, r: ComputerRequest): void {
    if (!this.o.computerRequest) return this.reject(c, clientSeq, "", NOT_OFFERED, "this computer takes no requests yet");
    void this.o.computerRequest(r, c.name).then(
      (out) => {
        if (c.ch.state === "closed") return;
        if (out.$typeName === "pirc.v2alpha1.Rejection") return this.reply(c, clientSeq, "", { case: "rejected", value: out });
        // A request with nothing to give back (a folder checked): done.
        this.reply(c, clientSeq, "", out.body.case ? { case: "computer", value: out } : { case: "done", value: {} });
      },
      (e) => this.reject(c, clientSeq, "", INVALID, (e as Error).message),
    );
  }
}

/** What a session is doing: the newest tool call of its own log still running. */
export function doingOf(s: SessionState): Doing | undefined {
  let call: Entry | undefined;
  for (const id of Object.keys(s.live?.tools ?? {})) {
    const e = findEntry(s, id);
    if (e && !e.childId && e.kind.case === "call" && (!call || e.at > call.at)) call = e;
  }
  if (call?.kind.case !== "call") return undefined;
  const c = call.kind.value;
  return create(DoingSchema, { kind: c.kind, summary: [...(c.summary || c.name)].slice(0, DOING_CHARS).join("") });
}

function sameDoing(a: Doing | undefined, b: Doing | undefined): boolean {
  return a === b || (!!a && !!b && equals(DoingSchema, a, b));
}
