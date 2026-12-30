// What an Antigravity CLI (agy) conversation holds, read from its own
// store: ~/.gemini/antigravity-cli/conversations/<id>.db, a SQLite database
// with a row per step (table `steps`), each step's content a protobuf
// message (`step_payload`). Neither is documented: the fields read here are
// the few the CLI was seen to write, and a step whose fields are not found
// reads as an empty one of its kind rather than failing.
//
// The CLI rewrites a step's row as it goes: a reply's text grows about every
// tenth of a second while the step's status is GENERATING, which is what
// lets PiRC show it as it is written.

/** A step's status, as the CLI stores it. */
export const STATUS = {
  pending: 1,
  running: 2,
  done: 3,
  cancelled: 6,
  error: 7,
  generating: 8,
  waiting: 9,
} as const;

/** The step types read here; another is skipped. */
export const TYPE = {
  user: 14,
  reply: 15,
  system: 101,
  tool: 132,
} as const;

/** A tool call a reply makes. */
export interface Call {
  id: string;
  name: string;
  /** Its arguments, as the model gave them (JSON). */
  args: string;
}

/** What a tool step waits on: a permission or a question. */
export interface Waiting {
  /** The tool and what it acts on (a command, a path). */
  tool: string;
  target: string;
  /** The CLI's words for it ("Writing hello.txt"). */
  text: string;
  /** A question's text and its options, when it is one. */
  question?: { text: string; options: string[] };
}

export interface Step {
  idx: number;
  type: number;
  status: number;
  /** A user step's text. */
  user?: string;
  /** A reply's text and thinking, as far as written. */
  text?: string;
  thinking?: string;
  calls?: Call[];
  /** A tool step's arguments, its output, and why it failed. */
  args?: Record<string, string>;
  output?: string;
  error?: string;
  waiting?: Waiting;
  /** When the CLI wrote it, in milliseconds (5.1, a protobuf Timestamp). */
  at?: number;
}

// --- protobuf's wire format ------------------------------------------------------

type Field = { n: number; wire: number; v: bigint | Uint8Array };

function varint(b: Uint8Array, at: { i: number }): bigint {
  let r = 0n;
  let s = 0n;
  for (;;) {
    if (at.i >= b.length) throw new Error("cut short");
    const x = b[at.i++]!;
    r |= BigInt(x & 0x7f) << s;
    if (x < 0x80) return r;
    s += 7n;
    if (s > 63n) throw new Error("varint too long");
  }
}

/** A message's fields in order; throws on bytes that are not one. */
export function fields(b: Uint8Array): Field[] {
  const out: Field[] = [];
  const at = { i: 0 };
  while (at.i < b.length) {
    const key = varint(b, at);
    const n = Number(key >> 3n);
    const wire = Number(key & 7n);
    if (n === 0) throw new Error("field 0");
    if (wire === 0) out.push({ n, wire, v: varint(b, at) });
    else if (wire === 1 || wire === 5) {
      const len = wire === 1 ? 8 : 4;
      if (at.i + len > b.length) throw new Error("cut short");
      out.push({ n, wire, v: b.subarray(at.i, at.i + len) });
      at.i += len;
    } else if (wire === 2) {
      const len = Number(varint(b, at));
      if (at.i + len > b.length) throw new Error("cut short");
      out.push({ n, wire, v: b.subarray(at.i, at.i + len) });
      at.i += len;
    } else throw new Error(`wire type ${wire}`);
  }
  return out;
}

// A message's fields, or none when the bytes are not one.
function tryFields(b: Uint8Array | undefined): Field[] {
  if (!b) return [];
  try {
    return fields(b);
  } catch {
    return [];
  }
}

const utf8 = new TextDecoder("utf-8", { fatal: false });

