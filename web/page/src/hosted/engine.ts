// The hosted web client's server, inside the page (docs/web.md, section 7):
// the web app's Client fed by the hosted sessions (core/hosted/sessions.ts),
// its event log, and the same session API the self-hosted server serves
// (server/sessions-api.ts), reached by the page's live layer through a
// transport of its own rather than the network. The sign-in is the
// browser's keys, so every request is let through; what only a
// self-hosted relay does (approving hosts, tokens, renaming and removing
// devices, web push) answers that it is not offered here.
import { Hono } from "hono";

import { IMAGE_TYPES } from "../../../core/api.ts";
import { Client, type ClientOptions } from "../../../core/client.ts";
import type { RelayView } from "../../../core/view.ts";
import { sessionApi } from "../../../server/sessions-api.ts";
import { EventLog } from "../../../server/stream.ts";
import type { ChildLogs, Transport } from "../live.ts";

/** Why a file is not read: only pircd reads them, for a computer connected now. */
export const NO_FILES = "opening a file needs the computer connected, with PiRC's pircd running there";
const NOT_HERE = "not on a hosted account: your phone manages its devices";

export class Engine {
  readonly log = new EventLog(Math.random().toString(36).slice(2, 10));
  readonly client: Client;
  private readonly app = new Hono();
  private readonly images = new Map<string, string>();
  /**
   * Carries out a command of the session model's own for a session the
   * page shows, or with `computer` a request to its computer, such as a
   * launch of another agent (account.ts): its reply in Protocol Buffers' JSON form, or
   * why not.
   */
  model: (id: string, command: unknown, computer?: unknown) => Promise<{ ok: true; reply: unknown } | { ok: false; code: string; message: string }> = async () => ({ ok: false, code: "UNSUPPORTED", message: "this computer does not speak the session model" });
  /** Sends a file ahead of its prompt to a session's computer (core/upload.ts), or why not. */
  upload: NonNullable<Transport["upload"]> = async () => ({ ok: false, why: "this computer does not speak the session model" });
  /** A piece of a file on a session's computer (core/files.ts), or why not. */
  readFile: NonNullable<Transport["readFile"]> = async () => ({ ok: false, code: 4, message: NO_FILES });
  /** A session's children's logs, once a computer speaking the session model is reached (account.ts). */
  child: ChildLogs | undefined;
  /** The chat the page shows, as it last asked for its snapshot; onViewing hears of each. */
  viewed: string | undefined;
  onViewing: (chatId: string | undefined) => void = () => {};

  constructor(send: ClientOptions["send"], publicKey: Uint8Array) {
    this.client = new Client({ send, onEvent: (e, replaced) => this.log.push(e, replaced), publicKey });
    this.app.get("/api/auth", (c) => c.json({ signedIn: true }));
    this.app.post("/api/alive", (c) => c.json({ ok: true }));
    this.app.post("/api/logout", (c) => c.json({ ok: true }));
    this.app.use("/api/snapshot", async (c, next) => {
      this.viewed = c.req.query("chat") || undefined;
      this.onViewing(this.viewed);
      await next();
    });
    // A command of the session model's own (core/model.ts), answered with
    // the stream's position once done, as the other commands are.
    this.app.post("/api/sessions/:id/model", async (c) => {
      const body = (await c.req.json().catch(() => ({}))) as { command?: unknown; computer?: unknown };
      const r = await this.model(c.req.param("id"), body.command, body.computer);
      return c.json({ ...r, id: this.log.id(this.log.seq) });
    });
    sessionApi(this.app, { client: this.client, log: this.log, guard: () => async (_c, next) => next(), alive: () => () => true });
    for (const path of ["/api/hosts/*", "/api/devices/*", "/api/push", "/api/push/*"]) this.app.all(path, (c) => c.json({ ok: false, code: "UNSUPPORTED", message: NOT_HERE, error: NOT_HERE }, 501));
    this.app.all("/api/*", (c) => c.json({ error: "not found" }, 404));
  }

  onRelay(r: RelayView): void {
    this.client.onState(r);
  }

