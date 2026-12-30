// A conversation's store (steps.ts), read-only: the steps that changed since
// the last read, each read whole only when its row changed.
import { genUsage, stepOf, type GenUsage, type Row, type Step } from "./steps.ts";

/** What is used of a node:sqlite DatabaseSync. */
export interface Db {
  prepare(sql: string): { all(...p: unknown[]): unknown[]; get(...p: unknown[]): unknown };
  close(): void;
}

export class Store {
  private seen = new Map<number, string>();
  private list;
  private one;
  private gens;
  private gen;
  private genSeen = new Map<number, number>();
  private genUsed = new Map<number, GenUsage>();
  private gone: number | undefined;

  constructor(private readonly db: Db) {
    this.list = db.prepare("SELECT idx, step_type, status, length(step_payload) AS n, length(error_details) AS e FROM steps ORDER BY idx");
    this.one = db.prepare("SELECT idx, step_type, status, step_payload, error_details FROM steps WHERE idx = ?");
    this.gens = db.prepare("SELECT idx, size, length(data) AS n FROM gen_metadata ORDER BY idx");
    this.gen = db.prepare("SELECT data FROM gen_metadata WHERE idx = ?");
  }

  /**
   * The session's tokens: the latest generation's context and window, and
   * the tokens of every generation summed; undefined while none has any.
   */
  usage(): { context: bigint; window: bigint; input: bigint; output: bigint; cacheRead: bigint } | undefined {
    let rows: { idx: number; n: number | null }[];
    try {
      rows = this.gens.all() as { idx: number; n: number | null }[];
    } catch {
      return undefined;
    }
    for (const r of rows) {
      if (this.genSeen.get(r.idx) === (r.n ?? 0)) continue;
      const row = this.gen.get(r.idx) as { data?: Uint8Array | null } | undefined;
      this.genSeen.set(r.idx, r.n ?? 0);
      this.genUsed.set(r.idx, genUsage(row?.data));
    }
    const now = new Set(rows.map((r) => r.idx));
    for (const idx of [...this.genUsed.keys()]) if (!now.has(idx)) (this.genUsed.delete(idx), this.genSeen.delete(idx));
    const all = [...this.genUsed.entries()].sort((a, b) => a[0] - b[0]).map((x) => x[1]);
    const last = [...all].reverse().find((u) => u.context !== undefined);
    if (!last) return undefined;
    const sum = (k: "input" | "output" | "cacheRead") => all.reduce((s, u) => s + (u[k] ?? 0n), 0n);
    return { context: last.context ?? 0n, window: last.window ?? 0n, input: sum("input"), output: sum("output"), cacheRead: sum("cacheRead") };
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
    for (const idx of [...this.seen.keys()]) {
      if (now.has(idx)) continue;
      this.seen.delete(idx);
      this.gone = Math.min(this.gone ?? idx, idx);
    }
    return out;
  }

  /** The first step gone from the store since last asked (the CLI rewound to before it), if any. */
  takeGone(): number | undefined {
    const g = this.gone;
    this.gone = undefined;
    return g;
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
