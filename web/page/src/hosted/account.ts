// A joined browser's connection to its hosted relay (docs/e2e.md, sections
// 3 to 7), and what runs on it: the hosted sessions
// (core/hosted/sessions.ts) and the in-page server the page's screens talk
// to (engine.ts). It logs in with its signing key; the list it holds is the
// stored record's, taken and kept as store.ts says, and it stops for good
// once a version leaves it out (the phone removed it) or the phone signed
// two versions with one counter. It follows the stored record too: another
// tab's newer list, ending or leaving reaches it at once, and it reads the
// record again at each login.
import { create, fromBinary, fromJson, toJson, type JsonValue } from "@bufbuild/protobuf";
import { ComputerReplySchema, ComputerRequestSchema, SessionCommandSchema, SessionReplySchema, type ComputerRequest, type SessionCommand } from "@pirc/protocol/v2";
import { ROLE_COMPUTER, type E2e } from "@pirc/e2e";
import type { Noise, SodiumStaticKey } from "@pirc/e2e/noise";
import { FrameSchema, ListBodySchema, type ListBody } from "@pirc/protocol/v1alpha2";
import { browserSocket, HostedConnection, type OpenSocket } from "@pirc/relay-client/hosted";

import { HostedSessions, type HostedList } from "../../../core/hosted/sessions.ts";
import { pendingLaunches, sessionModel } from "../../../core/model.ts";
import { upload } from "../../../core/upload.ts";
import type { RelayView } from "../../../core/view.ts";
import { Engine, NO_FILES } from "./engine.ts";
import { listsSelf } from "./offer.ts";
import { current, keepNames, namesSeen, offerList, onChange, secretOf, signWith, type Held } from "./store.ts";

// How long an upload waits for its computer to be back: as long as pircd
// keeps what came (session.proto, Upload).
const UPLOAD_AWAY_MS = 15 * 60_000;

// A Rejection's code (session.proto) as the page's error codes (core/api.ts).
const REJECTION: Record<number, string> = { 1: "INVALID", 2: "BUSY", 3: "TIMEOUT", 4: "SESSION_GONE", 5: "PI_FAILED", 6: "CONFLICT", 7: "RATE_LIMITED", 8: "UNSUPPORTED" };
export type Status =
  | { kind: "connecting" }
  | { kind: "connected"; computers: number }
  // Trying again; `reason` says why it is not connected.
  | { kind: "offline"; reason: string }
  // The phone's newest list leaves this browser out.
  | { kind: "removed" }
  // The phone signed two versions with one counter: this browser cannot
  // tell which is the account's.
  | { kind: "conflict" }
  // Another tab left, or joined again.
  | { kind: "left" }
  // The relay does not speak this page's protocol.
  | { kind: "unsupported"; reason: string };

export interface AccountOptions {
  held: Held;
  e2e: E2e;
  noise: Noise;
  onStatus(s: Status): void;
  open?: OpenSocket;
  log?(msg: string): void;
}

interface Newest {
  counter: bigint;
  bytes: Uint8Array;
  body: ListBody;
}

// The list as signed: the 64-byte signature, then the body, already checked.
const parsed = (counter: bigint, bytes: Uint8Array): Newest => ({ counter, bytes, body: fromBinary(ListBodySchema, bytes.subarray(64)) });

export class BrowserAccount {
  readonly engine: Engine;
  private readonly conn: HostedConnection;
  private newest: Newest;
  private sessions: HostedSessions | undefined;
  private staticKey: SodiumStaticKey | undefined;
  private boxSecret: Uint8Array | undefined;
  private over = false;
  private chain: Promise<void> = Promise.resolve();
  private unwatch: () => void = () => {};

  constructor(private readonly o: AccountOptions) {
    const { keys, account, list } = o.held;
    this.newest = parsed(list.counter, list.bytes);
    this.engine = new Engine((f) => this.sessions?.fromClient(f) ?? false, keys.self.signingKey);
    this.conn = new HostedConnection({
      origin: account.origin,
      accountId: account.accountId,
      signer: { publicKey: keys.self.signingKey, sign: (m) => signWith(keys, m) },
      listCounter: () => this.newest.counter,
      open: o.open ?? browserSocket,
      onFrame: (f) => {
        const l = this.leaving;
        if (l && (f.body.case === "done" || f.body.case === "error") && f.body.value.requestId === l.id) return l.settle(f.body.case === "done");
        if (!this.over) this.sessions?.onFrame(f);
      },
      onState: (s) => {
        if (this.over) return;
        if (s.kind === "ready") this.reread();
        this.sessions?.onState(s);
      },
      onError: (where, e) => o.log?.(`relay ${where}: ${(e as Error).message}`),
    });
  }

