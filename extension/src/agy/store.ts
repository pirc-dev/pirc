// A conversation's store (steps.ts), read-only: the steps that changed since
// the last read, each read whole only when its row changed.
import { stepOf, type Row, type Step } from "./steps.ts";

/** What is used of a node:sqlite DatabaseSync. */
export interface Db {
  prepare(sql: string): { all(...p: unknown[]): unknown[]; get(...p: unknown[]): unknown };
  close(): void;
}

export class Store {
  private seen = new Map<number, string>();
  private list;
  private one;

  constructor(private readonly db: Db) {
    this.list = db.prepare("SELECT idx, step_type, status, length(step_payload) AS n, length(error_details) AS e FROM steps ORDER BY idx");
    this.one = db.prepare("SELECT idx, step_type, status, step_payload, error_details FROM steps WHERE idx = ?");
  }

  /** The steps that changed since the last read; all of them the first time. */
  read(): Step[] {
    const out: Step[] = [];
    const rows = this.list.all() as { idx: number; step_type: number; status: number; n: number | null; e: number | null }[];
    for (const r of rows) {
      const sig = `${r.step_type}.${r.status}.${r.n}.${r.e}`;
      if (this.seen.get(r.idx) === sig) continue;
      const row = this.one.get(r.idx) as Row | undefined;
      if (!row) continue;
      this.seen.set(r.idx, sig);
      out.push(stepOf(row));
    }
    // Rows gone (a rewind): read again when written.
    const now = new Set(rows.map((r) => r.idx));
    for (const idx of [...this.seen.keys()]) if (!now.has(idx)) this.seen.delete(idx);
    return out;
  }

  close(): void {
    this.db.close();
  }
}

/** Opens a conversation's store read-only. */
export async function openStore(path: string): Promise<Store> {
  const { DatabaseSync } = await import("node:sqlite");
  return new Store(new DatabaseSync(path, { readOnly: true }) as unknown as Db);
}
