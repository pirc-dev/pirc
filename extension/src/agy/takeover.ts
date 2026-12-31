// A bridge taking the session of one running older code (bridge.mjs
// --takeover, which pircd/agy-find.ts starts): once pircd has the session
// from the new bridge, the old one is stopped, by its pid, only while it
// still holds the CLI and is a bridge; then the CLI is the new one's.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { agyClaim, claim, STATE } from "./files.ts";

/** What a bridge taking another's session over is told, beside its arguments. */
export const TAKEOVER_ENV = { instance: "PIRC_AGY_INSTANCE", session: "PIRC_AGY_SESSION", started: "PIRC_AGY_STARTED" } as const;

export interface TakeoverDeps {
  // The pid a claim's file names.
  holder(name: string): number | undefined;
  isBridge(pid: number): boolean;
  stop(pid: number): void;
  claim(name: string): (() => void) | undefined;
  sleep(ms: number): Promise<void>;
  log(line: string): void;
}

/** Stops the old bridge and claims the CLI: how to let go of it, or undefined when the old one kept it. */
export async function takeOver(old: number, agyPid: number, d: TakeoverDeps = systemDeps()): Promise<(() => void) | undefined> {
  const name = agyClaim(agyPid);
  if (d.holder(name) === old && d.isBridge(old)) {
    d.log(`taking the session over from bridge ${old}`);
    try {
      d.stop(old);
    } catch (e) {
      d.log(`bridge ${old}: ${(e as Error).message}`);
    }
  }
  for (let i = 0; i < 100; i++) {
    const c = d.claim(name);
    if (c) return c;
    await d.sleep(100);
  }
  d.log(`bridge ${old} kept the CLI`);
  return undefined;
}

// Whether a process is a bridge, by its command line.
function isBridge(pid: number): boolean {
  try {
    return /bridge\.mjs/.test(readFileSync(`/proc/${pid}/cmdline`, "utf8"));
  } catch {
    try {
      return /bridge\.mjs/.test(execFileSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8", timeout: 3000 }));
    } catch {
      return false;
    }
  }
}

export function systemDeps(log: (line: string) => void = () => {}): TakeoverDeps {
  return {
    holder(name) {
      try {
        return Number(readFileSync(join(STATE, `${name}.pid`), "utf8")) || undefined;
      } catch {
        return undefined;
      }
    },
    isBridge,
    stop: (pid) => process.kill(pid, "SIGTERM"),
    claim,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    log,
  };
}
