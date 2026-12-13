// The user's own message as shown: code blocks and inline code, every
// other mark as typed (page/src/usertext.ts).
import assert from "node:assert/strict";
import { test } from "node:test";

import { userParts } from "../page/src/usertext.ts";

test("text without code is one part, as typed, Markdown marks included", () => {
  assert.deepEqual(userParts("*not* _emphasis_\n# not a heading\n1. not a list"), [{ kind: "text", text: "*not* _emphasis_\n# not a heading\n1. not a list" }]);
});

test("a fenced block between words is code, the line breaks beside it its edges", () => {
  assert.deepEqual(userParts("It fails:\n\n```ts src/a.ts\nError: no\n  at x\n```\n\nWhy?"), [
    { kind: "text", text: "It fails:" },
    { kind: "block", text: "Error: no\n  at x", lang: "ts", meta: "src/a.ts" },
    { kind: "text", text: "Why?" },
  ]);
});

test("a block not closed runs to the end; a longer fence closes only on as many", () => {
  assert.deepEqual(userParts("````\na\n```\nb"), [{ kind: "block", text: "a\n```\nb" }]);
  assert.deepEqual(userParts("```\n```"), [{ kind: "block", text: "" }]);
});

test("inline code: a run of backticks to the next as long, one space inside each end trimmed", () => {
  assert.deepEqual(userParts("run `ls -la` or `` a`b `` now"), [
    { kind: "text", text: "run " },
    { kind: "code", text: "ls -la" },
    { kind: "text", text: " or " },
    { kind: "code", text: "a`b" },
    { kind: "text", text: " now" },
  ]);
  assert.deepEqual(userParts("```x``` inline"), [{ kind: "code", text: "x" }, { kind: "text", text: " inline" }]);
});

test("a backtick with no partner stays as typed", () => {
  assert.deepEqual(userParts("it's `odd and ``this"), [{ kind: "text", text: "it's `odd and ``this" }]);
});
