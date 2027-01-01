// A hosted account's sessions for the web app's Client (core/client.ts),
// which speaks v1alpha1: this turns the account's v1alpha2 frames and its
// channels (docs/e2e.md, sections 4 and 5) into the v1alpha1 frames the
// Client already reads, and the Client's frames into channel messages, so
// that the page changes little. The app's twin is
// app/lib/hosted/sessions.dart. Nothing in it is Node's or the DOM's.
//
//   - The session list is the relay's sealed announcements, each opened
//     with this client's box key and checked (the computer on the newest
//     list, the slot, the ordering value), and shown from what it holds:
//     name, folder, model and the computer's name.
//   - A channel to a computer when it is wanted: for the session being
//     viewed, for requests to its sessions, and for a computer that shows
//     only its launcher, whose launches waiting come only on its channel. It goes to the computer's
//     host endpoint when the relay names one for the session
//     (SessionEntry.host_instance_id), carrying every pi of the computer,
//     and else to the pi process itself. Its first frames are the
//     sessions' whole announcements, which replace the sealed ones, and
//     then each session's messages both ways, as Routed. At most
//     MAX_CLIENT_CHANNELS are open: the session being viewed takes the slot
//     of the one used longest ago, other requests wait for a free one.
//   - On a host endpoint's channel a session's events come only while it is
//     watched (channel.proto, Watch): the session being viewed and the ones
//     viewed before it, at most WATCH_MAX per channel. A session not
//     watched may miss events, so one newly watched asks for its history
//     again (`resync`), as does one the computer says it dropped events of.
//   - The newest list from wherever it comes, taken by the account (`list`);
//     a newer one from a computer is given to the relay too, and channels to
//     computers no longer on it are closed.
//   - Devices and the names the account's phone sealed, as Keys.
//
// What the relay could do in v1alpha1 and cannot here (approve hosts,
// rename or remove a key, issue tokens, push, leave) is not sent: the
// Client then says it could not.
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import type { Timestamp } from "@bufbuild/protobuf/wkt";
import { ROLE_COMPUTER, type AnnouncementSealed, type E2e } from "@pirc/e2e";
import type { Noise, StaticKey } from "@pirc/e2e/noise";
import {
  ErrorCode,
  FrameSchema as V1FrameSchema,
  hex,
  ModelSchema,
  Role,
  SessionAnnouncementSchema,
  SessionEntrySchema as V1SessionEntrySchema,
  SessionMessageSchema,
  type SessionAnnouncement,
  type Frame as V1Frame,
  type SessionEntry as V1SessionEntry,
  type SessionRef,
} from "@pirc/protocol";
import type { Device, DeviceStatus, Devices, Frame, ListBody, SessionEntry, SessionFrame } from "@pirc/protocol/v1alpha2";
import { FrameSchema } from "@pirc/protocol/v1alpha2";
import { ClientChannel, MAX_CLIENT_CHANNELS, type ClientChannelEvents, type ClientChannelOptions } from "@pirc/relay-client/channel";
import type { HostedState } from "@pirc/relay-client/hosted";

import type { RelayView } from "../view.ts";
import { type Carried, MODEL, ModelLink } from "./model.ts";

/** How long a process's channel stays open after its last session ends. */
export const IDLE_CLOSE_MS = 10_000;
/** A process's channel is opened again after this, doubling to a minute. */
export const REOPEN_MIN_MS = 1000;
export const REOPEN_MAX_MS = 60_000;
/** Requests held for a channel not ready yet, per process. */
export const HELD_MAX = 64;
/** Sessions watched at once on a host endpoint's channel (channel.proto, Watch). */
export const WATCH_MAX = 8;
const SESSION_ID_MAX_BYTES = 128;
/** The computers whose last link's copies are kept for their next channel. */
const CARRIED_MAX = 16;

const utf8 = new TextEncoder();
const processId = (hostKey: Uint8Array, instanceId: string) => `${hex(hostKey)} ${instanceId}`;
const sessionKey = (instanceId: string, sessionId: string) => `${instanceId} ${sessionId}`;
// The Client's ID for a pi process (core/client.ts, viewId).
const viewOf = (hostKey: Uint8Array, instanceId: string) => `${hex(hostKey).slice(0, 16)}-${instanceId}`;
const sameBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);

// Whether a session message asks for a history (or does not parse).
function asksHistory(payload: Uint8Array): boolean {
  try {
    return fromBinary(SessionMessageSchema, payload).body.case === "historyRequest";
  } catch {
    return true;
  }
}

// A session's announcement from what the computer sealed: its details (the
// model's provider, the place, the launcher...) when they parse, and its
// text.
function fromSealed(sealed: AnnouncementSealed | undefined): SessionAnnouncement {
  let a = create(SessionAnnouncementSchema);
  if (sealed?.details?.length) {
    try {
      a = fromBinary(SessionAnnouncementSchema, sealed.details);
    } catch {
      // Shown from its text alone.
    }
  }
  a.name = sealed?.sessionName ?? "";
  a.cwd = sealed?.folder ?? "";
  a.hostname = sealed?.computerName ?? "";
  if (sealed?.model && !a.model) a.model = create(ModelSchema, { name: sealed.model });
  return a;
}

