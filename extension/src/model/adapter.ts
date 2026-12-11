// An adapter's sessions on the local link at version 4 (local.proto): the
// Manifest, each session's Snapshot, its Events, and the replies to what
// pircd asks (Commands, SnapshotRequests, HistoryRequests). The link itself
// (pircd/link.ts) connects and reconnects; this says what goes over it.
//
// On every connection, the first and each after a reconnect, pircd may hold
// nothing: the Manifest goes first, then a Snapshot of every session, and a
// session's Events only after its Snapshot on that connection.
import { create, toBinary, type MessageInitShape } from "@bufbuild/protobuf";
import {
  CommandReplySchema,
  EventsSchema,
  HistoryPageSchema,
  PastSessionsReplySchema,
  type Manifest,
  SnapshotSchema,
  type PircdFrame,
} from "@pirc/protocol/local";
import { ItemSchema, SessionStateSchema, type Item, type SessionEvent, type SessionState } from "@pirc/protocol/session";

import { PastSessionsSchema, type ListPastSessions } from "@pirc/protocol/v2";

import { FAILED, GONE, NOT_OFFERED, Refused, rejection, tail, WINDOW, WINDOW_BYTES, type ModelSession } from "./session.ts";

export { tail, WINDOW } from "./session.ts";

/** The frames an adapter sends at version 4. */
export type ModelFrame =
  | { case: "manifest"; value: Manifest }
  | { case: "snapshot"; value: ReturnType<typeof create<typeof SnapshotSchema>> }
  | { case: "events"; value: ReturnType<typeof create<typeof EventsSchema>> }
  | { case: "commandReply"; value: ReturnType<typeof create<typeof CommandReplySchema>> }
  | { case: "historyPage"; value: ReturnType<typeof create<typeof HistoryPageSchema>> }
  | { case: "pastSessionsReply"; value: ReturnType<typeof create<typeof PastSessionsReplySchema>> };

/** The agent's past sessions, a page of them; throws Refused to refuse. */
export type PastSessionsLister = (list: ListPastSessions) => Promise<MessageInitShape<typeof PastSessionsSchema>>;

export interface Link {
  /** False while not connected: the frame is not sent. */
  sendFrame(f: ModelFrame): boolean;
}

// A Snapshot part's items, in encoded bytes, well under the link's frame.
export const PART_BYTES = 4 * 1024 * 1024;
export const PAGE_MAX = 200;

export class ModelAdapter {
  private sessions = new Map<string, ModelSession>();
  // The sessions whose Snapshot went on this connection.
  private shown = new Set<string>();
  private connected = false;
  // Counts connections, so a reply knows the one its request came on.
  private connection = 0;

  // The newest notice pircd pushed, by session.
  private readonly pushed = new Map<string, bigint>();

  constructor(
    private readonly link: Link,
    private readonly manifest: () => Manifest,
    private readonly log: (s: string) => void = () => {},
    private readonly pastSessions?: PastSessionsLister,
  ) {}

  /** The emit for a session's ModelSession: its events once it is shown. */
  emitter(sessionId: string): (events: SessionEvent[]) => void {
    return (events) => {
      if (!this.connected || !this.shown.has(sessionId)) return;
      if (!this.link.sendFrame({ case: "events", value: create(EventsSchema, { sessionId, events }) })) this.lost();
    };
  }

  add(s: ModelSession): void {
    this.sessions.set(s.sessionId, s);
    if (this.connected) this.snapshot(s, 0n);
  }

  /** After the session's Ended event went. */
  remove(sessionId: string): void {
    this.sessions.delete(sessionId);
    this.shown.delete(sessionId);
  }

  /** The link connected at version 4 (again). */
  onConnected(): void {
    this.connection++;
    this.connected = true;
    this.shown.clear();
    if (!this.link.sendFrame({ case: "manifest", value: this.manifest() })) return this.lost();
    for (const s of this.sessions.values()) this.snapshot(s, 0n);
  }

  /** The link went, or fell back to an earlier version. */
  lost(): void {
    this.connected = false;
    this.shown.clear();
  }

  /** What the Manifest says changed (pircd takes the latest). */
  manifestChanged(): void {
    if (this.connected && !this.link.sendFrame({ case: "manifest", value: this.manifest() })) this.lost();
  }

  // Sends a reply to a request of the connection now up only: another
  // pircd numbers its requests afresh, and would take it for one of its own.
  private replyOn(connection: number, f: ModelFrame): void {
    if (connection === this.connection && this.connected) this.link.sendFrame(f);
  }

