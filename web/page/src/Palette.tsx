// ⌘K (Ctrl+K), on a computer: one box over the page to go to a session or
// run an action, each with its key so that the box teaches the keys (as
// Rex's). ⌘P is the same box with every session and action from the start.
// ↑ and ↓ choose, Enter runs, Escape closes; what it runs runs once the box
// has gone.
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { type Choice, narrow } from "./palette.ts";
import { useModal } from "./modal.ts";

export const mac = /Mac|iP/.test(navigator.platform);
export const cmd = mac ? "⌘" : "Ctrl+";

export function Palette(p: { all: boolean; choices: (typing: boolean) => Choice[]; pick: (c: Choice) => void; close: () => void }) {
  const holder = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLInputElement>(null);
  useModal(holder, { first: field });
  const [query, setQuery] = useState("");
  const [at, setAt] = useState(0);
  const typing = query.trim() !== "";
  const { choices } = p;
  const shown = useMemo(() => narrow(choices(typing || p.all), query).filter((c) => !c.disabled), [choices, typing, p.all, query]);
  const list = useRef<HTMLDivElement>(null);
  const id = useId();
  useEffect(() => setAt(0), [query]);
  useEffect(() => {
    list.current?.querySelector(`[data-at="${at}"]`)?.scrollIntoView({ block: "nearest" });
  }, [at]);
  const keys = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (shown.length) setAt((i) => (i + (e.key === "ArrowDown" ? 1 : shown.length - 1)) % shown.length);
    } else if (e.key === "Enter" && !e.nativeEvent.isComposing) {
      e.preventDefault();
      if (shown[at]) p.pick(shown[at]);
    }
  };
  const tone = { attn: "text-attn", block: "text-block", work: "text-work", ink2: "text-ink2" };
  const kbd = (k: string) => <kbd key={k} className="min-w-6 rounded-[5px] border border-rule bg-paper px-1.5 py-px text-center font-mono text-[11.5px] text-ink2">{k}</kbd>;
  let group: string | undefined;
  return createPortal(
    <div ref={holder} className="fixed inset-0 z-40">
      <button className="absolute inset-0 bg-scrim" aria-label="Close" tabIndex={-1} onClick={p.close} />
      <div role="dialog" aria-modal="true" aria-label={p.all ? "Go to anything" : "Go to a session, or run an action"} className="absolute inset-x-4 top-[12dvh] mx-auto flex max-h-[72dvh] max-w-[40rem] flex-col overflow-hidden rounded-[14px] bg-card shadow-[0_12px_40px_rgb(0_0_0/0.22)] ring-[0.5px] ring-rule">
        <div className="flex flex-none items-center gap-2.5 border-b border-rule px-4">
          <span className="font-mono text-[13px] text-ink3" aria-hidden="true">{cmd}{p.all ? "P" : "K"}</span>
          <input
            ref={field}
            className="min-h-13 flex-1 bg-transparent text-[16px] text-ink outline-none placeholder:text-ink3"
            placeholder={p.all ? "Go to anything" : "Go to a session, or run an action"}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={keys}
            role="combobox"
            aria-expanded="true"
            aria-controls={id}
            aria-activedescendant={shown[at] ? `${id}-${at}` : undefined}
            autoComplete="off"
            spellCheck={false}
          />
        </div>
        <div ref={list} id={id} role="listbox" aria-label="Choices" className="min-h-0 flex-1 overflow-y-auto overscroll-contain py-1.5">
          {shown.length === 0 && <p className="px-4 py-6 text-center text-[14px] text-ink2">Nothing matches “{query.trim()}”.</p>}
          {shown.map((c, i) => {
            const head = c.group !== group && c.group;
            group = c.group;
            return (
              <div key={c.key}>
                {head && <p className="px-4 pt-2.5 pb-1 text-[11.5px] font-semibold tracking-[0.06em] text-ink3 uppercase" aria-hidden="true">{head}</p>}
                <div
                  id={`${id}-${i}`}
                  data-at={i}
                  role="option"
                  aria-selected={i === at}
                  className={`mx-1.5 flex min-h-10 cursor-default items-center gap-3 rounded-[9px] px-2.5 py-1.5 ${i === at ? "bg-wash" : ""}`}
                  onPointerMove={() => i !== at && setAt(i)}
                  onClick={() => p.pick(c)}
                >
                  <span className="min-w-0 flex-1 truncate text-[15px] text-ink">
                    {c.label}
                    {c.sub && <span className="ml-2 text-[13px] text-ink2">{c.sub}</span>}
                  </span>
                  {c.tag && <span className={`flex-none text-[13px] font-semibold ${tone[c.tag.tone]}`}>{c.tag.text}</span>}
                  {c.keys && <span className="flex flex-none gap-1" aria-label={`Keys: ${c.keys.join(" ")}`}>{c.keys.map(kbd)}</span>}
                </div>
              </div>
            );
          })}
        </div>
        <div className="flex flex-none flex-wrap items-center gap-x-4 gap-y-1 border-t border-rule px-4 py-2 text-[12.5px] text-ink2" aria-hidden="true">
          <span>↑↓ choose</span>
          <span>↵ open</span>
          <span>esc close</span>
          <span className="ml-auto">{p.all ? `${cmd}K` : `${cmd}P everything`} · {cmd}. Activity</span>
        </div>
      </div>
    </div>,
    document.body,
  );
}
