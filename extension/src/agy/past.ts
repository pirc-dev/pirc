// The Antigravity CLI's past conversations, from its own summaries
// (<CLI home>/conversation_summaries.db, read-only): what a client lists to
// resume one (agy --conversation <id>), asked of a running bridge, or of
// pircd while none runs.
import { statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import type { MessageInitShape } from "@bufbuild/protobuf";
import type { ListPastSessions, PastSessionsSchema } from "@pirc/protocol/v2";

import { page } from "../model/past.ts";

/** The CLI's own folder. */
export const agyHome = (env: NodeJS.ProcessEnv = process.env): string => env.ANTIGRAVITY_CLI_HOME || join(homedir(), ".gemini", "antigravity-cli");

type Row = { conversation_id: string; title: string; preview: string; step_count: number; last_modified_time: string; workspace_uris: string; nesting_depth: number; non_top_level: number | string };

/** A time as the CLI keeps it ("2026-12-29 10:32:11.442867+00:00"), in Unix milliseconds; 0 when it cannot be read. */
export function timeOf(s: string): number {
  const t = Date.parse(s.replace(" ", "T").replace(/(\.\d{3})\d+/, "$1"));
  return Number.isFinite(t) ? t : 0;
}

/** The first folder of a conversation's workspaces (JSON, file: URLs). */
export function folderOf(uris: string): string {
  try {
    const first = (JSON.parse(uris) as unknown[]).find((u): u is string => typeof u === "string" && u.startsWith("file:"));
    return first ? fileURLToPath(first) : "";
  } catch {
    return "";
  }
}

/**
 * A page of the CLI's past conversations, newest first, in the folder
 * asked; one a subagent ran is left out, as is any for which `skip` says so
 * (the one a bridge follows).
 */
export async function agyPastSessions(list: Pick<ListPastSessions, "folder" | "max" | "cursor">, home = agyHome(), skip: (id: string) => boolean = () => false): Promise<MessageInitShape<typeof PastSessionsSchema>> {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(join(home, "conversation_summaries.db"), { readOnly: true });
  let rows: Row[];
  try {
    rows = db.prepare("select conversation_id, title, preview, step_count, last_modified_time, workspace_uris, nesting_depth, non_top_level from conversation_summaries").all() as unknown as Row[];
  } finally {
    db.close();
  }
  const all = rows
    .filter((r) => r.conversation_id && !r.nesting_depth && !Number(r.non_top_level) && !skip(r.conversation_id))
    .map((r) => {
      const folder = folderOf(r.workspace_uris);
      const modifiedAt = BigInt(timeOf(r.last_modified_time));
      let createdAt = 0n;
      try {
        const st = statSync(join(home, "conversations", `${r.conversation_id}.db`));
        if (st.birthtimeMs > 0) createdAt = BigInt(Math.round(st.birthtimeMs));
      } catch {
        // Its store is gone: it cannot be resumed.
        return undefined;
      }
      return { id: r.conversation_id, title: r.title, folder, firstPrompt: r.preview.slice(0, 300), createdAt: createdAt || modifiedAt, modifiedAt, messages: r.step_count };
    })
    .filter((x): x is NonNullable<typeof x> => !!x && (!list.folder || x.folder === list.folder));
  const { sessions, next } = page(all, list);
  return { agent: "agy", sessions, next };
}