/** The account's list as this client holds it. */
export interface HostedList {
  readonly accountId: Uint8Array;
  readonly phoneKey: Uint8Array;
  newest(): { counter: bigint; bytes: Uint8Array; body: ListBody };
  /** Whether the newest list holds this client. */
  listed(): boolean;
  /** A version from the relay or a computer, checked and kept if newer; "ended" once it removed this client, or conflicts. */
  take(bytes: Uint8Array): Promise<"newer" | "old" | "refused" | "ended">;
}

/**
 * The highest names ordering seen and the names that came with it, kept
 * across loads so that the relay cannot bring back older names. A copy of
 * that ordering again, as every login gives it, is refused like an older
 * one, so the names shown after a reload are these.
 */
export interface Seen {
  get(): Promise<{ ordering: bigint; names: Record<string, string> } | undefined>;
  set(ordering: bigint, names: Record<string, string>): Promise<void>;
}

export interface HostedSessionsOptions {
  e2e: E2e;
  noise: Noise;
  list: HostedList;
  /** This client's channel key, for Noise, and its box key's secret, for what the relay stores. */
  channelKey: StaticKey;
  boxSecret: Uint8Array;
  /** Sends a frame to the relay; false when it could not. */
  sendRelay(f: Frame): boolean;
  /** Each frame for the Client, in order. */
  toClient(f: V1Frame): void;
  /** The connection's state, for the Client. */
  relayState(r: RelayView): void;
  /** The newest list no longer holds this client, or the phone signed two with one counter. */
  onEnded?(): void;
  seen?: Seen;
  now?(): bigint;
  log?(msg: string): void;
  idleMs?: number;
  /** A session whose events may have been missed: the Client asks for its history again. */
  resync?(ref: SessionRef): void;
  /** Makes a channel, for tests; a ClientChannel by default. */
  channel?(o: ClientChannelOptions): ClientChannel;
  /** Whether to speak the session protocol v2 to a host endpoint that serves it (model.ts); on by default. */
  model?: boolean;
  /** A computer's v2 state changed (ModelLink), for what the page reads of it. */
  modelChanged?(hostKey: Uint8Array, link: ModelLink, instance: string | undefined, session: string | undefined): void;
}

interface Session {
  ref: SessionRef;
  sealed?: AnnouncementSealed;
  announcedAt?: Timestamp;
  whole?: Uint8Array;
  // A computer's own session, which only starts agents (startsAgents).
  launcher?: boolean;
}

// What a channel goes to: a pi process connected directly, or a
// computer's host endpoint, which carries the sessions of every pi there.
interface Process {
  hostKey: Uint8Array;
  instanceId: string;
  host: boolean;
  // By sessionKey: a host endpoint's are of several pis.
  sessions: Map<string, Session>;
  // A host endpoint's sessions watched, by sessionKey, the one viewed last first.
  watched: string[];
  channel?: ClientChannel;
  // The channel speaks the session protocol v2: its sessions go through this.
  model?: ModelLink;
  held: [SessionRef, Uint8Array][];
  reopen?: ReturnType<typeof setTimeout>;
  idle?: ReturnType<typeof setTimeout>;
  backoff: number;
  // When a session of it was last viewed or sent to, for which channel goes first.
  used: number;
  // Its channel went, or waited, while it had sessions: they catch up once it is ready.
  missed: boolean;
  // A request waits for it that someone asked for (not a history): it takes a slot at once.
  urgent: boolean;
}

export class HostedSessions implements ClientChannelEvents {
  private readonly processes = new Map<string, Process>();
  // What each computer's last v2 link held, by process ID, for its next
  // channel's, whether the channel or the relay connection went: a session
  // comes back with what it missed, not whole (ModelLink.carry).
  private readonly carried = new Map<string, Carried>();
  // The host endpoint each pi's sessions are reached through, by the pi's
  // processId; a pi not here is reached directly.
  private readonly via = new Map<string, string>();
  // The highest ordering value seen per computer and session.
  private readonly highest = new Map<string, bigint>();
  private namesHighest: bigint | undefined;
  private launchersSoon?: ReturnType<typeof setTimeout>;
  // The kept highest read, before any names are opened; then each Devices in turn.
  private namesChain: Promise<void>;
  private names = new Map<string, string>();
  // Each computer's own name, from what it sealed, by signing key in hex.
  private readonly computerNames = new Map<string, string>();
  private devices: Devices | undefined;
  private ready = false;
  private ended = false;
  private disposed = false;
  // Opens given up before the relay answered them: closed when it does.
  private readonly abandoned = new Set<string>();
  private publishes = 0;
  // The session being viewed, by the Client's ID (core/client.ts, viewId).
  private viewed: string | undefined;
  // Lists taken one at a time, in the order they came.
  private lists: Promise<void> = Promise.resolve();

