// A file on the session's computer, from a link to it in a reply: full
// screen, read from the computer as it opens (core/files.ts). Markdown
// drawn, text and code as a code block, highlighted for a known language,
// an image or a PDF shown; anything else, or anything bigger than this
// page shows, offered to download. Links in a Markdown file are to files
// beside it, or to its headings. A download is read as it is asked for,
// stops when the view closes, and is saved from its pieces as they came.
import { useEffect, useMemo, useRef, useState } from "react";
import Markdown from "react-markdown";

import { baseName, beside, fenced, fileKind, fileRefusal, joined, languageOf, readFile, VIEW_MAX, type FileKind, type FilePiece } from "../../core/files.ts";
import { FileLinks, InFile } from "./fileLinks.ts";
import { fileReader } from "./live.ts";
import { useMarkdown } from "./Markdown.tsx";
import { FullScreen, useFullScreen } from "./Wide.tsx";

/**
 * The opener for a chat's links, and the file open, if any: a layer, so
 * that going back closes it.
 */
export function useFileView(chatId: string): { open: ((path: string) => void) | undefined; view: React.ReactNode } {
  const [path, setPath] = useState<string>();
  const screen = useFullScreen();
  const read = useMemo(() => fileReader(), []);
  // The same function across renders, so that links are not drawn again.
  const opening = useRef(screen.open);
  opening.current = screen.open;
  const open = useMemo(() => (read ? (p: string) => {
    setPath(p);
    opening.current();
  } : undefined), [read]);
  const view = screen.full && path && read
    ? <FileView key={path} chatId={chatId} path={path} read={read} open={(p) => setPath(p)} close={screen.close} />
    : null;
  return { open, view };
}

type Shown =
  | { state: "reading"; got: number; size: number }
  | { state: "shown"; kind: FileKind; pieces: Uint8Array[]; mediaType: string; size: number }
  | { state: "offer"; kind: FileKind; mediaType: string; size: number; first: FilePiece }
  | { state: "failed"; why: string };

// Highlighting a big file would hold the page: past this, plain.
const HIGHLIGHT_MAX = 256 * 1024;
// Drawing a big Markdown file would too: past this, its text, plain.
export const MARKDOWN_MAX = 512 * 1024;

