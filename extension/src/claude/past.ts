// Claude Code's past sessions, from its transcripts: one file per session,
// <projects>/<folder, its non-alphanumerics as dashes>/<session id>.jsonl.
// Only a file's first and last parts are read: its folder, first prompt and
// start from the head, its name from the tail.
import { closeSync, fstatSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import type { MessageInitShape } from "@bufbuild/protobuf";
import type { ListPastSessions, PastSessionsSchema } from "@pirc/protocol/v2";

import { page } from "../model/past.ts";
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
/** When each message of a transcript was written, by its uuid. */
export function stampsOf(transcript: string): Map<string, number> {
  const out = new Map<string, number>();
  let text = "";
  try {
    text = read(transcript, true, STAMPS);
  } catch {
    return out;
  }
  for (const line of text.split("\n")) {
    if (!line.startsWith("{") || !line.includes('"timestamp"')) continue;
    try {
      const j = JSON.parse(line) as { uuid?: unknown; timestamp?: unknown };
      const at = typeof j.timestamp === "string" ? Date.parse(j.timestamp) : NaN;
      if (typeof j.uuid === "string" && at > 0) out.set(j.uuid, at);
    } catch {
      // A line cut by the read's start, or one still being written.
    }
  }
  return out;
}

/** A compaction, as its marker in the transcript gives it. */
export type Compaction = { tokensBefore: number; tokensAfter: number; auto: boolean };

/**
 * From a transcript: the summaries compactions left, which Claude Code keeps
 * as user messages no person sent, by uuid; each with its compaction's sizes,
 * from the marker it follows.
 */
export function summariesOf(transcript: string): Map<string, Compaction> {
  const out = new Map<string, Compaction>();
  let text = "";
  try {
    text = read(transcript, true, STAMPS);
  } catch {
    return out;
  }
  const marks = new Map<string, Compaction>();
  for (const line of text.split("\n")) {
    if (!line.startsWith("{")) continue;
    const mark = line.includes('"compact_boundary"');
    if (!mark && !line.includes('"isCompactSummary":true')) continue;
    try {
      const j = JSON.parse(line) as { uuid?: unknown; parentUuid?: unknown; subtype?: unknown; isCompactSummary?: unknown; compactMetadata?: { trigger?: unknown; preTokens?: unknown; postTokens?: unknown } };
      if (typeof j.uuid !== "string") continue;
      if (mark && j.subtype === "compact_boundary") {
        const m = j.compactMetadata ?? {};
        marks.set(j.uuid, { tokensBefore: Number(m.preTokens) || 0, tokensAfter: Number(m.postTokens) || 0, auto: m.trigger === "auto" });
      } else if (j.isCompactSummary === true) {
        out.set(j.uuid, (typeof j.parentUuid === "string" && marks.get(j.parentUuid)) || { tokensBefore: 0, tokensAfter: 0, auto: false });
      }
    } catch {
      // A line cut by the read's start, or one still being written.
    }
  }
  return out;
}

/**
 * From a transcript: the model's message each assistant line is a part of,
 * by its uuid (Claude Code writes a line per block, and parallel calls are
 * one message's); and where each call's result was written, by the call's
 * id (as they finished).
 */
export function stepsOf(transcript: string): { steps: Map<string, string>; results: Map<string, number> } {
  const steps = new Map<string, string>();
  const results = new Map<string, number>();
  let text = "";
  try {
    text = read(transcript, true, STAMPS);
  } catch {
    return { steps, results };
  }
  for (const line of text.split("\n")) {
    if (!line.startsWith("{")) continue;
    const assistant = line.includes('"assistant"');
    if (!assistant && !line.includes('"tool_result"')) continue;
    try {
      const j = JSON.parse(line) as { type?: unknown; uuid?: unknown; message?: { id?: unknown; content?: unknown } };
      if (j.type === "assistant" && typeof j.uuid === "string" && typeof j.message?.id === "string") steps.set(j.uuid, j.message.id);
      if (j.type === "user" && Array.isArray(j.message?.content))
        for (const b of j.message.content as { type?: unknown; tool_use_id?: unknown }[]) if (b?.type === "tool_result" && typeof b.tool_use_id === "string" && !results.has(b.tool_use_id)) results.set(b.tool_use_id, results.size);
    } catch {
      // A line cut by the read's start, or one still being written.
    }
  }
  return { steps, results };
}

/**
 * The messages a transcript holds beside its conversation, sent while a turn
 * ran (Claude Code's queued_command), oldest first, with their times.
 */
export function queuedOf(transcript: string): { at: number; text: string }[] {
  const out: { at: number; text: string }[] = [];
  let text = "";
  try {
    text = read(transcript, true, STAMPS);
  } catch {
    return out;
  }
  for (const line of text.split("\n")) {
    if (!line.startsWith("{") || !line.includes('"queued_command"')) continue;
    try {
      const j = JSON.parse(line) as { attachment?: { type?: unknown; prompt?: unknown; timestamp?: unknown }; timestamp?: unknown };
      const a = j.attachment;
      if (a?.type !== "queued_command") continue;
      const p = a.prompt;
      const said = typeof p === "string" ? p : Array.isArray(p) ? p.filter((b) => b?.type === "text").map((b) => String(b.text ?? "")).join("\n") : "";
      const at = Date.parse(String(a.timestamp ?? j.timestamp ?? ""));
      if (said && at > 0) out.push({ at, text: said });
    } catch {
      // A line cut by the read's start, or one still being written.
    }
  }
  return out.sort((x, y) => x.at - y.at);
}

// The most of a transcript read for its times: its end, where a
// resumed session's history is.
const STAMPS = 32 * 1024 * 1024;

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
  let text = "";
  try {
    text = read(path, false, HEAD);
  } catch {
    // Unreadable, or gone since it was listed: a session with no head.
    return { cwd, firstPrompt, createdAt };
  }
  for (const line of text.split("\n")) {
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

/** A page of past sessions, newest change first (model/past.ts). */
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
  // Folders whose names differ only by "/", "." or "-" share a project
  // directory: each session's own folder says which it is.
  const mine = list.folder ? files.filter((f) => [list.folder, ""].includes(head(f.path).cwd)) : files;
  const { sessions, next } = page(mine.map((f) => ({ ...f, modifiedAt: BigInt(Math.floor(f.mtime)) })), list);
  return {
    agent: "claude-code",
    next,
    sessions: sessions.map((f) => {
      const h = head(f.path);
      return {
        id: f.id,
        title: titleOf(f.path) ?? "",
        folder: h.cwd || list.folder,
        firstPrompt: h.firstPrompt,
        createdAt: BigInt(Math.floor(h.createdAt || f.mtime)),
        modifiedAt: f.modifiedAt,
      };
    }),
  };
}
