// What the agy hook and bridge share: where the bridges keep their files.
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** The bridges' own files: their claims, and the turns' ends the Stop hook says. */
export const STATE = join(process.env.PLUGIN_DATA || join(tmpdir(), "pirc-agy"), "bridges");

export const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Whether a bridge runs for the conversation. */
export function running(conv: string): boolean {
  try {
    const pid = Number(readFileSync(join(STATE, `${conv}.pid`), "utf8"));
    if (!pid) return false;
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