  private snapshot(s: ModelSession, requestId: bigint): void {
    s.flush();
    const state = s.snapshot();
    const main = tail(state.items, WINDOW);
    if (main.more) {
      state.items = main.items;
      state.moreBefore = true;
      state.floorOrder = main.items[0].order;
    }
    const parts = split(state);
    parts.forEach((p, i) => {
      const ok = this.link.sendFrame({
        case: "snapshot",
        value: create(SnapshotSchema, { sessionId: s.sessionId, state: p, requestId, more: i < parts.length - 1, pushed: this.pushed.get(s.sessionId) ?? 0n }),
      });
      if (!ok) this.lost();
    });
    if (this.connected) this.shown.add(s.sessionId);
  }

  /** pircd's frames of version 4; false for any other. */
  onFrame(f: PircdFrame): boolean {
    const k = f.kind;
    switch (k.case) {
      case "command": {
        const c = k.value;
        const s = this.sessions.get(c.sessionId);
        const on = this.connection;
        const reply = (r: ReturnType<typeof rejection>) => this.replyOn(on, { case: "commandReply", value: create(CommandReplySchema, { id: c.id, reply: r }) });
        if (!s) reply(rejection(GONE, "that session has ended"));
        else if (!c.command) reply(rejection(NOT_OFFERED, "no command"));
        else void s.command(c.command, c.client).then(reply, (e) => {
          this.log(`command: ${e}`);
          reply(rejection(FAILED, String(e)));
        });
        return true;
      }
      // A notice pircd pushed: said in the session's Snapshots from now on,
      // so that a pircd that restarts pushes it no more.
      case "pushed": {
        const { sessionId, number } = k.value;
        if (number > (this.pushed.get(sessionId) ?? 0n)) this.pushed.set(sessionId, number);
        if (this.pushed.size > 256) this.pushed.delete(this.pushed.keys().next().value!);
        // Below version 4 it is today's Announce that says it: left to it.
        return this.connected;
      }
      case "snapshotRequest": {
        // No session named: every one.
        if (!k.value.sessionId) for (const s of this.sessions.values()) this.snapshot(s, k.value.id);
        const s = k.value.sessionId ? this.sessions.get(k.value.sessionId) : undefined;
        if (s) this.snapshot(s, k.value.id);
        return true;
      }
      case "historyRequest": {
        const h = k.value;
        const s = this.sessions.get(h.sessionId);
        const page = create(HistoryPageSchema, { id: h.id, run: s?.run ?? "" });
        // Another run's orders mean nothing here: an empty page with this
        // run says so, and pircd asks again from a Snapshot.
        if (s && h.run === s.run) {
          const list = h.childId ? (s.state.childItems[h.childId]?.items ?? []) : s.state.items;
          const before = list.filter((it) => it.order < h.beforeOrder);
          const t = tail(before, Math.min(h.limit || PAGE_MAX, PAGE_MAX), WINDOW_BYTES);
          page.items = t.items;
          page.moreBefore = t.more;
        }
        this.link.sendFrame({ case: "historyPage", value: page });
        return true;
      }
      case "pastSessionsRequest": {
        const { id, list } = k.value;
        const on = this.connection;
        const reply = (result: MessageInitShape<typeof PastSessionsReplySchema>["result"]) =>
          this.replyOn(on, { case: "pastSessionsReply", value: create(PastSessionsReplySchema, { id, result }) });
        const no = (code: number, message: string) => reply({ case: "rejected", value: { code, message } });
        if (!this.pastSessions || !list) no(NOT_OFFERED, "this agent lists no past sessions");
        else
          void this.pastSessions(list).then(
            (v) => reply({ case: "sessions", value: v }),
            (e) => (e instanceof Refused ? no(e.code, e.message) : no(FAILED, String(e))),
          );
        return true;
      }
      default:
        return false;
    }
  }
}

// A state over PART_BYTES as parts, oldest items first; parts after the
// first carry items only.
function split(state: SessionState): SessionState[] {
  const size = (it: Item) => toBinary(ItemSchema, it).length;
  const items = state.items;
  let total = 0;
  for (const it of items) total += size(it);
  if (total <= PART_BYTES) return [state];
  const parts: Item[][] = [[]];
  let n = 0;
  for (const it of items) {
    const b = size(it);
    if (n + b > PART_BYTES && parts[parts.length - 1].length) {
      parts.push([]);
      n = 0;
    }
    parts[parts.length - 1].push(it);
    n += b;
  }
  return parts.map((p, i) => (i === 0 ? { ...state, items: p } : create(SessionStateSchema, { items: p, run: state.run })));
}
