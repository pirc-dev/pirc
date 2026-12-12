import assert from "node:assert/strict";
import { test } from "node:test";

import { HistoryParts } from "../src/claude/parts.ts";

const row = (text: string) => ({ role: "user", text, uuid: text });

test("a long history's parts are held, then joined, oldest first, to their hello's", () => {
  const p = new HistoryParts();
  assert.equal(p.take({ t: "history", rows: [row("a"), row("b")] }), undefined);
  assert.equal(p.take({ t: "history", rows: [row("c")] }), undefined);
  const h = p.take({ t: "hello", sessionId: "s", parts: 2, history: [row("d")], historyPartial: false });
  assert.deepEqual(
    h?.history.map((r: { text: string }) => r.text),
    ["a", "b", "c", "d"],
  );
  assert.equal(h?.historyPartial, false);
  // Held no more: the next hello has its own.
  assert.deepEqual(p.take({ t: "hello", sessionId: "s", parts: 0, history: [row("e")] })?.history, [row("e")]);
});

test("a hello whose parts did not all come keeps only its own rows, said to be partial", () => {
  const p = new HistoryParts();
  p.take({ t: "history", rows: [row("a")] });
  const h = p.take({ t: "hello", parts: 2, history: [row("c")], historyPartial: false });
  assert.deepEqual(h?.history, [row("c")]);
  assert.equal(h?.historyPartial, true);
  // The plugin says one did not go.
  p.take({ t: "history", rows: [row("a")] });
  assert.equal(p.take({ t: "hello", parts: -1, history: [row("c")] })?.historyPartial, true);
  // A part that was not rows.
  p.take({ t: "history", rows: "no" });
  assert.equal(p.take({ t: "hello", parts: 1, history: [] })?.historyPartial, true);
  // A hello sent bare, as the plugin does when the whole one did not go.
  p.take({ t: "history", rows: [row("a")] });
  const bare = p.take({ t: "hello", parts: 0, history: [], historyPartial: true });
  assert.deepEqual(bare?.history, []);
});

test("other lines pass unchanged; a hello from before parts needs none", () => {
  const p = new HistoryParts();
  const user = { t: "user", text: "hi" };
  assert.equal(p.take(user), user);
  const hello = { t: "hello", history: [row("a")] };
  assert.equal(p.take(hello), hello);
});
