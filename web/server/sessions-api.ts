// The web app's session API (docs/web.md, section 3): the snapshot, a
// chat's earlier items, the event stream, the commands to a session and
// its images, on a Hono app. Nothing in it is Node's or the sign-in's, so
// the self-hosted server (app.ts) mounts it behind its sign-in, and the
// hosted web client's page runs it in the browser over its own Client
// (docs/web.md, section 7).
import type { Context, Hono, MiddlewareHandler } from "hono";

import { timestampFromMs } from "@bufbuild/protobuf/wkt";
import { Delivery, thinkingLevel } from "@pirc/protocol";

import type { Client, FileBytes, RequestBody } from "../core/client.ts";
import { FILES_BYTES_MAX, FILES_MAX, IMAGE_BYTES_MAX, UPLOADED, UPLOADS_BYTES_MAX, IMAGE_TYPES, IMAGES_MAX, PAGE_REQUEST_ID, type CommandName, type Commands } from "../core/api.ts";
import { outcome, type Result } from "../core/results.ts";
import { olderThan, tailOf, wanted, type EventLog, type Watchers } from "./stream.ts";

// A heartbeat on the event stream, within any proxy's read timeout; it also
// ends a stream whose sign-in has lapsed while nothing else happens.
export const HEARTBEAT_MS = 15_000;
// A file's name as the page gives it; the extension shortens it further.
const FILE_NAME_MAX = 1024;
const MIME = /^[\w.+-]+\/[\w.+-]+$/;
// Events queued for a page that does not read them (a phone gone off the
// network without closing): past this, its stream ends, and the page
// catches up when it is back.
export const STREAM_BACKLOG = 2000;
// The longest a compaction may keep its command waiting.
const COMPACT_MAX_MS = 15 * 60_000;
// The longest a question may keep a prompt waiting to start.
const ASKING_MAX_MS = 60 * 60_000;

export interface SessionApiOptions {
  client: Client;
  log: EventLog;
  // The chats pages are showing, counted from their event streams.
  watchers?: Watchers;
  heartbeatMs?: number;
  // What each route needs first: a live sign-in, kept alive (true) or not.
  guard(touch: boolean): MiddlewareHandler;
  // For an event stream's request, whether it may still go on.
  alive(c: Context): () => boolean;
}

// Undefined for text that is not base64, which the caller refuses.
function fromBase64(s: string): Uint8Array | undefined {
  let b: string;
  try {
    b = atob(s);
  } catch {
    return undefined;
  }
  const out = new Uint8Array(b.length);
  for (let i = 0; i < b.length; i++) out[i] = b.charCodeAt(i);
  return out;
}

export const str = (v: unknown) => (typeof v === "string" ? v : undefined);

// A prompt's images as the page sent them (core/api.ts), or why not.
function imagesOf(v: unknown): { mimeType: string; data: Uint8Array }[] | string {
  if (v === undefined) return [];
  if (!Array.isArray(v)) return "images are a list";
  if (v.length > IMAGES_MAX) return `at most ${IMAGES_MAX} images`;
  const out = [];
  for (const i of v as { mimeType?: unknown; data?: unknown }[]) {
    const mimeType = str(i?.mimeType);
    const data = str(i?.data);
    if (!mimeType || !IMAGE_TYPES.includes(mimeType)) return `an image is one of ${IMAGE_TYPES.join(", ")}`;
    if (!data || !/^[A-Za-z0-9+/]*={0,2}$/.test(data)) return "an image's data is base64";
    const bytes = fromBase64(data);
    if (!bytes) return "an image's data is base64";
    if (bytes.length === 0 || bytes.length > IMAGE_BYTES_MAX) return `an image is at most ${IMAGE_BYTES_MAX >> 20} MiB`;
    out.push({ mimeType, data: bytes });
  }
  return out;
}

