// How pircd starts the Antigravity CLI: a pending bridge for the CLI's own
// pid, then the CLI with pircd's arguments.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { launchCommand } from "../src/agy/launch.ts";

test("a launched CLI starts its pending bridge for its own pid, in the launch's folder and environment", async () => {
  const d = mkdtempSync(join(tmpdir(), "agy launch "));
  const node = join(d, "fake node"), agy = join(d, "fake agy"), bridge = join(d, "bridge.mjs");
  writeFileSync(node, `#!/bin/sh\nprintf '%s\\n' "$@" "launch=$PIRC_LAUNCH" > "${d}/bridge.args"\n`);
  writeFileSync(agy, `#!/bin/sh\necho $$ > "${d}/agy.pid"\nprintf '%s\\n' "$@" > "${d}/agy.args"\n`);
  chmodSync(node, 0o755);
  chmodSync(agy, 0o755);
  const [cmd, ...args] = [...launchCommand(agy, node, bridge), "--conversation", "a b"];
  const r = spawnSync(cmd!, args, { cwd: d, env: { ...process.env, PIRC_LAUNCH: "L1" } });
  assert.equal(r.status, 0, String(r.stderr));
  for (let i = 0; i < 50 && !existsSync(join(d, "bridge.args")); i++) await new Promise((ok) => setTimeout(ok, 20));
  const pid = readFileSync(join(d, "agy.pid"), "utf8").trim();
  assert.deepEqual(readFileSync(join(d, "agy.args"), "utf8").trim().split("\n"), ["--conversation", "a b"]);
  const folder = spawnSync("/bin/sh", ["-c", "pwd"], { cwd: d }).stdout.toString().trim();
  assert.deepEqual(readFileSync(join(d, "bridge.args"), "utf8").trim().split("\n"), [bridge, "--pending", pid, folder, "launch=L1"]);
});
