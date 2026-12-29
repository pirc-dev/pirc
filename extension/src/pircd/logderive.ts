// Today's protocol (pirc.v1alpha1) from the conversation as a log
// (session.proto): each entry is today's conversation item it stands for,
// one for one, so nothing here remembers what it sent. A tool's call and
// its result are entries of their own, a reply is an entry once finished,
// and what is still happening is Live.
import { create, type MessageInitShape } from "@bufbuild/protobuf";
import { timestampFromMs } from "@bufbuild/protobuf/wkt";
import { ConversationItemSchema, NotificationLevel, SessionMessageSchema, StopReason, type ConversationItem, type SessionMessage } from "@pirc/protocol";
import type { Entry, Live, PanelNotice, Panels, SessionEvent } from "@pirc/protocol/v2";
import { clip, fitItem, fitting } from "../fit.ts";

const STOP: Record<number, StopReason> = { 1: StopReason.STOP, 2: StopReason.TOOL_USE, 3: StopReason.ABORTED, 4: StopReason.LENGTH, 5: StopReason.ERROR };
// A tool result's text, at most, as today's pis cut it.
const RESULT_MAX = 64 * 1024;
const ms = (n: number) => timestampFromMs(n);

// Old clients' prompts carry this before their request ID as the
// command's idempotency key, so the user message names the request.
export const V1_KEY = "v1:";

/** A model id as today's Model: "provider/id" split, else the id alone. */
export function splitModel(id: string, label: string) {
  const at = id.indexOf("/");
  return at > 0 ? { provider: id.slice(0, at), id: id.slice(at + 1), name: label } : { provider: "", id, name: label };
}

// A session's panels as today's extension UI.
const extensionUiOf = (p: Panels) => ({ widgets: p.widgets.map((w) => ({ key: w.key, lines: w.lines, belowEditor: w.placement === 2 })), statuses: p.statuses.map((x) => ({ key: x.key, text: x.text })) });

type ItemInit = MessageInitShape<typeof ConversationItemSchema>;

// A notification's text, at most, as pi's own are sent (live.ts).
const NOTE_MAX = 2000;
const LEVEL: Record<number, NotificationLevel> = { 1: NotificationLevel.INFO, 2: NotificationLevel.WARNING, 3: NotificationLevel.ERROR };

/**
 * A notice the agent showed as today's notification, at the moment it
 * was shown; none for one from a host that does not say when, which
 * clients keep beside the conversation.
 */
export function noticeItem(n: PanelNotice): ConversationItem | undefined {
  if (!n.at) return undefined;
  return create(ConversationItemSchema, {
    at: ms(Number(n.at)),
    body: { case: "notification", value: { id: n.id, level: LEVEL[n.severity] ?? NotificationLevel.INFO, text: clip([n.title, n.text].filter(Boolean).join("\n"), NOTE_MAX) } },
  });
}

/** Items and the notices among them, each notice after the items before its time. */
export function withNotices(items: ConversationItem[], notices: PanelNotice[]): ConversationItem[] {
  const notes = notices.flatMap((n) => noticeItem(n) ?? []);
  if (!notes.length) return items;
  const time = (i: ConversationItem) => (i.at ? Number(i.at.seconds) * 1000 + Math.floor(i.at.nanos / 1e6) : 0);
  const out = [...items];
  for (const n of notes) {
    const t = time(n);
    let i = out.length;
    while (i > 0 && time(out[i - 1]) > t) i--;
    out.splice(i, 0, n);
  }
  return out;
}
export type EventBody = Extract<MessageInitShape<typeof SessionMessageSchema>["body"], { case: "event" }>["value"]["body"];

/**
 * An entry as today's conversation item; none for a child's entry. A
 * reply's messageId is `messageId` when given: the id of the live reply
 * whose deltas it ends.
 */