// A prompt's files as the page sent them (core/api.ts), or why not: each
// one's Attachment, and its bytes under the same id. The id is the
// request's with the file's place, unique as the request ID is, and the
// same again for a retry.
function filesOf(v: unknown, requestId: string): { attachments: { id: string; name: string; mimeType: string; size: bigint }[]; files: FileBytes[] } | string {
  if (v === undefined) return { attachments: [], files: [] };
  if (!Array.isArray(v)) return "files are a list";
  if (v.length > FILES_MAX) return `at most ${FILES_MAX} files`;
  const attachments = [];
  const files: FileBytes[] = [];
  let total = 0;
  let uploaded = 0;
  for (const [i, f] of (v as { name?: unknown; mimeType?: unknown; data?: unknown; ref?: unknown; size?: unknown }[]).entries()) {
    const name = str(f?.name);
    const mimeType = str(f?.mimeType) || "application/octet-stream";
    const data = str(f?.data);
    if (!name || name.length > FILE_NAME_MAX) return `a file has a name of 1 to ${FILE_NAME_MAX} characters`;
    if (!MIME.test(mimeType)) return "a file's type is a media type";
    // Sent ahead by the page as Upload parts (UPLOADS_BYTES_MAX): named by its ref.
    const ref = str(f?.ref);
    if (ref !== undefined) {
      const n = typeof f?.size === "number" && Number.isSafeInteger(f.size) && f.size >= 0 ? f.size : -1;
      if (!/^[0-9a-f]{32,64}$/.test(ref) || n < 0) return "a file sent ahead has its ref and size";
      uploaded += n;
      if (uploaded > UPLOADS_BYTES_MAX) return `a message's files are at most ${UPLOADS_BYTES_MAX >> 20} MiB`;
      attachments.push({ id: `${UPLOADED}${ref}`, name, mimeType, size: BigInt(n) });
      continue;
    }
    if (data === undefined || !/^[A-Za-z0-9+/]*={0,2}$/.test(data)) return "a file's data is base64";
    const bytes = fromBase64(data);
    if (!bytes) return "a file's data is base64";
    total += bytes.length;
    if (total > FILES_BYTES_MAX) return `a message's files are at most ${FILES_BYTES_MAX >> 20} MiB`;
    const id = `${requestId}.${i}`;
    attachments.push({ id, name, mimeType, size: BigInt(bytes.length) });
    files.push({ id, data: bytes });
  }
  return { attachments, files };
}

// A request with the bytes of its files, sent first.
interface WithFiles {
  request: RequestBody;
  files: FileBytes[];
}

// How the server builds each command's request from its body, or why it
// cannot; and the kind of result it answers with.
interface ServerCommand {
  build(b: Record<string, unknown>, requestId: string): RequestBody | WithFiles | string;
  result: Result["kind"];
  // Asked when the deadline passes: true extends it.
  extend?(client: Client, id: string): () => boolean;
}

// A compaction takes minutes; its deadline waits while it runs, up to a
// limit, so a session that says it compacts for ever cannot hold the
// request open.
function whileCompacting(client: Client, id: string): () => boolean {
  const until = Date.now() + COMPACT_MAX_MS;
  return () => client.compacting(id) && Date.now() < until;
}

// A prompt to an idle pi is answered once its run starts, which a question
// asked first (an extension's, before the run) holds up until the person
// answers; its deadline waits meanwhile, as for a compaction.
function whileHeldUp(client: Client, id: string): () => boolean {
  const compacting = whileCompacting(client, id);
  const until = Date.now() + ASKING_MAX_MS;
  return () => compacting() || (client.asking(id) && Date.now() < until);
}

