import assert from "node:assert/strict";
import { test } from "node:test";
import { axisOf, commits, dots } from "../page/src/swipe.ts";

test("a move is sideways only once it is clearly more across than down", () => {
  assert.equal(axisOf(4, 3), undefined);
  assert.equal(axisOf(-30, 5), "x");
  assert.equal(axisOf(12, 11), "y");
  assert.equal(axisOf(2, 40), "y");
});

test("a swipe goes on past a third of the width, or flicked that way", () => {
  assert.equal(commits(-140, 0, 390), true);
  assert.equal(commits(-100, -0.1, 390), false);
  assert.equal(commits(-60, -0.9, 390), true);
  assert.equal(commits(60, -0.9, 390), false);
  assert.equal(commits(-20, -2, 390), false);
});

test("the dots: one a session up to seven, then seven with the place among them", () => {
  assert.deepEqual(dots(3, 1), { count: 3, lit: 1 });
  assert.deepEqual(dots(13, 0), { count: 7, lit: 0 });
  assert.deepEqual(dots(13, 12), { count: 7, lit: 6 });
  assert.deepEqual(dots(13, 6), { count: 7, lit: 3 });
});
