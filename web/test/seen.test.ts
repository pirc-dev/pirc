// Read marks in the web app: a chat open while its turn ends leaves no
// news, as Chat marks its latest message read whenever it changes.
import { test } from "node:test";
import assert from "node:assert/strict";

const store = new Map<string, string>();
Object.assign(globalThis, { localStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) } });

const { markSeen, markUnseen, sendReadsWith, withNews } = await import("../page/src/seen.ts");
type S = Parameters<typeof withNews>[0][number];
const session = (at: number, working: boolean) => ({ id: "h-i1", working, compacting: false, last: { at } }) as unknown as S;

test("a turn that ends while its chat is open is read; one that ends after it is left is news", () => {
  store.clear();
  assert.deepEqual([...withNews([session(100, true)])], [], "first seen: read");
  // Open: Chat marks each latest message as it comes, the turn's last one included.
  markSeen(session(200, false), 200);
  assert.deepEqual([...withNews([session(200, false)])], [], "watched it finish");
  // Left; the next turn's answer comes and the turn ends.
  assert.deepEqual([...withNews([session(300, true)])], [], "not while it works");
  assert.deepEqual([...withNews([session(300, false)])], ["h-i1"]);
});

test("read marks are kept by conversation: a session resumed in a new process keeps its mark, read or not", async () => {
  store.clear();
  const at = (id: string, last: number) => ({ id, sessionId: "s-1", working: false, compacting: false, last: { at: last } }) as unknown as S;
  assert.deepEqual([...withNews([at("h-i1", 100)])], [], "first seen: read");
  // Read to 100; then a reply at 200 while the chat was closed: news.
  assert.deepEqual([...withNews([at("h-i1", 200)])], ["h-i1"]);
  // Quit and resumed: the same conversation in process i9 is still unread.
  assert.deepEqual([...withNews([at("h-i9", 200)])], ["h-i9"]);
  markSeen(at("h-i9", 200), 200);
  assert.deepEqual([...withNews([at("h-i1", 200)])], [], "read in the new process: read in the old one too");
});

test("where the computer keeps marks, they are read from it, and what is read here is sent to it", () => {
  store.clear();
  const sent: [string, number][] = [];
  sendReadsWith((id, at) => (sent.push([id, at]), Promise.resolve(true)));
  const kept = (last: number, readAt: number) => ({ id: "h-i1", sessionId: "s-1", working: false, compacting: false, requests: ["set_read"], readAt, last: { at: last } }) as unknown as S;
  // Read on another device: no news here, though this browser never opened it.
  assert.deepEqual([...withNews([kept(200, 200)])], []);
  // A reply since: news, here and everywhere.
  assert.deepEqual([...withNews([kept(300, 200)])], ["h-i1"]);
  // Opened here: sent, and read here at once, before the computer answers.
  markSeen(kept(300, 200), 300);
  assert.deepEqual(sent, [["h-i1", 300]]);
  assert.deepEqual([...withNews([kept(300, 200)])], []);
  // The computer's answer comes back: nothing is sent again.
  assert.deepEqual([...withNews([kept(300, 300)])], []);
  markSeen(kept(300, 300), 300);
  assert.equal(sent.length, 1);
  // Marked unread on another device: news here, whatever this browser read.
  assert.deepEqual([...withNews([kept(300, 299)])], ["h-i1"]);
  // Marked unread here: one before its latest message, sent.
  markUnseen(kept(300, 300), 300);
  assert.deepEqual(sent.at(-1), ["h-i1", 299]);
  sendReadsWith(undefined);
});

test("a computer that keeps no marks is sent none", () => {
  store.clear();
  const sent: [string, number][] = [];
  sendReadsWith((id, at) => (sent.push([id, at]), Promise.resolve(true)));
  markSeen(session(100, false), 100);
  assert.deepEqual(sent, []);
  sendReadsWith(undefined);
});

test("marked unread, then opened before the computer answers: read again, and sent", () => {
  store.clear();
  const sent: [string, number][] = [];
  sendReadsWith((id, at) => (sent.push([id, at]), Promise.resolve(true)));
  const kept = (last: number, readAt: number) => ({ id: "h-i1", sessionId: "s-2", working: false, compacting: false, requests: ["set_read"], readAt, last: { at: last } }) as unknown as S;
  markUnseen(kept(300, 300), 300);
  markSeen(kept(300, 300), 300);
  assert.deepEqual(sent, [["h-i1", 299], ["h-i1", 300]]);
  // A mark older than the one held is not sent: only unread goes back.
  markSeen(kept(300, 300), 250);
  assert.equal(sent.length, 2);
  sendReadsWith(undefined);
});

test("a mark the computer did not take is dropped: the session shows as it stands", async () => {
  store.clear();
  sendReadsWith(() => Promise.resolve(false));
  const kept = (last: number, readAt: number) => ({ id: "h-i1", sessionId: "s-3", working: false, compacting: false, requests: ["set_read"], readAt, last: { at: last } }) as unknown as S;
  markSeen(kept(300, 200), 300);
  assert.deepEqual([...withNews([kept(300, 200)])], [], "while on its way");
  await new Promise((r) => setImmediate(r));
  assert.deepEqual([...withNews([kept(300, 200)])], ["h-i1"]);
  sendReadsWith(undefined);
});
