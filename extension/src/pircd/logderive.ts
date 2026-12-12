// TRIAL (branch log-v2-trial): today's protocol (pirc.v1alpha1) from the
// conversation as an immutable log (log.proto), in place of derive.ts's
// items(), events() and history(). Each entry is today's conversation item
// it stands for, one for one, so nothing here remembers what it sent: a
// tool's call and its result are entries of their own, a reply is an entry
// once finished, and what is still happening is Live.
import { create, type MessageInitShape } from "@bufbuild/protobuf";
import { timestampFromMs } from "@bufbuild/protobuf/wkt";
import { ConversationItemSchema, SessionMessageSchema, StopReason, type ConversationItem, type SessionMessage } from "@pirc/protocol";
import { type Entry, type Live, type LogEvent, type LogHolder, path } from "@pirc/protocol/log";
import { clip, fitItem, fitting } from "../fit.ts";
import { splitModel, V1_KEY } from "./derive.ts";

const STOP: Record<number, StopReason> = { 1: StopReason.STOP, 2: StopReason.TOOL_USE, 3: StopReason.ABORTED, 4: StopReason.LENGTH, 5: StopReason.ERROR };
// A tool result's text, at most, as today's pis cut it.
const RESULT_MAX = 64 * 1024;
const ms = (n: number) => timestampFromMs(n);

type ItemInit = MessageInitShape<typeof ConversationItemSchema>;
type EventBody = Extract<MessageInitShape<typeof SessionMessageSchema>["body"], { case: "event" }>["value"]["body"];

/** An entry as today's conversation item; none for a child's entry. */
export function itemOf(e: Entry): ItemInit | undefined {
  if (e.childId) return undefined;
  const base = { entryId: e.id, turnId: e.turnId, at: e.at ? ms(Number(e.at)) : undefined };
  const k = e.kind;
  switch (k.case) {
    case "user": {
      const key = k.value.idempotencyKey;
      const picture = (x: { mediaType: string; inline: Uint8Array }) => x.mediaType.startsWith("image/") && x.inline.length > 0;
      const images = k.value.attachments.filter(picture).map((x) => ({ mimeType: x.mediaType, data: x.inline }));
      const files = k.value.attachments.filter((x) => !picture(x)).map((x) => ({ id: x.ref, name: x.name, mimeType: x.mediaType, size: x.size }));
      return { ...base, body: { case: "userMessage", value: { text: k.value.text, images, requestId: key.startsWith(V1_KEY) ? key.slice(V1_KEY.length) : "", attachments: files } } };
    }
    case "agent": {
      const m = k.value;
      return {
        ...base,
        body: {
          case: "assistantMessage",
          value: {
            messageId: e.id,
            content: m.blocks.map((b) => ({ body: b.kind === 2 ? { case: "thinking" as const, value: b.text } : { case: "text" as const, value: b.text } })),
            usage: m.usage ? { inputTokens: m.usage.input, outputTokens: m.usage.output, cacheReadTokens: m.usage.cacheRead, cacheWriteTokens: m.usage.cacheWrite, cost: m.usage.cost ?? 0 } : undefined,
            stopReason: STOP[m.stopReason] ?? StopReason.UNSPECIFIED,
            model: m.model ? splitModel(m.model, "") : undefined,
            errorMessage: m.error,
          },
        },
      };
    }
    case "call":
      return { ...base, body: { case: "toolCall", value: { toolCallId: e.id, toolName: k.value.name, argumentsJson: k.value.input } } };
    case "result": {
      const r = k.value;
      return { ...base, body: { case: "toolResult", value: { toolCallId: r.callId, isError: r.status !== 3, text: r.output.slice(0, RESULT_MAX), durationMs: r.durationMs ? Number(r.durationMs) : undefined, exitCode: r.exitCode, diff: r.changes.map((c) => c.patch).filter(Boolean).join("\n"), images: r.images.map((x) => ({ mimeType: x.mediaType, data: x.inline })) } } };
    }
    case "compacted":
      return { ...base, body: { case: "compaction", value: { summary: k.value.summary, tokensBefore: k.value.tokensBefore } } };
    case "branchSummary":
      return { ...base, body: { case: "branchSummary", value: { summary: k.value.summary } } };
    case "custom":
      return { ...base, body: { case: "extensionMessage", value: { type: k.value.label, text: k.value.markdown } } };
    case "command":
      return { ...base, body: { case: "extensionMessage", value: { type: k.value.name, text: k.value.output } } };
  }
  return e.text ? { ...base, body: { case: "extensionMessage", value: { type: e.title || "item", text: e.text } } } : undefined;
}

