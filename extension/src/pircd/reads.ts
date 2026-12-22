// How far the person has read each session, on whichever device
// (SessionInfo.read_at): by the agent's session ID, which a resume keeps,
// the time of the latest message read. Kept in a file of pircd's, so that a
// restart of pircd forgets nothing, and written a moment after a change.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** Marks kept, at most: the ones changed least lately go first. */
export const READS_KEPT = 4096;
/** The file in pircd's state folder. */
export const READS_FILE = "read.json";
/** How long after a change the file is written. */
export const READS_WRITE_MS = 1000;

export class ReadMarks {
  // Oldest change first.
  private readonly marks = new Map<string, bigint>();
  private timer: NodeJS.Timeout | undefined;

  /** `file` unset: kept in memory only (tests). */
  constructor(
    private readonly file?: string,
    private readonly log: (line: string) => void = () => {},
  ) {
    if (!file) return;
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      return;
    }
    try {
      const o = JSON.parse(text) as Record<string, unknown>;
      for (const [k, v] of Object.entries(o)) if (typeof v === "string" && /^\d+$/.test(v)) this.marks.set(k, BigInt(v));
    } catch {
      log(`read marks: ${file} did not parse; starting afresh`);
    }
  }

  get(key: string): bigint | undefined {
    return this.marks.get(key);
  }

  /** Sets a mark; whether it changed. */
  set(key: string, at: bigint): boolean {
    if (this.marks.get(key) === at) return false;
    this.marks.delete(key);
    this.marks.set(key, at);
    while (this.marks.size > READS_KEPT) this.marks.delete(this.marks.keys().next().value!);
    this.later();
    return true;
  }

  /** Writes now what waits to be written. */
  flush(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.file) return;
    const o: Record<string, string> = {};
    for (const [k, v] of this.marks) o[k] = v.toString();
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      writeFileSync(tmp, JSON.stringify(o), { mode: 0o600 });
      renameSync(tmp, this.file);
    } catch (e) {
      this.log(`read marks: not written: ${(e as Error).message}`);
    }
  }

  private later(): void {
    if (!this.file || this.timer) return;
    this.timer = setTimeout(() => this.flush(), READS_WRITE_MS);
    this.timer.unref?.();
  }
}