  /** The page's way to this server. */
  transport(): Transport {
    return {
      fetch: async (path, init) => this.app.fetch(new Request(new URL(path, location.origin), init)),
      events: (url) => new LocalEvents(async () => this.app.fetch(new Request(new URL(url, location.origin)))) as unknown as EventSource,
      imageUrl: (key) => this.imageUrl(key),
      upload: (id, f, o) => this.upload(id, f, o),
      readFile: (id, path, offset) => this.readFile(id, path, offset),
      child: {
        expand: async (id, childId, on) => (await this.child?.expand(id, childId, on)) ?? false,
        chat: (id, childId) => this.child?.chat(id, childId),
        older: async (id, childId) => (await this.child?.older(id, childId)) ?? false,
      },
    };
  }

  // An image of the chat, from the Client's store, as a blob URL made once.
  private imageUrl(key: string): string {
    const had = this.images.get(key);
    if (had) return had;
    const it = this.client.image(key);
    if (!it) return "";
    // Only an image type the prompt takes: a computer names the type, and a
    // blob URL is this page's origin, so anything else could run as it.
    const type = IMAGE_TYPES.includes(it.mimeType) ? it.mimeType : "application/octet-stream";
    const url = URL.createObjectURL(new Blob([it.data.slice()], { type }));
    this.images.set(key, url);
    return url;
  }

  dispose(): void {
    for (const url of this.images.values()) URL.revokeObjectURL(url);
    this.images.clear();
  }
}

type Handler = (e: MessageEvent) => void;

/**
 * An event stream read from a Response in the page, as EventSource reads
 * one from the network: messages with their IDs, named events, and, when
 * the stream ends, readyState CLOSED and an error, after which the live
 * layer asks again as it does of the network.
 */
class LocalEvents {
  static readonly CLOSED = 2;
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: Handler | null = null;
  onerror: (() => void) | null = null;
  private readonly named = new Map<string, Handler[]>();
  private reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  // Closed by the page, which then wants no error.
  private closed = false;

  constructor(open: () => Promise<Response>) {
    void this.run(open);
  }

  addEventListener(name: string, h: Handler): void {
    this.named.set(name, [...(this.named.get(name) ?? []), h]);
  }

  close(): void {
    this.closed = true;
    this.readyState = 2;
    void this.reader?.cancel().catch(() => {});
  }

  private async run(open: () => Promise<Response>): Promise<void> {
    try {
      const r = await open();
      if (this.closed) {
        // Closed before it opened: the stream, and its listener, go too.
        await r.body?.cancel().catch(() => {});
        return;
      }
      if (!r.ok || !r.body) throw new Error(`events: ${r.status}`);
      this.reader = r.body.getReader();
      this.readyState = 1;
      this.onopen?.();
      const text = new TextDecoder();
      let buf = "";
      for (;;) {
        const { done, value } = await this.reader.read();
        if (done || this.readyState === 2) break;
        buf += text.decode(value, { stream: true });
        let end: number;
        while ((end = buf.indexOf("\n\n")) >= 0) {
          this.dispatch(buf.slice(0, end));
          buf = buf.slice(end + 2);
        }
      }
    } catch {
      // Ended, as the network's would.
    }
    this.readyState = 2;
    if (!this.closed) this.onerror?.();
  }

  private dispatch(block: string): void {
    let id = "";
    let name = "";
    const data: string[] = [];
    for (const line of block.split("\n")) {
      if (line.startsWith(":")) continue;
      const at = line.indexOf(":");
      const field = at < 0 ? line : line.slice(0, at);
      const value = at < 0 ? "" : line.slice(at + 1).replace(/^ /, "");
      if (field === "id") id = value;
      else if (field === "event") name = value;
      else if (field === "data") data.push(value);
    }
    if (!data.length && !name) return;
    const e = new MessageEvent(name || "message", { data: data.join("\n"), lastEventId: id });
    if (name) for (const h of this.named.get(name) ?? []) h(e);
    else this.onmessage?.(e);
  }
}