  constructor(private readonly o: HostedSessionsOptions) {
    this.namesChain = this.loadSeen();
  }

  private get connected(): boolean {
    return this.ready && !this.ended && !this.disposed;
  }

  private now(): bigint {
    return this.o.now ? this.o.now() : BigInt(Date.now());
  }

  /** Ends every channel and stops taking frames. */
  dispose(): void {
    if (this.disposed) return;
    clearTimeout(this.launchersSoon);
    this.closeAll("stopped", true);
    this.disposed = true;
    this.ready = false;
    this.abandoned.clear();
  }

  // --- From the connection -----------------------------------------------

  onState(s: HostedState): void {
    if (this.ended || this.disposed) return;
    if (s.kind !== "ready") {
      this.ready = false;
      this.abandoned.clear();
      this.closeAll("the connection went", false);
      // A removed key is given the newest list, then refused: this client
      // learns of its removal from that list, which it may hold already.
      if (s.kind === "refused" && !this.o.list.listed()) return this.endNow();
      this.o.relayState(
        s.kind === "connecting"
          ? { state: "connecting" }
          : s.kind === "offline" || s.kind === "refused"
            ? { state: "offline", reason: s.reason }
            : s.kind === "unsupported"
              ? { state: "refused", reason: s.reason }
              : { state: "stopped" },
      );
      return;
    }
    this.ready = true;
    const w = s.welcome;
    this.lists = this.lists.then(async () => {
      if (w.list.length) await this.take(w.list, true);
      if (this.disposed || this.ended) return;
      if (!this.o.list.listed()) return this.endNow();
      if (!this.connected) return;
      // The relay is behind this client: it is given the newer version.
      if (w.listCounter < this.o.list.newest().counter) this.publish(this.o.list.newest().bytes);
      if (w.locked) return this.o.relayState({ state: "offline", reason: "the account is locked" });
      this.o.relayState({ state: "ready" });
    });
  }

  onFrame(f: Frame): void {
    if (this.ended || this.disposed) return;
    const b = f.body;
    switch (b.case) {
      case "list":
        this.lists = this.lists.then(() => this.take(b.value.list, true));
        return;
      case "sessionList": {
        const sessions: V1SessionEntry[] = [];
        for (const e of b.value.sessions) {
          const entry = this.sealedEntry(e);
          if (entry) sessions.push(entry);
        }
        this.o.toClient(create(V1FrameSchema, { body: { case: "sessionList", value: { sessions, more: b.value.more } } }));
        // The rest of the list may hold the computer's sessions.
        if (!b.value.more) this.openLaunchers();
        return;
      }
      case "sessionUpdated": {
        if (!b.value.entry) return;
        const entry = this.sealedEntry(b.value.entry);
        if (entry) this.o.toClient(create(V1FrameSchema, { body: { case: "sessionUpdated", value: { entry } } }));
        return this.openLaunchers();
      }
      case "sessionEnded":
        if (b.value.session) this.sessionEnded(b.value.session);
        return this.openLaunchers();
      case "devices": {
        const d = b.value;
        this.namesChain = this.namesChain.then(async () => {
          if (this.disposed) return;
          this.devices = d;
          try {
            if (d.names.length) await this.openNames(d.names);
          } catch (e) {
            // A failed write of the ordering: these names wait for the next.
            this.o.log?.(`hosted: names not taken: ${(e as Error).message}`);
          }
          if (!this.disposed) this.sendKeys();
        });
        return;
      }
      case "channelOpened": {
        const { requestId, channelId } = b.value;
        if (this.abandoned.delete(requestId)) {
          this.o.sendRelay(create(FrameSchema, { body: { case: "closeChannel", value: { channelId, code: ErrorCode.SESSION_GONE } } }));
          return;
        }
        for (const ch of this.channels()) if (ch.requestId === requestId) ch.opened(channelId);
        return;
      }
      case "channelMessage":
        this.byId(b.value.channelId)?.message(b.value.message);
        return;
      case "closeChannel":
        this.byId(b.value.channelId)?.close(b.value.code, `the relay closed it (${ErrorCode[b.value.code]})`, false);
        return;
      case "error": {
        const e = b.value;
        if (!e.requestId) return this.o.log?.(`hosted: relay: ${e.message}`);
        this.abandoned.delete(e.requestId);
        for (const ch of this.channels()) if (ch.requestId === e.requestId && ch.id === undefined) ch.refused(`the relay: ${e.message}`);
        this.o.toClient(create(V1FrameSchema, { body: { case: "error", value: e } }));
        return;
      }
      default:
        return;
    }
  }

  private channels(): ClientChannel[] {
    return [...this.processes.values()].flatMap((p) => (p.channel ? [p.channel] : []));
  }

