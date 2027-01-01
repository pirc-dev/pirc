// A question an agent shows at startup, read from its terminal's screen.
import assert from "node:assert/strict";
import { test } from "node:test";

import { askedOf, keysFor } from "../page/src/startmenu.ts";

const CODEX = `
  Hooks need review
  5 hooks are new or changed.
  Hooks can run outside the sandbox after you trust


› 1. Review hooks
  2. Trust all and continue
  3. Continue without trusting (hooks won't run)

  enter confirm · esc skip
`;

test("Codex's hooks question: its title, its words, the three choices and the one selected", () => {
  const a = askedOf(CODEX)!;
  assert.equal(a.title, "Hooks need review");
  assert.equal(a.text, "5 hooks are new or changed. Hooks can run outside the sandbox after you trust");
  assert.deepEqual(a.choices, [
    { label: "Review hooks", note: "" },
    { label: "Trust all and continue", note: "" },
    { label: "Continue without trusting", note: "Hooks won't run" },
  ]);
  assert.equal(a.selected, 0);
  assert.deepEqual(keysFor(a, 1), [4, 1], "Down, Enter");
  assert.deepEqual(keysFor(a, 2), [4, 4, 1]);
  assert.deepEqual(keysFor(a, 0), [1], "Enter alone");
});

test("a question over a line of its own, as a folder's path: the question is the title", () => {
  const a = askedOf(["", " Do you trust this folder?", "", " /home/me/src", "", "   1. Yes, go on", " ❯ 2. No, exit", "", " Enter to confirm · Esc to exit", ""].join("\n"))!;
  assert.equal(a.title, "Do you trust this folder?");
  assert.equal(a.text, "/home/me/src");
  assert.equal(a.selected, 1);
  assert.deepEqual(keysFor(a, 0), [3, 1], "Up, Enter");
});

test("not a menu: no numbered choices, one alone, none or two selected, or numbers out of order", () => {
  assert.equal(askedOf("Sign in to continue\nOpen https://example.test/device\nPress Enter when done"), undefined);
  assert.equal(askedOf("› 1. Only one"), undefined);
  assert.equal(askedOf("  1. One\n  2. Two"), undefined, "none selected");
  assert.equal(askedOf("› 1. One\n› 2. Two"), undefined, "two selected");
  assert.equal(askedOf("› 1. One\n  3. Three"), undefined);
});
