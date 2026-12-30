// protocol/agents.json is the one list of the agents PiRC knows: every
// agent an adapter here declares, and every action that reloads one, is in
// it; and the clients keep no table of their own beside it (the app's copy,
// app/lib/core/agents.dart, is held to it by app/test/agents_test.dart).
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { AGENTS, agentInfo, BRIDGED, RELOADS } from "@pirc/protocol/agents";

const ROOT = join(import.meta.dirname, "..", "..");

function files(dir: string, ext: RegExp): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? (n === "gen" ? [] : files(p, ext)) : ext.test(n) ? [p] : [];
  });
}

test("each agent has a distinct id and name, and a mark", () => {
  assert.equal(new Set(AGENTS.map((a) => a.id)).size, AGENTS.length);
  assert.equal(new Set(AGENTS.map((a) => a.name)).size, AGENTS.length);
  for (const a of AGENTS) {
    assert.ok(a.mark.d && a.mark.w > 0 && a.mark.h > 0, a.id);
    if (a.colour) assert.match(a.colour, /^#[0-9a-f]{6}$/, a.id);
  }
  assert.equal(RELOADS[0], "pi/reload");
  assert.deepEqual([...BRIDGED.values()].sort(), AGENTS.filter((a) => a.id !== "pi").map((a) => a.id).sort());
});

test("every agent an adapter declares is in the list", () => {
  const declared = new Set<string>();
  for (const p of files(join(ROOT, "extension", "src"), /\.ts$/)) {
    const src = readFileSync(p, "utf8");
    for (const m of src.matchAll(/\bagent\("([^"]+)"\)/g)) declared.add(m[1]!);
    // No adapter names itself by a literal of its own.
    assert.ok(!/agent: \{ id: "/.test(src), p);
  }
  for (const id of ["pi", "claude-code", "codex", "agy"]) assert.ok(declared.has(id), `the ${id} adapter reads its entry`);
  for (const id of declared) assert.ok(agentInfo(id), id);
});

test("every reload action an adapter offers is the one its entry gives", () => {
  const src = files(join(ROOT, "extension", "src"), /\.ts$/).map((p) => readFileSync(p, "utf8")).join("\n");
  const offered = new Set([...src.matchAll(/\{ id: "([a-z-]+\/reload)"/g)].map((m) => m[1]));
  assert.deepEqual([...offered].sort(), [...RELOADS].sort());
  for (const id of offered) assert.equal(agentInfo(id.split("/")[0])?.reload, id);
});

test("the clients keep no table of agents beside it", () => {
  const names = AGENTS.filter((a) => a.id !== "pi").map((a) => a.name);
  const literal = new RegExp(`["'](${names.join("|")})["']`);
  const where = [
    ...files(join(ROOT, "web", "core"), /\.ts$/),
    ...files(join(ROOT, "web", "page", "src"), /\.tsx?$/).filter((p) => !p.endsWith("gallery.tsx")),
    ...files(join(ROOT, "extension", "src", "pircd"), /\.ts$/),
    ...files(join(ROOT, "app", "lib"), /\.dart$/).filter((p) => !p.endsWith(join("core", "agents.dart"))),
  ];
  for (const p of where) assert.ok(!literal.test(readFileSync(p, "utf8")), p);
  for (const a of AGENTS) {
    const d = a.mark.d.slice(0, 24);
    for (const p of where) assert.ok(!readFileSync(p, "utf8").includes(d), `${a.id}'s mark copied in ${p}`);
  }
});