// The submessages at a path of field numbers, each step taking every match.
function all(b: Uint8Array | undefined, ...path: number[]): Uint8Array[] {
  let at: Uint8Array[] = b ? [b] : [];
  for (const n of path) at = at.flatMap((m) => tryFields(m).filter((f) => f.n === n && f.wire === 2).map((f) => f.v as Uint8Array));
  return at;
}

function str(b: Uint8Array | undefined, ...path: number[]): string | undefined {
  const m = all(b, ...path);
  return m.length ? utf8.decode(m[0]) : undefined;
}

// --- a step ---------------------------------------------------------------------------

/** One row of `steps` as read. */
export interface Row {
  idx: number;
  step_type: number;
  status: number;
  step_payload?: Uint8Array | null;
  error_details?: Uint8Array | null;
}

/** A step from its row. */
export function stepOf(r: Row): Step {
  const p = r.step_payload ?? undefined;
  const s: Step = { idx: Number(r.idx), type: Number(r.step_type), status: Number(r.status) };
  const ts = all(p, 5, 1)[0];
  const sec = num(ts, 1);
  if (sec) s.at = Number(sec) * 1000 + Math.floor(Number(num(ts, 2) ?? 0n) / 1e6);
  if (s.type === TYPE.user) {
    s.user = str(p, 19, 2) ?? "";
  } else if (s.type === TYPE.reply) {
    s.text = str(p, 20, 1) ?? "";
    s.thinking = str(p, 20, 3) ?? "";
    s.calls = all(p, 20, 7).map((c) => ({ id: str(c, 1) ?? "", name: str(c, 2) ?? "", args: str(c, 3) ?? "" }));
  } else if (s.type !== TYPE.system) {
    const args: Record<string, string> = {};
    for (const kv of all(p, 140, 1)) {
      const k = str(kv, 1);
      if (k) args[k] = str(kv, 2) ?? "";
    }
    s.args = args;
    const out = str(p, 140, 2, 1);
    if (out !== undefined) s.output = out;
    const err = str(r.error_details ?? undefined, 2) ?? str(p, 31, 2);
    if (err) s.error = err;
    if (s.status === STATUS.waiting) s.waiting = waitingOf(p);
  }
  return s;
}

// What a waiting tool step asks: a permission (56.21) or a question (56.22).
function waitingOf(p: Uint8Array | undefined): Waiting {
  const perm = all(p, 56, 21)[0];
  const q = all(p, 56, 22, 1)[0];
  const w: Waiting = { tool: str(perm, 1, 1) ?? "", target: str(perm, 1, 2) ?? "", text: str(perm, 5) ?? "" };
  if (q) w.question = { text: str(q, 1) ?? "", options: all(q, 2).map((o) => str(o, 2) ?? "") };
  return w;
}

// --- a generation's tokens ------------------------------------------------------------

/** What one generation used (table `gen_metadata`), as far as it says. */
export interface GenUsage {
  /** The context as the generation sent it, and the model's window. */
  context?: bigint;
  window?: bigint;
  input?: bigint;
  output?: bigint;
  cacheRead?: bigint;
}

function num(b: Uint8Array | undefined, n: number): bigint | undefined {
  const f = tryFields(b).find((x) => x.n === n && x.wire === 0);
  return f ? (f.v as bigint) : undefined;
}

/**
 * A generation's tokens: 1.4 holds the tokens sent (2), written (3) and read
 * from the cache (5); 1.9.10 the context's size (1) and the window (4), the
 * figures the CLI's /context shows.
 */
export function genUsage(data: Uint8Array | null | undefined): GenUsage {
  const g = all(data ?? undefined, 1)[0];
  const t = all(g, 4)[0];
  const c = all(g, 9, 10)[0];
  const u: GenUsage = {};
  const set = (k: keyof GenUsage, v: bigint | undefined) => {
    if (v !== undefined) u[k] = v;
  };
  set("context", num(c, 1));
  set("window", num(c, 4));
  set("input", num(t, 2));
  set("output", num(t, 3));
  set("cacheRead", num(t, 5));
  return u;
}