  private byId(id: bigint): ClientChannel | undefined {
    return this.channels().find((ch) => ch.id === id);
  }

  // --- The list ----------------------------------------------------------

  private async take(bytes: Uint8Array, fromRelay: boolean): Promise<void> {
    const t = await this.o.list.take(bytes);
    if (this.disposed || this.ended) return;
    if (t === "refused") this.o.log?.("hosted: a list was refused");
    if (t === "ended") return this.endNow();
    if (t === "newer") {
      // A version a computer had and the relay did not is given to the relay.
      if (!fromRelay) this.publish(bytes);
      this.newer();
    }
  }

  private publish(list: Uint8Array): void {
    this.o.sendRelay(create(FrameSchema, { body: { case: "publishList", value: { requestId: `list${++this.publishes}`, list } } }));
  }

  private endNow(): void {
    if (this.ended) return;
    this.ended = true;
    this.closeAll("this browser was removed from the account", true);
    this.o.relayState({ state: "refused", reason: "this browser was removed from the account" });
    this.o.onEnded?.();
  }

  /** The account's list rose by another way than this one's take (another tab): acted on as a newer one. */
  listChanged(): void {
    if (this.disposed || this.ended) return;
    this.newer();
  }

  private newer(): void {
    if (!this.o.list.listed()) return this.endNow();
    // Channels to computers no longer on it, and their sessions, go.
    for (const p of [...this.processes.values()]) if (!this.computer(p.hostKey)) this.dropProcess(p, "its computer is no longer on the list");
    this.sendKeys();
  }

  private computer(hostKey: Uint8Array): Device | undefined {
    return this.o.list.newest().body.devices.find((d) => d.role === ROLE_COMPUTER && sameBytes(d.signingKey, hostKey));
  }

  // --- Sessions ----------------------------------------------------------

  // A sealed entry opened and checked, as the Client's entry; undefined
  // when it does not check out, which leaves the session out.
  private sealedEntry(e: SessionEntry): V1SessionEntry | undefined {
    const ref = e.session;
    if (!ref || !e.sealed.length) return undefined;
    if (!this.computer(ref.hostKey)) return undefined;
    const sessionId = utf8.encode(ref.sessionId);
    if (sessionId.length < 1 || sessionId.length > SESSION_ID_MAX_BYTES) return undefined;
    const key = `${hex(ref.hostKey)}/${ref.sessionId}`;
    const before = this.processOf(ref);
    const known = before?.sessions.get(sessionKey(ref.instanceId, ref.sessionId));
    // A session not held now, as after the connection went, takes the copy
    // it last took again: an idle computer announces nothing newer, and its
    // session would stay out. An older copy is still refused.
    const highest = this.highest.get(key);
    const newest = this.o.list.newest().body;
    const r = this.o.e2e.openAnnouncement({
      sealed: e.sealed,
      slot: { accountId: this.o.list.accountId, computerKey: ref.hostKey, sessionId },
      recipientSecretKey: this.o.boxSecret,
      list: { counter: newest.counter, devices: newest.devices },
      highest: known === undefined && highest !== undefined ? highest - 1n : (highest ?? null),
      now: this.now(),
    });
    if (r.result !== "accepted") {
      // An older copy than one seen keeps the one seen; anything else is
      // left out, and opens nothing.
      if (r.reason === "ordering" && known && (known.sealed || known.whole)) return this.entry(known);
      this.o.log?.(`hosted: an announcement was refused: ${r.reason}`);
      return undefined;
    }
    this.highest.set(key, r.ordering);
    const p = this.reach(ref, e.hostInstanceId);
    if (before && before !== p) this.forget(before, ref);
    const k = sessionKey(ref.instanceId, ref.sessionId);
    let s = p.sessions.get(k);
    if (!s) p.sessions.set(k, (s = known ?? { ref: { ...ref } }));
    this.viewing(p);
    s.sealed = r.body;
    s.launcher = fromSealed(r.body).startsAgents;
    const own = r.body.computerName;
    if (own && this.computerNames.get(hex(ref.hostKey)) !== own) {
      this.computerNames.set(hex(ref.hostKey), own);
      if (this.devices) this.sendKeys();
    }
    s.announcedAt = e.announcedAt;
    return this.entry(s);
  }

  private entry(s: Session): V1SessionEntry {
    const sealed = s.sealed;
    const payload = s.whole ?? toBinary(SessionAnnouncementSchema, fromSealed(sealed));
    return create(V1SessionEntrySchema, { session: s.ref, hostLabel: this.hostLabel(s.ref.hostKey, sealed?.computerName), payload, announcedAt: s.announcedAt });
  }

  // The name the account's phone gave the computer, or the computer's own.
  private hostLabel(hostKey: Uint8Array, own: string | undefined): string {
    return this.names.get(hex(hostKey)) ?? own ?? "";
  }

  private sessionEnded(ref: SessionRef): void {
    const p = this.processOf(ref);
    this.o.toClient(create(V1FrameSchema, { body: { case: "sessionEnded", value: { session: ref } } }));
    if (p) this.forget(p, ref);
  }

