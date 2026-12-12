import assert from "node:assert/strict";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";

import { readLines } from "../src/claude/lines.ts";

function reader() {
  const input = new PassThrough();
  const lines: string[] = [];
  let ended = 0;
  readLines(input, (l) => lines.push(l), () => ended++);
  return { input, lines, ended: () => ended };
}

const settle = () => new Promise((r) => setImmediate(r));

test("a line holding U+2028, U+2029 or a \\r is one line, as JSON leaves them bare in a string", async () => {
  const r = reader();
  const hello = JSON.stringify({ t: "hello", history: [{ text: "strip [\u2028\u2029] and \r too" }] });
  assert.ok(hello.includes("\u2028"));
  r.input.write(hello + "\n" + JSON.stringify({ t: "usage" }) + "\n");
  await settle();
  assert.deepEqual(r.lines.map((l) => JSON.parse(l).t), ["hello", "usage"]);
  assert.equal(JSON.parse(r.lines[0]).history[0].text, "strip [\u2028\u2029] and \r too");
});

test("a character split across chunks is whole, and a last line without its newline still comes before the end", async () => {
  const r = reader();
  const bytes = Buffer.from(JSON.stringify({ t: "a", text: "é\u2028😀" }) + "\n" + JSON.stringify({ t: "b" }));
  for (const b of bytes) r.input.write(Buffer.from([b]));
  r.input.end();
  await settle();
  await settle();
  assert.deepEqual(r.lines.map((l) => JSON.parse(l)), [{ t: "a", text: "é\u2028😀" }, { t: "b" }]);
  assert.equal(r.ended(), 1);
});

test("the plugin writes U+2028 and U+2029 escaped, so a reader that ends lines there still gets one line", async () => {
  const plugin = join(import.meta.dirname, "../../claude-code/plugin/hooks/register.ts");
  const { register } = (await import(plugin)) as { register: (on: unknown) => void };
  const hooks = new Map<string, any>();
  register((name: string, a: any, b?: any) => void hooks.set(name, typeof a === "function" ? a : b));
  const texts: string[] = [];
  const $: any = {
    plugin: { root: "/p" },
    process: { open: async () => ({ token: 1 }), read: () => new Promise(() => {}), send: async ({ text }: { text: string }) => void texts.push(text) },
    command: { register: async () => {}, list: async () => [] },
    session: { info: async () => ({ transcriptPath: "" }), messages: async () => [], id: async () => "s1", cwd: async () => "/w/[\u2028\u2029]", model: async () => "m", usage: async () => undefined },
    clock: { now: async () => Date.now(), sleep: () => new Promise(() => {}) },
    ui: { log: () => {}, status: () => {}, toast: () => {} },
    state: { get: async () => ({ value: undefined, version: 0 }), set: async () => ({ isSet: true, version: 0 }) },
  };
  await hooks.get("session.start")($, {}, async () => ({}));
  const hello = texts.find((t) => t.startsWith('{"t":"hello"'));
  assert.ok(hello);
  assert.ok(!/[\u2028\u2029]/.test(hello));
  assert.ok(hello.endsWith("\n") && hello.indexOf("\n") === hello.length - 1);
  assert.equal(JSON.parse(hello).cwd, "/w/[\u2028\u2029]");
});
