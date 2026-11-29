// Whether this browser can hold PiRC's keys (docs/e2e.md, section 2):
// WebCrypto's Ed25519 and X25519, which recent versions of Chrome, Firefox
// and Safari have, and IndexedDB that keeps the Ed25519 key. Each is
// tried, not guessed from the browser's name.

export type Support = { ok: true } | { ok: false; missing: string };

export async function support(): Promise<Support> {
  const s = globalThis.crypto?.subtle;
  if (!s || !globalThis.isSecureContext) return { ok: false, missing: "a secure page (HTTPS)" };
  if (typeof indexedDB === "undefined") return { ok: false, missing: "storage for its keys (IndexedDB)" };
  let ed: CryptoKeyPair;
  try {
    ed = (await s.generateKey({ name: "Ed25519" }, false, ["sign", "verify"])) as CryptoKeyPair;
  } catch {
    return { ok: false, missing: "Ed25519 keys" };
  }
  try {
    await s.generateKey({ name: "X25519" }, true, ["deriveBits"]);
  } catch {
    return { ok: false, missing: "X25519 keys" };
  }
  try {
    if (!(await keeps(ed.privateKey))) return { ok: false, missing: "a way to keep its keys" };
  } catch {
    return { ok: false, missing: "storage for its keys (IndexedDB)" };
  }
  return { ok: true };
}

// Whether IndexedDB gives back a key put in it, in a database of its own
// that is deleted afterwards: named afresh each time, since tabs sharing one
// name wait on each other's deletion of it.
async function keeps(key: CryptoKey): Promise<boolean> {
  const name = `pirc-hosted-probe-${crypto.randomUUID()}`;
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const r = indexedDB.open(name, 1);
    r.onupgradeneeded = () => r.result.createObjectStore("s");
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error ?? new Error("IndexedDB would not open"));
  });
  try {
    const kept = await new Promise<unknown>((resolve, reject) => {
      const t = db.transaction("s", "readwrite");
      const store = t.objectStore("s");
      store.put(key, "k");
      const g = store.get("k");
      let got: unknown;
      g.onsuccess = () => (got = g.result);
      t.oncomplete = () => resolve(got);
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error);
    });
    return kept instanceof CryptoKey && kept.algorithm.name === key.algorithm.name;
  } finally {
    db.close();
    indexedDB.deleteDatabase(name);
  }
}

/**
 * Whether WebKit may delete this site's storage after seven days without
 * use: Safari, and every browser on an iPhone or iPad, outside an app
 * added to the Dock or Home Screen.
 */
export function evictable(): boolean {
  const standalone = matchMedia("(display-mode: standalone)").matches || (navigator as { standalone?: boolean }).standalone === true;
  if (standalone) return false;
  const ua = navigator.userAgent;
  const ios = /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
  return ios || (/AppleWebKit/.test(ua) && !/Chrome|Chromium|Edg|Firefox/.test(ua));
}
