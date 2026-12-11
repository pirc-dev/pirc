// A session's state from its events (pirc.v2alpha1, session.proto): the one
// reducer pircd, the apps and the adapters' tests share, so that every
// holder of the same events holds the same state. cases/v2alpha1/session/
// is what it must give.
import { clone, create } from "@bufbuild/protobuf";
import {
  type Item,
  type ItemList,
  ItemSchema,
  ItemListSchema,
  type SessionEvent,
  type SessionState,
  SessionStateSchema,
} from "./gen/pirc/v2alpha1/session_pb.ts";

export * from "./gen/pirc/v2alpha1/session_pb.ts";

// An agent message's caps (session.proto, "Size"), in UTF-8 bytes.
export const BLOCK_MAX = 64 * 1024;
export const BLOCKS_MAX = 8;

export interface Holder {
  // pircd holds every child's items, and gives a child an empty list when
  // it arrives with has_items; a client holds only the children it
  // expanded (their lists come from ChildItems).
  allChildren: boolean;
}

export function emptyState(): SessionState {
  return create(SessionStateSchema);
}

type List = Pick<ItemList, "items" | "moreBefore" | "floorOrder">;

const utf8 = new TextEncoder();
const bytes = (s: string) => utf8.encode(s).length;

// Sorted by order, then by id bytewise (session.proto, "Item order").
function before(a: Item, b: Item): boolean {
  if (a.order !== b.order) return a.order < b.order;
  const x = utf8.encode(a.id), y = utf8.encode(b.id);
  for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return x[i] < y[i];
  return x.length < y.length;
}

function lists(s: SessionState): List[] {
  return [s, ...Object.values(s.childItems)];
}

// Each list's items by id, so that a long session is not read through for
// every item. A list changed elsewhere (a holder appending its pages) has
// another length, and is indexed afresh.
const index = new WeakMap<Item[], Map<string, Item>>();

function ids(items: Item[]): Map<string, Item> {
  let m = index.get(items);
  if (!m || m.size !== items.length) {
    m = new Map(items.map((it) => [it.id, it]));
    index.set(items, m);
  }
  return m;
}

// Where `it` stands in `items`, sorted as they are: the first not before it.
function position(items: Item[], it: Item): number {
  let lo = 0, hi = items.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (before(items[mid], it)) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** The item of `id`, in the session's list or a child's. */
export function findItem(s: SessionState, id: string): Item | undefined {
  for (const l of lists(s)) {
    const it = ids(l.items).get(id);
    if (it) return it;
  }
  return undefined;
}

const find = findItem;

function upsert(l: List, it: Item) {
  const m = ids(l.items);
  const was = m.get(it.id);
  if (was) {
    let at = position(l.items, was);
    if (l.items[at] !== was) at = l.items.indexOf(was);
    l.items[at] = it;
    m.set(it.id, it);
    return;
  }
  if (l.moreBefore && it.order < l.floorOrder) return;
  let pos = l.items.length;
  while (pos > 0 && before(it, l.items[pos - 1])) pos--;
  l.items.splice(pos, 0, it);
  m.set(it.id, it);
}

function removeChild(s: SessionState, id: string) {
  s.children = s.children.filter((c) => c.id !== id);
  delete s.childItems[id];
  for (const c of s.children.filter((c) => c.parentId === id)) removeChild(s, c.id);
}

function append(s: SessionState, itemId: string, blockAt: number, kind: number, text: string) {
  const it = find(s, itemId);
  if (!it || it.kind.case !== "agent" || it.cut) return;
  const blocks = it.kind.value.blocks;
  if (blockAt > blocks.length) return;
  if (blockAt === blocks.length) {
    if (blocks.length >= BLOCKS_MAX) {
      it.cut = true;
      return;
    }
    blocks.push({ $typeName: "pirc.v2alpha1.AgentMessage.Block", kind: kind || 1, text: "" });
  }
  const b = blocks[blockAt];
  if (bytes(b.text) + bytes(text) > BLOCK_MAX) {
    it.cut = true;
    return;
  }
  b.text += text;
}

// Applies one event to `s`, in place. An Ended event, and Replace's and
// Truncate's composer text, are for the client to act on, not state.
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
    case "item": {
      // A copy: appends change the held item, never the event.
      const it = clone(ItemSchema, b.value);
      const l = it.childId ? s.childItems[it.childId] : s;
      if (l) upsert(l, it);
      return;
    }
    case "append":
      append(s, b.value.itemId, b.value.block, b.value.kind, b.value.text);
      return;
    case "truncate": {
      const after = b.value.afterOrder;
      if (after === undefined) return;
      for (const l of lists(s)) {
        l.items = l.items.filter((it) => it.order <= after);
        if (after === 0n) {
          l.moreBefore = false;
          l.floorOrder = 0n;
        } else if (l.moreBefore && l.items.length === 0) l.floorOrder = after + 1n;
      }
      return;
    }
    case "replace": {
      const r = b.value;
      const all = r.items.map((it) => clone(ItemSchema, it));
      s.items = all.filter((it) => !it.childId);
      s.moreBefore = r.moreBefore;
      s.floorOrder = r.moreBefore ? r.floorOrder : 0n;
      for (const id of Object.keys(s.childItems)) {
        s.childItems[id] = create(ItemListSchema, { items: all.filter((it) => it.childId === id) });
      }
      return;
    }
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
      if (h.allChildren && c.hasItems && !s.childItems[c.id]) s.childItems[c.id] = create(ItemListSchema);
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

/** An OlderPage (channel.proto), as a client takes it. */
export interface Page {
  items: Item[];
  moreBefore: boolean;
  floorOrder: bigint;
  run: string;
  beforeOrder: bigint;
  childId: string;
}

/**
 * What a client does with an Older page (channel.proto, OlderPage):
 * "taken", its items put before the list's; "again", ignored, and the
 * client asks again from where its list begins now; "done", ignored, with
 * nothing to ask for (the list is no longer held, has nothing before, or
 * its items are of another run). `changed`: the client applied a
 * Snapshot, Replace or Truncate (or ChildItems of the page's child) since
 * asking.
 */
export function applyOlder(s: SessionState, p: Page, changed: boolean): "taken" | "again" | "done" {
  const l: List | undefined = p.childId ? s.childItems[p.childId] : s;
  if (!l || !l.moreBefore || p.run !== s.run) return "done";
  if (changed || p.beforeOrder !== (l.items[0]?.order ?? l.floorOrder)) return "again";
  const have = ids(l.items);
  l.items = [...p.items.filter((it) => !have.has(it.id) && it.order < p.beforeOrder).map((it) => clone(ItemSchema, it)), ...l.items];
  l.moreBefore = p.moreBefore;
  l.floorOrder = p.moreBefore ? p.floorOrder : 0n;
  return "taken";
}
