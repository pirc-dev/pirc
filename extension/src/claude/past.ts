// Claude Code's past sessions, from its transcripts: one file per session,
// <projects>/<folder, its non-alphanumerics as dashes>/<session id>.jsonl.
// Only a file's first and last parts are read: its folder, first prompt and
// start from the head, its name from the tail.
import { closeSync, fstatSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import type { MessageInitShape } from "@bufbuild/protobuf";
import type { ListPastSessions, PastSessionsSchema } from "@pirc/protocol/v2";

import { typed } from "./model.ts";

export const PROJECTS = join(homedir(), ".claude", "projects");
const HEAD = 256 * 1024;
const TAIL = 1 << 20;

/** The folder Claude Code keeps a folder's transcripts in. */
export function projectDir(folder: string): string {
  return folder.replace(/[^a-zA-Z0-9]/g, "-");
}

function read(path: string, fromEnd: boolean, max: number): string {
  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size;
    const buf = Buffer.alloc(Math.min(size, max));
    readSync(fd, buf, 0, buf.length, fromEnd ? size - buf.length : 0);
    return buf.toString("utf8");
  } finally {
    closeSync(fd);
  }
}

/**
 * The session's name: the one `claude -n` or /rename set, else the title
 * Claude Code gave the conversation itself, both kept in the transcript.
 */
export function titleOf(transcript: string): string | undefined {
  let name: string | undefined;
  let made: string | undefined;
  try {
    const text = read(transcript, true, TAIL);
    for (const m of text.matchAll(/"type":"custom-title","customTitle":("(?:[^"\\]|\\.)*")/g)) name = JSON.parse(m[1]) as string;
    for (const m of text.matchAll(/"type":"ai-title","aiTitle":("(?:[^"\\]|\\.)*")/g)) made = JSON.parse(m[1]) as string;
  } catch {
    // No transcript yet: a new session has none until its first message.
  }
  return name || made || undefined;
}

function head(path: string): { cwd: string; firstPrompt: string; createdAt: number } {
  let cwd = "";
  let firstPrompt = "";
  let createdAt = 0;
  for (const line of read(path, false, HEAD).split("\n")) {
    if (!line.startsWith("{")) continue;
    let j: Record<string, any>;
    try {
      j = JSON.parse(line);
    } catch {
      continue; // the head's last line, cut
    }
    if (!createdAt && typeof j.timestamp === "string") createdAt = Date.parse(j.timestamp) || 0;
    if (!cwd && typeof j.cwd === "string") cwd = j.cwd;
    if (!firstPrompt && j.type === "user" && !j.isMeta && !j.isSidechain) {
      const c = j.message?.content;
      const text = typeof c === "string" ? c : Array.isArray(c) ? c.filter((b: any) => b?.type === "text").map((b: any) => b.text).join("\n") : "";
      firstPrompt = typed(text).trim().split("\n")[0].slice(0, 200);
    }
    if (cwd && firstPrompt && createdAt) break;
  }
  return { cwd, firstPrompt, createdAt };
}

/** A page of past sessions, newest change first; the cursor is an offset. */
export function pastSessions(list: ListPastSessions, root = PROJECTS, skip: (id: string) => boolean = () => false): MessageInitShape<typeof PastSessionsSchema> {
  let dirs: string[];
  try {
    dirs = readdirSync(root);
  } catch {
    dirs = [];
  }
  if (list.folder) dirs = dirs.filter((d) => d === projectDir(list.folder));
  const files: { path: string; id: string; mtime: number }[] = [];
  for (const d of dirs) {
    let names: string[];
    try {
      names = readdirSync(join(root, d));
    } catch {
      continue;
    }
    for (const n of names) {
      if (!n.endsWith(".jsonl")) continue;
      const id = n.slice(0, -".jsonl".length);
      if (skip(id)) continue;
      const path = join(root, d, n);
      try {
        files.push({ path, id, mtime: statSync(path).mtimeMs });
      } catch {
        // Gone meanwhile.
      }
    }
  }
  files.sort((a, b) => b.mtime - a.mtime);
  const from = Number(list.cursor || "0") || 0;
  const max = list.max || 50;
  const page = files.slice(from, from + max);
  return {
    agent: "claude-code",
    next: from + max < files.length ? String(from + max) : "",
    sessions: page.map((f) => {
      const h = head(f.path);
      return {
        id: f.id,
        title: titleOf(f.path) ?? "",
        folder: h.cwd || list.folder,
        firstPrompt: h.firstPrompt,
        createdAt: BigInt(Math.floor(h.createdAt || f.mtime)),
        modifiedAt: BigInt(Math.floor(f.mtime)),
      };
    }),
  };
}
