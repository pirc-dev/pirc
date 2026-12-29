// The PiRC plugin's hook for the Antigravity CLI (agy/plugin/hooks.json):
//
//   node hook.mjs     reads the hook's input on standard input; SessionStart
//                     and PreInvocation start the conversation's bridge
//                     (bridge.ts) when none runs, Stop says the turn ended
//
// The CLI waits on a hook before going on, so this is kept small: it loads
// nothing of the bridge's.
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { ID, running, STATE } from "./files.ts";

async function hook(): Promise<void> {
  let input = "";
  for await (const chunk of process.stdin) input += chunk;
  // The CLI reads a hook's answer from its output: nothing to change.
  process.stdout.write("{}\n");
  let e: { hookEventName?: string; conversationId?: string; cwd?: string };
  try {
    e = JSON.parse(input || "{}");
  } catch {
    return;
  }
  const conv = e.conversationId ?? "";
  if (!ID.test(conv)) return;
  mkdirSync(STATE, { recursive: true, mode: 0o700 });
  if (e.hookEventName === "Stop") {
    writeFileSync(join(STATE, `${conv}.stop`), `${Date.now()}\n`, { flag: "a", mode: 0o600 });
    return;
  }
  if (running(conv)) return;
  // The CLI runs its hooks itself, in the plugin's folder: the hook's
  // parent is the CLI, and the conversation's folder is the hook's cwd.
  const folder = typeof e.cwd === "string" && e.cwd.startsWith("/") ? e.cwd : "";
  const bridge = join(dirname(fileURLToPath(import.meta.url)), "bridge.mjs");
  spawn(process.execPath, [bridge, conv, String(process.ppid), folder], { detached: true, stdio: "ignore", env: process.env, cwd: folder || undefined }).unref();
}

await hook();