export function itemOf(e: Entry, messageId = e.id): ItemInit | undefined {
  if (e.childId) return undefined;
  const base = { entryId: e.id, turnId: e.turnId, at: e.at ? ms(Number(e.at)) : undefined };
  const k = e.kind;
  switch (k.case) {
    case "user": {
      const key = k.value.idempotencyKey;
      // Pictures sent inline are today's images; other files, attachments.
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
            messageId,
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
      // Its images that came with their bytes; one by ref is fetched apart.
      return { ...base, body: { case: "extensionMessage", value: { type: k.value.label, text: k.value.markdown, images: k.value.images.filter((x) => x.inline.length > 0).map((x) => ({ mimeType: x.mediaType, data: x.inline })), childIds: [...k.value.childIds] } } };
    case "command":
      return { ...base, body: { case: "extensionMessage", value: { type: k.value.name, text: k.value.output } } };
  }
  return e.text ? { ...base, body: { case: "extensionMessage", value: { type: e.title || "item", text: e.text } } } : undefined;
}

/**
 * Today's event bodies for one of the model's events, given Live as it was
 * before it: each entry appended to the session's log as its item (but
 * those in `repeated`, pircd held already), streamed text as a delta, a running
 * tool's new output as progress, the leaf moving as a branch change.
 */
export function eventsOf(before: Live | undefined, ev: SessionEvent, repeated: Set<Entry> | undefined, budget: number): EventBody[] {
  const out: EventBody[] = [];
  const progress = (live: Live) => {
    for (const [id, t] of Object.entries(live.tools)) {
      if (t.childId || t.status !== 2 || !t.output || t.output === before?.tools[id]?.output) continue;
      out.push({ case: "toolProgress", value: { toolCallId: id, turnId: t.turnId, text: clip(t.output, Math.floor(budget / 4)) } });
    }
  };
  const b = ev.body;
  switch (b.case) {
    case "appended": {
      const a = b.value;
      // A child's entries are not today's; the Live it carries may be.
      if (a.childId) {
        if (a.live) progress(a.live);
        break;
      }
      // The session's live reply this event ends: its deltas went under its
      // own id, which the reply's entry takes as today's messageId.
      const was = before?.replies.find((r) => !r.childId);
      let ends = a.live && was && !a.live.replies.some((r) => r.id === was.id) ? was.id : undefined;
      for (const e of a.entries) {
        if (repeated?.has(e)) continue;
        const agent = e.kind.case === "agent";
        const it = itemOf(e, agent && ends ? ends : e.id);
        if (agent) ends = undefined;
        if (it) out.push({ case: "item", value: fitItem(create(ConversationItemSchema, it), budget - 1280) });
      }
      if (a.live) progress(a.live);
      break;
    }
    case "moved":
      if (!b.value.childId) out.push({ case: "branchChanged", value: { leafId: b.value.leaf } });
      break;
    case "live":
      progress(b.value);
      break;
    case "replyText": {
      const r = before?.replies.find((x) => x.id === b.value.replyId);
      if (!r || r.childId || r.cut || r.kind.case !== "agent") break;
      const block = b.value.block;
      const kind = r.kind.value.blocks[block]?.kind ?? b.value.kind;
      out.push({ case: "assistantDelta", value: { messageId: r.id, turnId: r.turnId, blockIndex: block, body: kind === 2 ? { case: "thinking", value: b.value.text } : { case: "text", value: b.value.text } } });
      break;
    }
    case "panels":
      out.push({ case: "extensionUi", value: extensionUiOf(b.value) });
      break;
  }
  return out;
}

/**
 * Today's History from the conversation's path, oldest first, `more`
 * saying entries before it exist and are not given: those after the
 * client's last entry, when no more than `limit` follow and they fit
 * whole; else the latest `limit`, which replace what the client has.
 * `cut`: the frame's budget held fewer than `limit`.
 */
export function historyOf(
  entries: Entry[],
  more: boolean,
  o: { requestId: string; limit: number; afterEntryId: string; seq: bigint; budget: number; panels?: Panels },
): { m: SessionMessage; cut: boolean } {
  const budget = o.budget - 1024;
  const p = o.panels;
  const extensionUi = p ? extensionUiOf(p) : undefined;
  const all = withNotices(
    entries.flatMap((e) => {
      const it = itemOf(e);
      return it ? [fitItem(create(ConversationItemSchema, it), budget - 256)] : [];
    }),
    p?.notices ?? [],
  );
  const build = (items: ConversationItem[], fromEntry: boolean, truncated: boolean) =>
    create(SessionMessageSchema, { body: { case: "history", value: { requestId: o.requestId, items, seq: o.seq, truncated, fromEntry, extensionUi } } });
  const at = o.afterEntryId ? all.findLastIndex((i) => i.entryId === o.afterEntryId) : -1;
  if (at >= 0 && (o.limit === 0 || all.length - at - 1 <= o.limit)) {
    const after = all.slice(at + 1);
    const m = fitting(after, budget, (kept) => build(kept, true, false));
    if (m.body.case === "history" && m.body.value.items.length === after.length) return { m, cut: false };
  }
  const items = o.limit > 0 ? all.slice(-o.limit) : all;
  const m = fitting(items, budget, (kept) => build(kept, false, kept.length < all.length || more));
  return { m, cut: m.body.case === "history" && m.body.value.items.length < items.length };
}
