// What can be done to a session from the list, without opening its chat:
// a short menu of its row, right-clicked or from its ⋯ with a mouse, held
// on a touch screen, or with the menu key or Shift+F10. Each is a shortcut:
// the chat's own menu (SessionSheets.tsx) has all of them but the read mark.
import { agentName } from "./agents.tsx";
import { type PointerEvent as ReactPointerEvent, type MouseEvent as ReactMouseEvent, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { SessionView } from "../../core/view.ts";
import { Sheet, SheetGroup, SheetRow } from "./Sheet.tsx";
import { takes } from "./SessionSheets.tsx";

export type RowAct = "read" | "unread" | "mute" | "unmute" | "pin" | "unpin" | "up" | "down" | "hide" | "unhide" | "rename" | "launch" | "abort" | "stop";
export type RowItem<A extends string = RowAct> = { act: A; label: string; danger?: boolean; disabled?: boolean };

// The menu of a session: its read mark, muting, pinning and hiding,
// Rename, a new agent beside it where its machine can open one, and
// stopping its turn or quitting pi. Among the pinned (moves), moving it up
// or down.
export function rowItems(s: SessionView, news: boolean, launches: boolean, moves?: { up: boolean; down: boolean }): RowItem[] {
  const busy = s.working || s.compacting;
  const items: RowItem[] = [];
  if (news) items.push({ act: "read", label: "Mark as read" });
  // Working, it has nothing to read yet.
  else if (s.last && !busy) items.push({ act: "unread", label: "Mark as unread" });
  // Muted on every device (session.proto, SetMuted), where pi takes it.
  if (s.requests?.includes("set_muted")) items.push(s.notificationsMuted ? { act: "unmute", label: "Unmute notifications" } : { act: "mute", label: "Mute notifications" });
  // Pinned and hidden on every device (session.proto, SetPinned and
  // SetHidden), where the agent takes them.
  if (s.requests?.includes("set_pinned")) items.push(s.pinned ? { act: "unpin", label: "Unpin" } : { act: "pin", label: "Pin" });
  if (moves?.up) items.push({ act: "up", label: "Move up" });
  if (moves?.down) items.push({ act: "down", label: "Move down" });
  if (s.requests?.includes("set_hidden")) items.push(s.hidden ? { act: "unhide", label: "Show in the list" } : { act: "hide", label: "Hide" });
  items.push({ act: "rename", label: "Rename…" });
  if (s.launcher && launches) items.push({ act: "launch", label: "New agent beside it…" });
  if (busy) items.push({ act: "abort", label: "Stop turn" });
  if (takes(s, "stop")) items.push({ act: "stop", label: busy ? `Quit ${agentName(s)}: stop the turn first` : `Quit ${agentName(s)}…`, danger: true, disabled: busy });
  return items;
}

// Held this long on a touch screen, a row or line opens its menu rather
// than doing what a tap does.
const HOLD_MS = 450;

// What opens a menu on an element: right-clicked, or the menu key or
// Shift+F10, at the pointer or under the element; held on a touch screen,
// with no place (a sheet), by a timer, as a browser that has no such event
// for a hold needs. The click that ends a hold does nothing.
export function useMenuPress(menu: (at?: { x: number; y: number }) => void) {
  const hold = useRef<{ timer: ReturnType<typeof setTimeout>; x: number; y: number }>(undefined);
  const held = useRef(false);
  const touch = useRef(false);
  const stop = () => {
    clearTimeout(hold.current?.timer);
    hold.current = undefined;
  };
  useEffect(() => stop, []);
  return {
    onContextMenu: (e: ReactMouseEvent<HTMLElement>) => {
      e.preventDefault();
      if (touch.current) return;
      const r = e.currentTarget.getBoundingClientRect();
      const keyed = e.clientX === 0 && e.clientY === 0;
      menu(keyed ? { x: r.left + 16, y: r.bottom } : { x: e.clientX, y: e.clientY });
    },
    onPointerDown: (e: ReactPointerEvent<HTMLElement>) => {
      held.current = false;
      touch.current = e.pointerType !== "mouse";
      if (!touch.current) return;
      stop();
      hold.current = {
        x: e.clientX,
        y: e.clientY,
        timer: setTimeout(() => {
          hold.current = undefined;
          held.current = true;
          navigator.vibrate?.(10);
          menu();
        }, HOLD_MS),
      };
    },
    onPointerMove: (e: ReactPointerEvent<HTMLElement>) => {
      if (hold.current && Math.hypot(e.clientX - hold.current.x, e.clientY - hold.current.y) > 10) stop();
    },
    onPointerUp: () => {
      stop();
      if (!held.current) return;
      held.current = false;
      const swallow = (e: Event) => {
        e.preventDefault();
        e.stopPropagation();
      };
      document.addEventListener("click", swallow, { capture: true, once: true });
      // A browser that sends no click after a hold: the next tap is the
      // reader's own.
      setTimeout(() => document.removeEventListener("click", swallow, true), 400);
    },
    onPointerCancel: stop,
  };
}

// With a mouse or the keyboard: a menu at the pointer, or under the row,
// kept on the screen. Arrow keys move in it, Escape closes it and gives the
// focus back to the row. A host's or group's line has one too (label, its
// name).
export function RowMenu<A extends string>(p: { label: string; items: RowItem<A>[]; at: { x: number; y: number }; pick: (act: A) => void; close: (refocus: boolean) => void }) {
  const box = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState<{ left: number; top: number }>();
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    const left = Math.max(8, Math.min(p.at.x, innerWidth - w - 8));
    const top = p.at.y + h > innerHeight - 8 ? Math.max(8, p.at.y - h) : p.at.y;
    setPlace({ left, top });
  }, [p.at.x, p.at.y]);
  const close = useRef(p.close);
  close.current = p.close;
  // Once placed and shown: a hidden one takes no focus.
  useEffect(() => {
    if (place) box.current?.querySelector<HTMLButtonElement>("[role=menuitem]:not(:disabled)")?.focus();
  }, [place]);
  useEffect(() => {
    const away = (e: PointerEvent) => {
      if (!box.current?.contains(e.target as Node)) close.current(false);
    };
    const key = (e: KeyboardEvent) => {
      const items = [...(box.current?.querySelectorAll<HTMLButtonElement>("[role=menuitem]:not(:disabled)") ?? [])];
      const at = items.indexOf(document.activeElement as HTMLButtonElement);
      if (e.key === "Escape" || e.key === "Tab") {
        e.preventDefault();
        e.stopPropagation();
        close.current(true);
      } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        const next = e.key === "ArrowDown" ? (at + 1) % items.length : (at - 1 + items.length) % items.length;
        items[next]?.focus();
      } else if (e.key === "Home" || e.key === "End") {
        e.preventDefault();
        (e.key === "Home" ? items[0] : items.at(-1))?.focus();
      }
    };
    const gone = () => close.current(false);
    document.addEventListener("pointerdown", away, true);
    document.addEventListener("keydown", key, true);
    window.addEventListener("resize", gone);
    document.addEventListener("scroll", gone, true);
    return () => {
      document.removeEventListener("pointerdown", away, true);
      document.removeEventListener("keydown", key, true);
      window.removeEventListener("resize", gone);
      document.removeEventListener("scroll", gone, true);
    };
  }, []);
  return (
    <div
      ref={box}
      role="menu"
      aria-label={p.label}
      className="edge fixed z-40 w-60 overflow-hidden rounded-xl bg-card py-1 text-left shadow-[0_8px_30px_rgb(0_0_0/0.18)] ring-1 ring-rule"
      style={place ?? { left: p.at.x, top: p.at.y, visibility: "hidden" }}
    >
      {p.items.map((x) => (
        <button
          key={x.act}
          role="menuitem"
          disabled={x.disabled}
          className={`block min-h-9 w-full px-3.5 py-1.5 text-left text-[14.5px] hover:bg-wash focus-visible:bg-wash focus-visible:outline-none disabled:opacity-40 ${x.danger ? "text-block" : "text-ink"}`}
          onClick={() => p.pick(x.act)}
        >
          {x.label}
        </button>
      ))}
    </div>
  );
}

// On a touch screen, held: the same menu as a sheet from the bottom.
export function RowSheet<A extends string>(p: { label: string; items: RowItem<A>[]; pick: (act: A) => void; close: () => void; peek?: React.ReactNode }) {
  return (
    <Sheet title={p.label} done="Cancel" close={p.close}>
      {p.peek}
      <SheetGroup>
        {p.items.map((x) => <SheetRow key={x.act} label={x.label} danger={x.danger} disabled={x.disabled} onClick={() => p.pick(x.act)} />)}
      </SheetGroup>
    </Sheet>
  );
}
