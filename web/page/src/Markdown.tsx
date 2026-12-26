// Replies as Markdown: GitHub's flavour, tables in the app's own style,
// and code blocks, highlighted when the reply names their language, each
// with its file when the reply names one (fence.ts), and Copy. The
// highlighter is a third of the page's size again, so it is fetched when
// the first code block shows, and blocks are highlighted once it has come.
import { memo, useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import Markdown, { defaultUrlTransform, type Options } from "react-markdown";
import remarkGfm from "remark-gfm";
import { linkedFile } from "../../core/files.ts";
import { CopyButton } from "./Copy.tsx";
import { anchorOf, useFileLinks, useInFile } from "./fileLinks.ts";
import { remarkFence } from "./fence.ts";
export { blocksOf } from "./blocks.ts";
import { Table, Td, Th } from "./Table.tsx";
import { FullScreen, useFullScreen, Wide } from "./Wide.tsx";

let highlighting: NonNullable<Options["rehypePlugins"]> = [];
let fetching = false;
const waiting = new Set<() => void>();
function fetchHighlighter(): void {
  if (fetching) return;
  fetching = true;
  import("rehype-highlight").then((m) => {
    // Only a block that names its language: guessing one is slow, and
    // often wrong for a short block.
    highlighting = [[m.default, { detect: false }]];
    for (const l of waiting) l();
  }, () => {
    // Not highlighted, then; the next page load tries again.
  });
}
const subscribe = (l: () => void) => {
  waiting.add(l);
  return () => waiting.delete(l);
};

// The options for react-markdown, with the highlighter once it is here;
// the same object until it comes, so that what is drawn with them can be
// kept.
export function useMarkdown() {
  const rehypePlugins = useSyncExternalStore(subscribe, () => highlighting);
  return useMemo(() => ({ ...MARKDOWN, rehypePlugins }), [rehypePlugins]);
}

// One block of a reply, drawn again only when its text changes.
export const Block = memo(function Block(p: { text: string; options: ReturnType<typeof useMarkdown> }) {
  return <Markdown {...p.options}>{p.text}</Markdown>;
});

// Links in what a host sends open in a new tab, so that one cannot take
// the app itself somewhere else. A link to a file on the computer (a path,
// or a file: URL) opens it from there (FileView.tsx), where the page can;
// else it is its words, with the file's path to point at, as is one made
// safe to nothing. A link to a heading ("#name") goes to it in a file
// shown whole, and is its words in a reply. A picture of a file on the
// computer is its words too: the page does not fetch it. Tables scroll on
// a narrow screen.
const MARKDOWN = {
  remarkPlugins: [remarkGfm, remarkFence],
  urlTransform: (url: string, key: string) => key === "href" && /^file:/i.test(url) ? url : defaultUrlTransform(url),
  components: {
    a: Link,
    img: Picture,
    h1: heading("h1"),
    h2: heading("h2"),
    h3: heading("h3"),
    h4: heading("h4"),
    h5: heading("h5"),
    h6: heading("h6"),
    table: Table,
    th: Th,
    td: Td,
    pre: Code,
  },
};

function Link(p: React.ComponentProps<"a"> & { node?: unknown }) {
  const open = useFileLinks();
  const inFile = useInFile();
  const file = linkedFile(p.href);
  if (!p.href) return <span>{p.children}</span>;
  if (p.href.startsWith("#")) {
    if (!inFile) return <span>{p.children}</span>;
    const to = anchorOf(decodeURIComponentSafe(p.href.slice(1)));
    const go = (e: React.MouseEvent<HTMLElement>) => {
      const box = e.currentTarget.closest("[data-anchors]");
      box?.querySelector(`[data-anchor="${CSS.escape(to)}"]`)?.scrollIntoView({ block: "start" });
    };
    return <button type="button" className="file-link" onClick={go}>{p.children}</button>;
  }
  if (file === undefined) return <a href={p.href} target="_blank" rel="noopener noreferrer">{p.children}</a>;
  if (!open) return <span title={file}>{p.children}</span>;
  return <button type="button" className="file-link" title={file} onClick={() => open(file)}>{p.children}</button>;
}

function decodeURIComponentSafe(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

// A heading, its anchor named where a file is shown whole.
function heading(Tag: "h1" | "h2" | "h3" | "h4" | "h5" | "h6") {
  return function Heading(p: React.ComponentProps<"h1"> & { node?: unknown }) {
    const { node, ...rest } = p;
    const inFile = useInFile();
    return <Tag {...rest} data-anchor={inFile ? anchorOf(textOf(node)) : undefined} />;
  };
}

// The words of a Markdown node (hast), for a heading's anchor.
function textOf(n: unknown): string {
  const x = n as { type?: string; value?: string; children?: unknown[] } | undefined;
  if (!x) return "";
  if (x.type === "text") return x.value ?? "";
  return (x.children ?? []).map(textOf).join("");
}

function Picture(p: React.ComponentProps<"img"> & { node?: unknown }) {
  const { node: _, ...rest } = p;
  if (typeof rest.src === "string" && linkedFile(rest.src) !== undefined) return <span>{rest.alt}</span>;
  return <img {...rest} />;
}

// A code block, edge to edge, with its language and its file when the
// reply names them, and Copy, which copies the code as written. Wider than
// the column, it grows beside it on a big screen, then offers full screen
// (Wide.tsx).
function Code(p: React.ComponentProps<"pre"> & { node?: unknown }) {
  const { node: _, children, ...rest } = p;
  const pre = useRef<HTMLPreElement>(null);
  const screen = useFullScreen();
  useEffect(fetchHighlighter, []);
  const child = Array.isArray(children) ? children[0] : children;
  const props = (child as { props?: { className?: string; "data-file"?: string } } | undefined)?.props;
  const lang = /language-(\S+)/.exec(props?.className ?? "")?.[1];
  const file = props?.["data-file"];
  return (
    <Wide scrollers={(el) => [...el.querySelectorAll<HTMLElement>(":scope > .code > pre")]}>
      {(wide) => (
        <div className="code">
          <div className="flex items-center gap-3 pt-1 px-3">
            <span className="flex min-w-0 flex-1 items-baseline gap-2">
              {lang && <span className="flex-none font-semibold text-accent normal-case tracking-normal text-xs">{lang}</span>}
              {/* A long path loses its start, so that the file's name shows. */}
              {file && <span className="min-w-0 truncate font-mono text-xs [direction:rtl] text-ink2" title={file}><bdi>{file}</bdi></span>}
            </span>
            {wide && (
              <button className="hit relative min-h-8 flex-none px-1.5 font-ui text-[12.5px] font-medium text-ink3 hover:text-ink" onClick={screen.open}>Full screen</button>
            )}
            <CopyButton text={() => pre.current?.textContent ?? ""} label="Copy code" />
          </div>
          <pre ref={pre} {...rest}>{children}</pre>
          {screen.full && (
            <FullScreen label={file ?? (lang ? `${lang} code` : "Code")} title={file ?? lang} close={screen.close}>
              <div className="code !m-0"><pre {...rest}>{children}</pre></div>
            </FullScreen>
          )}
        </div>
      )}
    </Wide>
  );
}
