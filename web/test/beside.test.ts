// Which running pi opens a new one (page/src/beside.ts).
import assert from "node:assert/strict";
import { test } from "node:test";

import type { SessionView } from "../core/view.ts";
import { apart, besideEnded, connected, launchable, launchPlaces, unavailable, unlaunchable } from "../page/src/beside.ts";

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

// A machine's launcher (startsAgents): not a session, a place after the
// machine's groups, and the only one where none runs.
const l = (host: string) => ({ ...s(`l-${host}`, host, "pirc", 0), startsAgents: true }) as SessionView;

test("a launcher is a place after every group, so the default only where no pi could open one", () => {
  const places = launchPlaces([s("a", "laptop", "work", 5), s("b", "box", "ci", 9)], [l("laptop"), l("nas")]);
  assert.deepEqual(places.map((x) => x.id), ["b", "a", "l-laptop", "l-nas"]);
  assert.equal(launchPlaces([], [l("nas")])[0].id, "l-nas");
});

test("a machine whose launcher is connected can start agents though no pi there can", () => {
  assert.deepEqual(unlaunchable([s("a", "nas", undefined, 1, false), s("b", "old", undefined, 1, false)], [l("nas")]), ["old"]);
});

test("a snapshot's launchers are kept apart from its sessions; one gone stays, offline since then", () => {
  const was = [{ session: l("old") }, { session: l("nas") }];
  const r = apart([s("a", "laptop", "work", 5), l("nas")], was, 1000);
  assert.deepEqual(r.sessions.map((x) => x.id), ["a"]);
  assert.deepEqual(r.launchers.map((x) => [x.session.id, x.offlineSince]), [["l-nas", undefined], ["l-old", 1000]]);
  // Still gone later: since when it went, not since now.
  assert.equal(apart([], r.launchers, 5000).launchers.find((x) => x.session.id === "l-old")?.offlineSince, 1000);
});

test("an ended session's new pi opens through its machine's launcher when no pi there can", () => {
  const was = s("gone", "nas", "work", 1);
  assert.equal(besideEnded(was, [s("b", "nas", "x", 2, false)], [l("laptop"), l("nas")])?.id, "l-nas");
  assert.equal(besideEnded(was, [s("b", "nas", "x", 2)], [l("nas")])?.id, "b", "a running pi first");
});

test("a machine that says why it cannot start agents: not a place, unable, with its reason", () => {
  const why = "tmux is not installed: install it, or set launch in host.json";
  const lost = { ...l("nas"), launcher: undefined, launcherUnavailable: why } as SessionView;
  const pi = { ...s("a", "nas", undefined, 1, false), launcherUnavailable: why } as SessionView;
  assert.deepEqual(connected([{ session: lost }, { session: l("laptop") }]).map((x) => x.id), ["l-laptop"]);
  assert.deepEqual(unlaunchable([pi], [lost]), ["nas"]);
  assert.deepEqual(unlaunchable([], [lost]), ["nas"]);
  assert.deepEqual(unavailable([pi, s("b", "box", undefined, 1, false)], [lost]), { nas: why });
});
