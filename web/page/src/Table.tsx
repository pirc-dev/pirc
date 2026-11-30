// Markdown tables. On a narrow screen a table scrolls sideways rather than
// squeezing its columns to a letter each: text columns keep a readable
// width, the first column stays put while the rest scroll under it, and
// the edge that hides more is shaded. Under it, how many columns are out
// of sight to the right, which scrolls to them, and Full screen, where a
// phone turned sideways shows more of it. On a big screen it first grows
// beside the chat's column (Wide.tsx).
import { useLayoutEffect, useRef, useState } from "react";

import { Icon } from "./icons.tsx";
import { FullScreen, FullScreenButton, useFullScreen, Wide } from "./Wide.tsx";

type Props<T extends keyof React.JSX.IntrinsicElements> = React.ComponentProps<T> & { node?: unknown };

// The columns of the table in [box] whose end is out of sight to the
// right, and where the first of them starts.
export function hiddenRight(box: HTMLElement): { count: number; first: number } {
  const row = box.querySelector("tr");
  const view = box.getBoundingClientRect();
  let count = 0;
  let first = Infinity;
  for (const cell of row?.children ?? []) {
    const r = cell.getBoundingClientRect();
    if (r.right > view.right + 1) {
      count++;
      first = Math.min(first, r.left - view.left + box.scrollLeft);
    }
  }
  return { count, first };
}

// What is out of sight while the table is wider than its place: how many
// columns to the right, whether some is to the left, and the first
// column's width, held in view.
type Out = { right: number; left: boolean; held: number };

function useOut(box: React.RefObject<HTMLDivElement | null>, on: boolean): Out {
  const [out, setOut] = useState<Out>({ right: 0, left: false, held: 0 });
  useLayoutEffect(() => {
    const el = box.current;
    if (!el || !on) return setOut({ right: 0, left: false, held: 0 });
    const look = () => {
      const right = hiddenRight(el).count;
      const left = el.scrollLeft > 1;
      const held = (el.querySelector("tr > :first-child") as HTMLElement | null)?.offsetWidth ?? 0;
      setOut((o) => (o.right === right && o.left === left && o.held === held ? o : { right, left, held }));
    };
    look();
    el.addEventListener("scroll", look, { passive: true });
    const watch = new ResizeObserver(look);
    watch.observe(el);
    if (el.firstElementChild) watch.observe(el.firstElementChild);
    return () => {
      el.removeEventListener("scroll", look);
      watch.disconnect();
    };
  }, [box, on]);
  return out;
}

export function Table({ node: _, children }: Props<"table">) {
  return (
    <Wide scrollers={(el) => [...el.querySelectorAll<HTMLElement>(":scope .table-box")]}>
      {(wide) => <Shown wide={wide}>{children}</Shown>}
    </Wide>
  );
}

function Shown(p: { wide: boolean; children: React.ReactNode }) {
  const screen = useFullScreen();
  const box = useRef<HTMLDivElement>(null);
  const out = useOut(box, p.wide);
  // To the first column out of sight, next to the first column held, a
  // little of the one before it under the fade.
  const more = () => {
    const el = box.current;
    const { first } = el ? hiddenRight(el) : { first: Infinity };
    if (el && Number.isFinite(first)) el.scrollTo({ left: first - out.held - 16, behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
  };
  return (
    <>
      {/* The edges that hide more fade, over the table, the left one after
          the column held. */}
      <div className="table-wrap" data-right={out.right > 0 || undefined} data-left={out.left || undefined} style={{ "--held": `${out.held}px` } as React.CSSProperties}>
        <div ref={box} className={`table-box ${p.wide ? "pinned" : ""}`}>
          <table>{p.children}</table>
        </div>
      </div>
      {p.wide && (
        <div className="mt-1.5 flex flex-wrap items-center gap-x-5">
          {out.right > 0 && (
            <button className="hit relative inline-flex min-h-8 items-center gap-1 font-ui text-[13px] font-medium text-ink cards:text-[13.5px] cards:text-accent" onClick={more}>
              {out.right === 1 ? "1 more column" : `${out.right} more columns`}
              <Icon name="chevron" className="size-3.5" />
            </button>
          )}
          <FullScreenButton open={screen.open} />
        </div>
      )}
      {screen.full && (
        <FullScreen label="Table" close={screen.close}>
          <div className="table-box pinned">
            <table>{p.children}</table>
          </div>
        </FullScreen>
      )}
    </>
  );
}

// Each cell's content takes the width it needs, up to a readable line,
// and keeps the column's alignment (GFM's |:--:| and |--:|), which
// react-markdown gives as a style.
function Cell({ style, children }: { style?: React.CSSProperties; children: React.ReactNode }) {
  const align = style?.textAlign;
  const place = align === "right" ? { marginLeft: "auto" } : align === "center" ? { marginInline: "auto" } : {};
  return (
    <div className="cell" style={align ? { textAlign: align, ...place } : undefined}>
      {children}
    </div>
  );
}

export function Th({ node: _, children, ...rest }: Props<"th">) {
  return (
    <th {...rest}>
      <Cell style={rest.style}>{children}</Cell>
    </th>
  );
}

export function Td({ node: _, children, ...rest }: Props<"td">) {
  return (
    <td {...rest}>
      <Cell style={rest.style}>{children}</Cell>
    </td>
  );
}
