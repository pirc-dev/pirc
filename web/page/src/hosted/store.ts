// A browser's keys and its account on the hosted relay (docs/e2e.md,
// sections 2 and 7), kept in IndexedDB, in one record that a join writes
// whole and only a newer list, an ending or leaving changes:
//
//   keys       the signing key as a WebCrypto key pair whose private half
//              cannot be exported; the channel and box keys' secrets
//              sealed with AES-GCM under a WebCrypto key that cannot be
//              exported either; and the public halves, as the list
//              holds them
//   account    the relay's origin, the account ID, the account's phone's
//              signing key and name, as the join gave them
//   list       the newest version of the account's list, as signed bytes
//   ended      set once the phone removed this browser, or signed two
//              versions with one counter: the page then says so, and
//              joins again only when asked
//   names      the highest names ordering opened and the names with it
//              (core/hosted/sessions.ts), so that the relay cannot bring
//              back older names after a reload, and the names show at once
//
// Several tabs share it. Each change is one transaction that reads the
// record and writes it back, and transactions on one record run one at a
// time, so no tab undoes another's.
import type { DeviceKeys, E2e } from "@pirc/e2e";
import { ROLE_CLIENT } from "@pirc/e2e";

import { decide, holdsSelf, sameBytes, type Ended } from "./offer.ts";

export type { Ended } from "./offer.ts";

// Every tab hears of a change another made to the record, and reads it
// again: a tab left open must not keep using keys another tab forgot.
const CHANNEL = "pirc-hosted";
const announce = () => {
  try {
    const c = new BroadcastChannel(CHANNEL);
    c.postMessage("changed");
    c.close();
  } catch {
    // No BroadcastChannel: each tab finds out at its next login.
  }
};

/** Calls `f` whenever another tab changed the record; returns a function that stops it. */
export function onChange(f: () => void): () => void {
  try {
    const c = new BroadcastChannel(CHANNEL);
    c.onmessage = () => f();
    return () => c.close();
  } catch {
    return () => {};
  }
}

const DB = "pirc-hosted";
const STORE = "state";
const RECORD = "browser";
const SEALED_CONTEXT = { channel: "pirc-web channel key", box: "pirc-web box key" } as const;
const KEY_BYTES = 32;

function fromBase64url(s: string): Uint8Array<ArrayBuffer> {
  const b = atob(s.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(b, (c) => c.charCodeAt(0));
}

/** A secret sealed with AES-GCM under the record's `wrap` key. */
export interface SealedSecret {
  iv: Uint8Array;
  sealed: Uint8Array;
}

export interface BrowserKeys {
  signing: CryptoKeyPair;
  wrap: CryptoKey;
  channel: SealedSecret;
  box: SealedSecret;
  self: DeviceKeys;
}

export interface AccountInfo {
  origin: string;
  accountId: Uint8Array;
  phoneKey: Uint8Array;
  phoneName: string;
  joinedAt: number;
}

export interface Held {
  keys: BrowserKeys;
  account: AccountInfo;
  list: { counter: bigint; bytes: Uint8Array };
  ended?: Ended;
  names?: NamesSeen;
}

/** The highest names ordering opened, and its names by signing key in hex. */
export interface NamesSeen {
  ordering: bigint;
  names: Record<string, string>;
}

const subtle = () => globalThis.crypto.subtle;

// An X25519 key pair made by WebCrypto and read out as bytes: its secret
// and public halves.
async function x25519(): Promise<{ secret: Uint8Array<ArrayBuffer>; publicKey: Uint8Array }> {
  const pair = (await subtle().generateKey({ name: "X25519" }, true, ["deriveBits"])) as CryptoKeyPair;
  const jwk = await subtle().exportKey("jwk", pair.privateKey);
  const secret = fromBase64url(jwk.d ?? "");
  const publicKey = fromBase64url(jwk.x ?? "");
  if (secret.length !== KEY_BYTES || publicKey.length !== KEY_BYTES) throw new Error("the browser gave no X25519 key");
  return { secret, publicKey };
}

async function seal(wrap: CryptoKey, kind: keyof typeof SEALED_CONTEXT, secret: Uint8Array<ArrayBuffer>): Promise<SealedSecret> {
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const sealed = new Uint8Array(await subtle().encrypt({ name: "AES-GCM", iv, additionalData: new TextEncoder().encode(SEALED_CONTEXT[kind]) }, wrap, secret));
  secret.fill(0);
  return { iv, sealed };
}

/**
 * New keys for a join: none of them stored until the join succeeds. The
 * channel and box keys are used by libsodium (Noise, crypto_box), so their
 * secrets are held as bytes, sealed; WebKit could not keep a WebCrypto
 * X25519 key in IndexedDB anyway, which takes one and stores nothing.
 */
export async function makeKeys(): Promise<BrowserKeys> {
  const s = subtle();
  const signing = (await s.generateKey({ name: "Ed25519" }, false, ["sign", "verify"])) as CryptoKeyPair;
  const wrap = await s.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  const channel = await x25519();
  const box = await x25519();
  const self: DeviceKeys = {
    role: ROLE_CLIENT,
    signingKey: new Uint8Array(await s.exportKey("raw", signing.publicKey)),
    channelKey: channel.publicKey,
    boxKey: box.publicKey,
    readOnlyKey: new Uint8Array(0),
    notificationKey: new Uint8Array(0),
  };
  return { signing, wrap, channel: await seal(wrap, "channel", channel.secret), box: await seal(wrap, "box", box.secret), self };
}

/** Signs with the browser's signing key. */
export async function signWith(keys: BrowserKeys, m: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await subtle().sign("Ed25519", keys.signing.privateKey, m as Uint8Array<ArrayBuffer>));
}

