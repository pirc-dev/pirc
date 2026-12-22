// A sheet over the page, from the bottom (or from the top, where the
// keyboard would cover it), or beside the list a dialog: a title, plain
// rows, and a scrim that closes it. Its owner opens and closes it through useLayer (layer.ts), so that
// going back closes it. From the bottom, a finger can drag it down to close
// it (drag.ts).
import { Children, useEffect, useRef } from "react";
import { createPortal } from "react-dom";

import { SheetDrag } from "./drag.ts";
import { useModal } from "./modal.ts";
import { useHold } from "./update.ts";

export function Sheet(p: { title: string; sub?: string; done?: string; top?: boolean; close: () => void; children: React.ReactNode }) {
  const holder = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  useHold(true);
  // It holds the focus, the scrim with it (modal.ts).
  useModal(holder, { within: panel });
  // Dragged down by a finger: it follows, then closes or goes back. Touch
  // events rather than pointer ones, so that a drag of the sheet can stop the
  // rows from scrolling, and theirs need not.
  const close = useRef(p.close);
  close.current = p.close;
  useEffect(() => {
    const el = panel.current;
    if (!el || p.top) return;
    const drag = new SheetDrag();
    let done = false;
    let closing: ReturnType<typeof setTimeout> | undefined;
    const put = (dy: number, settle: boolean) => {
      el.style.transition = settle ? "transform 0.2s ease-out" : "none";
      el.style.transform = dy > 0 ? `translateY(${dy}px)` : "";
    };
    const start = (e: TouchEvent) => {
      if (e.touches.length === 1 && !done) drag.start(e.touches[0].clientY, e.timeStamp, el.scrollTop);
    };
    const move = (e: TouchEvent) => {
      if (e.touches.length !== 1 || done) return;
      const dy = drag.move(e.touches[0].clientY, e.timeStamp, el.scrollTop);
      if (drag.pulling() && e.cancelable) e.preventDefault();
      if (dy !== undefined) put(dy, false);
    };
    const end = (e: TouchEvent) => {
      if (done) return;
      const how = drag.end(e.timeStamp, el.offsetHeight);
      if (how === "back") put(0, true);
      if (how === "close") {
        done = true;
        put(el.offsetHeight, true);
        closing = setTimeout(() => close.current(), 200);
      }
    };
    el.addEventListener("touchstart", start, { passive: true });
    el.addEventListener("touchmove", move, { passive: false });
    el.addEventListener("touchend", end);
    el.addEventListener("touchcancel", end);
    return () => {
      clearTimeout(closing);
      el.removeEventListener("touchstart", start);
      el.removeEventListener("touchmove", move);
      el.removeEventListener("touchend", end);
      el.removeEventListener("touchcancel", end);
    };
  }, [p.top]);
  return createPortal(
    <div ref={holder} className="fixed inset-0 z-40">
      <button className="absolute inset-0 bg-scrim" aria-label="Close" tabIndex={-1} onClick={p.close} />
      <div
        ref={panel}
        role="dialog"
        aria-modal="true"
        aria-label={p.title}
        tabIndex={-1}
        className={`absolute inset-x-0 mx-auto max-w-lg outline-none bg-sheet shadow-[0_-8px_30px_rgb(0_0_0/0.15)] ${
          p.top
            ? "top-0 rounded-b-[14px] pt-[max(0.75rem,env(safe-area-inset-top))] pb-5"
            : "bottom-0 max-h-[85dvh] overflow-y-auto overscroll-none rounded-t-[14px] pt-2 pb-[max(1.25rem,env(safe-area-inset-bottom))]"
        } wide:top-[12dvh] wide:bottom-auto wide:max-h-[76dvh] wide:max-w-md wide:overflow-y-auto wide:rounded-[14px] wide:pt-4 wide:pb-2 wide:shadow-[0_12px_40px_rgb(0_0_0/0.22)]`}
      >
        {/* Beside the list, a dialog in the window, as a desktop app's;
            on a phone, a sheet a finger can drag by its handle. */}
        {!p.top && <div className="mx-auto mb-2.5 h-1 w-9 rounded-full bg-wash2 wide:hidden" />}
        {/* Done on the title's line, its tap target around it. */}
        <div className="flex items-baseline justify-between gap-3 px-5 pt-1 pb-3">
          <div className="min-w-0">
            <h2 className="truncate font-read text-[17px] leading-[calc(1.75/1.25)] font-semibold">{p.title}</h2>
            {p.sub && <p className="mt-0.5 truncate text-[13px] text-ink2">{p.sub}</p>}
          </div>
          {p.done && <button className="flex min-h-11 min-w-11 items-center justify-end text-accent text-[17px] font-semibold" onClick={p.close}>{p.done}</button>}
        </div>
        {p.children}
      </div>
    </div>,
    document.body,
  );
}

