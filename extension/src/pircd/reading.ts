// ItemDetail's part 6: a file on the computer, read by pircd for a client
// that follows a link to it, a piece at a time. Any file the computer's
// user can read: every client of the account has full control of the
// computer already, so a narrower rule would keep out no one. Only regular
// files: opened without waiting, so that a FIFO or a device is refused
// rather than read until it ends.
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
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

/**
 * At most `max` bytes of the file from `offset`. A path ending ":<line>"
 * or ":<line>:<column>" that names no file is read without it.
 */
export function filePiece(ref: string, folder: string, offset: number, max: number, home?: string): FilePiece {
  if (!ref) throw new FileRefused(INVALID, "no file named");
  const path = filePath(ref, folder, home);
  let fd: number;
  let named = path;
  try {
    fd = open(path);
  } catch (e) {
    const line = /:\d+(?::\d+)?$/.exec(path);
    if (!line || (e as NodeJS.ErrnoException).code !== "ENOENT") throw refusal(e, path);
    named = path.slice(0, line.index);
    try {
      fd = open(named);
    } catch (e2) {
      throw refusal(e2, (e2 as NodeJS.ErrnoException).code === "ENOENT" ? path : named);
    }
  }
  try {
    const st = fstatSync(fd);
    if (st.isDirectory()) throw new FileRefused(INVALID, `${named} is a folder`);
    if (!st.isFile()) throw new FileRefused(INVALID, `${named} is not a regular file`);
    const size = st.size;
    if (offset < 0 || offset > size) throw new FileRefused(INVALID, `past the end of ${named}, at ${size} bytes`);
    const want = Math.min(max, size - offset);
    const data = new Uint8Array(want);
    let got = 0;
    while (got < want) {
      const n = readSync(fd, data, got, want - got, offset + got);
      if (n === 0) break;
      got += n;
    }
    return { data: got === want ? data : data.subarray(0, got), size, mediaType: mediaTypeOf(named), more: offset + got < size };
  } catch (e) {
    throw e instanceof FileRefused ? e : refusal(e, named);
  } finally {
    closeSync(fd);
  }
}

function open(path: string): number {
  return openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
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