/** The channel or box key's secret, opened for use. */
export async function secretOf(keys: BrowserKeys, kind: keyof typeof SEALED_CONTEXT): Promise<Uint8Array> {
  const { iv, sealed } = keys[kind];
  return new Uint8Array(await subtle().decrypt({ name: "AES-GCM", iv: iv as Uint8Array<ArrayBuffer>, additionalData: new TextEncoder().encode(SEALED_CONTEXT[kind]) }, keys.wrap, sealed as Uint8Array<ArrayBuffer>));
}

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(STORE);
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error ?? new Error("IndexedDB would not open"));
    r.onblocked = () => reject(new Error("IndexedDB is held by another tab"));
  });
}

// One transaction on the record: `change` sees what is there and says
// what to write (undefined leaves it, null deletes it). It must not wait
// on anything, or the transaction ends under it.
async function transact<T>(change: (held: Held | undefined) => { write?: Held | null; result: T }): Promise<T> {
  const db = await open();
  try {
    return await new Promise<T>((resolve, reject) => {
      const t = db.transaction(STORE, "readwrite");
      const store = t.objectStore(STORE);
      let result: T;
      const get = store.get(RECORD);
      get.onsuccess = () => {
        try {
          const out = change(get.result as Held | undefined);
          result = out.result;
          if (out.write === null) store.delete(RECORD);
          else if (out.write) store.put(out.write, RECORD);
        } catch (e) {
          t.abort();
          reject(e);
        }
      };
      t.oncomplete = () => resolve(result);
      t.onerror = () => reject(t.error ?? new Error("IndexedDB failed"));
      t.onabort = () => reject(t.error ?? new Error("IndexedDB gave up"));
    });
  } finally {
    db.close();
  }
}

export function read(): Promise<Held | undefined> {
  return transact((held) => ({ result: held }));
}

/** The join's outcome, replacing whatever was there. */
export async function writeJoined(held: Held): Promise<void> {
  await transact(() => ({ write: held, result: undefined }));
  announce();
}

const mine = (held: Held | undefined, expect: Uint8Array): held is Held => !!held && sameBytes(held.keys.self.signingKey, expect);

/**
 * Leaving, or joining again after an ending: the keys and the account of
 * the browser whose signing key is `expect`, gone. A record another tab
 * has since made, with other keys, is left alone.
 */
export async function forget(expect: Uint8Array): Promise<void> {
  await transact((held) => ({ write: mine(held, expect) ? null : undefined, result: undefined }));
  announce();
}

/**
 * The record of the browser whose signing key is `expect`, as it now is;
 * marked removed first if its list no longer holds it, which a list
 * stored before anything else noticed may.
 */
export async function current(expect: Uint8Array): Promise<Held | undefined> {
  const r = await transact<{ held: Held | undefined; changed: boolean }>((held) => {
    if (!mine(held, expect)) return { result: { held: undefined, changed: false } };
    if (held.ended || holdsSelf(held.list.bytes, held.keys.self)) return { result: { held, changed: false } };
    const ended: Held = { ...held, ended: "removed" };
    return { write: ended, result: { held: ended, changed: true } };
  });
  if (r.changed) announce();
  return r.held;
}

/** The names kept with the record of the browser whose signing key is `expect`. */
export async function namesSeen(expect: Uint8Array): Promise<NamesSeen | undefined> {
  return transact((held) => ({ result: mine(held, expect) ? held.names : undefined }));
}

/** Names opened, kept unless another tab kept a higher ordering. */
export async function keepNames(expect: Uint8Array, seen: NamesSeen): Promise<void> {
  await transact((held) => {
    if (!mine(held, expect) || (held.names && held.names.ordering >= seen.ordering)) return { result: undefined };
    return { write: { ...held, names: seen }, result: undefined };
  });
}

export type Offered =
  | { result: "newer"; counter: bigint; bytes: Uint8Array }
  // The record's own, which another tab may have made newer.
  | { result: "old"; counter: bigint; bytes: Uint8Array }
  | { result: "ended"; ended: Ended }
  | { result: "refused"; reason: string }
  // Not this browser's record any more: left, or joined again elsewhere.
  | { result: "gone" };

/**
 * A version from the relay, decided (offer.ts) and stored in one
 * transaction: a newer list, and a removal or conflict with it, are
 * written together, so no crash can keep one without the other.
 */
export async function offerList(e2e: E2e, expect: Uint8Array, bytes: Uint8Array): Promise<Offered> {
  const r = await transact<Offered>((held) => {
    if (!mine(held, expect)) return { result: { result: "gone" } };
    if (held.ended) return { result: { result: "ended", ended: held.ended } };
    const d = decide(e2e, { ...held.account, list: held.list, self: held.keys.self }, bytes);
    if (d.result === "refused") return { result: d };
    if (d.result === "old") return { result: { result: "old", counter: held.list.counter, bytes: held.list.bytes } };
    const list = { counter: d.counter, bytes: d.bytes };
    if (d.result === "ended") return { write: { ...held, list, ended: d.ended }, result: { result: "ended", ended: d.ended } };
    return { write: { ...held, list }, result: { result: "newer", counter: d.counter, bytes: d.bytes } };
  });
  if (r.result === "ended" || r.result === "newer") announce();
  return r;
}