  // A session that ended, or moved to another process: unwatched, and its
  // process closes once it has none left.
  private forget(p: Process, ref: SessionRef): void {
    const k = sessionKey(ref.instanceId, ref.sessionId);
    p.sessions.delete(k);
    const at = p.watched.indexOf(k);
    if (at >= 0) {
      p.watched.splice(at, 1);
      if (p.channel?.ready) (p.model ?? p.channel).unwatch(ref.instanceId, ref.sessionId);
    }
    const pid = processId(ref.hostKey, ref.instanceId);
    if (this.via.get(pid) === p.instanceId && ![...p.sessions.values()].some((s) => s.ref.instanceId === ref.instanceId)) this.via.delete(pid);
    this.idleSoon(p);
  }

  // A process with no session left closes its channel after a while.
  private idleSoon(p: Process): void {
    if (p.sessions.size) return;
    clearTimeout(p.idle);
    p.idle = setTimeout(() => this.dropProcess(p, "no sessions left"), this.o.idleMs ?? IDLE_CLOSE_MS);
  }

  // --- Processes and their channels --------------------------------------

  // The process a session's messages go through: its host endpoint's, or
  // its pi's.
  private processOf(ref: SessionRef): Process | undefined {
    const [instanceId] = this.target(ref);
    return this.processes.get(processId(ref.hostKey, instanceId));
  }

  // The instance a session's channel goes to, and whether it is a host
  // endpoint's.
  private target(ref: SessionRef): [string, boolean] {
    const via = this.via.get(processId(ref.hostKey, ref.instanceId));
    if (via !== undefined) return [via, true];
    return [ref.instanceId, this.processes.get(processId(ref.hostKey, ref.instanceId))?.host ?? false];
  }

  // A session's process from what the relay says of it: its host
  // endpoint's instance, or "" for a pi connected directly.
  private reach(ref: SessionRef, hostInstanceId: string): Process {
    const pid = processId(ref.hostKey, ref.instanceId);
    if (hostInstanceId && hostInstanceId !== ref.instanceId) this.via.set(pid, hostInstanceId);
    else this.via.delete(pid);
    return this.process(ref.hostKey, hostInstanceId || ref.instanceId, hostInstanceId !== "", false);
  }

  // A process, made if new; its channel is opened when wanted, as for a
  // request, or when it is the one being viewed.
  private process(hostKey: Uint8Array, instanceId: string, host: boolean, want: boolean): Process {
    const id = processId(hostKey, instanceId);
    let p = this.processes.get(id);
    if (!p) this.processes.set(id, (p = { hostKey: hostKey.slice(), instanceId, host, sessions: new Map(), watched: [], held: [], backoff: REOPEN_MIN_MS, used: 0, missed: false, urgent: false }));
    clearTimeout(p.idle);
    p.idle = undefined;
    if (want) p.used = Date.now();
    if ((want || this.isViewed(p)) && !p.channel && !p.reopen) this.open(p);
    return p;
  }

  private isViewed(p: Process): boolean {
    return this.viewed === viewOf(p.hostKey, p.instanceId) || this.viewedKey(p) !== undefined;
  }

  // The viewed session's key, when the process carries it.
  private viewedKey(p: Process): string | undefined {
    if (!this.viewed) return undefined;
    for (const [k, s] of p.sessions) if (viewOf(s.ref.hostKey, s.ref.instanceId) === this.viewed) return k;
    return undefined;
  }

  // The viewed session, on a host endpoint, is watched first: one not
  // watched before takes the place of the one viewed longest ago, and asks
  // for its history again, since it may have missed events.
  private watchViewed(p: Process): void {
    if (!p.host) return;
    const k = this.viewedKey(p);
    if (k === undefined) return;
    const at = p.watched.indexOf(k);
    if (at === 0) return;
    if (at > 0) {
      p.watched.splice(at, 1);
      p.watched.unshift(k);
      return;
    }
    const ch = p.channel?.ready ? (p.model ?? p.channel) : undefined;
    if (p.watched.length >= WATCH_MAX) {
      const out = p.sessions.get(p.watched.pop()!);
      if (ch && out) ch.unwatch(out.ref.instanceId, out.ref.sessionId);
    }
    p.watched.unshift(k);
    const s = p.sessions.get(k)!;
    if (ch && ch.watch(s.ref.instanceId, s.ref.sessionId)) this.o.resync?.(s.ref);
  }

  // A session came to a process: if it is the one viewed, it is watched,
  // and the process's channel opened.
  private viewing(p: Process): void {
    if (!this.connected || this.viewedKey(p) === undefined) return;
    this.watchViewed(p);
    if (!p.channel && !p.reopen) this.open(p);
  }

  // Whether a process needs its channel: viewed, with requests waiting, or
  // showing only its computer's launcher.
  private wanted(p: Process): boolean {
    return this.isViewed(p) || p.held.length > 0 || this.launcherAlone(p);
  }

