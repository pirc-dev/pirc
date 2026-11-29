// The web app's HTTP server (docs/web.md, sections 2 and 3): the page, the
// passkey sign-in, and for a signed-in page the snapshot, the event stream
// and the commands. Every request is checked for its Host and, where the
// browser says, its origin; everything under /api but signing in needs a
// live session.
import { getConnInfo } from "@hono/node-server/conninfo";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono, type Context, type MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { compress } from "hono/compress";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";

import type { Client } from "../core/client.ts";
import { FILES_BYTES_MAX, IMAGE_BYTES_MAX, IMAGES_MAX } from "../core/api.ts";
import { Auth, AuthError } from "./auth.ts";
import type { Notifier } from "./notify.ts";
import { clientAddr, type Proxies } from "./proxy.ts";
import { badSubscription, type PushStore, type Subscription } from "./push.ts";
import { HEARTBEAT_MS, sessionApi, str } from "./sessions-api.ts";
import { Watchers, type EventLog } from "./stream.ts";

// Attempts at pairing or signing in, per address and minute.
const ATTEMPTS_PER_MINUTE = 20;
// Request bodies: a passkey's response is a few kilobytes; a prompt can be
// longer. Larger ones are refused before they are read in full.
const SIGN_IN_BODY = 64 << 10;
const COMMAND_BODY = 1 << 20;
// A prompt with its images and files, base64.
const PROMPT_BODY = COMMAND_BODY + Math.ceil(((IMAGES_MAX * IMAGE_BYTES_MAX + FILES_BYTES_MAX) * 4) / 3) + (64 << 10);

export interface AppOptions {
  auth: Auth;
  client: Client;
  log: EventLog;
  // The built page; none serves the API only (tests).
  pageDir?: string;
  logLine?: (msg: string) => void;
  heartbeatMs?: number;
  // The chats pages are showing, counted from their event streams.
  watchers?: Watchers;
  // Notifications; none leaves the push API out.
  push?: { store: PushStore; notifier: Notifier };
  // The relay's URL as this server reaches it, given with a token for a
  // new device.
  relay?: string;
  // The proxies in front, whose X-Forwarded-For is believed (proxy.ts).
  trustedProxies?: Proxies;
}

const CSP = [
  "default-src 'self'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
  "img-src 'self' data:",
  "object-src 'none'",
].join("; ");

class Limiter {
  private hits = new Map<string, number[]>();
  allow(key: string, now = Date.now()): boolean {
    // Forget addresses quiet for a minute.
    if (this.hits.size > 1000) for (const [k, v] of this.hits) if (v.every((t) => now - t >= 60_000)) this.hits.delete(k);
    const recent = (this.hits.get(key) ?? []).filter((t) => now - t < 60_000);
    if (recent.length >= ATTEMPTS_PER_MINUTE) {
      this.hits.set(key, recent);
      return false;
    }
    recent.push(now);
    this.hits.set(key, recent);
    return true;
  }
}

