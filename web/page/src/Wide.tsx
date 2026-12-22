// Blocks wider than the chat's column: code, a tool call's output, tables.
// The column keeps a reading measure (40rem); on a big screen such a block
// grows into the room beside it, as far as its widest line needs, up to
// WIDEST and centred on the column where both sides have room. What is
// still too wide scrolls sideways, and can open full screen.
import { createContext, type RefObject, useContext, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { Icon } from "./icons.tsx";
import { useLayer } from "./layer.ts";
import { useModal } from "./modal.ts";

// The chat's scrolling box, whose content box is the room a block may take.
export const Room = createContext<RefObject<HTMLElement | null> | undefined>(undefined);

const WIDEST = 1152;

function contentBox(el: HTMLElement): { left: number; right: number } {
  const r = el.getBoundingClientRect();
  const s = getComputedStyle(el);
  return { left: r.left + parseFloat(s.paddingLeft), right: r.right - parseFloat(s.paddingRight) };
}

// A block that grows beside the column: [scrollers] gives the elements
// that scroll sideways when too narrow (a pre, a table's box). Its child
// is told whether one still does, to offer full screen.
export function Wide(p: { scrollers: (el: HTMLElement) => HTMLElement[]; className?: string; children: (wide: boolean) => React.ReactNode }) {
  const room = useContext(Room);
  const outer = useRef<HTMLDivElement>(null);
  const [margins, setMargins] = useState<[number, number]>([0, 0]);
  const [wide, setWide] = useState(false);
  const now = useRef<[number, number]>([0, 0]);
  const scrollers = useRef(p.scrollers);
  scrollers.current = p.scrollers;
  useLayoutEffect(() => {
    const el = outer.current;
    const parent = el?.parentElement;
    if (!el || !parent) return;
    const fit = () => {
      const list = scrollers.current(el);
      // How much wider than the column it needs to be: what overflows now,
      // with the margins it has.
      const over = Math.max(0, ...list.map((s) => s.scrollWidth - s.clientWidth));
      const [l0, r0] = now.current;
      const p0 = parent.getBoundingClientRect();
      let need = Math.min(over + l0 + r0, Math.max(0, WIDEST - p0.width));
      let left = 0;
      let right = 0;
      const box = room?.current;
      if (box && need > 0) {
        const c = contentBox(box);
        const leftRoom = Math.max(0, p0.left - c.left);
        const rightRoom = Math.max(0, c.right - p0.right);
        left = Math.min(need / 2, leftRoom);
        right = Math.min(need - left, rightRoom);
        left = Math.min(need - right, leftRoom);
        need = left + right;
      }
      left = Math.floor(left);
      right = Math.floor(right);
      if (left !== l0 || right !== r0) {
        now.current = [left, right];
        setMargins([left, right]);
      }
      // Still too wide once grown: full screen is offered.
      setWide(over - (left + right - l0 - r0) > 1);
      ends();
    };
    // What scrolls sideways and has more past its right edge fades there,
    // so that a cut line reads as one that goes on.
    const ends = () => {
      for (const s of scrollers.current(el)) s.toggleAttribute("data-more", s.scrollLeft + s.clientWidth < s.scrollWidth - 1);
    };
    el.addEventListener("scroll", ends, { capture: true, passive: true });
    fit();
    const watch = new ResizeObserver(fit);
    watch.observe(parent);
    if (room?.current) watch.observe(room.current);
    for (const s of scrollers.current(el)) watch.observe(s.firstElementChild ?? s);
    // A tool call opened or closed changes what scrolls.
    const changed = new MutationObserver(() => {
      for (const s of scrollers.current(el)) watch.observe(s.firstElementChild ?? s);
      fit();
    });
    changed.observe(el, { childList: true, subtree: true, attributes: true, attributeFilter: ["open"] });
    return () => {
      watch.disconnect();
      changed.disconnect();
      el.removeEventListener("scroll", ends, { capture: true });
    };
  }, [room]);
  return (
    <div ref={outer} className={p.className} style={margins[0] || margins[1] ? { marginLeft: -margins[0], marginRight: -margins[1] } : undefined}>
      {p.children(wide)}
    </div>
  );
}

// The button that opens a block full screen, under it or in its header.
export function FullScreenButton(p: { open: () => void; className?: string }) {
  return (
    <button className={`hit relative inline-flex min-h-8 items-center gap-1.5 font-ui decoration-ink3 underline-offset-[3px] text-[13.5px] font-medium text-accent no-underline ${p.className ?? ""}`} onClick={p.open}>
      <Icon name="expand" />Full screen
    </button>
  );
}

// A block full screen: a layer (layer.ts), so that going back closes it; a
// phone held upright is told that sideways shows more.
export function useFullScreen(): { open: () => void; full: boolean; close: () => void } {
  const [full, setFull] = useState(false);
  const layer = useLayer(full, () => setFull(false));
  return {
    full,
    close: layer.close,
    open: () => {
      layer.show();
      setFull(true);
    },
  };
}

// [title], when there is one to show (a file's path, a tool's name), in its
// bar, where an upright phone shows the hint instead; text that [wraps]
// needs no hint, and shows its title. [actions] go in the bar, before Close.
export function FullScreen(p: { label: string; title?: string; close: () => void; children: React.ReactNode; wraps?: boolean; actions?: React.ReactNode; bodyRef?: React.Ref<HTMLDivElement> }) {
  const shut = useRef<HTMLButtonElement>(null);
  const screen = useRef<HTMLDivElement>(null);
  useModal(screen, { open: true, first: shut });
  return createPortal(
    <div ref={screen} className="fixed inset-0 z-50 flex flex-col bg-paper text-ink" role="dialog" aria-modal="true" aria-label={p.label}>
      <div className="flex min-h-13 items-center gap-2.5 border-b border-rule pt-[env(safe-area-inset-top)] pr-[max(0.5rem,env(safe-area-inset-right))] pl-[max(1.25rem,env(safe-area-inset-left))]">
        {!p.wraps && (
          <span className="hidden flex-1 items-center gap-2 text-[13px] text-ink2 portrait:flex">
            <span className="h-[26px] w-[18px] flex-none -rotate-30 rounded border-[1.3px] border-current" />Turn the phone sideways to see more
          </span>
        )}
        <span className={`min-w-0 flex-1 truncate font-mono text-[13px] text-ink2 ${p.wraps ? "" : "portrait:hidden"}`}>{p.title}</span>
        {p.actions}
        <button ref={shut} className="grid size-11 place-items-center mr-1 rounded-full bg-wash text-lg" onClick={p.close} aria-label="Close">
          <Icon name="close" />
        </button>
      </div>
      <div ref={p.bodyRef} className="prose-chat min-h-0 flex-1 overflow-auto pt-5 pr-[max(1.25rem,env(safe-area-inset-right))] pb-[max(1.25rem,env(safe-area-inset-bottom))] pl-[max(1.25rem,env(safe-area-inset-left))]">
        {p.children}
      </div>
    </div>,
    document.body,
  );
}
