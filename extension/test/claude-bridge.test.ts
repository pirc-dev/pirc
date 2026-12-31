// The Claude Code bridge as a process: it lives as long as the Claude Code
// process does, across a /clear, which ends one session and goes on under
// another in the same process.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const bridge = new URL("../src/claude/bridge.ts", import.meta.url).pathname;

test("a /clear does not end the bridge: the next hello is the session in its place; leaving does", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pirc-bridge-"));
  try {
    writeFileSync(join(dir, "host.json"), JSON.stringify({ pircd: false }));
    const env: NodeJS.ProcessEnv = { ...process.env, PIRC_CONFIG: join(dir, "host.json"), PIRC_PIRCD: "0", XDG_CONFIG_HOME: dir, XDG_STATE_HOME: dir, XDG_DATA_HOME: dir, PIRC_MODEL: "1" };
    delete env.TMUX;
    delete env.REX_SERVER;
    delete env.REX_BLOCK;
    const p = spawn(process.execPath, ["--experimental-transform-types", "--no-warnings", bridge], { env, stdio: ["pipe", "pipe", "pipe"] });
    let exited = false;
    const gone = new Promise<void>((r) => p.on("exit", () => ((exited = true), r())));
    const line = (o: object) => p.stdin.write(JSON.stringify(o) + "\n");
    const hello = (id: string) => ({ t: "hello", sessionId: id, cwd: dir, transcript: join(dir, `${id}.jsonl`), model: "claude-sonnet-5-5", history: [], commands: ["clear"] });
    line(hello("11111111-1111-4111-8111-111111111111"));
    await new Promise((r) => setTimeout(r, 500));
    line({ t: "end", reason: "clear" });
    line(hello("22222222-2222-4222-8222-222222222222"));
    // A fork's hello, with no end before it, and the same session's again.
    line(hello("33333333-3333-4333-8333-333333333333"));
    line(hello("33333333-3333-4333-8333-333333333333"));
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(exited, false, "the bridge went on after the /clear");
    line({ t: "end", reason: "prompt_input_exit" });
    // Measured from half a second to 7.6 s on a busy computer: the bridge
    // is still taking the hellos before it.
    await Promise.race([gone, new Promise((r) => setTimeout(r, 20_000))]);
    assert.equal(exited, true, "the bridge went when Claude Code did");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
