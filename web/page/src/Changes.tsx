// What pi changed in the files this session (New): every file it edited or
// wrote in the chat as loaded, with its lines added and removed; a file
// opens to its edits, each a diff with a way back to it in the chat.
// Beside the chat on a computer, over it on a phone.
import { useState } from "react";
import type { ChatItem, ToolItem } from "../../core/view.ts";
import { DiffView, readPatch } from "./DiffView.tsx";
import { Icon } from "./icons.tsx";

export interface Change { id: string; diff?: string; written?: string }
export interface Changed { path: string; changes: Change[]; adds: number; dels: number; written: boolean }

const pathOf = (t: ToolItem): string | undefined => {
  try {
    const a = JSON.parse(t.args) as { path?: unknown; file_path?: unknown };
    const p = a.path ?? a.file_path;
    return typeof p === "string" && p ? p : undefined;
  } catch {
    return undefined;
  }
};
const contentOf = (t: ToolItem): string => {
  try {
    const c = (JSON.parse(t.args) as { content?: unknown }).content;
    return typeof c === "string" ? c : "";
  } catch {
    return "";
  }
};
const lineCount = (s: string) => (s ? s.replace(/\n$/, "").split("\n").length : 0);

// The files, in the order pi first changed them.
export function changesOf(items: ChatItem[] | undefined): Changed[] {
  const files = new Map<string, Changed>();
  for (const it of items ?? []) {
    if (it.kind !== "tool" || !it.result || it.result.isError) continue;
    const path = pathOf(it);
    if (!path) continue;
    let change: Change | undefined;
    let adds = 0;
    let dels = 0;
    if (it.name === "edit" && it.result.diff) {
      const r = readPatch(it.result.diff);
      change = { id: it.id, diff: it.result.diff };
      adds = r.adds;
      dels = r.dels;
    } else if (it.name === "write") {
      const text = contentOf(it);
      change = { id: it.id, written: text };
      adds = lineCount(text);
    }
    if (!change) continue;
    const f = files.get(path) ?? { path, changes: [], adds: 0, dels: 0, written: false };
    f.changes.push(change);
    f.adds += adds;
    f.dels += dels;
    if (change.written !== undefined) f.written = true;
    files.set(path, f);
  }
  return [...files.values()];
}

const base = (p: string) => p.split("/").filter(Boolean).at(-1) ?? p;
const dir = (p: string) => p.split("/").slice(0, -1).join("/") || ".";
const changesSaid = (f: Changed) => (f.written && f.changes.length === 1 ? "written" : `${f.changes.length} ${f.changes.length === 1 ? "edit" : "edits"}`);

// To the tool in the chat that made a change, opened.
function show(id: string) {
  const el = document.querySelector<HTMLDetailsElement>(`[data-tool="${CSS.escape(id)}"]`);
  if (!el) return;
  el.open = true;
  el.scrollIntoView({ block: "start", behavior: "smooth" });
}

export function ChangesPanel(p: { files: Changed[]; wide: boolean; close: () => void }) {
  const [open, setOpen] = useState<string>();
  const file = p.files.find((f) => f.path === open);
  const adds = p.files.reduce((n, f) => n + f.adds, 0);
  const dels = p.files.reduce((n, f) => n + f.dels, 0);
  const head = (
    <div className="flex min-h-12 flex-none items-center gap-2 border-b border-rule pr-1 pl-2">
      {file || !p.wide
        ? (
          <button className="grid size-10 flex-none place-items-center text-ink2 hover:text-ink" onClick={() => (file ? setOpen(undefined) : p.close())} aria-label={file ? "All the changed files" : "Back to the chat"}>
            <Icon name="back" className="size-5" />
          </button>
        )
        : <span className="w-1" />}
      <h2 className="min-w-0 truncate text-[13.5px] font-semibold">{file ? base(file.path) : "Changes"}</h2>
      <span className="flex-none text-[12px] text-ink3 tabular-nums">
        {file ? changesSaid(file) : `${p.files.length} ${p.files.length === 1 ? "file" : "files"} · `}
        {!file && <><span className="text-add">+{adds}</span> <span className="text-del">−{dels}</span></>}
      </span>
      {p.wide && (
        <button className="ml-auto grid size-10 flex-none place-items-center text-ink3 hover:text-ink" onClick={p.close} aria-label="Close Changes">
          <Icon name="close" className="size-4" />
        </button>
      )}
    </div>
  );
  return (
    <aside
      className={p.wide ? "flex w-[min(380px,40%)] flex-none flex-col border-l border-rule bg-paper" : "fixed inset-0 z-40 flex flex-col bg-paper pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)]"}
      aria-label="Changes"
    >
      {head}
      <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
        {!file && (
          <>
            <ul>
              {p.files.map((f) => (
                <li key={f.path}>
                  <button className="grid w-full grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-px rounded-md px-2.5 py-1.5 text-left hover:bg-wash" onClick={() => setOpen(f.path)} title={f.path}>
                    <span className="truncate font-mono text-[12.5px] text-ink">{base(f.path)}</span>
                    <span className="text-right text-[12px] tabular-nums"><span className="text-add">+{f.adds}</span> <span className="text-del">−{f.dels}</span></span>
                    <span className="truncate font-mono text-[11.5px] text-ink3">{dir(f.path)}</span>
                    <span className="text-right text-[11.5px] text-ink3">{changesSaid(f)}</span>
                  </button>
                </li>
              ))}
            </ul>
            <p className="px-2.5 py-3 text-[12px] leading-relaxed text-ink3">What pi edited or wrote in the part of the chat loaded here. Open a file for its changes, each with a link back to where pi made it.</p>
          </>
        )}
        {file && (
          <div className="flex flex-col gap-3 p-1">
            {file.changes.map((c, i) => (
              <div key={c.id} className="flex flex-col gap-1">
                <div className="flex items-baseline justify-between px-0.5 text-[12px] text-ink3">
                  <span>{c.written !== undefined ? "Written" : `Edit ${i + 1} of ${file.changes.length}`}</span>
                  <button className="hit relative font-medium text-accent hover:underline" onClick={() => {
                    if (!p.wide) p.close();
                    requestAnimationFrame(() => show(c.id));
                  }}>Show in the chat</button>
                </div>
                {c.diff
                  ? <DiffView diff={c.diff} />
                  : <pre className="max-h-[28rem] overflow-auto rounded-[10px] border border-rule bg-card px-3 py-2 font-mono text-[12.5px] leading-[1.55] whitespace-pre text-ink2">{c.written}</pre>}
              </div>
            ))}
          </div>
        )}
      </div>
    </aside>
  );
}