function FileView(p: { chatId: string; path: string; read: (chatId: string, path: string, offset: number) => Promise<FilePiece>; open: (path: string) => void; close: () => void }) {
  const [shown, setShown] = useState<Shown>({ state: "reading", got: 0, size: 0 });
  const [saving, setSaving] = useState<string>();
  // The view's life: a download under way stops when it closes.
  const life = useRef<AbortController>(undefined);
  useEffect(() => {
    const ac = new AbortController();
    life.current = ac;
    return () => ac.abort();
  }, []);
  const name = baseName(p.path);
  const read = (offset: number) => p.read(p.chatId, p.path, offset).catch((e: unknown): FilePiece => ({ ok: false, code: 4, message: e instanceof Error ? e.message : String(e) }));

  useEffect(() => {
    const ac = new AbortController();
    void (async () => {
      const first = await read(0);
      if (ac.signal.aborted) return;
      if (!first.ok) return setShown({ state: "failed", why: fileRefusal(first.code, first.message) });
      const kind = fileKind(name, first.mediaType, first.data);
      if (first.size > VIEW_MAX[kind]) return setShown({ state: "offer", kind, mediaType: first.mediaType, size: first.size, first });
      setShown({ state: "reading", got: first.data.length, size: first.size });
      const r = await readFile(read, { first, signal: ac.signal, got: (got, size) => !ac.signal.aborted && setShown({ state: "reading", got, size }) });
      if (ac.signal.aborted) return;
      setShown(r.ok ? { state: "shown", kind, pieces: r.pieces, mediaType: r.mediaType, size: r.size } : { state: "failed", why: r.why });
    })();
    return () => ac.abort();
  }, [p.chatId, p.path]);

  // Saves it, read whole now if it was only offered.
  const save = async () => {
    const signal = life.current?.signal;
    try {
      let pieces: Uint8Array[];
      if (shown.state === "shown") ({ pieces } = shown);
      else if (shown.state === "offer") {
        setSaving("Reading…");
        const r = await readFile(read, { first: shown.first, signal, got: (got, size) => !signal?.aborted && setSaving(`Reading… ${Math.floor((got / size) * 100)}%`) });
        if (signal?.aborted) return;
        if (!r.ok) return setSaving(r.why);
        ({ pieces } = r);
      } else return;
      setSaving(undefined);
      download(pieces, name);
    } catch (e) {
      if (!signal?.aborted) setSaving(`It could not be saved: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const canSave = shown.state === "shown" || shown.state === "offer";
  return (
    <FullScreen
      label={name}
      title={p.path}
      wraps
      close={p.close}
      actions={canSave && <button className="hit relative min-h-8 flex-none px-2 font-ui text-[13px] font-medium text-accent" onClick={() => void save()}>Download</button>}
    >
      <FileLinks.Provider value={(to) => p.open(beside(p.path, to))}>
        <InFile.Provider value>
          <div data-anchors>
            <Body shown={shown} name={name} path={p.path} save={() => void save()} saving={saving} />
          </div>
        </InFile.Provider>
      </FileLinks.Provider>
    </FullScreen>
  );
}

function Body(p: { shown: Shown; name: string; path: string; save: () => void; saving?: string }) {
  const markdown = useMarkdown();
  const s = p.shown;
  const url = useBlobUrl(s.state === "shown" && (s.kind === "image" || s.kind === "pdf") ? s : undefined);
  if (s.state === "failed") return <p className="text-ink2" role="alert">{s.why}</p>;
  if (s.state === "reading") return <p className="text-ink2" aria-live="polite">Reading {p.name}{s.size ? `… ${Math.floor((s.got / s.size) * 100)}%` : "…"}</p>;
  if (s.state === "offer") {
    return (
      <div className="flex flex-col items-start gap-3">
        <p className="text-ink2">{s.kind === "other" ? `${p.name} is not something this page shows` : `${p.name} is too big to show here`} ({size(s.size)}).</p>
        <button className="rounded-full bg-accent px-4 py-2 font-ui text-[14px] font-medium text-paper" onClick={p.save}>Download</button>
        {p.saving && <p className="text-ink2" aria-live="polite">{p.saving}</p>}
      </div>
    );
  }
  if (s.kind === "image") return url ? <img src={url} alt={p.name} className="max-w-full" /> : null;
  if (s.kind === "pdf") return url ? <iframe src={url} title={p.name} className="h-full min-h-[70vh] w-full border-0 bg-white" /> : null;
  const text = new TextDecoder().decode(joined(s.pieces));
  if (s.kind === "markdown" && text.length <= MARKDOWN_MAX) return <Markdown {...markdown}>{text}</Markdown>;
  if (s.kind === "markdown" || text.length > HIGHLIGHT_MAX) return <pre className="whitespace-pre font-mono text-[13px]">{text}</pre>;
  return <Markdown {...markdown}>{fenced(text, languageOf(p.path))}</Markdown>;
}

function useBlobUrl(s: { pieces: Uint8Array[]; mediaType: string; kind: FileKind } | undefined): string | undefined {
  const [url, setUrl] = useState<string>();
  useEffect(() => {
    if (!s) return;
    // The type is set here, so that the browser shows it as what it is:
    // an image, or a PDF in its own viewer.
    const u = URL.createObjectURL(new Blob(s.pieces as BlobPart[], { type: s.kind === "pdf" ? "application/pdf" : s.mediaType }));
    setUrl(u);
    return () => URL.revokeObjectURL(u);
  }, [s?.pieces]);
  return url;
}

function download(pieces: Uint8Array[], name: string): void {
  // Saved as bytes, never opened by the page; the Blob takes the pieces as
  // they are, with no copy of the whole here.
  const u = URL.createObjectURL(new Blob(pieces as BlobPart[], { type: "application/octet-stream" }));
  const a = document.createElement("a");
  a.href = u;
  a.download = name || "file";
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(u), 60_000);
}

function size(n: number): string {
  if (n >= 1 << 20) return `${(n / (1 << 20)).toFixed(1)} MiB`;
  return `${Math.max(1, Math.ceil(n / 1024))} KiB`;
}
