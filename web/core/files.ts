// A file on a session's computer, for a link to it in a reply: read from
// pircd (session.proto, ItemDetail part 6) a piece at a time, a few pieces
// on their way at once, the pieces after the first at the first's stride,
// and what is still missing then asked for in order. A size or a time of
// change that differs between pieces means the file changed while it was
// read: it is read again from the start, once. A computer busy reading
// other files is asked again for a while. The pieces are kept as they
// came, not copied into one, so that a big download needs its size once.

/** A piece's answer: its bytes, or session.proto's rejection code and why. */
export type FilePiece =
  | { ok: true; data: Uint8Array; size: number; mediaType: string; more: boolean; modifiedAt?: number }
  | { ok: false; code: number; message: string };

/** Pieces asked for before the first of them is answered, at most. */
export const FILE_FLIGHT = 2;
/** How long a busy computer is asked again, and how often. */
export const BUSY_TRIES = 40;
export const BUSY_MS = 250;
/** What a page reads whole, at most: an upload's cap. */
export const FILE_MAX = 512 << 20;

export type FileRead = { ok: true; pieces: Uint8Array[]; size: number; mediaType: string } | { ok: false; why: string };

/** A read's pieces as one, for what a page shows (VIEW_MAX at most). */
export function joined(pieces: Uint8Array[]): Uint8Array {
  if (pieces.length === 1) return pieces[0]!;
  const out = new Uint8Array(pieces.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of pieces) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** The words for a refusal of a file: an older computer does not read them. */
export function fileRefusal(code: number, message: string): string {
  if (code === 8) return "The computer's PiRC is older than file links: update it to open files from here.";
  return message ? message.charAt(0).toUpperCase() + message.slice(1) : "The computer did not give the file.";
}

/**
 * The file whole, starting from its first piece when already asked; `got`
 * hears the bytes in hand as they come.
 */
export async function readFile(
  asked: (offset: number) => Promise<FilePiece>,
  o: { first?: FilePiece; max?: number; got?: (n: number, size: number) => void; signal?: AbortSignal; flight?: number; busyMs?: number } = {},
): Promise<FileRead> {
  const max = o.max ?? FILE_MAX;
  const read = async (at: number): Promise<FilePiece> => {
    for (let i = 0; ; i++) {
      const p = await asked(at);
      if (p.ok || p.code !== 2 || i >= BUSY_TRIES || o.signal?.aborted) return p;
      await new Promise((r) => setTimeout(r, o.busyMs ?? BUSY_MS));
    }
  };
  const flight = Math.max(1, o.flight ?? FILE_FLIGHT);
  let first = o.first;
  for (let attempt = 0; attempt < 2; attempt++) {
    const head = first ?? (await read(0));
    first = undefined;
    if (!head.ok) return { ok: false, why: fileRefusal(head.code, head.message) };
    const size = head.size;
    const when = head.modifiedAt ?? 0;
    if (size > max) return { ok: false, why: `It is ${mib(size)}; a file is ${mib(max)} at most here.` };
    const held = new Map<number, Uint8Array>();
    const have: [number, number][] = [];
    const put = (at: number, data: Uint8Array) => {
      const part = data.subarray(0, Math.max(0, Math.min(data.length, size - at)));
      if (!part.length) return;
      held.set(at, part);
      have.push([at, at + part.length]);
    };
    const same = (p: { size: number; modifiedAt?: number }) => p.size === size && (p.modifiedAt ?? 0) === when;
    put(0, head.data);
    let changed = false;
    let failed: string | undefined;
    const stride = head.data.length;
    // The rest, at the first piece's stride, a few at a time.
    if (head.more && stride > 0) {
      const offsets: number[] = [];
      for (let at = stride; at < size; at += stride) offsets.push(at);
      let next = 0;
      const worker = async () => {
        while (next < offsets.length && !changed && !failed && !o.signal?.aborted) {
          const at = offsets[next++]!;
          const p = await read(at);
          if (!p.ok) failed ??= fileRefusal(p.code, p.message);
          else if (!same(p)) changed = true;
          else {
            put(at, p.data);
            o.got?.(covered(have), size);
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(flight, offsets.length) }, worker));
    }
    if (o.signal?.aborted) return { ok: false, why: "Stopped." };
    if (failed) return { ok: false, why: failed };
    // What a shorter piece left out, in order.
    while (!changed && covered(have) < size) {
      const at = firstGap(have);
      const p = await read(at);
      if (!p.ok) return { ok: false, why: fileRefusal(p.code, p.message) };
      if (!same(p)) changed = true;
      else if (!p.data.length) return { ok: false, why: "The file ended before its size." };
      else put(at, p.data);
      o.got?.(covered(have), size);
    }
    if (!changed) return { ok: true, pieces: ordered(held, size), size, mediaType: head.mediaType };
  }
  return { ok: false, why: "The file changed while it was read." };
}

// The pieces from the start to `size`, each byte once.
function ordered(held: Map<number, Uint8Array>, size: number): Uint8Array[] {
  const out: Uint8Array[] = [];
  const starts = [...held.keys()].sort((a, b) => a - b);
  let at = 0;
  while (at < size) {
    let best: number | undefined;
    for (const s of starts) {
      if (s > at) break;
      if (s + held.get(s)!.length > at && (best === undefined || s + held.get(s)!.length > best + held.get(best)!.length)) best = s;
    }
    if (best === undefined) break;
    const p = held.get(best)!;
    out.push(p.subarray(at - best));
    at = best + p.length;
  }
  return out;
}

// The bytes from the start held without a gap.
function covered(have: [number, number][]): number {
  return firstGap(have);
}

function firstGap(have: [number, number][]): number {
  const sorted = [...have].sort((a, b) => a[0] - b[0]);
  let end = 0;
  for (const [s, e] of sorted) {
    if (s > end) break;
    end = Math.max(end, e);
  }
  return end;
}

const mib = (n: number) => (n >= 1 << 20 ? `${(n / (1 << 20)).toFixed(n >= 10 << 20 ? 0 : 1)} MiB` : `${Math.ceil(n / 1024)} KiB`);

/** How a file is shown: by its type and name, and for text by its bytes. */
export type FileKind = "markdown" | "text" | "image" | "pdf" | "other";

const TEXT_NAMES = /\.(ts|tsx|js|jsx|mjs|cjs|json|jsonl|ya?ml|toml|ini|conf|cfg|env|sh|bash|zsh|fish|py|rb|go|rs|java|kt|kts|swift|c|h|cc|cpp|hpp|m|mm|cs|php|pl|lua|sql|dart|proto|gradle|css|scss|less|html?|xml|svg|vue|svelte|txt|log|csv|tsv|diff|patch|lock|gitignore|dockerfile|makefile)$/i;
const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

export function fileKind(name: string, mediaType: string, head: Uint8Array): FileKind {
  if (/\.(md|markdown)$/i.test(name) || mediaType === "text/markdown") return "markdown";
  if (IMAGE_TYPES.has(mediaType)) return "image";
  if (mediaType === "application/pdf") return "pdf";
  if (mediaType.startsWith("text/") || mediaType === "application/json" || mediaType === "image/svg+xml" || TEXT_NAMES.test(name)) return "text";
  return looksLikeText(head) ? "text" : "other";
}

/** UTF-8 with no NUL in its first 8 KiB. */
export function looksLikeText(head: Uint8Array): boolean {
  const b = head.subarray(0, 8192);
  if (b.includes(0)) return false;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(b, { stream: true });
    return true;
  } catch {
    return false;
  }
}

