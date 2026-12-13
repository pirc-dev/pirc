// The operator's own arguments for the agents PiRC starts (config.ts,
// agentArgs; pircd/carry.ts, agentCommand).
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { agentArgs } from "../src/config.ts";
import { agentCommand } from "../src/pircd/carry.ts";

test("host.json's arguments for an agent: a list of strings, else none", () => {
  const dir = mkdtempSync(join(tmpdir(), "pirc-agent-args-"));
  try {
    const file = join(dir, "host.json");
    writeFileSync(file, JSON.stringify({ agents: { "claude-code": { args: ["--dangerously-skip-permissions", "--rc"] }, pi: { args: "--no" }, codex: { args: [1] } } }));
    assert.deepEqual(agentArgs("claude-code", file), ["--dangerously-skip-permissions", "--rc"]);
    assert.deepEqual(agentArgs("pi", file), []);
    assert.deepEqual(agentArgs("codex", file), []);
    assert.deepEqual(agentArgs("other", file), []);
    assert.deepEqual(agentArgs("claude-code", join(dir, "none.json")), []);
    writeFileSync(file, "{not json");
    assert.deepEqual(agentArgs("claude-code", file), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an agent's command: its own, then the operator's arguments, then its name and the session it resumes", () => {
  const m = { launchCommand: ["/bin/claude"], nameArgs: ["-n", "{}"], resumeArgs: ["--resume", "{}"] };
  assert.deepEqual(agentCommand(m, { name: "shopping" }, ["--dangerously-skip-permissions", "--rc"]), ["/bin/claude", "--dangerously-skip-permissions", "--rc", "-n", "shopping"]);
  assert.deepEqual(agentCommand(m, { name: "", resume: "s1" }, ["--rc"]), ["/bin/claude", "--rc", "--resume", "s1"]);
  assert.deepEqual(agentCommand(m, { name: "x" }), ["/bin/claude", "-n", "x"]);
});
