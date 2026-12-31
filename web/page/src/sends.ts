// Messages sent from the page that the chat does not show yet, by chat,
// kept here rather than in the open chat so that one whose files are on
// their way goes on while another chat is open, and is there again when
// its chat opens: its row in the list says how far it has gone. Where the
// page sends files ahead itself (live.ts, uploader), each goes as Upload
// parts before the prompt, which then names it.
import { useSyncExternalStore } from "react";

import { answered, settle, type Pending as SentPending, unanswered } from "../../core/pending.ts";
import type { ChatItem } from "../../core/view.ts";
import type { Attachment, PickedFile } from "./attach.ts";
import { live, uploader } from "./live.ts";
import { rememberSent } from "./photos.ts";
import type { RowUpload } from "./Sessions.tsx";

export type Pending = SentPending<Attachment, PickedFile>;

const byChat = new Map<string, Pending[]>();
// Each chat's items as its chat last had them: what settles a message.
const itemsOf = new Map<string, ChatItem[]>();
const stops = new Map<string, AbortController>();
const listeners = new Set<() => void>();
let version = 0;
let nextKey = 0;
const NONE: Pending[] = [];

function changed(): void {
  version++;
  for (const l of listeners) l();
}

function subscribe(l: () => void): () => void {
  listeners.add(l);
  return () => listeners.delete(l);
}

/** A key for a message, unique on the page. */
export function newKey(): number {
  return nextKey++;
}

/** A chat's messages not shown yet. */
export function pendingOf(chat: string): Pending[] {
  return byChat.get(chat) ?? NONE;
}

/** Changes a chat's messages, each then settled against its chat's items. */
export function updatePending(chat: string, f: (ps: Pending[]) => Pending[]): void {
  const was = pendingOf(chat);
  const now = settle(f(was), itemsOf.get(chat) ?? []);
  if (now === was) return;
  if (now.length === 0) byChat.delete(chat);
  else byChat.set(chat, now);
  // A message gone (shown, or dismissed) stops its upload.
  for (const x of was) if (!now.some((y) => y.key === x.key)) stop(chat, x.key);
  changed();
}

/** The chat's items now, as its open chat has them. */
export function itemsNow(chat: string, items: ChatItem[]): void {
  itemsOf.set(chat, items);
}

/** A chat's messages, seeded once with `seed` (the gallery's). */
export function usePending(chat: string, seed?: Pending[]): Pending[] {
  if (seed && !byChat.has(chat) && !seeded.has(chat)) {
    seeded.add(chat);
    if (seed.length) byChat.set(chat, seed);
  }
  return useSyncExternalStore(subscribe, () => pendingOf(chat));
}
const seeded = new Set<string>();


let rows: { at: number; value: Record<string, RowUpload> } = { at: -1, value: {} };
function rowsNow(): Record<string, RowUpload> {
  if (rows.at === version) return rows.value;
  const value: Record<string, RowUpload> = {};
  for (const [chat, ps] of byChat) {
    const x = ps.find((p) => p.upload && p.upload !== "sent" && p.uploads);
    if (x) value[chat] = { uploads: x.uploads!, sent: x.sent ?? 0, total: x.total ?? 0, upload: x.upload! };
  }
  rows = { at: version, value };
  return value;
}

/** Each chat's message whose files are on their way, or failed to go, for its row. */
export function useRowUploads(): Record<string, RowUpload> {
  return useSyncExternalStore(subscribe, rowsNow);
}

/** Whether files are on their way: a reload would lose them. */
export function useUploading(): boolean {
  return useSyncExternalStore(subscribe, () => [...byChat.values()].some((ps) => ps.some((p) => p.upload === "sending" || p.upload === "paused")));
}

function stop(chat: string, key: number): void {
  const k = `${chat}\n${key}`;
  stops.get(k)?.abort();
  stops.delete(k);
}

/** Whether a chat's messages with files go ahead as uploads, rather than with the prompt. */
export function sendsAhead(session: { sessionModel?: unknown } | undefined): boolean {
  return Boolean(uploader() && session?.sessionModel);
}