  // A computer with no session but its launcher: nothing views it, and the
  // launches waiting on it come only on its channel, so it has one.
  private launcherAlone(p: Process): boolean {
    if (!p.sessions.size) return false;
    for (const s of p.sessions.values()) if (!s.launcher) return false;
    return true;
  }

  // Looked at once the frames at hand are taken, so that a launcher listed
  // before its computer's sessions opens nothing.
  private openLaunchers(): void {
    if (this.launchersSoon) return;
    this.launchersSoon = setTimeout(() => {
      this.launchersSoon = undefined;
      if (!this.connected || this.disposed) return;
      for (const p of this.processes.values()) if (!p.channel && !p.reopen && this.launcherAlone(p)) this.open(p);
    }, 0);
  }

  /**
   * The session the page shows, by the Client's ID, or none: its process
   * gets a channel at once, taking the slot of the one used longest ago
   * when every slot is taken.
   */
  view(id: string | undefined): void {
    this.viewed = id;
    if (!id || !this.connected) return;
    for (const p of this.processes.values()) {
      if (!this.isViewed(p)) continue;
      p.used = Date.now();
      this.watchViewed(p);
      if (p.channel) return;
      clearTimeout(p.reopen);
      p.reopen = undefined;
      p.backoff = REOPEN_MIN_MS;
      return this.open(p);
    }
  }

  // Closes the channel used longest ago, other than the one for `p`, to
  // make room for it; false when there is none to close.
  private evictFor(p: Process): boolean {
    let oldest: Process | undefined;
    for (const q of this.processes.values()) {
      if (q === p || !q.channel || this.isViewed(q)) continue;
      if (!oldest || q.used < oldest.used) oldest = q;
    }
    if (!oldest) return false;
    const ch = oldest.channel!;
    oldest.channel = undefined;
    this.endModel(oldest);
    if (oldest.sessions.size) oldest.missed = true;
    this.o.log?.(`hosted: channel to ${oldest.instanceId} closed for ${p.instanceId}`);
    ch.close(ErrorCode.SESSION_GONE, "another session is viewed");
    if (oldest.held.length) this.later(oldest);
    return true;
  }

  private open(p: Process): void {
    p.reopen = undefined;
    if (!this.connected) return;
    const computer = this.computer(p.hostKey);
    if (!computer) return;
    if (this.channels().length >= MAX_CLIENT_CHANNELS && !((this.isViewed(p) || p.urgent) && this.evictFor(p))) {
      this.o.log?.(`hosted: ${MAX_CLIENT_CHANNELS} channels open; ${p.instanceId} waits`);
      if (p.sessions.size) p.missed = true;
      return this.later(p);
    }
    const options: ClientChannelOptions = {
      noise: this.o.noise,
      staticKey: this.o.channelKey,
      hostKey: p.hostKey,
      hostChannelKey: computer.channelKey,
      instanceId: p.instanceId,
      accountId: this.o.list.accountId,
      list: this.o.list.newest().bytes,
      send: (f) => this.o.sendRelay(f),
      events: this,
    };
    const ch = (p.channel = this.o.channel?.(options) ?? new ClientChannel(options));
    void ch.open();
  }

  private later(p: Process): void {
    clearTimeout(p.reopen);
    p.reopen = setTimeout(() => this.open(p), p.backoff);
    p.backoff = Math.min(p.backoff * 2, REOPEN_MAX_MS);
  }

  private of(ch: ClientChannel): Process | undefined {
    for (const p of this.processes.values()) if (p.channel === ch) return p;
    return undefined;
  }

  listState(ch: ClientChannel, _counter: bigint, newer: Uint8Array | undefined, models: number[] = []): void {
    const p = this.of(ch);
    if (!p) return;
    p.backoff = REOPEN_MIN_MS;
    if (newer) this.lists = this.lists.then(() => this.take(newer, false));
    // A host endpoint that serves v2 is spoken to in v2, before anything else.
    if (p.host && this.o.model !== false && models.includes(MODEL)) {
      const link: ModelLink = new ModelLink({
        channel: ch,
        frame: (f) => this.session(ch, f),
        changed: (instance, session) => this.o.modelChanged?.(p.hostKey, link, instance, session),
        // A session the computer told of only on this channel has no
        // SessionEnded from the relay: its row goes on the computer's word.
        gone: (instance, session) => this.sessionEnded({ $typeName: "pirc.v1alpha1.SessionRef", hostKey: p.hostKey, instanceId: instance, sessionId: session }),
        log: this.o.log,
        from: this.carried.get(processId(p.hostKey, p.instanceId)),
      });
      this.carried.delete(processId(p.hostKey, p.instanceId));
      if (link.start()) {
        p.model = link;
        this.o.log?.(`hosted: channel to ${p.instanceId} speaks v2`);
      }
    }
    const wire = p.model ?? ch;
    // Watches first, so that the histories asked after them are followed
    // by every event.
    for (const k of p.watched) {
      const s = p.sessions.get(k);
      if (s) wire.watch(s.ref.instanceId, s.ref.sessionId);
    }
    for (const [ref, m] of p.held) wire.sendSession(p.host ? ref.instanceId : "", ref.sessionId, m);
    p.held = [];
    p.urgent = false;
    if (p.missed) {
      p.missed = false;
      // A host endpoint's sessions not watched catch up once watched.
      for (const s of p.sessions.values()) if (!p.host || p.watched.includes(sessionKey(s.ref.instanceId, s.ref.sessionId))) this.o.resync?.(s.ref);
    }
    this.idleSoon(p);
    this.sendKeys();
  }