/**
 * Today's event bodies for a log event, given the holder as it was before
 * it (for what Live held then): an entry appended to the conversation as
 * its item, streamed text as a delta, a running tool's new output as
 * progress, the leaf moving as a branch change.
 */
export function eventsOf(before: LogHolder, ev: LogEvent, budget: number): EventBody[] {
  const out: EventBody[] = [];
  const progress = (live: Live) => {
    for (const [id, t] of Object.entries(live.tools)) {
      if (t.childId || t.status !== 2 || !t.output || t.output === before.live.tools[id]?.output) continue;
      out.push({ case: "toolProgress", value: { toolCallId: id, text: clip(t.output, Math.floor(budget / 4)) } });
    }
  };
  const b = ev.body;
  switch (b.case) {
    case "appended":
      if (b.value.childId) break;
      for (const e of b.value.entries) {
        if (before.entries.has(e.id)) continue;
        const it = itemOf(e);
        if (it) out.push({ case: "item", value: fitItem(create(ConversationItemSchema, it), budget - 1280) });
      }
      if (b.value.live) progress(b.value.live);
      break;
    case "moved":
      if (!b.value.childId) out.push({ case: "branchChanged", value: { leafId: b.value.leaf } });
      break;
    case "live":
      progress(b.value);
      break;
    case "replyText": {
      const r = before.live.reply;
      if (!r?.id || r.childId || r.kind.case !== "agent") break;
      const block = b.value.block;
      const kind = r.kind.value.blocks[block]?.kind ?? b.value.kind;
      out.push({ case: "assistantDelta", value: { messageId: r.id, turnId: r.turnId, blockIndex: block, body: kind === 2 ? { case: "thinking", value: b.value.text } : { case: "text", value: b.value.text } } });
      break;
    }
  }
  return out;
}

/**
 * Today's History from the conversation's path, oldest first, `more`
 * saying entries before it exist and are not given: those after the
 * client's last entry, when no more than `limit` follow and they fit
 * whole; else the latest `limit`, which replace what the client has.
 */
export function historyOf(entries: Entry[], more: boolean, o: { requestId: string; limit: number; afterEntryId: string; seq: bigint; budget: number }): SessionMessage {
  const budget = o.budget - 1024;
  const all = entries.flatMap((e) => {
    const it = itemOf(e);
    return it ? [fitItem(create(ConversationItemSchema, it), budget - 256)] : [];
  });
  const build = (items: ConversationItem[], fromEntry: boolean, truncated: boolean) => create(SessionMessageSchema, { body: { case: "history", value: { requestId: o.requestId, items, seq: o.seq, truncated, fromEntry } } });
  const at = o.afterEntryId ? all.findLastIndex((i) => i.entryId === o.afterEntryId) : -1;
  if (at >= 0 && (o.limit === 0 || all.length - at - 1 <= o.limit)) {
    const after = all.slice(at + 1);
    const m = fitting(after, budget, (kept) => build(kept, true, false));
    if (m.body.case === "history" && m.body.value.items.length === after.length) return m;
  }
  const items = o.limit > 0 ? all.slice(-o.limit) : all;
  return fitting(items, budget, (kept) => build(kept, false, kept.length < all.length || more));
}

/** The History from what a holder has of the path to its leaf. */
export function historyFrom(h: LogHolder, o: { requestId: string; limit: number; afterEntryId: string; seq: bigint; budget: number }): SessionMessage {
  const p = path(h);
  return historyOf(p.entries, p.missing !== "", o);
}
