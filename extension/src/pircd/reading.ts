// ItemDetail's part 6: a file on the computer, read by pircd for a client
// that follows a link to it, a piece at a time. Any file the computer's
// user can read: every client of the account has full control of the
// computer already, so a narrower rule would keep out no one. Only regular
// files, checked before the file is opened and again once open; opened
// without waiting and without taking a terminal, so that a FIFO or a device
// is never read. Read without blocking pircd: a file only in the cloud, or
// on a disk that does not answer, holds one read, not every session.
import { constants, type Stats } from "node:fs";
import { open, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { extname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Why a file was not given: a protocol Rejection's code and words. */
export class FileRefused extends Error {
  constructor(readonly code: number, message: string) {
    super(message);
  }
}

const INVALID = 1;
const GONE = 4;

export interface FilePiece {
  data: Uint8Array;
  size: number;
  mediaType: string;
  more: boolean;
  /** When the file last changed, in milliseconds since the epoch. */
  modifiedAt: number;
}

/** The file `ref` names, as the session in `folder` would. */
export function filePath(ref: string, folder: string, home = homedir()): string {
  if (/^file:/i.test(ref)) {
    try {
      return fileURLToPath(ref);
    } catch {
      throw new FileRefused(INVALID, `not a file's address: ${ref}`);
    }
  }
  if (ref === "~" || ref.startsWith("~/")) return resolve(home, ref.slice(2));
  if (isAbsolute(ref)) return ref;
  if (!folder) throw new FileRefused(INVALID, `${ref} names no folder, and the session has none`);
  return resolve(folder, ref);
}

// A line, a line and column, or a range of lines after a file's name
// (":12", ":12:5", ":10-20"), taken off when the whole names no file.
const LINE = /:\d+(?:[:-]\d+)?$/;

const FLAGS = constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOCTTY ?? 0);

/**
 * At most `max` bytes of the file from `offset`. A path ending in a line
 * (LINE) that names no file is read without it. A file that reports no
 * size (Linux's /proc) is read to its end, `max` bytes at most, and that
 * is its size. Past the end, the piece is empty, with the size now.
 */
export async function filePiece(ref: string, folder: string, offset: number, max: number, home?: string): Promise<FilePiece> {
  if (!ref) throw new FileRefused(INVALID, "no file named");
  const path = filePath(ref, folder, home);
  let named = path;
  let st: Stats;
  try {
    st = await stat(path);
  } catch (e) {
    const line = LINE.exec(path);
    if (!line || (e as NodeJS.ErrnoException).code !== "ENOENT") throw refusal(e, path);
    named = path.slice(0, line.index);
    try {
      st = await stat(named);
    } catch (e2) {
      throw refusal(e2, (e2 as NodeJS.ErrnoException).code === "ENOENT" ? path : named);
    }
  }
  regular(st, named);
  let fh;
  try {
    fh = await open(named, FLAGS);
  } catch (e) {
    throw refusal(e, named);
  }
  try {
    // What was opened, which may not be what was looked at.
    const now = await fh.stat();
    regular(now, named);
    const modifiedAt = Math.floor(now.mtimeMs);
    const mediaType = mediaTypeOf(named);
    if (offset < 0) throw new FileRefused(INVALID, `no place ${offset} in ${named}`);
    if (now.size === 0) {
      const all = await readUpTo(fh, 0, max);
      return { data: all.subarray(Math.min(offset, all.length)), size: all.length, mediaType, more: false, modifiedAt };
    }
    const size = now.size;
    if (offset >= size) return { data: new Uint8Array(0), size, mediaType, more: false, modifiedAt };
    const data = await readUpTo(fh, offset, Math.min(max, size - offset));
    return { data, size, mediaType, more: offset + data.length < size, modifiedAt };
  } catch (e) {
    throw refusal(e, named);
  } finally {
    await fh.close().catch(() => {});
  }
}

function regular(st: Stats, path: string): void {
  if (st.isDirectory()) throw new FileRefused(INVALID, `${path} is a folder`);
  if (!st.isFile()) throw new FileRefused(INVALID, `${path} is not a regular file`);
}

// Up to `want` bytes from `at`, fewer where the file ends first.
async function readUpTo(fh: import("node:fs/promises").FileHandle, at: number, want: number): Promise<Uint8Array> {
  const data = new Uint8Array(want);
  let got = 0;
  while (got < want) {
    const { bytesRead } = await fh.read(data, got, want - got, at + got);
    if (bytesRead === 0) break;
    got += bytesRead;
  }
  return got === want ? data : data.subarray(0, got);
}

function refusal(e: unknown, path: string): FileRefused {
  if (e instanceof FileRefused) return e;
  const code = (e as NodeJS.ErrnoException).code;
  if (code === "ENOENT" || code === "ENOTDIR") return new FileRefused(GONE, `no such file: ${path}`);
  if (code === "EACCES" || code === "EPERM") return new FileRefused(INVALID, `the computer's user may not read ${path}`);
  if (code === "EISDIR") return new FileRefused(INVALID, `${path} is a folder`);
  return new FileRefused(INVALID, `${path} could not be read: ${code ?? (e as Error).message}`);
}

// By the file's name: a client looks at the bytes too, for text.
const TYPES: Record<string, string> = {
  ".md": "text/markdown",
  ".markdown": "text/markdown",
  ".txt": "text/plain",
  ".log": "text/plain",
  ".csv": "text/csv",
  ".json": "application/json",
  ".html": "text/html",
  ".htm": "text/html",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".pdf": "application/pdf",
};

export function mediaTypeOf(path: string): string {
  return TYPES[extname(path).toLowerCase()] ?? "application/octet-stream";
}
