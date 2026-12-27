// pi's conversation as the session model's log (pirc.v2alpha1): from the
// items convert.ts makes of pi's entries, so that both protocols read pi
// alike. Each of pi's entries gives one entry of the log by its own id, but
// a reply's tool calls, which are entries of their own here
// (`<reply's entry id>#<call id>`), after the reply. Each links to the one
// before it on the branch: the same entries give the same log every time.
import { create, type MessageInitShape } from "@bufbuild/protobuf";
import { timestampMs } from "@bufbuild/protobuf/wkt";
import { StopReason, type ConversationItem, type Image } from "@pirc/protocol";
import { EntrySchema, type Attachment, type Entry, type FileChange } from "@pirc/protocol/session";

// The caps of session.proto's "Size", in UTF-8 bytes.
export const TEXT_MAX = 64 * 1024;

// pi's built-in tools as ToolCall.kind.
const TOOL_KIND: Record<string, number> = { read: 1, edit: 2, write: 2, grep: 5, find: 5, ls: 5, bash: 6 };

const STOP: Partial<Record<StopReason, number>> = {
  [StopReason.STOP]: 1,
  [StopReason.TOOL_USE]: 2,
  [StopReason.ABORTED]: 3,
  [StopReason.LENGTH]: 4,
  [StopReason.ERROR]: 5,
};

const utf8 = new TextEncoder();

/** `s` cut to `max` UTF-8 bytes, on a character boundary; whether it was. */
export function cutText(s: string, max = TEXT_MAX): [string, boolean] {
  if (s.length * 3 <= max || utf8.encode(s).length <= max) return [s, false];
  let lo = 0;
  let hi = s.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (utf8.encode(s.slice(0, mid)).length <= max) lo = mid;
    else hi = mid - 1;
  }
  // Not inside a surrogate pair.
  if (lo > 0 && /[\uD800-\uDBFF]/.test(s[lo - 1])) lo--;
  return [s.slice(0, lo), true];
}

/** The end of `s`, at most `max` UTF-8 bytes; whether it was cut. */
export function tailText(s: string, max = TEXT_MAX): [string, boolean] {
  if (s.length * 3 <= max || utf8.encode(s).length <= max) return [s, false];
  let lo = 0;
  let hi = s.length;
  // The fewest characters dropped from the start that leave it fitting.
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (utf8.encode(s.slice(mid)).length <= max) hi = mid;
    else lo = mid + 1;
  }
  // Not inside a surrogate pair.
  if (lo < s.length && /[\uDC00-\uDFFF]/.test(s[lo]!)) lo++;
  return [s.slice(lo), true];
}

/** An image's ref, for its bytes (ItemDetail): pi's entry and its place. */
export function imageRef(entryId: string, i: number): string {
  return `img:${entryId}:${i}`;
}

/** The images of one of pi's items, in the order its entry gives them. */
export function itemImages(c: ConversationItem): readonly Image[] {
  const b = c.body;
  return b.case === "userMessage" || b.case === "toolResult" || b.case === "extensionMessage" ? b.value.images : [];
}

/**
 * Images as an entry's attachments, inline while they fit the cap; each
 * with its ref, when given one, for the bytes of those that do not.
 */
export function images(imgs: readonly Pick<Image, "mimeType" | "data">[], ref?: (i: number) => string): Attachment[] {
  let room = TEXT_MAX;
  const out: Attachment[] = [];
  for (const [n, i] of imgs.entries()) {
    const fits = i.data.length <= room;
    if (fits) room -= i.data.length;
    out.push({ $typeName: "pirc.v2alpha1.Attachment", name: "", mediaType: i.mimeType, size: BigInt(i.data.length), ref: ref?.(n) ?? "", inline: fits ? i.data : new Uint8Array(), path: "" });
  }
  return out;
}

function at(c: ConversationItem): number {
  return c.at ? Number(timestampMs(c.at)) : 0;
}

// A unified diff's added and removed lines.
// A patch as a FileChange carries it: cut to a few kilobytes.
export const PATCH_MAX = 16 * 1024;

/** A file an edit changed, with its diff. */
export function fileChange(path: string, diff: string): FileChange {
  const [patch, patchCut] = cutText(diff, PATCH_MAX);
  return { $typeName: "pirc.v2alpha1.FileChange", path, kind: 3, movePath: "", ...diffCounts(diff), patch, patchCut };
}

export function diffCounts(diff: string): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  // The file names come before the first hunk; within one, a line "---"
  // or "+++" is a changed line that begins "--" or "++".
  const lines = diff.split("\n");
  const first = lines.findIndex((l) => l.startsWith("@@"));
  for (const l of first >= 0 ? lines.slice(first) : lines) {
    if (first < 0 && (l.startsWith("+++ ") || l.startsWith("--- "))) continue;
    if (l.startsWith("@@")) continue;
    if (l.startsWith("+")) added++;
    else if (l.startsWith("-")) removed++;
  }
  return { added, removed };
}

function summary(name: string, args: Record<string, unknown>): string {
  const v = args.command ?? args.path ?? args.file_path ?? args.pattern ?? args.query ?? args.url;
  return typeof v === "string" ? v.split("\n")[0].slice(0, 200) : name;
}

/** A tool call's entry id: its reply's entry's, then the call's own. */
export function callEntryId(replyEntryId: string, toolCallId: string): string {
  return `${replyEntryId}#${toolCallId}`;
}

