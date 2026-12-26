// A sideways swipe in a chat on a phone: to the next session in its group,
// in the list's order, or the one before; right from the first, back to the
// list. A swipe that starts on something that scrolls sideways (a wide code
// block or table) or in a field is that thing's own.
import { useEffect, useRef, useState } from "react";

// The sessions beside this one: the rows of its group in the list, which
// stays in the page behind the chat on a phone.
export function groupOf(id: string, root: ParentNode = document): string[] {
  const row = root.querySelector(`[data-row="${CSS.escape(id)}"]`);
  const group = row?.closest("ul");
  if (!group) return [];
  return [...group.querySelectorAll("[data-row]")].map((r) => r.getAttribute("data-row")!).filter(Boolean);
}

// Up to max dots for n places, and which is lit for place i.
export function dots(n: number, i: number, max = 7): { count: number; lit: number } {
  if (n <= max) return { count: n, lit: i };
  return { count: max, lit: Math.round((i * (max - 1)) / (n - 1)) };
}

// Which way a move goes once it is clear: undefined while it is not.
export function axisOf(dx: number, dy: number): "x" | "y" | undefined {
  const ax = Math.abs(dx);
  const ay = Math.abs(dy);
  if (ax < 10 && ay < 10) return undefined;
  return ax > ay * 1.2 ? "x" : "y";
}

// Whether a swipe let go at dx, moving at v px/ms, goes on to the next.
export function commits(dx: number, v: number, width: number): boolean {
  if (Math.abs(dx) > width * 0.3) return true;
  return Math.abs(v) > 0.5 && Math.sign(v) === Math.sign(dx) && Math.abs(dx) > 30;
}

// Whether a touch on el, inside root, is for el: a field, or something
// that scrolls sideways.
export function ownsSideways(el: Element | null, root: Element): boolean {
  for (let e = el; e && e !== root; e = e.parentElement) {
    if (e.matches("input, textarea, select, [contenteditable=''], [contenteditable='true']")) return true;
    if (e.scrollWidth > e.clientWidth + 1) {
      const o = getComputedStyle(e).overflowX;
      if (o === "auto" || o === "scroll") return true;
    }
  }
  return false;
}

// Coming in from a swipe: the way the chat that opens slides in from.
let entering: -1 | 1 | 0 = 0;
export function takeEntering(): -1 | 1 | 0 {
  const e = entering;
  entering = 0;
  return e;
}

const still = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

// The swipe on root: dx while a finger moves it; go(-1) for the one
// before (or the list), go(1) for the next, once it has slid out.
export function useSwipe(root: React.RefObject<HTMLElement | null>, p: { on: boolean; before: boolean; after: boolean; go: (way: -1 | 1) => void }) {
  const [dx, setDx] = useState(0);
  const [settling, setSettling] = useState(false);
  const now = useRef(p);
  now.current = p;
  useEffect(() => {
    const el = root.current;
    if (!el || !p.on) return;
    let start: { x: number; y: number; t: number } | undefined;
    let axis: "x" | "y" | undefined;
    let last = { x: 0, t: 0, v: 0 };
    let moved = 0;
    const down = (e: TouchEvent) => {
      start = undefined;
      axis = undefined;
      if (e.touches.length !== 1 || ownsSideways(e.target as Element, el) || document.getSelection()?.type === "Range") return;
      const t = e.touches[0];
      start = { x: t.clientX, y: t.clientY, t: e.timeStamp };
      last = { x: t.clientX, t: e.timeStamp, v: 0 };
    };
    // Past either end there is nothing to go to: the chat gives a little.
    const held = (d: number) => (d > 0 ? true : now.current.after) ? d : d / 3;
    const move = (e: TouchEvent) => {
      if (!start || e.touches.length !== 1) return;
      const t = e.touches[0];
      axis ??= axisOf(t.clientX - start.x, t.clientY - start.y);
      if (axis !== "x") return;
      e.preventDefault();
      const dt = e.timeStamp - last.t;
      if (dt > 0) last = { x: t.clientX, t: e.timeStamp, v: (t.clientX - last.x) / dt };
      moved = held(t.clientX - start.x);
      setSettling(false);
      setDx(moved);
    };
    const up = () => {
      if (axis !== "x" || !start) return;
      start = undefined;
      const width = el.clientWidth;
      const way: -1 | 1 = moved < 0 ? 1 : -1;
      const can = way === 1 ? now.current.after : true;
      setSettling(true);
      if (can && commits(moved, last.v, width)) {
        if (still()) {
          entering = way;
          now.current.go(way);
          return;
        }
        setDx(-way * width);
        setTimeout(() => {
          entering = way;
          now.current.go(way);
        }, 180);
      } else {
        setDx(0);
      }
      moved = 0;
    };
    el.addEventListener("touchstart", down, { passive: true });
    el.addEventListener("touchmove", move, { passive: false });
    el.addEventListener("touchend", up);
    el.addEventListener("touchcancel", up);
    return () => {
      el.removeEventListener("touchstart", down);
      el.removeEventListener("touchmove", move);
      el.removeEventListener("touchend", up);
      el.removeEventListener("touchcancel", up);
    };
  }, [root, p.on]);
  return { dx, settling };
}