// Rows that belong together, on a card of their own.
// A group with no rows shows nothing, not an empty card.
export function SheetGroup(p: { children: React.ReactNode }) {
  if (Children.toArray(p.children).length === 0) return null;
  return <div className="overflow-hidden rounded-[14px] border-rule mx-4 mb-4 border-0 bg-sheet-card">{p.children}</div>;
}

// A row of a sheet: a label, an optional line under it, and a value.
// With [checked], one of a group's choices (role radio in a radiogroup):
// a tap chooses it, marked with a tick, and does nothing more.
export function SheetRow(p: { label: string; sub?: string; value?: React.ReactNode; danger?: boolean; disabled?: boolean; checked?: boolean; onClick?: () => void }) {
  const choice = p.checked !== undefined;
  return (
    // Never a form's submit: a row tapped in one view can be the same
    // element React shows inside the next view's form.
    <button
      type="button"
      className={`flex w-full items-center gap-3 border-t border-rule py-2 text-left text-base disabled:opacity-40 active:bg-wash first:border-t-0 min-h-12 px-4 ${p.danger ? "text-block" : ""}`}
      disabled={p.disabled}
      onClick={p.onClick}
      role={choice ? "radio" : undefined}
      aria-checked={choice ? p.checked : undefined}
    >
      {/* Wrapped anywhere: a label can be a long path. */}
      <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
        {p.label}
        {p.sub && <small className="mt-px block truncate text-[13px] text-ink2">{p.sub}</small>}
      </span>
      {p.value}
      {choice && <span className={`w-5 flex-none text-center text-[17px] font-semibold text-accent ${p.checked ? "" : "invisible"}`} aria-hidden="true">✓</span>}
    </button>
  );
}

// Two answers side by side: Cancel, or another word for not doing it, and
// the action.
// A field's ref that focuses it with its text selected once it is shown,
// so typing replaces the name it was given.
export const selected = (el: HTMLInputElement | null) => {
  el?.focus();
  el?.select();
};

// Cancel and the main action. In a form, `submit` makes the main action
// its submit button, so Enter in a field does it rather than Cancel.
export function Answers(p: { cancel: () => void; cancelLabel?: string; label: string; danger?: boolean; disabled?: boolean; go: () => void; submit?: boolean }) {
  return (
    <div className="flex gap-2.5">
      <button className="edge flex-1 text-[15.5px] font-semibold ring-ink3 ring-inset h-13 rounded-[14px] bg-wash ring-0" type="button" onClick={p.cancel}>{p.cancelLabel ?? "Cancel"}</button>
      <button className={`edge flex-1 text-[15.5px] font-semibold disabled:opacity-40 h-13 rounded-[14px] ${p.danger ? "bg-block-wash text-block " : "bg-brand text-on-brand"}`} disabled={p.disabled} type={p.submit ? "submit" : "button"} onClick={p.submit ? undefined : p.go}>{p.label}</button>
    </div>
  );
}
