// Markdown tables. On a narrow screen a table scrolls sideways rather than
// squeezing its columns to a letter each: text columns keep a readable
// width, the first column stays put while the rest scroll under it, and
// the edge that hides more is shaded. One wider than the screen can also
// open full screen, where a phone turned sideways shows more of it. On a
// big screen it first grows beside the chat's column (Wide.tsx).
import { FullScreen, FullScreenButton, useFullScreen, Wide } from "./Wide.tsx";

type Props<T extends keyof React.JSX.IntrinsicElements> = React.ComponentProps<T> & { node?: unknown };

export function Table({ node: _, children }: Props<"table">) {
  const screen = useFullScreen();
  return (
    <Wide scrollers={(el) => [...el.querySelectorAll<HTMLElement>(":scope > .table-box")]}>
      {(wide) => (
        <>
          <div className={`table-box ${wide ? "pinned" : ""}`}>
            <table>{children}</table>
          </div>
          {wide && <FullScreenButton className="mt-1.5" open={screen.open} />}
          {screen.full && (
            <FullScreen label="Table" close={screen.close}>
              <div className="table-box pinned">
                <table>{children}</table>
              </div>
            </FullScreen>
          )}
        </>
      )}
    </Wide>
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
