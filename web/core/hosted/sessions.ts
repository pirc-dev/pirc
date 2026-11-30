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
//   - For every pi process with a session, a channel: its first frames are
//     the sessions' whole announcements, which replace the sealed ones, and
//     then each session's messages both ways, as Routed.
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
import { ROLE_COMPUTER, type AnnouncementText, type E2e } from "@pirc/e2e";
import type { Noise, StaticKey } from "@pirc/e2e/noise";
import {
  ErrorCode,
  FrameSchema as V1FrameSchema,
  hex,
  Role,
  SessionAnnouncementSchema,
  SessionEntrySchema as V1SessionEntrySchema,
  type Frame as V1Frame,
  type SessionEntry as V1SessionEntry,
  type SessionRef,
} from "@pirc/protocol";
import type { Device, DeviceStatus, Devices, Frame, ListBody, SessionEntry, SessionFrame } from "@pirc/protocol/v1alpha2";
import { FrameSchema } from "@pirc/protocol/v1alpha2";
import { ClientChannel, MAX_CLIENT_CHANNELS, type ClientChannelEvents } from "@pirc/relay-client/channel";
import type { HostedState } from "@pirc/relay-client/hosted";

import type { RelayView } from "../view.ts";

/** How long a process's channel stays open after its last session ends. */
export const IDLE_CLOSE_MS = 10_000;
/** A process's channel is opened again after this, doubling to a minute. */
export const REOPEN_MIN_MS = 1000;
export const REOPEN_MAX_MS = 60_000;
/** Requests held for a channel not ready yet, per process. */
export const HELD_MAX = 64;
const SESSION_ID_MAX_BYTES = 128;

const utf8 = new TextEncoder();
const processId = (hostKey: Uint8Array, instanceId: string) => `${hex(hostKey)} ${instanceId}`;
const sameBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);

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
}

interface Session {
  ref: SessionRef;
  sealed?: AnnouncementText;
  announcedAt?: Timestamp;
  whole?: Uint8Array;
}

interface Process {
  hostKey: Uint8Array;
  instanceId: string;
  sessions: Map<string, Session>;
  channel?: ClientChannel;
  held: [string, Uint8Array][];
  reopen?: ReturnType<typeof setTimeout>;
  idle?: ReturnType<typeof setTimeout>;
  backoff: number;
}