/**
 * The log of a branch's conversation items, in order, each linked to the
 * one before (the first to `parent`). Items pi has not saved (no entry id)
 * and notifications, which pi does not keep, are left out. `kept` gives a
 * compaction's first kept entry (pi's id).
 */
export function modelEntries(conv: readonly ConversationItem[], parent = "", kept: (entryId: string) => string = () => ""): Entry[] {
  const out: Entry[] = [];
  // Each of pi's entries' first entry here, for a compaction's first kept;
  // each call id's latest call entry, for its result.
  const first = new Map<string, string>();
  const calls = new Map<string, Entry>();
  const push = (i: MessageInitShape<typeof EntrySchema>, piId: string) => {
    const e = create(EntrySchema, { ...i, parent });
    parent = e.id;
    if (!first.has(piId)) first.set(piId, e.id);
    out.push(e);
  };
  for (const c of conv) {
    if (!c.entryId) continue;
    const base = { turnId: c.turnId, at: BigInt(at(c)) };
    const b = c.body;
    switch (b.case) {
      case "userMessage": {
        const [text, cut] = cutText(b.value.text);
        // A client's files, named as pi has them (the file stays on the
        // computer): photos and files alike.
        const files = b.value.attachments.map((f) => ({ $typeName: "pirc.v2alpha1.Attachment" as const, name: f.name, mediaType: f.mimeType, size: f.size, ref: "", inline: new Uint8Array(), path: "" }));
        push({ ...base, id: c.entryId, cut, kind: { case: "user", value: { text, attachments: [...images(b.value.images, (i) => imageRef(c.entryId, i)), ...files], from: 0 } } }, c.entryId);
        break;
      }
      case "assistantMessage": {
        const m = b.value;
        let cut = false;
        const blocks = m.content.slice(0, 8).map((x) => {
          const [text, c2] = cutText(x.body.case === "thinking" ? x.body.value : x.body.case === "text" ? x.body.value : "");
          cut ||= c2;
          return { kind: x.body.case === "thinking" ? 2 : 1, text };
        });
        if (m.content.length > 8) cut = true;
        const u = m.usage;
        push({
          ...base,
          id: c.entryId,
          cut,
          kind: {
            case: "agent",
            value: {
              blocks,
              model: m.model ? `${m.model.provider}/${m.model.id}` : "",
              stopReason: STOP[m.stopReason] ?? 0,
              error: m.errorMessage,
              usage: u ? { input: u.inputTokens, output: u.outputTokens, cacheRead: u.cacheReadTokens, cacheWrite: u.cacheWriteTokens, cost: u.cost } : undefined,
            },
          },
        }, c.entryId);
        break;
      }
      case "toolCall": {
        const t = b.value;
        let args: Record<string, unknown> = {};
        try {
          args = JSON.parse(t.argumentsJson || "{}");
        } catch {
          // Shown as it came.
        }
        const [input, inputCut] = cutText(t.argumentsJson);
        const path = typeof args.path === "string" ? args.path : typeof args.file_path === "string" ? args.file_path : "";
        const id = callEntryId(c.entryId, t.toolCallId);
        push({
          ...base,
          id,
          kind: { case: "call", value: { name: t.toolName, kind: TOOL_KIND[t.toolName] ?? 10, summary: summary(t.toolName, args), input, inputCut, paths: path ? [path] : [] } },
        }, c.entryId);
        calls.set(t.toolCallId, out[out.length - 1]!);
        break;
      }
      case "toolResult": {
        const r = b.value;
        const call = calls.get(r.toolCallId);
        const callId = call?.id;
        const path = call?.kind.case === "call" ? call.kind.value.paths[0] : undefined;
        const [output, outputCut] = cutText(r.text);
        push({
          ...base,
          id: c.entryId,
          kind: {
            case: "result",
            value: {
              callId: callId ?? "",
              status: r.isError ? 4 : 3,
              output,
              outputCut,
              ...(r.durationMs !== undefined ? { durationMs: BigInt(r.durationMs) } : {}),
              ...(r.exitCode !== undefined ? { exitCode: r.exitCode } : {}),
              changes: r.diff && path ? [fileChange(path, r.diff)] : [],
              images: images(r.images, (i) => imageRef(c.entryId, i)),
            },
          },
        }, c.entryId);
        break;
      }
      case "compaction": {
        const k = kept(c.entryId);
        push({ ...base, id: c.entryId, title: "Compacted", kind: { case: "compacted", value: { summary: cutText(b.value.summary)[0], tokensBefore: b.value.tokensBefore, firstKept: k ? (first.get(k) ?? k) : "" } } }, c.entryId);
        break;
      }
      case "branchSummary":
        push({ ...base, id: c.entryId, title: "Branch summary", kind: { case: "branchSummary", value: { summary: cutText(b.value.summary)[0] } } }, c.entryId);
        break;
      case "extensionMessage": {
        const [markdown, cut] = cutText(b.value.text);
        push({ ...base, id: c.entryId, cut, title: b.value.type, text: markdown.slice(0, 300), kind: { case: "custom", value: { label: b.value.type, markdown, images: images(b.value.images, (i) => imageRef(c.entryId, i)), childIds: [...b.value.childIds] } } }, c.entryId);
        break;
      }
    }
  }
  return out;
}
