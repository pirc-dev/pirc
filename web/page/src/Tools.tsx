// A run of tool calls on its own, out of the chat: its list, one line
// for each call saying what it did and how it went, and a call opened, its
// command or arguments, its output and its details one under the other,
// each with Copy; a command's output coloured line by line, failed or
// not, and any other tool's failure all in red. Beside the chat on a
// computer; over it from the bottom on a phone, at half height first,
// dragged up for all of it.
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { ToolView } from "../../core/model.ts";
import type { ToolItem } from "../../core/view.ts";
import { took } from "../../core/chat.ts";
import { argsText, argsOf, commandOf, outputLines, outputText, rowOf, runMarkdown, toolsSaid, type Row, type ToolKind } from "../../core/tools.ts";
import { Icon } from "./icons.tsx";
import { CopyButton } from "./Copy.tsx";
import { DiffView } from "./DiffView.tsx";
import { Thumbs } from "./Images.tsx";
import { useModal } from "./modal.ts";
import { useHold } from "./update.ts";
import { clockOf, useNow } from "./time.ts";
import { failing, passing } from "./Tool.tsx";
import { FullScreen, useFullScreen } from "./Wide.tsx";

const ICON: Record<ToolKind, "run" | "file" | "search" | "edit" | "web" | "tool"> = { run: "run", read: "file", find: "search", edit: "edit", web: "web", other: "tool" };

// How a call went, on its line: its result, its time while it runs, or
// that pi's question holds it up.
function Result(p: { t: ToolItem; row: Row; waiting: boolean }) {
  const now = useNow(p.t.result ? 3_600_000 : 1000);
  if (p.waiting) return <span className="flex-none text-[12px] font-semibold text-attn">Waiting for you</span>;
  if (!p.t.result) {
    const ms = now - p.t.at;
    return <span className="flex-none text-[12px] text-ink3 tabular-nums">{ms >= 1000 ? took(ms) : "running"}</span>;
  }
  return (
    <span className={`flex-none text-[12px] tabular-nums ${p.row.failed ? "font-semibold text-del" : "text-ink3"}`}>
      {p.row.adds !== undefined && <><span className="text-add">+{p.row.adds}</span> <span className="text-del">−{p.row.dels}</span>{p.row.result && " · "}</>}
      {p.row.result}
    </span>
  );
}

function What(p: { row: Row }) {
  return p.row.mono
    ? <span className="min-w-0 flex-1 truncate font-mono text-[12.5px]">{p.row.verb && p.row.kind === "other" && <span className="font-semibold">{p.row.verb} </span>}{p.row.what}</span>
    : <span className="min-w-0 flex-1 truncate text-[13.5px]">{p.row.verb} <span className="font-mono text-[12.5px]">{p.row.what}</span></span>;
}

function Line(p: { t: ToolItem; v?: ToolView; waiting: boolean; open: () => void }) {
  const row = rowOf(p.t, p.v);
  return (
    <button className="flex min-h-10 w-full items-center gap-2.5 rounded-md px-2.5 text-left hover:bg-wash" onClick={p.open}>
      <Icon name={ICON[row.kind]} className={`size-4 ${row.failed ? "text-del" : !p.t.result ? "animate-pulse text-ink3" : "text-ink3"}`} />
      {row.said
        ? (
          <span className="flex min-w-0 flex-1 flex-col py-1.5">
            <span className="truncate text-[13.5px]">{row.said}</span>
            <span className="flex text-ink3"><What row={row} /></span>
          </span>
        )
        : <What row={row} />}
      <Result t={p.t} row={row} waiting={p.waiting} />
    </button>
  );
}

// A part of an opened call: a heading with Copy, scrolling with its part.
function Part(p: { title: string; note?: string; copy?: () => string; label?: string; full?: () => void; children: React.ReactNode; partRef?: React.Ref<HTMLElement> }) {
  return (
    <section ref={p.partRef} className="border-t border-rule first:border-t-0">
      <div className="flex min-h-9 items-center gap-2 px-4 text-[12.5px]">
        <span className="font-semibold text-ink2">{p.title}</span>
        {p.note && <span className="min-w-0 truncate text-ink3">{p.note}</span>}
        <span className="flex-1" />
        {p.full && <button className="hit relative min-h-8 flex-none px-1.5 font-ui text-[12.5px] font-medium text-ink3 hover:text-ink" onClick={p.full}>Full screen</button>}
        {p.copy && <CopyButton text={p.copy} label={p.label ?? `Copy the ${p.title.toLowerCase()}`} />}
      </div>
      <div className="px-4 pb-3">{p.children}</div>
    </section>
  );
}