/** What each kind shows here, at most; past it, offered to download. */
export const VIEW_MAX: Record<FileKind, number> = { markdown: 4 << 20, text: 4 << 20, image: 32 << 20, pdf: 64 << 20, other: 0 };

/** A link's file: the path it names, or undefined for a web address. */
export function linkedFile(href: string | undefined): string | undefined {
  if (!href) return undefined;
  if (/^file:/i.test(href)) {
    try {
      return decodeURIComponent(new URL(href).pathname);
    } catch {
      return undefined;
    }
  }
  // A scheme (https:, mailto:), a page's own place (#, ?) or another host (//) is no file.
  if (/^[a-z][a-z\d+.-]*:/i.test(href) || /^[#?]/.test(href) || href.startsWith("//")) return undefined;
  const path = href.replace(/#.*$/, "");
  try {
    return decodeURIComponent(path) || undefined;
  } catch {
    return path || undefined;
  }
}

/** A path's last part, for a title or a download's name. */
export function baseName(path: string): string {
  return path.replace(/:\d+(?:[:-]\d+)?$/, "").split("/").filter(Boolean).pop() ?? path;
}

/** The language a code block of the file names, by its extension. */
export function languageOf(name: string): string | undefined {
  const m = /\.([A-Za-z]\w*)$/.exec(baseName(name));
  return m ? m[1]!.toLowerCase() : undefined;
}

// The file as a code block, its fence longer than any run of backticks in it.
export function fenced(text: string, lang: string | undefined): string {
  let longest = 2;
  for (const m of text.matchAll(/`{3,}/g)) longest = Math.max(longest, m[0].length);
  const fence = "`".repeat(longest + 1);
  return `${fence}${lang ?? ""}\n${text}${text.endsWith("\n") ? "" : "\n"}${fence}\n`;
}

// A link in a file to another: one with no folder of its own is in the
// file's folder.
export function beside(path: string, to: string): string {
  if (to.startsWith("/") || to === "~" || to.startsWith("~/") || /^file:/i.test(to)) return to;
  const base = path.replace(/:\d+(?:[:-]\d+)?$/, "");
  const slash = base.lastIndexOf("/");
  if (slash < 0) return to;
  const parts = base.slice(0, slash).split("/");
  // The first part is the root ("") or "~", which ".." does not go above.
  const keep = parts[0] === "" || parts[0] === "~" ? 1 : 0;
  for (const x of to.split("/")) {
    if (x === "..") {
      if (parts.length > keep && parts[parts.length - 1] !== "..") parts.pop();
      else if (!keep) parts.push("..");
    } else if (x !== "." && x !== "") parts.push(x);
  }
  const out = parts.join("/");
  return out === "" ? "/" : out;
}