export class HostedSessions implements ClientChannelEvents {
  private readonly processes = new Map<string, Process>();
  // The highest ordering value seen per computer and session.
  private readonly highest = new Map<string, bigint>();
  private namesHighest: bigint | undefined;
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
        return this.o.toClient(create(V1FrameSchema, { body: { case: "sessionList", value: { sessions, more: b.value.more } } }));
      }
      case "sessionUpdated": {
        if (!b.value.entry) return;
        const entry = this.sealedEntry(b.value.entry);
        if (entry) this.o.toClient(create(V1FrameSchema, { body: { case: "sessionUpdated", value: { entry } } }));
        return;
      }
      case "sessionEnded":
        if (b.value.session) this.sessionEnded(b.value.session);
        return;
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
    const known = this.processes.get(processId(ref.hostKey, ref.instanceId))?.sessions.get(ref.sessionId);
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
    const p = this.process(ref.hostKey, ref.instanceId);
    let s = p.sessions.get(ref.sessionId);
    if (!s) p.sessions.set(ref.sessionId, (s = { ref: { ...ref } }));
    s.sealed = r.body;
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
    const payload =
      s.whole ??
      toBinary(
        SessionAnnouncementSchema,
        create(SessionAnnouncementSchema, {
          name: sealed?.sessionName ?? "",
          cwd: sealed?.folder ?? "",
          hostname: sealed?.computerName ?? "",
          model: sealed?.model ? { name: sealed.model } : undefined,
        }),
      );
    return create(V1SessionEntrySchema, { session: s.ref, hostLabel: this.hostLabel(s.ref.hostKey, sealed?.computerName), payload, announcedAt: s.announcedAt });
  }

  // The name the account's phone gave the computer, or the computer's own.
  private hostLabel(hostKey: Uint8Array, own: string | undefined): string {
    return this.names.get(hex(hostKey)) ?? own ?? "";
  }

  private sessionEnded(ref: SessionRef): void {
    const p = this.processes.get(processId(ref.hostKey, ref.instanceId));
    p?.sessions.delete(ref.sessionId);
    this.o.toClient(create(V1FrameSchema, { body: { case: "sessionEnded", value: { session: ref } } }));
    if (p) this.idleSoon(p);
  }

  // A process with no session left closes its channel after a while.
  private idleSoon(p: Process): void {
    if (p.sessions.size) return;
    clearTimeout(p.idle);
    p.idle = setTimeout(() => this.dropProcess(p, "no sessions left"), this.o.idleMs ?? IDLE_CLOSE_MS);
  }

  // --- Processes and their channels --------------------------------------

  private process(hostKey: Uint8Array, instanceId: string): Process {
    const id = processId(hostKey, instanceId);
    let p = this.processes.get(id);
    if (!p) this.processes.set(id, (p = { hostKey: hostKey.slice(), instanceId, sessions: new Map(), held: [], backoff: REOPEN_MIN_MS }));
    clearTimeout(p.idle);
    p.idle = undefined;
    if (!p.channel && !p.reopen) this.open(p);
    return p;
  }

  private open(p: Process): void {
    p.reopen = undefined;
    if (!this.connected) return;
    const computer = this.computer(p.hostKey);
    if (!computer) return;
    if (this.channels().length >= MAX_CLIENT_CHANNELS) {
      this.o.log?.(`hosted: ${MAX_CLIENT_CHANNELS} channels open; ${p.instanceId} waits`);
      return this.later(p);
    }
    const ch = (p.channel = new ClientChannel({
      noise: this.o.noise,
      staticKey: this.o.channelKey,
      hostKey: p.hostKey,
      hostChannelKey: computer.channelKey,
      instanceId: p.instanceId,
      accountId: this.o.list.accountId,
      list: this.o.list.newest().bytes,
      send: (f) => this.o.sendRelay(f),
      events: this,
    }));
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

  listState(ch: ClientChannel, _counter: bigint, newer: Uint8Array | undefined): void {
    const p = this.of(ch);
    if (!p) return;
    p.backoff = REOPEN_MIN_MS;
    if (newer) this.lists = this.lists.then(() => this.take(newer, false));
    for (const [sessionId, m] of p.held) ch.sendSession(sessionId, m);
    p.held = [];
    this.idleSoon(p);
    this.sendKeys();
  }

  session(ch: ClientChannel, f: SessionFrame): void {
    const p = this.of(ch);
    if (!p) return;
    const ref: SessionRef = { $typeName: "pirc.v1alpha1.SessionRef", hostKey: p.hostKey, sessionId: f.sessionId, instanceId: p.instanceId };
    const b = f.body;
    if (b.case === "announcement") {
      try {
        fromBinary(SessionAnnouncementSchema, b.value);
      } catch {
        return ch.close(ErrorCode.INVALID, "an announcement did not parse");
      }
      let s = p.sessions.get(f.sessionId);
      if (!s) p.sessions.set(f.sessionId, (s = { ref }));
      s.whole = b.value.slice();
      clearTimeout(p.idle);
      p.idle = undefined;
      this.o.toClient(create(V1FrameSchema, { body: { case: "sessionUpdated", value: { entry: this.entry(s) } } }));
    } else if (b.case === "message") {
      this.o.toClient(create(V1FrameSchema, { body: { case: "routed", value: { session: ref, payload: b.value } } }));
    } else {
      ch.close(ErrorCode.INVALID, "an empty session frame");
    }
  }

  closed(ch: ClientChannel, why: string): void {
    // Opened, and not answered yet: the relay's answer is closed when it comes.
    if (ch.id === undefined && ch.sentOpen && this.ready) this.abandoned.add(ch.requestId);
    const p = this.of(ch);
    if (!p) return;
    this.o.log?.(`hosted: channel to ${p.instanceId} closed: ${why}`);
    p.channel = undefined;
    if (!this.connected || this.processes.get(processId(p.hostKey, p.instanceId)) !== p) return;
    if (p.sessions.size || p.held.length) this.later(p);
  }

  // Ends a process's channel and its sessions.
  private dropProcess(p: Process, why: string): void {
    clearTimeout(p.idle);
    clearTimeout(p.reopen);
    this.processes.delete(processId(p.hostKey, p.instanceId));
    const ch = p.channel;
    p.channel = undefined;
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
      ch?.close(ErrorCode.SESSION_GONE, why, tell);
    }
    this.processes.clear();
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
    const p = this.processes.get(processId(ref.hostKey, ref.instanceId));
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
        if (ref && this.computer(ref.hostKey)) this.process(ref.hostKey, ref.instanceId);
        return true;
      }
      case "detach":
        return true;
      case "routed": {
        const ref = b.value.session;
        if (!ref || !this.computer(ref.hostKey)) return false;
        const p = this.process(ref.hostKey, ref.instanceId);
        const ch = p.channel;
        if (ch?.ready) return ch.sendSession(ref.sessionId, b.value.payload);
        if (p.held.length >= HELD_MAX) return false;
        p.held.push([ref.sessionId, b.value.payload.slice()]);
        return true;
      }
      default:
        return false;
    }
  }
}