// Output long enough to want the whole screen: more lines, or more text,
// than the sheet shows at half height.
const long = (lines: string[]) => lines.length > 12 || lines.join("\n").length > 1000;

const pre = "font-mono text-[12.5px] leading-[1.55] whitespace-pre-wrap [overflow-wrap:anywhere]";

function Call(p: { t: ToolItem; waiting: boolean; outRef: React.Ref<HTMLElement> }) {
  const t = p.t;
  const r = t.result;
  const row = rowOf(t);
  const command = row.kind === "run" ? commandOf(t) : undefined;
  const diff = r?.diff && !r.isError ? r.diff : undefined;
  const lines = outputLines(r?.text ?? t.progress ?? "");
  const shown = lines.length > 4000 ? ["…", ...lines.slice(-4000)] : lines;
  const a = argsOf(t);
  const cwd = typeof a.cwd === "string" ? a.cwd : typeof a.workdir === "string" ? a.workdir : undefined;
  const output = (
    <div className={pre}>
      {shown.map((l, i) => <div key={i} className={r?.isError && command === undefined ? "text-del" : failing.test(l.trim()) ? "text-del" : passing.test(l.trim()) ? "text-add" : "text-ink2"}>{l || " "}</div>)}
    </div>
  );
  const screen = useFullScreen();
  const end = useRef<HTMLDivElement>(null);
  // Full screen opens at the output's end, as the sheet's own scroll does
  // not.
  useLayoutEffect(() => {
    if (screen.full && end.current) end.current.scrollTop = end.current.scrollHeight;
  }, [screen.full]);
  const details: [string, React.ReactNode][] = [
    ["Tool", <span className="font-mono">{t.name || "tool"}</span>],
    ...(r?.exitCode !== undefined ? [["Exit code", <span className={r.exitCode ? "text-del" : ""}>{r.exitCode}</span>] as [string, React.ReactNode]] : []),
    ...(r?.durationMs !== undefined && r.durationMs >= 1000 ? [["Took", took(r.durationMs)] as [string, React.ReactNode]] : []),
    ["Started", clockOf(t.at)],
    ["State", p.waiting ? "waiting for you" : !r ? "running" : r.isError ? "failed" : "done"],
  ];
  return (
    <>
      {command !== undefined
        ? <Part title="Command" note={cwd} copy={() => command}><div className={`${pre} text-ink`}>{command}</div></Part>
        : diff
          ? <Part title="Changes"><DiffView diff={diff} path={typeof a.path === "string" ? a.path : typeof a.file_path === "string" ? a.file_path : undefined} /></Part>
          : <Part title="Arguments" copy={() => argsText(t)}><div className={`${pre} text-ink2`}>{argsText(t)}</div></Part>}
      {!diff && (
        <Part title={r ? "Output" : "Output so far"} note={lines.length ? `${lines.length} ${lines.length === 1 ? "line" : "lines"}` : undefined} copy={lines.length ? () => outputText(t) : undefined} full={long(lines) ? screen.open : undefined} partRef={p.outRef}>
          {lines.length === 0
            ? <p className="text-[12.5px] text-ink3">{r ? "No output." : "Nothing yet."}</p>
            : output}
          {r?.images?.length ? <div className="mt-2"><Thumbs images={r.images} /></div> : null}
          {screen.full && (
            <FullScreen label={r ? "Output" : "Output so far"} title={r ? "Output" : "Output so far"} close={screen.close} wraps bodyRef={end} actions={<CopyButton text={() => outputText(t)} label="Copy the output" />}>
              {output}
            </FullScreen>
          )}
        </Part>
      )}
      <Part title="Details">
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 text-[12.5px]">
          {details.map(([k, v]) => <div key={k} className="contents"><dt className="text-ink3">{k}</dt><dd className="m-0 text-ink">{v}</dd></div>)}
        </dl>
      </Part>
    </>
  );
}