const COMMANDS: { [K in CommandName]: ServerCommand & { result: Commands[K]["result"]["kind"] } } = {
  prompt: {
    build: (b, requestId) => {
      const text = str(b.text) ?? "";
      const images = imagesOf(b.images);
      if (typeof images === "string") return images;
      const files = filesOf(b.files, requestId);
      if (typeof files === "string") return files;
      if (!text.trim() && images.length === 0 && files.attachments.length === 0) return "a prompt needs text, an image or a file";
      const delivery = b.delivery === "steer" ? Delivery.STEER : b.delivery === "followUp" ? Delivery.FOLLOW_UP : Delivery.UNSPECIFIED;
      return { request: { case: "prompt", value: { requestId, text, images, delivery, attachments: files.attachments } }, files: files.files };
    },
    result: "accepted",
    extend: whileHeldUp,
  },
  abort: { build: (_b, requestId) => ({ case: "abort", value: { requestId } }), result: "accepted" },
  model: {
    build: (b, requestId) => {
      const provider = str(b.provider);
      const id = str(b.id);
      if (!provider || !id) return "a model needs provider and id";
      return { case: "setModel", value: { requestId, model: { provider, id } } };
    },
    result: "accepted",
  },
  thinking: {
    build: (b, requestId) => {
      const level = thinkingLevel(str(b.level));
      if (level === undefined) return "unknown thinking level";
      return { case: "setThinkingLevel", value: { requestId, level } };
    },
    result: "accepted",
  },
  compact: {
    build: (b, requestId) => ({ case: "compact", value: { requestId, instructions: str(b.instructions) ?? "" } }),
    result: "accepted",
    extend: whileCompacting,
  },
  new: { build: (_b, requestId) => ({ case: "newSession", value: { requestId } }), result: "accepted" },
  fork: {
    build: (b, requestId) => {
      const entryId = str(b.entryId);
      if (!entryId) return "a fork needs the entry of a user message";
      return { case: "fork", value: { requestId, entryId } };
    },
    result: "accepted",
  },
  clone: { build: (_b, requestId) => ({ case: "clone", value: { requestId } }), result: "accepted" },
  past: { build: (b, requestId) => ({ case: "listPastSessions", value: { requestId, allFolders: b.allFolders === true } }), result: "pastSessions" },
  resume: {
    build: (b, requestId) => {
      const path = str(b.path);
      if (!path) return "a resume needs the session's path";
      return { case: "resume", value: { requestId, path } };
    },
    result: "accepted",
  },
  reload: { build: (_b, requestId) => ({ case: "reload", value: { requestId } }), result: "accepted" },
  tree: {
    build: (b, requestId) => {
      const entryId = str(b.entryId);
      if (!entryId) return "a move in the tree needs an entry";
      return { case: "navigateTree", value: { requestId, entryId, summarize: b.summarize === true } };
    },
    result: "accepted",
    // Summarising the branch left is compacting, to pi.
    extend: whileCompacting,
  },
  branches: { build: (_b, requestId) => ({ case: "listTree", value: { requestId } }), result: "tree" },
  rename: {
    build: (b, requestId) => {
      const name = str(b.name)?.trim();
      if (!name) return "a name is needed";
      return { case: "rename", value: { requestId, name } };
    },
    result: "accepted",
  },
  stop: { build: (_b, requestId) => ({ case: "stop", value: { requestId } }), result: "accepted" },
  launch: {
    build: (b, requestId) => {
      const cwd = str(b.cwd)?.trim();
      if (!cwd) return "a launch needs a folder";
      return { case: "launch", value: { requestId, cwd, name: str(b.name)?.trim() ?? "" } };
    },
    result: "accepted",
  },
  mute: {
    build: (b, requestId) => {
      if (typeof b.muted !== "boolean") return "mute needs muted, true or false";
      return { case: "setMuted", value: { requestId, muted: b.muted } };
    },
    result: "accepted",
  },
  pin: {
    build: (b, requestId) => {
      if (typeof b.pinned !== "number" || !Number.isFinite(b.pinned) || b.pinned < 0) return "pin needs pinned, a place or 0";
      return { case: "setPinned", value: { requestId, pinned: b.pinned } };
    },
    result: "accepted",
  },
  hide: {
    build: (b, requestId) => {
      if (typeof b.hidden !== "boolean") return "hide needs hidden, true or false";
      return { case: "setHidden", value: { requestId, hidden: b.hidden } };
    },
    result: "accepted",
  },
  read: {
    build: (b, requestId) => {
      if (typeof b.at !== "number" || !Number.isSafeInteger(b.at) || b.at < 1) return "read needs at, a message's time";
      return { case: "setRead", value: { requestId, at: timestampFromMs(b.at) } };
    },
    result: "accepted",
  },
  checkFolder: {
    build: (b, requestId) => {
      const path = str(b.path);
      if (!path?.trim()) return "a check needs a folder";
      return { case: "checkFolder", value: { requestId, path } };
    },
    result: "accepted",
  },
  answer: {
    build: (b, requestId) => {
      const questionId = str(b.questionId);
      if (!questionId) return "an answer needs its question";
      const value = b.dismissed === true ? { case: "dismissed" as const, value: true }
        : typeof b.option === "number" && Number.isInteger(b.option) && b.option >= 0 ? { case: "option" as const, value: b.option }
        : typeof b.confirmed === "boolean" ? { case: "confirmed" as const, value: b.confirmed }
        : typeof b.text === "string" ? { case: "text" as const, value: b.text }
        : questionnaireOf(b.questionnaire);
      if (!value) return "an answer is an option, yes or no, text, a questionnaire's replies, or dismissed";
      // The extension refuses one with text or dismissed (session.proto).
      const note = str(b.note)?.trim() ?? "";
      return { case: "answer", value: { requestId, questionId, value, note } };
    },
    result: "accepted",
  },
  stats: { build: (_b, requestId) => ({ case: "statsRequest", value: { requestId } }), result: "stats" },
  models: { build: (_b, requestId) => ({ case: "listModels", value: { requestId } }), result: "models" },
  commands: { build: (_b, requestId) => ({ case: "listCommands", value: { requestId, all: true } }), result: "commands" },
};

