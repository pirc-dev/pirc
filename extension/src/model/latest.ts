// A session's latest message, for a list: what SessionInfo.latest shows.
import type { MessageInitShape } from "@bufbuild/protobuf";
import type { Attachment, EntrySchema, LatestSchema } from "@pirc/protocol/session";

/** A user message's preview: its text, or what it sent instead. */
export function previewText(text: string, attachments: readonly Attachment[]): string {
  if (text) return text.slice(0, 300);
  const photos = attachments.filter((a) => a.mediaType.startsWith("image/")).length;
  const files = attachments.length - photos;
  if (files) return files > 1 ? `${files} files` : `A file: ${attachments.find((a) => !a.mediaType.startsWith("image/"))!.name}`;
  return photos > 1 ? `${photos} images` : photos ? "An image" : "";
}

/**
 * The latest of a history read from the agent's own record: its last
 * person's message or reply with something to show, as it would have been
 * had it been said while connected; undefined when there is none. A
 * message the record keeps no time for takes the time of the last one
 * before it that has one. `counts` leaves out what would not have been the
 * latest live, such as a command typed in the agent's terminal.
 */
export function historyLatest(entries: readonly MessageInitShape<typeof EntrySchema>[], counts: (e: MessageInitShape<typeof EntrySchema>) => boolean = () => true): MessageInitShape<typeof LatestSchema> | undefined {
  const at = (i: number): bigint => {
    for (; i >= 0; i--) if (entries[i].at) return BigInt(entries[i].at!);
    return 0n;
  };
  for (let i = entries.length - 1; i >= 0; i--) {
    const k = entries[i].kind;
    if (!counts(entries[i])) continue;
    if (k?.case === "user") {
      const text = previewText(k.value.text ?? "", (k.value.attachments ?? []) as Attachment[]);
      if (text) return { from: k.value.from || 1, text, at: at(i) };
    } else if (k?.case === "agent") {
      const text = (k.value.blocks ?? []).filter((b) => b.kind === 1).map((b) => b.text ?? "").join("\n");
      if (text) return { from: 0, text: text.slice(0, 300), at: at(i) };
    }
  }
  return undefined;
}
