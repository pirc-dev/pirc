// A bridge taking an older one's session over (src/agy/takeover.ts).
import assert from "node:assert/strict";
import { test } from "node:test";

import { takeOver, type TakeoverDeps } from "../src/agy/takeover.ts";

function deps(o: { holder?: number; bridge?: boolean; freeAfter?: number }) {
  const stopped: number[] = [];
  let tries = 0;
  const d: TakeoverDeps = {
    holder: (name) => (name === "agy-40" ? o.holder : undefined),
    isBridge: () => o.bridge ?? true,
    stop: (pid) => void stopped.push(pid),
    claim: () => (++tries > (o.freeAfter ?? 1) ? () => {} : undefined),
    sleep: async () => {},
    log: () => {},
  };
  return { d, stopped, tries: () => tries };
}

test("the old bridge holding the CLI is stopped, and the CLI claimed once it lets go", async () => {
  const t = deps({ holder: 500, freeAfter: 3 });
  assert.ok(await takeOver(500, 40, t.d));
  assert.deepEqual(t.stopped, [500]);
  assert.equal(t.tries(), 4);
});

test("a pid that no longer holds the CLI, or is not a bridge, is never stopped", async () => {
  for (const o of [{ holder: 501 }, { holder: undefined }, { holder: 500, bridge: false }]) {
    const t = deps(o);
    await takeOver(500, 40, t.d);
    assert.deepEqual(t.stopped, [], JSON.stringify(o));
  }
});

test("an old bridge that keeps the CLI: given up after ten seconds of tries", async () => {
  const t = deps({ holder: 500, freeAfter: 1e9 });
  assert.equal(await takeOver(500, 40, t.d), undefined);
  assert.equal(t.tries(), 100);
});
