// Messages cut to fit a frame: an item clipped until it encodes in a
// budget, and a list's oldest dropped until the message fits.
import { toBinary } from "@bufbuild/protobuf";
import { ConversationItemSchema, SessionMessageSchema, type ConversationItem, type SessionMessage } from "@pirc/protocol";

/** The text cut to `max` characters, saying how many more there were. */
export const clip = (s: string, max: number) => (s.length <= max ? s : s.slice(0, max) + `\n[… ${s.length - max} more characters not sent]`);

// The item cut down until it encodes in at most `budget` bytes: first its
// images are left out (empty data), then its texts are clipped further.
// Every event and the newest History item must fit in a frame; an item too
// big to send would otherwise be lost with no trace.
export function fitItem(item: ConversationItem, budget: number): ConversationItem {
  let size = toBinary(ConversationItemSchema, item).length;
  if (size <= budget) return item;
  const b = item.body;
  if ((b.case === "userMessage" || b.case === "toolResult" || b.case === "extensionMessage") && b.value.images.some((i) => i.data.length > 0)) {
    for (const i of b.value.images) i.data = new Uint8Array();
    size = toBinary(ConversationItemSchema, item).length;
  }
  for (let round = 0; size > budget && round < 8; round++) {
    // Each text keeps its share of what the budget allows.
    const cut = (t: string) => clip(t, Math.max(64, Math.floor((t.length * budget) / size / 2)));
    switch (b.case) {
      case "userMessage":
        b.value.text = cut(b.value.text);
        break;
      case "assistantMessage":
        for (const c of b.value.content) if (typeof c.body.value === "string") c.body.value = cut(c.body.value);
        break;
      case "toolCall":
        b.value.argumentsJson = cut(b.value.argumentsJson);
        break;
      case "toolResult":
        b.value.text = cut(b.value.text);
        b.value.diff = cut(b.value.diff);
        break;
      case "compaction":
      case "branchSummary":
        b.value.summary = cut(b.value.summary);
        break;
      case "extensionMessage":
        b.value.text = cut(b.value.text);
        break;
    }
    size = toBinary(ConversationItemSchema, item).length;
  }
  return item;
}

// The message build makes of as many of items as fit in budget, dropping
// the oldest (the first) an eighth at a time.
export function fitting<T>(items: T[], budget: number, build: (kept: T[]) => SessionMessage): SessionMessage {
  let kept = items;
  let m = build(kept);
  while (kept.length > 0 && toBinary(SessionMessageSchema, m).length > budget) {
    kept = kept.slice(Math.max(1, Math.floor(kept.length / 8)));
    m = build(kept);
  }
  return m;
}
