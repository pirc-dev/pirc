// A session's state from its events (pirc.v2alpha1, session.proto): the one
// reducer pircd, the apps and the adapters' tests share, so that every
// holder of the same events holds the same state. cases/v2alpha1/session/
// is what it must give.
//
// The conversation is a log: entries kept by id, never changed or removed
// by an event (but ChildRemoved, which takes a child's), and a leaf per
// log. A holder that keeps only so many drops the oldest of each path
// (trim): what goes can be fetched again as it was.
import { clone, create } from "@bufbuild/protobuf";
import {
  type Entry,
  EntrySchema,
  LiveSchema,
  type Page,
  type SessionEvent,
  type SessionState,
  SessionStateSchema,
} from "./gen/pirc/v2alpha1/session_pb.ts";

export * from "./gen/pirc/v2alpha1/session_pb.ts";

// An agent message's caps (session.proto, "Size"), in UTF-8 bytes.
export const BLOCK_MAX = 64 * 1024;
export const BLOCKS_MAX = 8;

export interface Holder {
  // pircd holds every child's entries, and gives a child a log when it
  // arrives with has_entries; a client holds only the children it
  // expanded (their logs come from ChildLog).
  allChildren: boolean;
}

export function emptyState(): SessionState {
  return create(SessionStateSchema);
}

const utf8 = new TextEncoder();
const bytes = (s: string) => utf8.encode(s).length;

// The entries by id, so that a long session is not read through for every
// entry. An array changed elsewhere (a holder trimming it) has another
// length, and is indexed afresh.
const index = new WeakMap<Entry[], Map<string, Entry>>();

function ids(s: SessionState): Map<string, Entry> {
  let m = index.get(s.entries);
  if (!m || m.size !== s.entries.length) {
    m = new Map(s.entries.map((e) => [e.id, e]));
    index.set(s.entries, m);
  }
  return m;
}

/** The entry of `id`, of the session's log or a child's. */
export function findEntry(s: SessionState, id: string): Entry | undefined {
  return ids(s).get(id);
}

// Whether the holder keeps the entries of this log.
function holds(s: SessionState, childId: string, h: Holder): boolean {
  return !childId || h.allChildren || childId in s.childLeaves;
}

function put(s: SessionState, e: Entry, h: Holder) {
  const m = ids(s);
  if (m.has(e.id) || !holds(s, e.childId, h)) return;
  const c = clone(EntrySchema, e);
  s.entries.push(c);
  m.set(c.id, c);
}

function setLeaf(s: SessionState, childId: string, leaf: string) {
  if (childId) s.childLeaves[childId] = leaf;
  else s.leaf = leaf;
}

function removeChild(s: SessionState, id: string) {
  s.children = s.children.filter((c) => c.id !== id);
  delete s.childLeaves[id];
  s.entries = s.entries.filter((e) => e.childId !== id);
  for (const c of s.children.filter((c) => c.parentId === id)) removeChild(s, c.id);
}

function replyText(s: SessionState, replyId: string, blockAt: number, kind: number, text: string) {
  const r = s.live?.replies.find((r) => r.id === replyId);
  if (!r || r.kind.case !== "agent" || r.cut) return;
  const blocks = r.kind.value.blocks;
  if (blockAt > blocks.length) return;
  if (blockAt === blocks.length) {
    if (blocks.length >= BLOCKS_MAX) {
      r.cut = true;
      return;
    }
    blocks.push({ $typeName: "pirc.v2alpha1.AgentMessage.Block", kind: kind || 1, text: "" });
  }
  const b = blocks[blockAt]!;
  if (bytes(b.text) + bytes(text) > BLOCK_MAX) {
    r.cut = true;
    return;
  }
  b.text += text;
}

// Applies one event to `s`, in place. An Ended event, and Moved's composer
// text, are for the client to act on, not state.
export function applyEvent(s: SessionState, e: SessionEvent, h: Holder = { allChildren: true }): void {
  const b = e.body;
  switch (b.case) {
    case "info":
      s.info = b.value;
      return;
    case "settings":
      s.settings = b.value;
      return;
    case "queue":
      s.queue = b.value;
      return;
    case "actions":
      s.actions = b.value;
      return;
    case "panels":
      s.panels = b.value;
      return;
    case "commands":
      s.commands = b.value;
      return;
    case "usage":
      s.usage = b.value;
      return;
    case "appended": {
      const a = b.value;
      if (a.live) s.live = clone(LiveSchema, a.live);
      if (!holds(s, a.childId, h)) return;
      for (const x of a.entries) put(s, x, h);
      const leaf = a.leaf || a.entries.at(-1)?.id;
      if (leaf) setLeaf(s, a.childId, leaf);
      return;
    }
    case "moved":
      if (holds(s, b.value.childId, h)) setLeaf(s, b.value.childId, b.value.leaf);
      return;
    case "live":
      s.live = clone(LiveSchema, b.value);
      return;
    case "replyText":
      replyText(s, b.value.replyId, b.value.block, b.value.kind, b.value.text);
      return;
    case "request": {
      const at = s.requests.findIndex((r) => r.id === b.value.id);
      if (at >= 0) s.requests[at] = b.value;
      else s.requests.push(b.value);
      return;
    }
    case "requestClosed":
      s.requests = s.requests.filter((r) => r.id !== b.value.requestId);
      return;
    case "child": {
      const c = b.value;
      if (h.allChildren && c.hasEntries && !(c.id in s.childLeaves)) s.childLeaves[c.id] = "";
      const at = s.children.findIndex((x) => x.id === c.id);
      if (at >= 0) s.children[at] = c;
      else s.children.push(c);
      return;
    }
    case "childRemoved":
      removeChild(s, b.value.childId);
      return;
    case "ended":
    case undefined:
      return;
  }
}

