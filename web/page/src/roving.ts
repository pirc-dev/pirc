// The list as one stop of the Tab key, the arrow keys moving inside it
// (WAI-ARIA's roving tabindex): its lines are the elements marked
// data-line, a session's row or a host's or group's header; Up and Down
// move between lines, Left and Right between a line's buttons, Home and End
// to the first and last line. The one in the tab order is the last
// focused, else the session open, else the first.
import { type RefObject, useEffect, useLayoutEffect, useRef } from "react";

// A line's buttons: itself if it is one, else those in it, but for the
// ones kept out (data-skip: a row's ⋯, which Shift+F10 stands for).
function itemsOf(line: HTMLElement): HTMLElement[] {
  if (line.matches("button")) return line.matches(":disabled") ? [] : [line];
  return [...line.querySelectorAll<HTMLElement>("button:not([data-skip]):not(:disabled)")];
}

function linesOf(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>("[data-line]")].filter((l) => itemsOf(l).length > 0);
}

export function useRoving(root: RefObject<HTMLElement | null>): void {
  const stop = useRef<HTMLElement | null>(null);
  const apply = () => {
    const el = root.current;
    if (!el) return;
    const all = linesOf(el).flatMap(itemsOf);
    if (all.length === 0) return;
    const current = el.querySelector<HTMLElement>("[aria-current]");
    const s = stop.current && all.includes(stop.current) ? stop.current : current && all.includes(current) ? current : all[0];
    stop.current = s;
    for (const b of all) b.tabIndex = b === s ? 0 : -1;
  };
  // After every render, as lines come and go with folding and the list.
  useLayoutEffect(apply);
  useEffect(() => {
    const el = root.current;
    if (!el) return;
    const focused = (e: FocusEvent) => {
      const t = e.target as HTMLElement;
      const line = t.closest<HTMLElement>("[data-line]");
      if (line && el.contains(line) && itemsOf(line).includes(t)) {
        stop.current = t;
        apply();
      }
    };
    const key = (e: KeyboardEvent) => {
      if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
      const t = e.target as HTMLElement;
      const line = t.closest<HTMLElement>("[data-line]");
      if (!line || !el.contains(line)) return;
      const lines = linesOf(el);
      const at = lines.indexOf(line);
      const items = itemsOf(line);
      const i = items.indexOf(t);
      if (at < 0 || i < 0) return;
      let to: HTMLElement | undefined;
      if (e.key === "ArrowDown") to = lines[at + 1] && itemsOf(lines[at + 1])[0];
      else if (e.key === "ArrowUp") to = lines[at - 1] && itemsOf(lines[at - 1])[0];
      else if (e.key === "ArrowRight") to = items[i + 1];
      else if (e.key === "ArrowLeft") to = items[i - 1];
      else if (e.key === "Home") to = itemsOf(lines[0])[0];
      else if (e.key === "End") to = itemsOf(lines[lines.length - 1])[0];
      else return;
      e.preventDefault();
      to?.focus();
    };
    el.addEventListener("focusin", focused);
    el.addEventListener("keydown", key);
    return () => {
      el.removeEventListener("focusin", focused);
      el.removeEventListener("keydown", key);
    };
    // apply reads only refs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
}