// A questionnaire's replies as the request carries them; undefined when
// they are not well formed (whether they fit the questions, the extension
// says).
function questionnaireOf(q: unknown) {
  const replies = (q as { replies?: unknown } | undefined)?.replies;
  if (!Array.isArray(replies) || replies.length === 0) return undefined;
  const out = [];
  for (const r of replies as { options?: unknown; text?: unknown; note?: unknown }[]) {
    const options = r?.options ?? [];
    if (!Array.isArray(options) || !options.every((o) => typeof o === "number" && Number.isInteger(o) && o >= 0)) return undefined;
    out.push({ options: options as number[], text: typeof r.text === "string" ? r.text : "", note: typeof r.note === "string" ? r.note.trim() : "" });
  }
  return { case: "questionnaire" as const, value: { replies: out } };
}

const json = async <T>(c: Context): Promise<T | undefined> => {
  try {
    return (await c.req.json()) as T;
  } catch {
    return undefined;
  }
};

export function sessionApi(app: Hono, o: SessionApiOptions): void {
  // With the chat asked for, its latest items (stream.ts, tailOf).
  app.get("/api/snapshot", o.guard(false), (c) => {
    const id = c.req.query("chat");
    const chat = id ? o.client.chat(id) : undefined;
    return c.json({
      id: o.log.id(o.log.seq),
      ...o.client.snapshot(),
      ...(id ? { chat: chat ? tailOf(chat) : null } : {}),
    });
  });

  // A chat's latest items as held now, for a peek from the list: nothing
  // watched or opened for it; null when none is held.
  app.get("/api/chat/:id", o.guard(false), (c) => {
    const chat = o.client.chat(c.req.param("id"));
    return c.json({ chat: chat ? tailOf(chat, 12) : null });
  });

  // A chat's items before the one with ID before, as the page asks for
  // them when its reader scrolls up (stream.ts, tailOf); id is the stream's
  // position they are as of. 409 when the chat no longer has that item: it
  // was reset, and the page loads it again.
  app.get("/api/chat/:id/older", o.guard(false), async (c) => {
    const id = c.req.param("id");
    let chat = o.client.chat(id);
    if (!chat) return c.json({ error: "no such session" }, 404);
    const before = c.req.query("before") ?? "";
    let older = olderThan(chat, before);
    if (!older) return c.json({ error: "the chat no longer has that message" }, 409);
    // At the start of what is held, of a history that was cut: the
    // session is asked for the items before.
    let none = false;
    if (!older.earlier && chat.truncated) {
      const got = await o.client.older(id);
      // Not answered: said, for the reader to try again.
      if (got === "failed") return c.json({ error: "the session did not send the messages before these" }, 503);
      // The session has none to give (an agent that holds only its latest):
      // the page says earlier ones are not shown.
      none = got === "none";
      chat = o.client.chat(id);
      older = chat && olderThan(chat, before);
      if (!chat || !older) return c.json({ error: "the chat no longer has that message" }, 409);
    }
    return c.json({ id: o.log.id(o.log.seq), ...older, earlier: older.earlier || (chat.truncated && !none) });
  });

  // Written here rather than with Hono's streamSSE, whose
  // Transfer-Encoding header Node's HTTP/2 refuses, killing the process.
  app.get("/api/events", o.guard(false), (c) => {
    const chat = c.req.query("chat") || undefined;
    const live = o.alive(c);
    const from = o.log.parse(c.req.header("last-event-id") ?? c.req.query("after"));
    const enc = new TextEncoder();
    let cleanup = () => {};
    const body = new ReadableStream<Uint8Array>({
      start(ctl) {
        const write = (s: string) => ctl.enqueue(enc.encode(s));
        const end = (last?: string) => {
          cleanup();
          if (last) write(last);
          ctl.close();
        };
        const backlog = from === undefined ? undefined : o.log.since(from);
        if (!backlog) {
          // Too far behind, or from another run: load a snapshot first.
          return end("event: reset\ndata: {}\n\n");
        }
        const send = (seq: number, json: string) => write(`id: ${o.log.id(seq)}\ndata: ${json}\n\n`);
        for (const n of backlog) if (wanted(n.event, chat)) send(n.seq, n.json);
        const stop = o.log.listen((n) => {
          if (!wanted(n.event, chat)) return;
          if (!live()) return end("event: signedOut\ndata: {}\n\n");
          // Chunks the page has not read: past the bound it is gone.
          if ((ctl.desiredSize ?? 0) < -STREAM_BACKLOG) return end();
          send(n.seq, n.json);
        });
        const unwatch = chat ? (o.watchers?.add(chat) ?? (() => {})) : () => {};
        const timer = setInterval(() => {
          if (!live()) return end("event: signedOut\ndata: {}\n\n");
          write(": heartbeat\n\n");
        }, o.heartbeatMs ?? HEARTBEAT_MS);
        cleanup = () => {
          stop();
          unwatch();
          clearInterval(timer);
          cleanup = () => {};
        };
      },
      cancel() {
        cleanup();
      },
    });
    return new Response(body, {
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        // Stop the proxy in front, if any, from holding events back.
        "X-Accel-Buffering": "no",
      },
    });
  });

  // Commands to a session (core/api.ts): each answers {ok, result | code
  // and message, id}, where id is the event stream's position once it took
  // effect.
  for (const [name, c] of Object.entries(COMMANDS) as [CommandName, ServerCommand][]) {
    app.post(`/api/sessions/:id/${name}`, o.guard(true), async (ctx) => {
      const id = ctx.req.param("id")!;
      const body = (await json<Record<string, unknown>>(ctx)) ?? {};
      const at = () => o.log.id(o.log.seq);
      const given = body.requestId;
      if (given !== undefined && (typeof given !== "string" || !PAGE_REQUEST_ID.test(given))) {
        return ctx.json({ ok: false, code: "INVALID", message: "a request ID is 16 to 64 letters, digits or dashes", id: at() }, 400);
      }
      const req = c.build(body, given ?? o.client.id());
      if (typeof req === "string") return ctx.json({ ok: false, code: "INVALID", message: req, id: at() }, 400);
      const { request, files } = req && "request" in req ? req : { request: req, files: [] };
      const r = outcome(await o.client.ask(id, request, c.extend?.(o.client, id), files));
      // A reply of another kind than the command's is the session's
      // mistake, not an answer.
      if (r.ok && r.result.kind !== c.result) return ctx.json({ ok: false, code: "PI_FAILED", message: `the session answered ${r.result.kind}, not ${c.result}`, id: at() });
      return ctx.json({ ...r, id: at() });
    });
  }

  // The images of user messages (core/images.ts), by the key in the chat.
  // Their type is one the prompt took, or what pi said; nosniff keeps a
  // browser from reading one as anything else.
  app.get("/api/images/:key", o.guard(false), (c) => {
    const it = o.client.image(c.req.param("key"));
    if (!it) return c.json({ error: "not kept" }, 404);
    const type = IMAGE_TYPES.includes(it.mimeType) ? it.mimeType : "application/octet-stream";
    return c.body(it.data.slice().buffer, 200, { "Content-Type": type, "Cache-Control": "private, max-age=86400, immutable" });
  });
}
