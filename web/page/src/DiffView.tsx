// An edit's changes as a diff (New): line numbers from the patch's hunks,
// the unchanged lines between hunks folded to a count, and in a line
// changed in place, the part that changed marked.
import { CopyButton } from "./Copy.tsx";

export interface DiffRow {
  kind: "add" | "del" | "same" | "gap";
  // Its numbers in the old file and the new.
  old?: number;
  new?: number;
  text: string;
  // Where the change is in a line changed in place: [from, to).
  mark?: [number, number];
}

// A unified diff (pi's edit tool: jsdiff's structuredPatch, as text) as rows.
export function readPatch(diff: string): { rows: DiffRow[]; adds: number; dels: number } {
  const rows: DiffRow[] = [];
  let old = 0;
  let neu = 0;
  let end = 0;
  let adds = 0;
  let dels = 0;
  for (const l of diff.split("\n")) {
    if (/^(---|\+\+\+|Index:|={3,}|diff |\\ )/.test(l)) continue;
    const h = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(l);
    if (h) {
      old = Number(h[1]);
      neu = Number(h[2]);
      // The lines before this hunk that no hunk shows.
      const skipped = old - (end || 1);
      if (skipped > 0) rows.push({ kind: "gap", text: `${skipped} unchanged line${skipped === 1 ? "" : "s"}` });
      continue;
    }
    if (l.startsWith("+")) {
      rows.push({ kind: "add", new: neu++, text: l.slice(1) });
      adds++;
    } else if (l.startsWith("-")) {
      rows.push({ kind: "del", old: old++, text: l.slice(1) });
      dels++;
    } else if (old > 0) {
      rows.push({ kind: "same", old: old++, new: neu++, text: l.slice(1) });
    } else continue;
    end = old;
  }
  // A trailing empty context line from the patch's last newline.
  while (rows.length && rows.at(-1)!.kind === "same" && rows.at(-1)!.text === "" && diff.endsWith("\n")) rows.pop();
  markPairs(rows);
  return { rows, adds, dels };
}

// Lines removed then as many added, one for one: the part between what
// they share at either end is what changed.
function markPairs(rows: DiffRow[]): void {
  for (let i = 0; i < rows.length;) {
    if (rows[i].kind !== "del") {
      i++;
      continue;
    }
    let d = i;
    while (d < rows.length && rows[d].kind === "del") d++;
    let a = d;
    while (a < rows.length && rows[a].kind === "add") a++;
    if (a - d === d - i) {
      for (let k = 0; k < d - i; k++) mark(rows[i + k], rows[d + k]);
    }
    i = a;
  }
}

function mark(del: DiffRow, add: DiffRow): void {
  const x = del.text;
  const y = add.text;
  let pre = 0;
  while (pre < x.length && pre < y.length && x[pre] === y[pre]) pre++;
  let suf = 0;
  while (suf < x.length - pre && suf < y.length - pre && x[x.length - 1 - suf] === y[y.length - 1 - suf]) suf++;
  // Only where most of the line stayed: else the whole line is the change.
  if (pre + suf < Math.min(x.length, y.length) / 3) return;
  if (pre < x.length - suf) del.mark = [pre, x.length - suf];
  if (pre < y.length - suf) add.mark = [pre, y.length - suf];
}

const TONE = {
  add: "bg-add-wash",
  del: "bg-del-wash",
  same: "",
} as const;

function Text(p: { row: DiffRow }) {
  const r = p.row;
  if (!r.mark || r.kind === "same" || r.kind === "gap") return <>{r.text || " "}</>;
  const [a, b] = r.mark;
  return (
    <>
      {r.text.slice(0, a)}
      <mark className={`rounded-[2px] text-inherit ${r.kind === "add" ? "bg-add-mark" : "bg-del-mark"}`}>{r.text.slice(a, b)}</mark>
      {r.text.slice(b)}
    </>
  );
}

// The diff, under a line with the file's name, its counts and Copy. In a
// narrow column one number a line, the new file's (the old one's for a line
// removed); wider, both.
export function DiffView(p: { diff: string; path?: string; className?: string }) {
  const { rows, adds, dels } = readPatch(p.diff);
  const num = "w-9 flex-none pr-2 text-right text-ink3/70 select-none tabular-nums";
  return (
    <div className={`@container overflow-hidden rounded-[10px] border border-rule bg-card font-mono text-[12.5px] leading-[1.55] ${p.className ?? ""}`}>
      <div className="flex min-h-9 items-center gap-2.5 border-b border-rule pr-1.5 pl-3 font-ui text-[12.5px]">
        {p.path && <span className="min-w-0 truncate font-mono font-semibold text-ink" title={p.path}>{p.path}</span>}
        <span className="ml-auto flex flex-none gap-2 tabular-nums">
          <span className="text-add">+{adds}</span>
          <span className="text-del">−{dels}</span>
        </span>
        <CopyButton text={() => p.diff} label="Copy the diff" />
      </div>
      <div className="max-h-[28rem] overflow-auto">
        <div className="inline-block min-w-full py-1">
          {rows.map((r, i) => r.kind === "gap"
            ? <div key={i} className="my-0.5 bg-wash/70 py-0.5 pl-[5.5rem] font-ui text-[12px] text-ink3 @max-[30rem]:pl-[3.25rem]">⋯ {r.text}</div>
            : (
              <div key={i} className={`flex whitespace-pre ${TONE[r.kind]}`}>
                <span className={`${num} @max-[30rem]:hidden`}>{r.old ?? ""}</span>
                <span className={`${num} @max-[30rem]:hidden`}>{r.new ?? ""}</span>
                <span className={`${num} hidden @max-[30rem]:block`}>{r.new ?? r.old ?? ""}</span>
                <span className={`w-4 flex-none select-none ${r.kind === "add" ? "text-add" : r.kind === "del" ? "text-del" : ""}`} aria-hidden="true">{r.kind === "add" ? "+" : r.kind === "del" ? "−" : ""}</span>
                <span className="pr-3 text-ink"><span className="sr-only">{r.kind === "add" ? "Added: " : r.kind === "del" ? "Removed: " : ""}</span><Text row={r} /></span>
              </div>
            ))}
        </div>
      </div>
    </div>
  );
}
