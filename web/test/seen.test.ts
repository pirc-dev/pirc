// Read marks in the web app: a chat open while its turn ends leaves no
// news, as Chat marks its latest message read whenever it changes.
import { test } from "node:test";
import assert from "node:assert/strict";

const store = new Map<string, string>();
Object.assign(globalThis, { localStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) } });

const { markSeen, withNews } = await import("../page/src/seen.ts");
type S = Parameters<typeof withNews>[0][number];
const session = (at: number, working: boolean) => ({ id: "h-i1", working, compacting: false, last: { at } }) as unknown as S;

test("a turn that ends while its chat is open is read; one that ends after it is left is news", () => {
  store.clear();
  assert.deepEqual([...withNews([session(100, true)])], [], "first seen: read");
  // Open: Chat marks each latest message as it comes, the turn's last one included.
  markSeen("h-i1", 200);
  assert.deepEqual([...withNews([session(200, false)])], [], "watched it finish");
  // Left; the next turn's answer comes and the turn ends.
  assert.deepEqual([...withNews([session(300, true)])], [], "not while it works");
  assert.deepEqual([...withNews([session(300, false)])], ["h-i1"]);
});

test("read marks are kept by conversation: a session resumed in a new process keeps its mark, read or not", async () => {
  const { markKey } = await import("../core/conversation.ts");
  store.clear();
  const at = (id: string, last: number) => ({ id, sessionId: "s-1", working: false, compacting: false, last: { at: last } }) as unknown as S;
  assert.deepEqual([...withNews([at("h-i1", 100)])], [], "first seen: read");
  // Read to 100; then a reply at 200 while the chat was closed: news.
  assert.deepEqual([...withNews([at("h-i1", 200)])], ["h-i1"]);
  // Quit and resumed: the same conversation in process i9 is still unread.
  assert.deepEqual([...withNews([at("h-i9", 200)])], ["h-i9"]);
  markSeen(markKey(at("h-i9", 200)), 200);
  assert.deepEqual([...withNews([at("h-i1", 200)])], [], "read in the new process: read in the old one too");
});
