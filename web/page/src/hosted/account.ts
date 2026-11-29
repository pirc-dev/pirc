// A joined browser's connection to its hosted relay (docs/e2e.md, sections
// 3 and 7): it logs in with its signing key, takes each newer version of
// the account's list the relay gives it, gives the relay its own when the
// relay's is older, and stops for good once a version leaves it out (the
// phone removed it) or the phone signed two versions with one counter. It
// follows the stored record too: another tab's newer list, ending or
// leaving reaches it at once, and it reads the record again at each login.
import { create, fromBinary } from "@bufbuild/protobuf";
import { ROLE_COMPUTER, type E2e } from "@pirc/e2e";
import { FrameSchema, ListBodySchema, type Frame } from "@pirc/protocol/v1alpha2";
import { browserSocket, HostedConnection, type OpenSocket } from "@pirc/relay-client/hosted";

import { current, offerList, onChange, signWith, type Held } from "./store.ts";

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
  onStatus(s: Status): void;
  open?: OpenSocket;
  log?(msg: string): void;
}

// The list as signed: the 64-byte signature, then the body, already checked.
const computersIn = (bytes: Uint8Array) => {
  try {
    return fromBinary(ListBodySchema, bytes.subarray(64)).devices.filter((d) => d.role === ROLE_COMPUTER).length;
  } catch {
    return 0;
  }
};

export class BrowserAccount {
  private readonly conn: HostedConnection;
  private counter: bigint;
  private bytes: Uint8Array;
  private over = false;
  private chain: Promise<void> = Promise.resolve();
  private request = 0;
  private unwatch: () => void = () => {};

  constructor(private readonly o: AccountOptions) {
    const { keys, account, list } = o.held;
    this.counter = list.counter;
    this.bytes = list.bytes;
    this.conn = new HostedConnection({
      origin: account.origin,
      accountId: account.accountId,
      signer: { publicKey: keys.self.signingKey, sign: (m) => signWith(keys, m) },
      listCounter: () => this.counter,
      open: o.open ?? browserSocket,
      onFrame: (f) => this.onFrame(f),
      onState: (s) => {
        if (this.over) return;
        if (s.kind === "ready") {
          this.reread();
          if (s.welcome.list.length) this.take(s.welcome.list);
          else this.queue(async () => void (s.welcome.listCounter < this.counter && this.publish()));
          this.queue(async () => this.status({ kind: "connected", computers: computersIn(this.bytes) }));
        } else if (s.kind === "connecting") this.status({ kind: "connecting" });
        else if (s.kind === "offline") this.status({ kind: "offline", reason: s.reason });
        else if (s.kind === "refused") this.status({ kind: "offline", reason: "the relay refuses this browser" });
        else if (s.kind === "unsupported") this.status({ kind: "unsupported", reason: s.reason });
      },
      onError: (where, e) => o.log?.(`relay ${where}: ${(e as Error).message}`),
    });
  }

  start(): void {
    this.unwatch = onChange(() => this.reread());
    this.conn.start();
  }

  stop(): void {
    this.over = true;
    this.unwatch();
    this.conn.stop();
  }

  // The record as another tab may have left it.
  private reread(): void {
    this.queue(async () => {
      if (this.over) return;
      const held = await current(this.o.held.keys.self.signingKey);
      if (this.over) return;
      if (!held) return this.end({ kind: "left" });
      if (held.ended) return this.end({ kind: held.ended });
      if (held.list.counter > this.counter) {
        this.counter = held.list.counter;
        this.bytes = held.list.bytes;
        if (this.conn.current.kind === "ready") this.status({ kind: "connected", computers: computersIn(this.bytes) });
      }
    });
  }

  private status(s: Status): void {
    if (!this.over) this.o.onStatus(s);
  }

  private queue(f: () => Promise<void>): void {
    this.chain = this.chain.then(f).catch((e) => this.o.log?.(`account: ${(e as Error).message}`));
  }

  private onFrame(f: Frame): void {
    if (this.over) return;
    if (f.body.case === "list") this.take(f.body.value.list);
  }

  // The relay's newest list holds a counter below this browser's: given back.
  private publish(): void {
    this.conn.send(create(FrameSchema, { body: { case: "publishList", value: { requestId: `b${++this.request}`, list: this.bytes } } }));
  }

  private take(bytes: Uint8Array): void {
    this.queue(async () => {
      if (this.over) return;
      const r = await offerList(this.o.e2e, this.o.held.keys.self.signingKey, bytes);
      if (this.over) return;
      if (r.result === "gone") return this.end({ kind: "left" });
      if (r.result === "ended") return this.end({ kind: r.ended });
      if (r.result === "refused") return this.o.log?.(`a list from the relay was refused: ${r.reason}`);
      if (r.counter > this.counter || r.result === "newer") {
        this.counter = r.counter;
        this.bytes = r.bytes;
      }
      if (this.conn.current.kind === "ready") this.status({ kind: "connected", computers: computersIn(this.bytes) });
    });
  }

  private end(s: Status): void {
    if (this.over) return;
    this.over = true;
    this.unwatch();
    this.conn.stop();
    this.o.onStatus(s);
  }
}