  async start(): Promise<void> {
    const keys = this.o.held.keys;
    const channel = await secretOf(keys, "channel");
    const box = await secretOf(keys, "box");
    // Stopped meanwhile: the secrets go at once.
    if (this.over) {
      channel.fill(0);
      box.fill(0);
      return;
    }
    this.boxSecret = box;
    this.staticKey = this.o.noise.staticKey(channel);
    channel.fill(0);
    this.sessions = new HostedSessions({
      e2e: this.o.e2e,
      noise: this.o.noise,
      list: this.list(),
      channelKey: this.staticKey,
      boxSecret: this.boxSecret,
      sendRelay: (f) => this.conn.send(f),
      toClient: (f) => this.engine.client.onFrame(f),
      relayState: (r) => this.relay(r),
      seen: {
        get: () => namesSeen(this.o.held.keys.self.signingKey),
        set: (ordering, names) => keepNames(this.o.held.keys.self.signingKey, { ordering, names }),
      },
      log: this.o.log,
      resync: (ref) => this.engine.client.resync(ref),
      modelChanged: (hostKey, link, instance, session) => {
        this.engine.client.setLauncherPending(hostKey, pendingLaunches(link.pending()));
        for (const x of link.sessions()) {
          if ((instance && x.instance !== instance) || (session && x.session !== session)) continue;
          const st = link.state(x.instance, x.session);
          this.engine.client.setModel(hostKey, x.instance, x.session, st ? sessionModel(st, link.client, link.closings(x.instance, x.session), link.computer) : undefined);
          this.engine.client.setReplaces(hostKey, x.instance, x.session, link.replaces(x.instance, x.session));
        }
      },
    });
    this.engine.model = async (id, command, computer) => {
      const ref = this.engine.client.refOf(id);
      const link = ref && this.sessions?.modelOf(ref);
      if (!ref || !link) return { ok: false, code: "UNSUPPORTED", message: "this computer does not speak the session model" };
      if (computer !== undefined) {
        let req: ComputerRequest;
        try {
          req = fromJson(ComputerRequestSchema, computer as JsonValue);
        } catch (e) {
          return { ok: false, code: "INVALID", message: (e as Error).message };
        }
        // The page names the session to open beside by its view ID; the
        // computer, by its agent instance.
        if ((req.body.case === "launch" || req.body.case === "resume") && req.body.value.beside) {
          req.body.value.beside = this.engine.client.refOf(req.body.value.beside)?.instanceId ?? "";
        }
        // A restart or move is of the session the page asks from.
        if (req.body.case === "restart" || req.body.case === "move") {
          req.body.value.instance = ref.instanceId;
          req.body.value.session = ref.sessionId;
        }
        const r = await link.computerRequest(req);
        if (!r.ok) return { ok: false, code: REJECTION[r.rejection.code] ?? "FAILED", message: r.rejection.message };
        return { ok: true, reply: toJson(ComputerReplySchema, r.reply) };
      }
      let cmd: SessionCommand;
      try {
        cmd = fromJson(SessionCommandSchema, command as JsonValue);
      } catch (e) {
        return { ok: false, code: "INVALID", message: (e as Error).message };
      }
      const r = await link.command(ref.instanceId, ref.sessionId, cmd);
      if (r.body.case === "rejection") return { ok: false, code: REJECTION[r.body.value.code] ?? "FAILED", message: r.body.value.message };
      return { ok: true, reply: toJson(SessionReplySchema, r) };
    };
    // A file sent ahead of its prompt, a part at a time, to the computer the
    // session runs on as it is now: a link that closed pauses it, until
    // the computer is back (pircd keeps what came for 15 minutes).
    const linkOf = (id: string) => {
      const ref = this.engine.client.refOf(id);
      const link = ref && this.sessions?.modelOf(ref);
      return ref && link && link.state(ref.instanceId, ref.sessionId) !== undefined ? { ref, link } : undefined;
    };
    this.engine.upload = (id, f, o) => upload(f, {
      ...o,
      send: async (part) => {
        const l = linkOf(id);
        if (!l) return { ok: false, code: 4, message: "not connected to the computer" };
        const r = await l.link.command(l.ref.instanceId, l.ref.sessionId, create(SessionCommandSchema, { body: { case: "upload", value: part } }));
        return r.body.case === "rejection" ? { ok: false, code: r.body.value.code, message: r.body.value.message } : { ok: true };
      },
      online: async (signal) => {
        const until = Date.now() + UPLOAD_AWAY_MS;
        for (;;) {
          await new Promise((r) => setTimeout(r, 1000));
          if (signal.aborted || linkOf(id)) return;
          if (this.over) throw new Error("signed out");
          if (Date.now() > until) throw new Error("the computer was out of reach for 15 minutes");
        }
      },
    });
    // A piece of a file on the session's computer, which its pircd reads
    // whatever the agent (session.proto, ItemDetail part 6).
    this.engine.readFile = async (id, path, offset) => {
      const l = linkOf(id);
      if (!l) return { ok: false, code: 4, message: NO_FILES };
      const r = await l.link.command(l.ref.instanceId, l.ref.sessionId, create(SessionCommandSchema, { body: { case: "detail", value: { ref: path, part: 6, offset: BigInt(offset) } } }));
      if (r.body.case === "rejection") return { ok: false, code: r.body.value.code, message: r.body.value.message };
      if (r.body.case !== "detail") return { ok: false, code: 1, message: "the computer answered something else" };
      const d = r.body.value;
      return { ok: true, data: d.data, size: Number(d.size), mediaType: d.mediaType, more: d.more, modifiedAt: Number(d.modifiedAt) };
    };
    // A child's log: asked of the computer the session runs on, its
    // entries as the session's chat items.
    this.engine.child = {
      expand: async (id, childId, on) => {
        const l = linkOf(id);
        return !!l && (await l.link.expand(l.ref.instanceId, l.ref.sessionId, childId, on));
      },
      chat: (id, childId) => {
        const l = linkOf(id);
        const got = l?.link.childItems(l.ref.instanceId, l.ref.sessionId, childId);
        return got && { items: this.engine.client.childChat(id, got.items), earlier: got.earlier };
      },
      older: async (id, childId) => {
        const l = linkOf(id);
        return !!l && (await l.link.olderChild(l.ref.instanceId, l.ref.sessionId, childId));
      },
    };
    this.sessions.view(this.engine.viewed);
    this.engine.onViewing = (id) => this.sessions?.view(id);
    this.unwatch = onChange(() => this.reread());
    this.conn.start();
  }