  session(ch: ClientChannel, f: SessionFrame): void {
    const p = this.of(ch);
    if (!p) return;
    // A host endpoint names each session's pi; a pi's channel carries its own.
    if (p.host && !f.instanceId) return ch.close(ErrorCode.INVALID, "a session frame names no pi");
    const instanceId = p.host ? f.instanceId : p.instanceId;
    const ref: SessionRef = { $typeName: "pirc.v1alpha1.SessionRef", hostKey: p.hostKey, sessionId: f.sessionId, instanceId };
    const k = sessionKey(instanceId, f.sessionId);
    const b = f.body;
    if (b.case === "announcement") {
      let a: SessionAnnouncement;
      try {
        a = fromBinary(SessionAnnouncementSchema, b.value);
      } catch {
        return ch.close(ErrorCode.INVALID, "an announcement did not parse");
      }
      let s = p.sessions.get(k);
      if (!s) {
        p.sessions.set(k, (s = { ref }));
        if (p.host && instanceId !== p.instanceId) this.via.set(processId(p.hostKey, instanceId), p.instanceId);
      }
      s.whole = b.value.slice();
      s.launcher = a.startsAgents;
      clearTimeout(p.idle);
      p.idle = undefined;
      this.o.toClient(create(V1FrameSchema, { body: { case: "sessionUpdated", value: { entry: this.entry(s) } } }));
      this.watchViewed(p);
    } else if (b.case === "message") {
      this.o.toClient(create(V1FrameSchema, { body: { case: "routed", value: { session: ref, payload: b.value } } }));
    } else if (b.case === "resync" && p.host) {
      // Events of it the computer dropped: its history is asked again.
      this.o.resync?.(ref);
    } else {
      ch.close(ErrorCode.INVALID, "an empty session frame");
    }
  }

  v2(ch: ClientChannel, frame: Uint8Array): void {
    this.of(ch)?.model?.receive(frame);
  }

  /** The v2 link a session is reached through, when its computer speaks v2. */
  modelOf(ref: SessionRef): ModelLink | undefined {
    return this.processOf(ref)?.model;
  }

  /** The v2 links open now, one per computer that speaks it. */
  models(): ModelLink[] {
    return [...this.processes.values()].flatMap((p) => (p.model ? [p.model] : []));
  }

  closed(ch: ClientChannel, why: string): void {
    // Opened, and not answered yet: the relay's answer is closed when it comes.
    if (ch.id === undefined && ch.sentOpen && this.ready) this.abandoned.add(ch.requestId);
    const p = this.of(ch);
    if (!p) return;
    this.o.log?.(`hosted: channel to ${p.instanceId} closed: ${why}`);
    p.channel = undefined;
    this.endModel(p);
    if (!this.connected || this.processes.get(processId(p.hostKey, p.instanceId)) !== p) return;
    if (p.sessions.size) p.missed = true;
    if (this.wanted(p)) this.later(p);
  }

  // Closes a process's v2 link, and takes what the page read from it
  // away: its sessions are shown from today's announcements alone.
  private endModel(p: Process): void {
    const link = p.model;
    p.model = undefined;
    if (!link) return;
    const id = processId(p.hostKey, p.instanceId);
    this.carried.delete(id);
    this.carried.set(id, link.carry());
    if (this.carried.size > CARRIED_MAX) this.carried.delete(this.carried.keys().next().value!);
    link.close();
    this.o.modelChanged?.(p.hostKey, link, undefined, undefined);
  }

  // Ends a process's channel and its sessions.
  private dropProcess(p: Process, why: string): void {
    clearTimeout(p.idle);
    clearTimeout(p.reopen);
    this.processes.delete(processId(p.hostKey, p.instanceId));
    for (const [pid, at] of [...this.via]) if (at === p.instanceId && pid.startsWith(`${hex(p.hostKey)} `)) this.via.delete(pid);
    const ch = p.channel;
    p.channel = undefined;
    this.endModel(p);
    ch?.close(ErrorCode.PERMISSION_DENIED, why);
    for (const s of p.sessions.values()) this.o.toClient(create(V1FrameSchema, { body: { case: "sessionEnded", value: { session: s.ref } } }));
    p.sessions.clear();
  }