function randomRef(): string {
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}

const sum = (us: { sent: number }[]) => us.reduce((n, u) => n + u.sent, 0);

/**
 * Sends a message, or sends again the one under `key`: its files ahead
 * first, where they go so; a retry goes on under the refs it had, and
 * leaves out a file the computer holds already.
 */
export async function sendMessage(chat: string, m: { key: number; text: string; images: Attachment[]; files: PickedFile[]; delivery?: "steer" | "followUp"; before: Set<string> }): Promise<string | undefined> {
  // A retry is the same request: if the agent has it already, it is not run again.
  const requestId = pendingOf(chat).find((x) => x.key === m.key)?.requestId ?? crypto.randomUUID();
  rememberSent(requestId, m.images.map((x) => x.url));
  const up = uploader();
  const ahead = up !== undefined && m.files.some((f) => f.blob);
  let files = ahead ? m.files.map((f) => ({ ...f, ref: f.ref ?? randomRef() })) : m.files;
  const uploads = files.map((f) => ({ name: f.name, sent: f.uploaded ? f.size : 0, total: f.size }));
  const total = files.reduce((n, f) => n + f.size, 0);
  const sent: Pending = {
    key: m.key, requestId, text: m.text, delivery: m.delivery, state: "sending", before: m.before,
    ...(m.images.length ? { images: m.images } : {}), ...(files.length ? { files } : {}),
    ...(ahead ? { uploads, sent: sum(uploads), total, upload: "sending" as const } : {}),
  };
  stop(chat, m.key);
  updatePending(chat, (ps) => [...ps.filter((x) => x.key !== m.key), sent]);
  const change = (f: (x: Pending) => Pending | undefined) => updatePending(chat, (ps) => ps.flatMap((x) => (x.key === m.key ? (f(x) ?? []) : [x])));
  const here = () => pendingOf(chat).some((x) => x.key === m.key);
  if (ahead) {
    const ac = new AbortController();
    stops.set(`${chat}\n${m.key}`, ac);
    for (const [i, f] of files.entries()) {
      if (f.uploaded || !f.blob) continue;
      const blob = f.blob;
      const r = await up(chat, {
        ref: f.ref!, name: f.name, mediaType: f.mimeType, size: f.size,
        read: async (at, end) => new Uint8Array(await blob.slice(at, end).arrayBuffer()),
      }, {
        signal: ac.signal,
        held: (n) => change((x) => {
          const us = (x.uploads ?? uploads).map((u, j) => (j === i ? { ...u, sent: n } : u));
          return { ...x, uploads: us, sent: sum(us) };
        }),
        paused: (on) => change((x) => ({ ...x, upload: on ? "paused" : "sending" })),
      });
      if (ac.signal.aborted || !here()) return undefined;
      if (!r.ok) return void change((x) => ({ ...x, upload: "failed", why: r.why }));
      files = files.map((g, j) => (j === i ? { ...g, uploaded: true } : g));
      const done = files;
      change((x) => ({ ...x, files: done }));
    }
    stops.delete(`${chat}\n${m.key}`);
    change((x) => ({ ...x, upload: "sent" }));
  }
  try {
    const r = await live.command(chat, "prompt", {
      requestId, text: m.text,
      ...(m.images.length ? { images: m.images.map(({ mimeType, data }) => ({ mimeType, data })) } : {}),
      ...(files.length ? { files: files.map((f) => (ahead ? { name: f.name, mimeType: f.mimeType, size: f.size, ref: f.ref! } : { name: f.name, mimeType: f.mimeType, data: f.data })) } : {}),
      ...(m.delivery ? { delivery: m.delivery } : {}),
    });
    change((x) => (r.ok ? answered(x, true) : answered(x, false, r.message, unanswered(r.code, r.message))));
    // A command's answer for this page alone (/session): the chat shows it.
    return r.ok && r.result.kind === "accepted" ? r.result.text : undefined;
  } catch (e) {
    change((x) => answered(x, false, `no answer (${(e as Error).message})`, true));
  }
  return undefined;
}