  stop(): void {
    this.over = true;
    this.dispose();
  }

  private leaving: { id: string; settle: (done: boolean) => void } | undefined;

  /**
   * Tells the relay this browser leaves the account, so that the account's
   * phone takes it off the list: true once the relay says done. False when
   * not connected, refused (a relay without LeaveAccount) or unanswered
   * within `timeoutMs`; the browser forgets its keys all the same.
   */
  leave(timeoutMs = 5000): Promise<boolean> {
    if (this.over || this.conn.current.kind !== "ready") return Promise.resolve(false);
    const id = `leave${Date.now()}`;
    return new Promise((resolve) => {
      const settle = (done: boolean) => {
        clearTimeout(timer);
        if (this.leaving?.id === id) this.leaving = undefined;
        resolve(done);
      };
      const timer = setTimeout(() => settle(false), timeoutMs);
      this.leaving = { id, settle };
      if (!this.conn.send(create(FrameSchema, { body: { case: "leaveAccount", value: { requestId: id } } }))) settle(false);
    });
  }

  private dispose(): void {
    this.unwatch();
    this.sessions?.dispose();
    this.conn.stop();
    this.staticKey?.dispose();
    this.boxSecret?.fill(0);
    this.engine.child = undefined;
    this.engine.dispose();
  }

  private relay(r: RelayView): void {
    this.engine.onRelay(r);
    if (this.over) return;
    if (r.state === "ready") this.connected();
    else if (r.state === "connecting") this.o.onStatus({ kind: "connecting" });
    else if (r.state === "offline") this.o.onStatus({ kind: "offline", reason: r.reason ?? "" });
    else if (r.state === "refused" && this.conn.current.kind === "unsupported") this.o.onStatus({ kind: "unsupported", reason: r.reason ?? "" });
  }

  private connected(): void {
    this.o.onStatus({ kind: "connected", computers: this.newest.body.devices.filter((d) => d.role === ROLE_COMPUTER).length });
  }

  // The account's list for the sessions: the stored record's.
  private list(): HostedList {
    const { account, keys } = this.o.held;
    return {
      accountId: account.accountId,
      phoneKey: account.phoneKey,
      newest: () => this.newest,
      listed: () => listsSelf(this.newest.body, keys.self),
      take: async (bytes) => {
        if (this.over) return "ended";
        const r = await offerList(this.o.e2e, keys.self.signingKey, bytes);
        if (r.result === "gone") return this.end({ kind: "left" }), "ended";
        if (r.result === "ended") return this.end({ kind: r.ended }), "ended";
        if (r.result === "refused") return "refused";
        if (r.counter > this.newest.counter) {
          this.newest = parsed(r.counter, r.bytes);
          // Stored by another tab first: acted on here as a newer one.
          if (r.result === "old") this.sessions?.listChanged();
        }
        if (r.result === "newer" && this.conn.current.kind === "ready") this.connected();
        return r.result;
      },
    };
  }

  // The record as another tab may have left it.
  private reread(): void {
    this.chain = this.chain
      .then(async () => {
        if (this.over) return;
        const held = await current(this.o.held.keys.self.signingKey);
        if (this.over) return;
        if (!held) return this.end({ kind: "left" });
        if (held.ended) return this.end({ kind: held.ended });
        if (held.list.counter > this.newest.counter) {
          this.newest = parsed(held.list.counter, held.list.bytes);
          this.sessions?.listChanged();
          if (this.conn.current.kind === "ready") this.connected();
        }
      })
      .catch((e) => this.o.log?.(`account: ${(e as Error).message}`));
  }

  private end(s: Status): void {
    if (this.over) return;
    this.over = true;
    this.dispose();
    this.o.onStatus(s);
  }
}
