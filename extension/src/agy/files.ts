// What the agy hook and bridge share: where the bridges keep their files.
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** The bridges' own files: their claims, and the turns' ends the Stop hook says. */
// The CLI gives its hooks PLUGIN_DATA; pircd, starting a bridge itself, does not.
export const STATE = join(process.env.PLUGIN_DATA || join(process.env.ANTIGRAVITY_CLI_HOME || join(homedir(), ".gemini", "antigravity-cli"), "plugin_data", "pirc"), "bridges");

export const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The name a bridge claims a CLI process by (claim). */
export const agyClaim = (pid: number): string => `agy-${pid}`;

/**
 * Where the hook tells a bridge that took a CLI process before its first
 * prompt (bridge.mjs --pending) which conversation that prompt made.
 */
export const conversationFile = (pid: number): string => join(STATE, `${agyClaim(pid)}.conv`);

/** Whether a bridge holds the name (claim). */
export function running(name: string): boolean {
  try {
    const pid = Number(readFileSync(join(STATE, `${name}.pid`), "utf8"));
    if (!pid) return false;
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Claims a name for this process: a conversation's ID, or agy-<pid> for a
 * CLI process. A second bridge for the same name leaves. Answers how to
 * give it up, or undefined when a live bridge has it.
 */
export function claim(name: string): (() => void) | undefined {
  mkdirSync(STATE, { recursive: true, mode: 0o700 });
  const file = join(STATE, `${name}.pid`);
  const take = (): boolean => {
    try {
      writeFileSync(file, String(process.pid), { flag: "wx", mode: 0o600 });
      return true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      return false;
    }
  };
  if (!take()) {
    if (running(name)) return undefined;
    // Left by one that has gone: taken over by whoever makes the lock.
    const lock = `${file}.lock`;
    try {
      if (Date.now() - statSync(lock).mtimeMs > 10_000) rmSync(lock, { recursive: true, force: true });
    } catch {
      // None.
    }
    try {
      mkdirSync(lock);
    } catch {
      return undefined;
    }
    try {
      if (running(name)) return undefined;
      rmSync(file, { force: true });
      if (!take()) return undefined;
    } finally {
      rmSync(lock, { recursive: true, force: true });
    }
  }
  return () => {
    try {
      if (Number(readFileSync(file, "utf8")) === process.pid) rmSync(file);
    } catch {
      // Already gone.
    }
  };
}
