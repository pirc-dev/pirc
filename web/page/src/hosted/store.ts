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
//
// Several tabs share it. Each change is one transaction that reads the
// record and writes it back, and transactions on one record run one at a
// time, so no tab undoes another's.
import type { DeviceKeys, E2e } from "@pirc/e2e";
import { ROLE_CLIENT } from "@pirc/e2e";

import { decide, sameBytes, type Offered } from "./offer.ts";

export { listsSelf, type Offered } from "./offer.ts";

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

export type Ended = "removed" | "conflict";

export interface Held {
  keys: BrowserKeys;
  account: AccountInfo;
  list: { counter: bigint; bytes: Uint8Array };
  ended?: Ended;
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
export function writeJoined(held: Held): Promise<void> {
  return transact(() => ({ write: held, result: undefined }));
}

/** Leaving: the keys and the account, gone from this browser. */
export function forget(): Promise<void> {
  return transact(() => ({ write: null, result: undefined }));
}

export function markEnded(ended: Ended): Promise<void> {
  return transact((held) => ({ write: held && !held.ended ? { ...held, ended } : undefined, result: undefined }));
}

/**
 * A version from the relay: checked against the account's phone, and kept
 * if newer. Another version under the counter held, signed by the phone
 * too, is a conflict. `gone` when the record is not the account `expect`
 * names (left, or joined again in another tab).
 */
export function offerList(e2e: E2e, expect: Uint8Array, bytes: Uint8Array): Promise<Offered> {
  return transact<Offered>((held) => {
    if (!held || held.ended || !sameBytes(held.keys.self.signingKey, expect)) return { result: { result: "gone" } };
    const r = decide(e2e, { ...held.account, list: held.list }, bytes);
    return { write: r.result === "newer" ? { ...held, list: { counter: r.counter, bytes } } : undefined, result: r };
  });
}