  // Every channel ends, and every process is forgotten: after a new login
  // the session list brings them back.
  private closeAll(why: string, tell: boolean): void {
    for (const p of this.processes.values()) {
      clearTimeout(p.idle);
      clearTimeout(p.reopen);
      const ch = p.channel;
      p.channel = undefined;
      this.endModel(p);
      ch?.close(ErrorCode.SESSION_GONE, why, tell);
    }
    this.processes.clear();
    this.via.clear();
  }

  // --- Devices and names ---------------------------------------------------

  private async loadSeen(): Promise<void> {
    const kept = await this.o.seen?.get().catch(() => undefined);
    if (kept === undefined || kept.ordering < 0n || (this.namesHighest !== undefined && kept.ordering <= this.namesHighest)) return;
    this.namesHighest = kept.ordering;
    this.names = new Map(Object.entries(kept.names));
  }

  private async openNames(sealed: Uint8Array): Promise<void> {
    const newest = this.o.list.newest().body;
    const r = this.o.e2e.openNames({
      sealed,
      accountId: this.o.list.accountId,
      list: { counter: newest.counter, devices: newest.devices },
      phoneKey: this.o.list.phoneKey,
      recipientSecretKey: this.o.boxSecret,
      highest: this.namesHighest ?? null,
      now: this.now(),
    });
    if (r.result !== "accepted") {
      if (r.result === "refused" && r.reason !== "ordering") this.o.log?.(`hosted: names refused: ${r.reason}`);
      return;
    }
    const names = new Map(r.names.map((n) => [hex(n.signingKey), n.name]));
    this.namesHighest = r.ordering;
    await this.o.seen?.set(r.ordering, Object.fromEntries(names));
    if (this.disposed) return;
    const before = this.names;
    this.names = names;
    // A computer's sessions show under its name: given again when it changed.
    for (const p of this.processes.values()) {
      const k = hex(p.hostKey);
      if (before.get(k) === this.names.get(k)) continue;
      for (const s of p.sessions.values()) this.o.toClient(create(V1FrameSchema, { body: { case: "sessionUpdated", value: { entry: this.entry(s) } } }));
    }
  }

  private sendKeys(): void {
    const status = new Map<string, DeviceStatus>((this.devices?.devices ?? []).map((d) => [hex(d.publicKey), d]));
    const keys = this.o.list.newest().body.devices.map((d) => {
      const k = hex(d.signingKey);
      return {
        publicKey: d.signingKey,
        role: d.role === ROLE_COMPUTER ? Role.HOST : Role.CLIENT,
        label: this.names.get(k) ?? this.computerNames.get(k) ?? "",
        online: status.get(k)?.online ?? false,
        push: status.get(k)?.push ?? false,
        readKey: d.readOnlyKey.length > 0,
      };
    });
    this.o.toClient(create(V1FrameSchema, { body: { case: "keys", value: { keys } } }));
  }

  // --- From the Client -----------------------------------------------------

  /** The bytes held back on their way to a session's computer. */
  backlog(ref: SessionRef): number {
    const p = this.processOf(ref);
    if (!p) return 0;
    return (p.channel?.backlog ?? 0) + p.held.reduce((n, [, m]) => n + m.length, 0);
  }

  /** A frame the Client sends; false when it could not be sent. */
  fromClient(f: V1Frame): boolean {
    if (!this.connected) return false;
    const b = f.body;
    switch (b.case) {
      case "subscribeSessions":
        return this.o.sendRelay(create(FrameSchema, { body: { case: "subscribeSessions", value: {} } }));
      case "watchKeys":
        this.sendKeys();
        return this.o.sendRelay(create(FrameSchema, { body: { case: "watchDevices", value: {} } }));
      case "watchPendingHosts":
        // No host waits for approval: the list is the account.
        return true;
      case "attach": {
        // The computer sends every channel each session's events.
        const ref = b.value.session;
        if (ref && this.computer(ref.hostKey)) this.process(ref.hostKey, ...this.target(ref), false);
        return true;
      }
      case "detach":
        return true;
      case "routed": {
        const ref = b.value.session;
        if (!ref || !this.computer(ref.hostKey)) return false;
        // What someone asked for, as a prompt or a new agent, does not wait
        // for a slot as the histories every listed session asks for do.
        const existing = this.processOf(ref);
        if (existing && !existing.channel && !asksHistory(b.value.payload)) {
          existing.urgent = true;
          clearTimeout(existing.reopen);
          existing.reopen = undefined;
        }
        const p = this.process(ref.hostKey, ...this.target(ref), true);
        const ch = p.channel;
        if (ch?.ready) return (p.model ?? ch).sendSession(p.host ? ref.instanceId : "", ref.sessionId, b.value.payload);
        if (p.held.length >= HELD_MAX) return false;
        p.held.push([{ ...ref }, b.value.payload.slice()]);
        return true;
      }
      default:
        return false;
    }
  }
}
