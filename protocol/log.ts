// TRIAL: a holder of a session's conversation as an immutable log
// (log.proto). The same code for pircd and every client: entries kept by id,
// a leaf, and what is live. Nothing here ever changes or removes an entry it
// holds; a holder that keeps only so many drops the oldest of its path.
import { clone, create } from "@bufbuild/protobuf";
import { type Entry, EntrySchema, type Live, LiveSchema, type LogEvent, type Page } from "./gen/pirc/v2alpha1/log_pb.ts";

export * from "./gen/pirc/v2alpha1/log_pb.ts";

export interface LogHolder {
  entries: Map<string, Entry>;
  leaf: string;
  childLeaves: Map<string, string>;
  live: Live;
}

export function emptyLog(): LogHolder {
  return { entries: new Map(), leaf: "", childLeaves: new Map(), live: create(LiveSchema) };
}

const put = (h: LogHolder, e: Entry) => {
  if (!h.entries.has(e.id)) h.entries.set(e.id, clone(EntrySchema, e));
};

export function applyLog(h: LogHolder, ev: LogEvent): void {
  const b = ev.body;
  switch (b.case) {
    case "appended":
      for (const e of b.value.entries) put(h, e);
      if (b.value.childId) h.childLeaves.set(b.value.childId, b.value.leaf);
      else if (b.value.leaf) h.leaf = b.value.leaf;
      if (b.value.live) h.live = clone(LiveSchema, b.value.live);
      return;
    case "moved":
      if (b.value.childId) h.childLeaves.set(b.value.childId, b.value.leaf);
      else h.leaf = b.value.leaf;
      return;
    case "live":
      h.live = clone(LiveSchema, b.value);
      return;
    case "replyText": {
      const r = h.live.reply?.kind.case === "agent" ? h.live.reply.kind.value : undefined;
      if (!r) return;
      const a = b.value;
      if (a.block === r.blocks.length) r.blocks.push({ $typeName: "pirc.v2alpha1.AgentMessage.Block", kind: a.kind || 1, text: a.text });
      else if (a.block < r.blocks.length) r.blocks[a.block]!.text += a.text;
      return;
    }
  }
}

// A page is right whenever it arrives: its entries are kept like any other.
export function applyPage(h: LogHolder, p: Page): void {
  for (const e of p.entries) put(h, e);
}

// The path that ends at `leaf`, oldest first, as far back as held;
// `missing`: the id of the entry before the first that is not held (empty
// when the path reaches the first entry).
export function path(h: LogHolder, leaf = h.leaf): { entries: Entry[]; missing: string } {
  const out: Entry[] = [];
  let id = leaf;
  const seen = new Set<string>();
  while (id) {
    const e = h.entries.get(id);
    if (!e || seen.has(id)) return { entries: out.reverse(), missing: id };
    seen.add(id);
    out.push(e);
    id = e.parent;
  }
  return { entries: out.reverse(), missing: "" };
}

// Keep at most `max` entries of the path (pircd's cap); entries of other
// branches go too. What goes is never wrong later: it can be fetched again
// as it was.
export function trim(h: LogHolder, max: number): void {
  const keep = new Set<string>();
  const add = (leaf: string) => {
    const p = path(h, leaf).entries;
    for (const e of p.slice(-max)) keep.add(e.id);
  };
  add(h.leaf);
  for (const l of h.childLeaves.values()) add(l);
  for (const id of h.entries.keys()) if (!keep.has(id)) h.entries.delete(id);
}

// What a client shows: the path, each call with its result (or its live
// state), then the reply being written.
export interface Row {
  entry: Entry;
  result?: Entry;
  running?: boolean;
}

export function view(h: LogHolder): { rows: Row[]; more: boolean } {
  const p = path(h);
  const results = new Map<string, Entry>();
  for (const e of p.entries) if (e.kind.case === "result") results.set(e.kind.value.callId, e);
  const rows: Row[] = [];
  for (const e of p.entries) {
    if (e.kind.case === "result") continue;
    if (e.kind.case === "call") rows.push({ entry: e, result: results.get(e.id), running: !results.has(e.id) && !!h.live.tools[e.id] });
    else rows.push({ entry: e });
  }
  if (h.live.reply?.id) rows.push({ entry: h.live.reply, running: true });
  return { rows, more: p.missing !== "" };
}

// The `limit` entries of the path ending at `upto`, from what is held;
// undefined when they are not all held (the adapter answers then).
export function pageFrom(h: LogHolder, upto: string, limit: number): Page | undefined {
  const p = path(h, upto);
  if (!p.entries.length || (p.missing && p.entries.length < limit)) return undefined;
  const entries = p.entries.slice(-limit);
  return { $typeName: "pirc.v2alpha1.Page", upto, entries, more: !!entries[0]!.parent };
}