export function ToolsView(p: { tools: ToolItem[]; model?: Record<string, ToolView>; at?: string; setAt: (id: string | undefined) => void; waiting?: string; wide: boolean; back?: () => void; close: () => void }) {
  const i = p.at === undefined ? -1 : p.tools.findIndex((t) => t.id === p.at);
  const t = i >= 0 ? p.tools[i] : undefined;
  const failed = p.tools.filter((x) => rowOf(x, p.model?.[x.id]).failed).length;
  const body = useRef<HTMLDivElement>(null);
  const out = useRef<HTMLElement>(null);
  const [full, setFull] = useState(false);
  // A call or the list opens at its start: a call's command in full, then
  // its output.
  useLayoutEffect(() => {
    const el = body.current;
    if (!el) return;
    el.scrollTop = 0;
    atEnd.current = false;
    // On opening another call, not as its output grows.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [p.at]);
  // A running call's output, read at its end, stays at its end as it grows.
  const atEnd = useRef(true);
  useLayoutEffect(() => {
    const el = body.current;
    if (el && t && !t.result && atEnd.current) el.scrollTop = el.scrollHeight;
  });
  // ← and → step through the run's calls.
  useEffect(() => {
    if (!t) return;
    const key = (e: KeyboardEvent) => {
      if (e.target instanceof Element && e.target.closest("input, textarea, [contenteditable]")) return;
      if (e.key === "ArrowLeft" && i > 0) p.setAt(p.tools[i - 1].id);
      else if (e.key === "ArrowRight" && i < p.tools.length - 1) p.setAt(p.tools[i + 1].id);
      else return;
      e.preventDefault();
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  });
  const btn = "grid size-10 flex-none place-items-center rounded-full text-ink2 hover:bg-wash hover:text-ink disabled:opacity-30";
  const row = t && rowOf(t, p.model?.[t.id]);
  const head = t && row
    ? (
      <div className="flex flex-none items-center gap-1 px-1.5 pb-2">
        {p.back
          ? <button className={btn} onClick={p.back} aria-label="Back to the changed file"><Icon name="back" className="size-5" /></button>
          : p.tools.length > 1
          ? <button className={btn} onClick={() => p.setAt(undefined)} aria-label={`All ${p.tools.length} calls`}><Icon name="back" className="size-5" /></button>
          : <span className="w-2" />}
        <div className="flex min-w-0 flex-1 flex-col items-center text-center">
          <span className={`max-w-full truncate ${row.mono && !row.said ? "font-mono text-[13px]" : "text-[14px]"} font-semibold`}>{row.said ?? (row.kind === "run" ? t.name || "Command" : row.mono ? row.what : `${row.verb} ${row.what}`)}</span>
          <span className="flex max-w-full items-center gap-1.5 truncate text-[12px] text-ink3">
            <Result t={t} row={row} waiting={p.waiting === t.id && !t.result} />
            {p.tools.length > 1 && <span>· {i + 1} of {p.tools.length}</span>}
          </span>
        </div>
        {p.tools.length > 1 && (
          <>
            <button className={btn} disabled={i === 0} onClick={() => p.setAt(p.tools[i - 1].id)} aria-label="The call before"><Icon name="back" className="size-4" /></button>
            <button className={btn} disabled={i === p.tools.length - 1} onClick={() => p.setAt(p.tools[i + 1].id)} aria-label="The call after"><Icon name="chevron" className="size-4" /></button>
          </>
        )}
        <button className={btn} onClick={p.close} aria-label="Close"><Icon name="close" className="size-4" /></button>
      </div>
    )
    : (
      <div className="flex min-h-12 flex-none items-center gap-2 px-4 pb-2">
        <h2 className="text-[14px] font-semibold">{toolsSaid(p.tools.length).replace(/^a tool$/, "1 tool")}</h2>
        {failed > 0 && <span className="text-[12.5px] font-semibold text-del">{failed} failed</span>}
        <span className="flex-1" />
        <CopyButton text={() => runMarkdown(p.tools)} label="Copy all the calls" />
        <button className={btn} onClick={p.close} aria-label="Close"><Icon name="close" className="size-4" /></button>
      </div>
    );
  const content = (
    <div ref={body} onScroll={(e) => (atEnd.current = e.currentTarget.scrollHeight - e.currentTarget.scrollTop - e.currentTarget.clientHeight < 24)} className="min-h-0 flex-1 overflow-y-auto overscroll-contain bg-inherit">
      {t
        ? <Call key={t.id} t={t} waiting={p.waiting === t.id && !t.result} outRef={out} />
        : (
          <ul className="px-1.5 pb-3">
            {p.tools.map((x) => <li key={x.id}><Line t={x} v={p.model?.[x.id]} waiting={p.waiting === x.id && !x.result} open={() => p.setAt(x.id)} /></li>)}
          </ul>
        )}
    </div>
  );
  if (p.wide) {
    return (
      <aside className="flex w-[min(440px,42%)] flex-none flex-col border-l border-rule bg-paper pt-2" aria-label="Tool calls">
        {head}
        {content}
      </aside>
    );
  }
  return <Over full={full} setFull={setFull} close={p.close}>{head}{content}</Over>;
}

// Over the chat from the bottom: half the screen, or all of it. The handle
// switches; a finger drags the top up for all of it, down for half, or
// from half, away.
function Over(p: { full: boolean; setFull: (b: boolean) => void; close: () => void; children: React.ReactNode }) {
  const holder = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const grip = useRef<HTMLDivElement>(null);
  useHold(true);
  useModal(holder, { within: panel });
  const state = useRef(p);
  state.current = p;
  useEffect(() => {
    const el = grip.current;
    const sheet = panel.current;
    if (!el || !sheet) return;
    let from: number | undefined;
    const start = (e: TouchEvent) => (from = e.touches.length === 1 ? e.touches[0].clientY : undefined);
    const move = (e: TouchEvent) => {
      if (from === undefined) return;
      const dy = e.touches[0].clientY - from;
      if (e.cancelable) e.preventDefault();
      sheet.style.transition = "none";
      sheet.style.transform = dy > 0 ? `translateY(${dy}px)` : "";
    };
    const end = (e: TouchEvent) => {
      if (from === undefined) return;
      const dy = (e.changedTouches[0]?.clientY ?? from) - from;
      from = undefined;
      sheet.style.transition = "transform 0.2s ease-out, height 0.2s ease-out";
      sheet.style.transform = "";
      const s = state.current;
      if (dy < -30) s.setFull(true);
      else if (dy > 60) {
        if (s.full) s.setFull(false);
        else s.close();
      }
    };
    el.addEventListener("touchstart", start, { passive: true });
    el.addEventListener("touchmove", move, { passive: false });
    el.addEventListener("touchend", end);
    el.addEventListener("touchcancel", end);
    return () => {
      el.removeEventListener("touchstart", start);
      el.removeEventListener("touchmove", move);
      el.removeEventListener("touchend", end);
      el.removeEventListener("touchcancel", end);
    };
  }, []);
  return createPortal(
    <div ref={holder} className="fixed inset-0 z-40">
      <button className="absolute inset-0 bg-scrim" aria-label="Close" tabIndex={-1} onClick={p.close} />
      <div
        ref={panel}
        role="dialog"
        aria-modal="true"
        aria-label="Tool calls"
        tabIndex={-1}
        className="absolute inset-x-0 bottom-0 mx-auto flex max-w-2xl flex-col rounded-t-[22px] bg-sheet pb-[env(safe-area-inset-bottom)] shadow-[0_-10px_40px_rgb(0_0_0/0.14)] outline-none transition-[height] duration-200"
        style={{ height: p.full ? "calc(100dvh - max(12px, env(safe-area-inset-top)))" : "55dvh" }}
      >
        <div ref={grip}>
          <button className="block w-full pt-2 pb-1.5" onClick={() => p.setFull(!p.full)} aria-label={p.full ? "Half height" : "Full height"}>
            <span className="mx-auto block h-1 w-9 rounded-full bg-wash2" />
          </button>
          {Array.isArray(p.children) ? p.children[0] : null}
        </div>
        {Array.isArray(p.children) ? p.children[1] : p.children}
      </div>
    </div>,
    document.body,
  );
}
