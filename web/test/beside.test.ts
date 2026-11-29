// Which running pi opens a new one (page/src/beside.ts).
import assert from "node:assert/strict";
import { test } from "node:test";

import type { SessionView } from "../core/view.ts";
import { besideEnded, launchable, launchPlaces, unlaunchable } from "../page/src/beside.ts";

const s = (id: string, host: string, group: string | undefined, at: number, launcher = true) =>
  ({ id, hostname: host, hostLabel: "", cwd: "~", place: { kind: "tmux", group }, startedAt: at, ...(launcher ? { launcher: "tmux" } : {}) }) as SessionView;

test("the newest that can open one", () => {
  assert.equal(launchable([s("a", "h", "g", 1), s("b", "h", "g", 3), s("c", "h", "g", 5, false)])?.id, "b");
  assert.equal(launchable([s("c", "h", "g", 5, false)]), undefined);
});

test("in an ended session's place: one in its group, else on its machine, never another machine", () => {
  const was = s("x", "h", "work", 0);
  assert.equal(besideEnded(was, [s("a", "h", "infra", 9), s("b", "h", "work", 1), s("c", "other", "work", 9)])?.id, "b");
  assert.equal(besideEnded(was, [s("a", "h", "infra", 9), s("c", "other", "work", 9)])?.id, "a");
  assert.equal(besideEnded(was, [s("c", "other", "work", 9)]), undefined);
  // Itself, should it still be listed, is not.
  assert.equal(besideEnded(was, [was]), undefined);
});

test("a list's places: one per machine and group, beside its newest that can, the most recent first", () => {
  const list = [s("a", "h", "work", 1), s("b", "h", "work", 4), s("c", "h", "infra", 2), s("d", "h", undefined, 3), s("e", "other", "work", 9, false), s("f", "far", "ci", 5)];
  assert.deepEqual(launchPlaces(list).map((x) => x.id), ["f", "b", "d", "c"]);
  assert.deepEqual(launchPlaces([s("e", "other", "work", 9, false)]), []);
});

test("machines where no pi can open another", () => {
  assert.deepEqual(unlaunchable([s("a", "h", "work", 1), s("e", "other", "work", 9, false), s("g", "b-host", undefined, 2, false), s("f", "h", "x", 1, false)]), ["b-host", "other"]);
});
