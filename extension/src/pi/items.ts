// pi's conversation as the session model's items (pirc.v2alpha1): from the
// items convert.ts makes of pi's entries, so that both protocols read pi
// alike. A tool call and its result are one item, by the call's id; an
// item's order is the recipe's, from its entry's time and its position
// among the entries of that millisecond.
import { create, type MessageInitShape } from "@bufbuild/protobuf";
import { timestampMs } from "@bufbuild/protobuf/wkt";
import { StopReason, type ConversationItem, type Image } from "@pirc/protocol";
import { ItemSchema, type Attachment, type FileChange, type Item } from "@pirc/protocol/session";

import { orderOf } from "../model/session.ts";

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

function images(imgs: readonly Image[]): Attachment[] {
  let room = TEXT_MAX;
  const out: Attachment[] = [];
  for (const i of imgs) {
    const fits = i.data.length <= room;
    if (fits) room -= i.data.length;
    out.push({ $typeName: "pirc.v2alpha1.Attachment", name: "", mediaType: i.mimeType, size: BigInt(i.data.length), ref: "", inline: fits ? i.data : new Uint8Array() });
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

/**
 * The items of a branch's conversation items, in order. A tool call with no
 * result yet is pending (or `running` when the call id is in it).
 */
// `working`: whether pi is in a run; out of one, a call with no result was
// cut off (cancelled), not waiting to start.
export function modelItems(conv: readonly ConversationItem[], running: ReadonlySet<string> = new Set(), working = true): Item[] {
  const out: Item[] = [];
  const tools = new Map<string, Item>();
  // The position of each item among those of the same millisecond.
  let lastMs = -1;
  let pos = 0;
  const order = (ms: number) => {
    if (ms === lastMs) pos++;
    else {
      lastMs = ms;
      pos = 0;
    }
    return orderOf(ms, pos);
  };
  const push = (i: MessageInitShape<typeof ItemSchema>) => {
    const it = create(ItemSchema, i);
    out.push(it);
    return it;
  };
  for (const c of conv) {
    const ms = at(c);
    const base = { turnId: c.turnId, at: BigInt(ms) };
    const b = c.body;
    switch (b.case) {
      case "userMessage": {
        const [text, cut] = cutText(b.value.text);
        // A client's files, named as pi has them (the file stays on the
        // computer): photos and files alike.
        const files = b.value.attachments.map((f) => ({ $typeName: "pirc.v2alpha1.Attachment" as const, name: f.name, mediaType: f.mimeType, size: f.size, ref: "", inline: new Uint8Array() }));
        push({ ...base, id: c.entryId, order: order(ms), cut, kind: { case: "user", value: { text, attachments: [...images(b.value.images), ...files], from: 0 } } });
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
          order: order(ms),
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
        });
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
        const it = push({
          ...base,
          id: t.toolCallId,
          order: order(ms),
          kind: {
            case: "tool",
            value: { name: t.toolName, kind: TOOL_KIND[t.toolName] ?? 10, status: running.has(t.toolCallId) ? 2 : working ? 1 : 5, summary: summary(t.toolName, args), input, inputCut, paths: path ? [path] : [], cancellable: running.has(t.toolCallId) },
          },
        });
        tools.set(t.toolCallId, it);
        break;
      }
      case "toolResult": {
        const r = b.value;
        const it = tools.get(r.toolCallId);
        if (!it || it.kind.case !== "tool") break;
        const tool = it.kind.value;
        const [output, outputCut] = cutText(r.text);
        tool.status = r.isError ? 4 : 3;
        tool.cancellable = false;
        tool.output = output;
        tool.outputCut = outputCut;
        if (r.durationMs !== undefined) tool.durationMs = BigInt(r.durationMs);
        if (r.exitCode !== undefined) tool.exitCode = r.exitCode;
        if (r.diff && tool.paths[0]) tool.changes = [fileChange(tool.paths[0], r.diff)];
        tool.images = images(r.images);
        break;
      }
      case "compaction":
        push({ ...base, id: c.entryId, order: order(ms), title: "Compacted", kind: { case: "compacted", value: { summary: cutText(b.value.summary)[0], tokensBefore: b.value.tokensBefore } } });
        break;
      case "branchSummary":
        push({ ...base, id: c.entryId, order: order(ms), title: "Branch summary", kind: { case: "branchSummary", value: { summary: cutText(b.value.summary)[0] } } });
        break;
      case "extensionMessage": {
        const [markdown, cut] = cutText(b.value.text);
        push({ ...base, id: c.entryId, order: order(ms), cut, title: b.value.type, text: markdown.slice(0, 300), kind: { case: "custom", value: { label: b.value.type, markdown, images: images(b.value.images) } } });
        break;
      }
      case "notification": {
        const [text] = cutText(b.value.text);
        push({ ...base, id: c.entryId || `n-${b.value.id}`, order: order(ms), aside: true, title: "Notice", text, kind: { case: "custom", value: { label: "notice", markdown: text } } });
        break;
      }
    }
  }
  return out;
}
