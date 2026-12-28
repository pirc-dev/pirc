// What ⌘K's box lists and how typing narrows it (page/src/palette.ts).
import assert from "node:assert/strict";
import { test } from "node:test";

import { type Choice, narrow, waitingThenRecent } from "../page/src/palette.ts";
import type { SessionView } from "../core/view.ts";

const base = { id: "s", sessionId: "s", hostLabel: "h", hostname: "h", name: "", cwd: "/", working: false, compacting: false, piVersion: "", extensionVersion: "" } as SessionView;
const at = (id: string, when: number, o: Partial<SessionView> = {}) => ({ ...base, id, sessionId: id, last: { at: when, role: "assistant", text: "" }, ...o }) as SessionView;

test("with nothing typed: asking, then failed, then new, then the rest, each most recent first; not the open one or hidden ones", () => {
  const asking = at("asking", 1, { questions: [{ id: "q", kind: "confirm", title: "Go?", answerable: true, askedAt: 1 }] });
  const fresh = at("fresh", 5);
  const old = at("old", 2);
  const newer = at("newer", 9);
  const working = at("working", 8, { working: true });
  const open = at("open", 10);
  const hidden = at("hidden", 11, { hidden: true });
  const got = waitingThenRecent([old, newer, working, fresh, asking, open, hidden], new Set(["fresh"]), "open", 10).map((s) => s.id);
  assert.deepEqual(got, ["asking", "fresh", "newer", "working", "old"]);
  assert.equal(waitingThenRecent([old, newer, fresh], new Set(), undefined, 2).length, 2);
});

test("typing narrows as every search box does (core/fuzzy.ts): letters in order, case ignored, found in the label or the rest", () => {
  const c = (key: string, label: string, sub?: string): Choice => ({ key, group: "Go", label, sub, run() {} });
  const all = [c("a", "Change model"), c("b", "Deploy", "laptop · main"), c("c", "Settings")];
  assert.deepEqual(narrow(all, "mod").map((x) => x.key), ["a"]);
  assert.deepEqual(narrow(all, "CH MO").map((x) => x.key), ["a"]);
  assert.deepEqual(narrow(all, "lap").map((x) => x.key), ["b"]);
  assert.deepEqual(narrow(all, "xyz"), []);
});

test("narrowed, groups keep their order and the best comes first in each", () => {
  const c = (key: string, group: string, label: string): Choice => ({ key, group, label, run() {} });
  const all = [c("a", "Sessions", "Fix the model test"), c("b", "Sessions", "Model sweep"), c("c", "This session", "Change model"), c("d", "Go", "Settings")];
  assert.deepEqual(narrow(all, "model").map((x) => x.key), ["b", "a", "c"]);
  assert.deepEqual(narrow(all, "").map((x) => x.key), ["a", "b", "c", "d"]);
});

test("a word of a session's name outranks the same word in what it runs", () => {
  const c = (key: string, label: string, words: string): Choice => ({ key, group: "Sessions", label, words, run() {} });
  const all = [c("a", "release notes", "Claude Code"), c("b", "landing page", "Claude Code"), c("c", "web-claude", "Claude Code")];
  // c by its name; then b and a, found in the rest, the match ending sooner
  // first (fzf's "begin").
  assert.deepEqual(narrow(all, "claude").map((x) => x.key), ["c", "b", "a"]);
});

test("the session named exactly what is typed comes first, even where other names start with it", () => {
  const c = (key: string): Choice => ({ key, group: "Sessions", label: key, sub: "laptop · main", run() {} });
  const all = ["web-app-claude", "web-app-mobile", "web-app-ui", "web-app"].map(c);
  assert.equal(narrow(all, "web-app")[0].key, "web-app");
  assert.equal(narrow(all, "Web-App ")[0].key, "web-app");
  assert.equal(narrow(all, "app-ui")[0].key, "web-app-ui");
});