// The state after `events`, from a copy of `from`.
export function reduce(from: SessionState, events: SessionEvent[], h?: Holder): SessionState {
  const s = clone(SessionStateSchema, from);
  for (const e of events) applyEvent(s, e, h);
  return s;
}

/**
 * A client taking a Snapshot's state (channel.proto): the entries it holds
 * of the logs the snapshot carries stay, the snapshot's are added after
 * them, and everything else is the snapshot's.
 */
export function applySnapshot(s: SessionState, snap: SessionState): SessionState {
  const out = clone(SessionStateSchema, snap);
  const keep = s.entries.filter((e) => !e.childId || e.childId in out.childLeaves);
  const have = new Set(keep.map((e) => e.id));
  out.entries = [...keep.map((e) => clone(EntrySchema, e)), ...out.entries.filter((e) => !have.has(e.id))];
  return out;
}

/** A page (session.proto Page): right whenever it comes. */
export function applyPage(s: SessionState, p: Page, h: Holder = { allChildren: false }): void {
  for (const e of p.entries) put(s, e, h);
}

/** An expanded child's log (channel.proto ChildLog): its entries kept, its leaf taken. */
export function applyChildLog(s: SessionState, childId: string, entries: Entry[], leaf: string): void {
  s.childLeaves[childId] = leaf;
  for (const e of entries) if (e.childId === childId) put(s, e, { allChildren: true });
}

/** A client stops holding a child's log (Expand off). */
export function dropChildLog(s: SessionState, childId: string): void {
  delete s.childLeaves[childId];
  s.entries = s.entries.filter((e) => e.childId !== childId);
}

/**
 * The path that ends at `leaf`, oldest first, as far back as held;
 * `missing`: the entry before the first that is not held, which an Older
 * page asks for (empty when the path reaches the first entry).
 */
export function path(s: SessionState, leaf: string): { entries: Entry[]; missing: string } {
  const m = ids(s);
  const out: Entry[] = [];
  const seen = new Set<string>();
  let id = leaf;
  while (id && !seen.has(id)) {
    const e = m.get(id);
    if (!e) return { entries: out.reverse(), missing: id };
    seen.add(id);
    out.push(e);
    id = e.parent;
  }
  return { entries: out.reverse(), missing: "" };
}

/** The session's conversation, or a child's. */
export function conversation(s: SessionState, childId = ""): { entries: Entry[]; missing: string } {
  return path(s, childId ? s.childLeaves[childId] ?? "" : s.leaf);
}

/**
 * The latest reply's text, as pi's /copy takes it: the last agent message
 * of the conversation that has text or ended its turn, its text blocks
 * joined; undefined when there is none, or it is empty.
 */
export function latestReply(entries: readonly Entry[]): string | undefined {
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i]!;
    if (e.kind.case !== "agent" || e.aside) continue;
    const text = e.kind.value.blocks.filter((b) => b.kind === 1).map((b) => b.text).join("");
    if (e.kind.value.stopReason !== 1 && !text.trim()) continue;
    return text.trim() || undefined;
  }
  return undefined;
}

/**
 * Keep at most `max` entries of each path (the session's and each child's):
 * entries of branches left go too. Nothing that goes is wrong later.
 */
export function trim(s: SessionState, max: number): void {
  if (max < 1) {
    s.entries = [];
    return;
  }
  const keep = new Set<string>();
  for (const leaf of [s.leaf, ...Object.values(s.childLeaves)]) {
    for (const e of path(s, leaf).entries.slice(-max)) keep.add(e.id);
  }
  if (keep.size !== s.entries.length) s.entries = s.entries.filter((e) => keep.has(e.id));
}

/**
 * The page of the path ending at `upto` from what `s` holds: at most
 * `limit` entries; undefined when `upto` is not held or the path breaks
 * off before `limit` (the adapter answers then).
 */
export function pageFrom(s: SessionState, upto: string, limit: number): Page | undefined {
  const p = path(s, upto);
  if (!p.entries.length || limit < 1 || (p.missing && p.entries.length < limit)) return undefined;
  const entries = p.entries.slice(-limit);
  return { $typeName: "pirc.v2alpha1.Page", upto, entries, more: !!entries[0]!.parent };
}

/** A row a client shows: a call with its result, or whether it runs. */
export interface Row {
  entry: Entry;
  result?: Entry;
  running?: boolean;
}

/**
 * What a client shows of a log: the path, each call with its result (a
 * result shown on its own only when its call is not on the path held),
 * then the live reply. `missing` as path's.
 */
export function rows(s: SessionState, childId = ""): { rows: Row[]; missing: string } {
  const p = conversation(s, childId);
  const calls = new Set<string>();
  const results = new Map<string, Entry>();
  for (const e of p.entries) {
    if (e.kind.case === "call") calls.add(e.id);
    else if (e.kind.case === "result") results.set(e.kind.value.callId, e);
  }
  const out: Row[] = [];
  for (const e of p.entries) {
    if (e.kind.case === "result" && calls.has(e.kind.value.callId)) continue;
    if (e.kind.case === "call") out.push({ entry: e, result: results.get(e.id), running: !results.has(e.id) && !!s.live?.tools[e.id] });
    else out.push({ entry: e });
  }
  for (const r of s.live?.replies ?? []) if (r.childId === childId) out.push({ entry: r, running: true });
  return { rows: out, missing: p.missing };
}
