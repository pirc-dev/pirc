// Finding words in the chat: a bar under its header, from the chat's
// actions or ⌘F (Ctrl+F). It searches what is written in the loaded
// messages and replies (marked data-find), as rendered, ignoring case;
// every match is highlighted and the one shown more strongly, starting with
// the newest. Earlier and Later (Enter and Shift+Enter) move between them,
// Escape closes it. Highlights are the browser's (CSS custom highlights),
// which leave the page's text as it is; without them, the match shown is
// selected.
import { useEffect, useMemo, useRef, useState } from "react";

import { Icon } from "./icons.tsx";

// The matches of q in the rendered text of root's [data-find] elements, in
// the order they read.
export function findIn(root: HTMLElement, q: string): Range[] {
  const needle = q.toLocaleLowerCase();
  if (!needle.trim()) return [];
  const out: Range[] = [];
  for (const el of root.querySelectorAll("[data-find]")) {
    const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (let n = walk.nextNode(); n; n = walk.nextNode()) {
      // A button's words (Copy, Full screen) are not what was written.
      if (n.parentElement?.closest("button")) continue;
      const text = (n.nodeValue ?? "").toLocaleLowerCase();
      for (let at = text.indexOf(needle); at >= 0; at = text.indexOf(needle, at + needle.length)) {
        const r = document.createRange();
        r.setStart(n, at);
        r.setEnd(n, at + needle.length);
        out.push(r);
      }
    }
  }
  return out;
}

type Highlights = { set(name: string, h: unknown): void; delete(name: string): void };
const highlights = (): Highlights | undefined => (globalThis.CSS as unknown as { highlights?: Highlights } | undefined)?.highlights;
const Highlight = (globalThis as unknown as { Highlight?: new (...r: Range[]) => unknown }).Highlight;

export function FindBar(p: {
  // The chat's scrolling box.
  root: () => HTMLElement | null;
  // Changes when the chat does, to search it again.
  version: unknown;
  // Earlier messages are not loaded, and how to load them.
  earlier?: () => void;
  // Asked for again (⌘F once more): the field focused, its words selected.
  asked: number;
  close: () => void;
}) {
  const [query, setQuery] = useState("");
  const [ranges, setRanges] = useState<Range[]>([]);
  const [at, setAt] = useState(-1);
  const field = useRef<HTMLInputElement>(null);
  useEffect(() => {
    field.current?.focus();
    field.current?.select();
  }, [p.asked]);
  // Searched again a moment after the last key, and as the chat changes,
  // keeping to the same match where it can.
  useEffect(() => {
    const t = setTimeout(() => {
      const root = p.root();
      const found = root ? findIn(root, query) : [];
      setRanges(found);
      setAt((i) => (found.length === 0 ? -1 : i < 0 || i >= found.length ? found.length - 1 : i));
    }, 120);
    return () => clearTimeout(t);
    // p.root reads a ref.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query, p.version]);
  // Every match, and the one shown, highlighted; shown in the middle.
  const current = at >= 0 ? ranges[at] : undefined;
  useEffect(() => {
    const h = highlights();
    if (h && Highlight) {
      h.set("find", new Highlight(...ranges));
      h.set("find-current", new Highlight(...(current ? [current] : [])));
    } else if (current) {
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(current);
    }
    current?.startContainer.parentElement?.scrollIntoView({ block: "center" });
  }, [ranges, current]);
  useEffect(() => () => {
    highlights()?.delete("find");
    highlights()?.delete("find-current");
  }, []);
  const move = (by: number) => ranges.length && setAt((i) => (i + by + ranges.length) % ranges.length);
  const count = useMemo(() => (!query.trim() ? "" : ranges.length === 0 ? "No matches" : `${at + 1} of ${ranges.length}`), [query, ranges, at]);
  const button = "grid size-11 flex-none place-items-center text-ink2 hover:text-ink disabled:opacity-40";
  return (
    <div className="flex flex-none flex-col border-b border-rule bg-paper cards:bg-card" role="search" aria-label="Find in chat">
      <div className="mx-auto flex w-full max-w-[40rem] items-center gap-1 py-1 pr-1 pl-4">
        <Icon name="search" className="size-4 flex-none text-ink3" />
        <input
          ref={field}
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              move(e.shiftKey ? 1 : -1);
            } else if (e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              p.close();
            }
          }}
          placeholder="Find in chat"
          aria-label="Find in chat"
          aria-describedby="find-count"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          enterKeyHint="search"
          className="h-11 min-w-0 flex-1 bg-transparent pl-1 text-base text-ink outline-none placeholder:text-ink3 cockpit:font-mono cockpit:text-sm cockpit:touch:text-base!"
        />
        <span id="find-count" className="flex-none text-[13px] text-ink2 tabular-nums" aria-live="polite">{count}</span>
        <button className={button} onClick={() => move(-1)} disabled={ranges.length < 2} aria-label="Earlier match" title="Earlier (Enter)">
          <Icon name="down" className="size-[18px] rotate-180" />
        </button>
        <button className={button} onClick={() => move(1)} disabled={ranges.length < 2} aria-label="Later match" title="Later (Shift+Enter)">
          <Icon name="down" className="size-[18px]" />
        </button>
        <button className="min-h-11 flex-none px-2 text-[15px] text-ink cards:text-accent cockpit:font-mono cockpit:text-[13px] cockpit:text-link" onClick={p.close}>Done</button>
      </div>
      {p.earlier && (
        <p className="mx-auto w-full max-w-[40rem] px-5 pb-2 text-[13px] text-ink2">
          Only the messages loaded are searched.{" "}
          <button className="text-ink underline decoration-ink3 underline-offset-[3px] cards:text-accent cards:no-underline" onClick={p.earlier}>Load earlier ones</button>
        </p>
      )}
    </div>
  );
}
