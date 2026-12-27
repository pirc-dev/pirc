// Widgets (src/widgets.ts): other extensions' widgets and status texts,
// still shown by pi, and passed on to clients as text.
import assert from "node:assert/strict";
import { test } from "node:test";

import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";

import { LOOK_MS, plain, SEND_MS, WIDGET_COLUMNS, Widgets } from "../src/widgets.ts";

// pi's ui as far as widgets go: what it was asked to show, and the
// components it made of drawn widgets.
function terminal() {
  const shown = { widgets: new Map<string, unknown>(), statuses: new Map<string, string | undefined>() };
  const ui = {
    setWidget(key: string, content: unknown) {
      shown.widgets.set(key, typeof content === "function" ? content({ requestRender() {} }, {}) : content);
    },
    setStatus(key: string, text: string | undefined) {
      shown.statuses.set(key, text);
    },
  };
  return { shown, ui: ui as unknown as ExtensionUIContext };
}

test("lines, a drawn widget and status texts reach clients as plain text; pi still shows them", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const { shown, ui } = terminal();
  let changes = 0;
  const w = new Widgets(() => changes++);
  w.install(ui, () => w);
  ui.setWidget("todo", ["\x1b[32m✔\x1b[0m read the schema", "☐ update the types", ""]);
  assert.equal(changes, 1);
  let width = 0;
  ui.setWidget("agents", () => ({ invalidate() {}, render: (cols: number) => ((width = cols), ["\x1b]8;;https://x\x07link\x1b]8;;\x07 2 running   "]) }), { placement: "belowEditor" });
  ui.setStatus("mode", "\x1b[33mplan\x1b[0m");
  ui.setStatus("b-first", "one\ntwo");
  ui.setStatus("pirc", "offline");
  ui.setWidget("pirc-join", ["a code"]);
  assert.deepEqual([...shown.statuses.keys()], ["mode", "b-first", "pirc"]);
  assert.ok(shown.widgets.has("pirc-join") && typeof (shown.widgets.get("agents") as { render?: unknown }).render === "function");
  // Gathered: the rest go together after SEND_MS.
  assert.equal(changes, 1);
  t.mock.timers.tick(SEND_MS);
  assert.equal(changes, 2);
  const s = w.state();
  assert.equal(width, WIDGET_COLUMNS);
  assert.deepEqual(s.widgets.map((x) => [x.key, x.lines, x.belowEditor]), [
    ["todo", ["✔ read the schema", "☐ update the types"], false],
    ["agents", ["link 2 running"], true],
  ]);
  assert.deepEqual(s.statuses.map((x) => [x.key, x.text]), [["b-first", "one two"], ["mode", "plan"]]);
  ui.setStatus("mode", undefined);
  ui.setWidget("todo", undefined);
  t.mock.timers.tick(SEND_MS);
  assert.deepEqual(w.state().statuses.map((x) => x.key), ["b-first"]);
  assert.deepEqual(w.state().widgets.map((x) => x.key), ["agents"]);
});

test("pi-subagents' own widgets and status stay in pi's terminal while it is loaded; another extension's of the same key still reach clients", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const key = Symbol.for("pi-subagents:manager");
  const g = globalThis as Record<symbol, unknown>;
  const drawn = (line: string) => () => ({ invalidate() {}, render: () => [line] });
  const { shown, ui } = terminal();
  const w = new Widgets(() => {});
  w.install(ui, () => w);
  // Without pi-subagents: an "agents" widget is any extension's.
  ui.setWidget("agents", drawn("2 running"));
  t.mock.timers.tick(SEND_MS);
  assert.deepEqual(w.state().widgets.map((x) => x.key), ["agents"]);
  g[key] = {};
  t.after(() => delete g[key]);
  ui.setWidget("agents", drawn("Agents 0 of 5"));
  ui.setWidget("fleet", drawn("esc to interrupt · ← for agents"), { placement: "belowEditor" });
  ui.setWidget("todo", ["☐ one"]);
  ui.setStatus("subagents", "6 running agents");
  ui.setStatus("mode", "plan");
  t.mock.timers.tick(SEND_MS);
  assert.deepEqual(w.state().widgets.map((x) => x.key), ["todo"]);
  assert.deepEqual(w.state().statuses.map((x) => x.key), ["mode"]);
  assert.ok(shown.widgets.has("agents") && shown.widgets.has("fleet") && shown.statuses.get("subagents"), "pi still shows them");
});

test("a drawn widget that redraws by itself is looked at again; no change, nothing sent", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const { ui } = terminal();
  let changes = 0;
  const w = new Widgets(() => changes++);
  w.install(ui, () => w);
  let n = 1;
  ui.setWidget("progress", () => ({ invalidate() {}, render: () => [`step ${n}`] }));
  assert.equal(changes, 1);
  t.mock.timers.tick(LOOK_MS);
  assert.equal(changes, 1);
  n = 2;
  t.mock.timers.tick(LOOK_MS);
  assert.equal(changes, 2);
  assert.deepEqual(w.state().widgets[0].lines, ["step 2"]);
  ui.setWidget("progress", undefined);
  t.mock.timers.tick(SEND_MS);
  assert.equal(changes, 3);
  // Nothing drawn is left to look at.
  n = 3;
  t.mock.timers.tick(LOOK_MS * 5);
  assert.equal(changes, 3);
  w.dispose();
});

test("a newer load wraps pi's own methods; a ui that cannot change is reported", () => {
  const { shown, ui } = terminal();
  const older = new Widgets(() => {});
  older.install(ui, () => older);
  const newer = new Widgets(() => {});
  newer.install(ui, () => newer);
  ui.setStatus("mode", "plan");
  assert.equal(shown.statuses.get("mode"), "plan");
  assert.deepEqual(newer.state().statuses.map((s) => s.text), ["plan"]);
  assert.deepEqual(older.state().statuses, []);
  newer.dispose();

  const frozen = Object.freeze({ setWidget() {}, setStatus() {} }) as unknown as ExtensionUIContext;
  const w = new Widgets(() => {});
  w.install(frozen, () => w);
  assert.match(w.problem, /not shown to clients/);
});

test("plain text: escapes and control characters out, long lines cut", () => {
  assert.equal(plain("\x1b[1;31mred\x1b[0m\ttab\x07", 100), "red tab");
  assert.equal(plain("x".repeat(10), 5), "xxxx…");
});