export function createApp(o: AppOptions): Hono {
  const app = new Hono();
  const origin = new URL(o.auth.rp.origin);
  const secure = origin.protocol === "https:";
  // __Host- makes the browser refuse the cookie unless it is Secure, for
  // this host only and for every path; plain http is for local testing.
  const COOKIE = secure ? "__Host-pirc-session" : "pirc-session";
  const limiter = new Limiter();
  const heartbeat = o.heartbeatMs ?? HEARTBEAT_MS;
  const watchers = o.watchers ?? new Watchers();

  // The client's address, behind trusted proxies the one they saw: what
  // the sign-in limit counts by, and the logs show.
  const remote = (c: Context) => {
    let peer: string | undefined;
    try {
      peer = getConnInfo(c).remote.address;
    } catch {
      peer = undefined;
    }
    return clientAddr(peer, c.req.header("x-forwarded-for"), o.trustedProxies);
  };

  // Every request: our own host name (a page on another site resolving its
  // name to this address must not reach us), not sent from another site,
  // except for opening the page itself from a link elsewhere.
  app.use("*", async (c, next) => {
    const host = c.req.header("host") ?? new URL(c.req.url).host;
    if (host !== origin.host) return c.text("wrong host\n", 421);
    const site = c.req.header("sec-fetch-site");
    const opening = c.req.method === "GET" && !c.req.path.startsWith("/api/") &&
      c.req.header("sec-fetch-mode") === "navigate" && c.req.header("sec-fetch-dest") === "document";
    if (site && site !== "same-origin" && site !== "none" && !opening) return c.text("cross-site requests are refused\n", 403);
    const from = c.req.header("origin");
    if (from && from !== origin.origin) return c.text("wrong origin\n", 403);
    if (c.req.method !== "GET" && c.req.method !== "HEAD" && from !== origin.origin) return c.text("origin required\n", 403);
    await next();
    c.header("Content-Security-Policy", CSP);
    c.header("X-Content-Type-Options", "nosniff");
    c.header("Referrer-Policy", "no-referrer");
    if (secure) c.header("Strict-Transport-Security", "max-age=31536000");
    // An image is named by its content, so it never changes.
    if (!c.req.path.startsWith("/api/images/")) c.header("Cache-Control", c.req.path.startsWith("/assets/") ? "public, max-age=31536000, immutable" : "no-store");
  });

  const tooLarge = (c: Context) => c.json({ error: "request too large" }, 413);
  app.use("/api/pair/*", bodyLimit({ maxSize: SIGN_IN_BODY, onError: tooLarge }));
  app.use("/api/login/*", bodyLimit({ maxSize: SIGN_IN_BODY, onError: tooLarge }));
  // A prompt may carry images; nothing else needs more than COMMAND_BODY.
  const promptLimit = bodyLimit({ maxSize: PROMPT_BODY, onError: tooLarge });
  const commandLimit = bodyLimit({ maxSize: COMMAND_BODY, onError: tooLarge });
  app.use("/api/*", (c, next) => (/^\/api\/sessions\/[^/]+\/prompt$/.test(c.req.path) ? promptLimit : commandLimit)(c, next));
  // A chat's items are JSON of a few hundred kilobytes: compressed, for a
  // phone on a slow network. Not the event stream, which compressing would
  // hold back.
  app.use("/api/snapshot", compress());
  app.use("/api/chat/*", compress());

  const startSession = (c: Context, secret: string) => {
    setCookie(c, COOKIE, secret, { httpOnly: true, secure, sameSite: "Strict", path: "/" });
  };

  const json = async <T>(c: Context): Promise<T | undefined> => {
    try {
      return (await c.req.json()) as T;
    } catch {
      return undefined;
    }
  };

  const fail = (c: Context, e: unknown) => {
    if (e instanceof AuthError) return c.json({ error: e.message }, 403);
    o.logLine?.(`sign-in: ${(e as Error).message}`);
    return c.json({ error: (e as Error).message || "the passkey could not be verified" }, 400);
  };

  const limited: MiddlewareHandler = async (c, next) => {
    if (!limiter.allow(remote(c))) {
      o.logLine?.(`sign-in attempts from ${remote(c)} limited`);
      return c.json({ error: "too many attempts; wait a minute" }, 429);
    }
    await next();
  };

  // --- Signing in ------------------------------------------------------------------

  app.get("/api/auth", (c) => c.json({ signedIn: o.auth.session(getCookie(c, COOKIE), false) !== undefined }));

  app.post("/api/pair/options", limited, async (c) => {
    const body = await json<{ token?: string }>(c);
    if (!body?.token) return c.json({ error: "no pairing token" }, 400);
    try {
      return c.json(await o.auth.registrationOptions(body.token));
    } catch (e) {
      return fail(c, e);
    }
  });

  app.post("/api/pair/verify", limited, async (c) => {
    const body = await json<{ response?: unknown }>(c);
    if (!body?.response) return c.json({ error: "no passkey" }, 400);
    try {
      startSession(c, await o.auth.register(body.response as never));
      o.logLine?.(`passkey added from ${remote(c)}`);
      return c.json({ ok: true });
    } catch (e) {
      return fail(c, e);
    }
  });

  app.post("/api/login/options", limited, async (c) => c.json(await o.auth.authenticationOptions()));

  app.post("/api/login/verify", limited, async (c) => {
    const body = await json<{ response?: unknown }>(c);
    if (!body?.response) return c.json({ error: "no passkey" }, 400);
    try {
      startSession(c, await o.auth.authenticate(body.response as never));
      return c.json({ ok: true });
    } catch (e) {
      return fail(c, e);
    }
  });

  app.post("/api/logout", (c) => {
    o.auth.endSession(getCookie(c, COOKIE));
    deleteCookie(c, COOKIE, { path: "/", secure });
    return c.json({ ok: true });
  });

  // --- Signed in -------------------------------------------------------------------

  // Everything below needs a live session. Only what the person does keeps
  // it alive: the event stream and the snapshots a page loads by itself do
  // not, so a page left open still asks for the passkey after 30 minutes.
  const signedIn = (touch: boolean): MiddlewareHandler => async (c, next) => {
    if (!o.auth.session(getCookie(c, COOKIE), touch)) return c.json({ error: "signed out" }, 401);
    await next();
  };

  app.post("/api/alive", signedIn(true), (c) => c.json({ ok: true }));

  sessionApi(app, {
    client: o.client,
    log: o.log,
    watchers,
    heartbeatMs: heartbeat,
    guard: signedIn,
    // Checked before every batch of events, not only when idle: a revoked
    // or lapsed sign-in must stop a busy session's events at once.
    alive: (c) => {
      const secret = getCookie(c, COOKIE);
      return () => o.auth.session(secret, false) !== undefined;
    },
  });

  // Hosts asking to join (core/api.ts): approving or rejecting one, by
  // its key; answered like a command.
  for (const approve of [true, false]) {
    app.post(`/api/hosts/${approve ? "approve" : "reject"}`, signedIn(true), async (ctx) => {
      const body = (await json<Record<string, unknown>>(ctx)) ?? {};
      const key = str(body.key);
      const label = approve ? str(body.label)?.trim() ?? "" : "";
      if (!key) return ctx.json({ ok: false, code: "INVALID", message: "a host's key is needed", id: o.log.id(o.log.seq) }, 400);
      const r = await o.client.decide(key, approve, label);
      if (r.ok) o.logLine?.(`host ${key} ${approve ? "approved" : "rejected"} from ${remote(ctx)}`);
      return ctx.json({ ...r, id: o.log.id(o.log.seq) });
    });
  }

  // A registered device renamed (core/api.ts), by its key; answered like a
  // command.
  app.post("/api/devices/rename", signedIn(true), async (ctx) => {
    const body = (await json<Record<string, unknown>>(ctx)) ?? {};
    const key = str(body.key);
    const label = str(body.label)?.trim() ?? "";
    if (!key || !label) return ctx.json({ ok: false, code: "INVALID", message: "a key and a name are needed", id: o.log.id(o.log.seq) }, 400);
    const r = await o.client.rename(key, label);
    if (r.ok) o.logLine?.(`device ${key} renamed to ${JSON.stringify(label)} from ${remote(ctx)}`);
    return ctx.json({ ...r, id: o.log.id(o.log.seq) });
  });

  // A registered device removed (core/api.ts), by its key; answered like a
  // command.
  app.post("/api/devices/remove", signedIn(true), async (ctx) => {
    const body = (await json<Record<string, unknown>>(ctx)) ?? {};
    const key = str(body.key);
    if (!key) return ctx.json({ ok: false, code: "INVALID", message: "a key is needed", id: o.log.id(o.log.seq) }, 400);
    const r = await o.client.remove(key);
    if (r.ok) o.logLine?.(`device ${key} removed from ${remote(ctx)}`);
    return ctx.json({ ...r, id: o.log.id(o.log.seq) });
  });

  // A token for a new device (core/api.ts), passed on and not kept: the
  // log has its role and label only.
  app.post("/api/devices/invite", signedIn(true), async (ctx) => {
    const body = (await json<Record<string, unknown>>(ctx)) ?? {};
    const role = body.role === "host" || body.role === "client" ? body.role : undefined;
    const label = str(body.label)?.trim() ?? "";
    const id = () => o.log.id(o.log.seq);
    if (!role) return ctx.json({ ok: false, code: "INVALID", message: "a role is needed: host or client", id: id() }, 400);
    if (!o.relay) return ctx.json({ ok: false, code: "INVALID", message: "this server has no relay URL to give", id: id() }, 400);
    const r = await o.client.issueToken(role, label);
    if (!r.ok) return ctx.json({ ...r, id: id() });
    o.logLine?.(`${role} token issued${label ? ` for ${JSON.stringify(label)}` : ""} from ${remote(ctx)}`);
    return ctx.json({ ...r, relay: o.relay, id: id() });
  });

  // Notifications (docs/web.md, section 6): the key a browser subscribes
  // with, its subscription kept for the passkey signed in, and a test
  // notification to it alone.
  if (o.push) {
    const push = o.push;
    app.get("/api/push", signedIn(false), (c) => c.json({ publicKey: push.store.publicKey() }));
    app.post("/api/push/subscribe", signedIn(true), async (c) => {
      const body = (await json<{ subscription?: unknown }>(c)) ?? {};
      const bad = badSubscription(body.subscription, !secure);
      if (bad) return c.json({ ok: false, message: bad }, 400);
      const session = o.auth.session(getCookie(c, COOKIE), false)!;
      push.store.add(body.subscription as Subscription, session.passkeyId);
      return c.json({ ok: true });
    });
    app.post("/api/push/unsubscribe", signedIn(true), async (c) => {
      const endpoint = str((await json<{ endpoint?: unknown }>(c))?.endpoint);
      if (endpoint) push.store.remove(endpoint);
      return c.json({ ok: true });
    });
    app.post("/api/push/test", signedIn(true), async (c) => {
      const endpoint = str((await json<{ endpoint?: unknown }>(c))?.endpoint);
      const sub = push.store.subscriptions().find((x) => x.endpoint === endpoint);
      if (!sub) return c.json({ ok: false, message: "this browser is not subscribed" }, 400);
      const sent = await push.notifier.to(sub, { title: "PiRC", body: "Notifications are on: a session that finishes its turn will say so here.", url: "/", tag: "test" });
      return c.json(sent === "sent" ? { ok: true } : { ok: false, message: sent });
    });
  }

    app.all("/api/*", (c) => c.json({ error: "not found" }, 404));

  // --- The page ---------------------------------------------------------------------

  if (o.pageDir) {
    app.use("/*", serveStatic({ root: o.pageDir }));
    // Any other path is the page's own: it routes in the browser.
    app.get("*", serveStatic({ root: o.pageDir, path: "index.html" }));
  }
  return app;
}
