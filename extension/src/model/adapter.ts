// An adapter's sessions on the local link at version 4 (local.proto): the
// Manifest, each session's Snapshot, its Events, and the replies to what
// pircd asks (Commands, SnapshotRequests, HistoryRequests). The link itself
// (pircd/link.ts) connects and reconnects; this says what goes over it.
//
// On every connection, the first and each after a reconnect, pircd may hold
// nothing: the Manifest goes first, then a Snapshot of every session, and a
// session's Events only after its Snapshot on that connection.
import { clone, create, toBinary, type MessageInitShape } from "@bufbuild/protobuf";
import {
  CommandReplySchema,
  EventsSchema,
  HistoryPageSchema,
  PastSessionsReplySchema,
  type Manifest,
  SnapshotSchema,
  type PircdFrame,
} from "@pirc/protocol/local";
import { EntrySchema, pageFrom, PageSchema, path, SessionStateSchema, type Entry, type SessionEvent, type SessionState } from "@pirc/protocol/session";

import { PastSessionsSchema, SessionCommandSchema, type ListPastSessions, type SessionCommand } from "@pirc/protocol/v2";

import { FAILED, GONE, NOT_OFFERED, Refused, rejection, snapshotState, tail, WINDOW_BYTES, type ModelSession } from "./session.ts";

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

// A Snapshot part's entries, in encoded bytes, well under the link's frame.
export const PART_BYTES = 4 * 1024 * 1024;
export const PAGE_MAX = 200;

export class ModelAdapter {
  private sessions = new Map<string, ModelSession>();
  // The sessions whose Snapshot went on this connection.
  private shown = new Set<string>();
  private connected = false;
  // The local version connected at: below 5, a prompt's file never comes
  // by its path (Attachment.path), and a path in one is a client's own.
  private version = 4;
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

  /** The link connected at version 4 or later (again). */
  onConnected(version = 4): void {
    this.version = version;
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
    const parts = split(snapshotState(s.state));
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
        else void s.command(this.version >= 5 ? c.command : withoutPaths(c.command), c.client).then(reply, (e) => {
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
        // The path up to the entry asked for, from the whole log kept here;
        // an empty page when it is not held (another run's, or none).
        const h = k.value;
        const s = this.sessions.get(h.sessionId);
        const limit = Math.min(h.limit || PAGE_MAX, PAGE_MAX);
        // A log read in parts answers with what it holds up to `upto`, the
        // rest asked for again (more).
        const answer = (partial = false) => {
          const held = s && partial ? path(s.state, h.upto).entries.slice(-limit) : [];
          const p = s && !partial ? pageFrom(s.state, h.upto, limit) : held.length ? { entries: held, more: !!held[0]!.parent } : undefined;
          const page = create(PageSchema, { upto: h.upto });
          if (p) {
            const t = tail(p.entries, p.entries.length, WINDOW_BYTES);
            page.entries = t.entries;
            page.more = t.more || p.more;
          }
          return create(HistoryPageSchema, { id: h.id, page });
        };
        // Not held, but a part of the log kept elsewhere may hold it: read
        // in first, the page then from it.
        if (s?.older && !pageFrom(s.state, h.upto, 1)) {
          const on = this.connection;
          void s.older(h.upto).then(
            () => this.replyOn(on, { case: "historyPage", value: answer(true) }),
            () => this.replyOn(on, { case: "historyPage", value: answer(true) }),
          );
          return true;
        }
        this.link.sendFrame({ case: "historyPage", value: answer() });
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

// A state over PART_BYTES as parts, the entries split in order; parts
// after the first carry entries only.
function split(state: SessionState): SessionState[] {
  const size = (e: Entry) => toBinary(EntrySchema, e).length;
  let total = 0;
  for (const e of state.entries) total += size(e);
  if (total <= PART_BYTES) return [state];
  const parts: Entry[][] = [[]];
  let n = 0;
  for (const e of state.entries) {
    const b = size(e);
    if (n + b > PART_BYTES && parts[parts.length - 1]!.length) {
      parts.push([]);
      n = 0;
    }
    parts[parts.length - 1]!.push(e);
    n += b;
  }
  return parts.map((p, i) => (i === 0 ? { ...state, entries: p } : create(SessionStateSchema, { entries: p })));
}

// A command whose prompt names no file by its path: what a pircd below
// local version 5 passes on is the client's, never a file pircd saved.
function withoutPaths(c: SessionCommand): SessionCommand {
  if (c.body.case !== "prompt" || !c.body.value.attachments.some((a) => a.path)) return c;
  const copy = clone(SessionCommandSchema, c);
  if (copy.body.case === "prompt") for (const a of copy.body.value.attachments) a.path = "";
  return copy;
}
