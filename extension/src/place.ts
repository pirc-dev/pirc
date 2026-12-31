// Where pi runs: the Rex session and tab, the herdr workspace and tab, or
// the tmux session and window it is in, or a place another pi extension
// gives through the
// pirc:place event (docs/design.md, section 4). Checked on activity (the
// session starting, a prompt, a turn, a reconnect, a client's request), at
// once when Rex says a session or tab changed, and every so often besides.
import { create } from "@bufbuild/protobuf";

import { PlaceSchema, type Place } from "@pirc/protocol";
import { cutUtf8 } from "@pirc/relay-client";

import type { RexAt } from "./rex.ts";
import { nearestFirst } from "./terminals/index.ts";
// The longest name kept (session.proto, Place).
const MAX_NAME = 128;

// What another extension may emit on pirc:place. Any field may be left
// out; an object with none shows nothing; null hands back to detection.
export interface PlaceGiven {
  kind?: string;
  group?: string;
  groupNumber?: number;
  window?: string;
  windowNumber?: number;
  pane?: string;
  display?: string;
}

export const PLACE_EVENT = "pirc:place";

function cut(s: unknown): string {
  return typeof s === "string" ? cutUtf8(s.trim(), MAX_NAME) : "";
}

function num(n: unknown): number | undefined {
  return typeof n === "number" && Number.isInteger(n) && n >= 0 && n < 2 ** 32 ? n : undefined;
}

/** A place from what a program or an extension gives, its names cut to length; undefined with none. */
export function placeOf(p: PlaceGiven): Place | undefined {
  const v = {
    kind: cut(p.kind),
    group: cut(p.group),
    window: cut(p.window),
    pane: cut(p.pane),
    display: cut(p.display),
    groupNumber: num(p.groupNumber),
    windowNumber: num(p.windowNumber),
  };
  if (!v.group && !v.window && !v.pane && !v.display) return undefined;
  return create(PlaceSchema, v);
}

// A pirc:place event's data as a place: undefined to show nothing, null to
// hand back to detection, or an error for anything else.
export function parseGiven(data: unknown): Place | undefined | null {
  if (data === null) return null;
  if (typeof data !== "object" || Array.isArray(data)) throw new Error("pirc:place takes an object, or null");
  return placeOf(data as PlaceGiven);
}

export { run } from "./terminals/terminal.ts";
export { tmuxPlace } from "./terminals/tmux.ts";
export { herdrPane, herdrPlace, herdrSession } from "./terminals/herdr.ts";
export { rexFollow, rexMoved, rexPlace } from "./terminals/rex.ts";

// A terminal's place as session info gives it.
export function placeInfo(p: Place | undefined) {
  return p ? { kind: p.kind, group: p.group, groupNumber: p.groupNumber, window: p.window, windowNumber: p.windowNumber, pane: p.pane, display: p.display } : undefined;
}

// What the environment says (of the process pid, which runs in it), the
// nearest program first (terminals/index.ts); seen is told what was found
// of Rex, whose block counts only while it runs pid (rex.ts, rexHere).
export async function detectPlace(env: NodeJS.ProcessEnv = process.env, seen?: (rex: RexAt | undefined) => void, pid = process.pid): Promise<Place | undefined> {
  for (const t of nearestFirst()) {
    const found = await t.locate(env, pid);
    if (t.kind === "rex") seen?.(found?.at as RexAt | undefined);
    if (found?.place) return found.place;
  }
  return undefined;
}

/**
 * Follows a multiplexer for the place found: moved asks for a check, ended
 * says it stopped following. Returns how to stop, or undefined when it
 * cannot follow that place.
 */
export type PlaceFollow = (p: Place, moved: () => void, ended: () => void) => (() => void) | undefined;

/** Follows the program a place is in, where it tells of changes (Rex). */
export function placeFollow(env: NodeJS.ProcessEnv = process.env): PlaceFollow {
  return (p, moved, ended) => nearestFirst().find((t) => t.kind === p.kind)?.follow?.(env)(p, moved, ended);
}

export interface PlaceWatch {
  follow?: PlaceFollow;
  // How often the place is checked: while not followed, and while followed.
  pollMs?: number;
  followedPollMs?: number;
}

// Checked this often with nothing to follow (tmux, herdr), and beside Rex's
// events, in case one was missed.
export const PLACE_POLL_MS = 15_000;
export const PLACE_FOLLOWED_POLL_MS = 120_000;
// Events in a burst (a move is several) make one check.
const MOVED_SETTLE_MS = 200;

// The process's place, kept up to date on activity and, once watched, on
// the multiplexer's changes and a timer.
export class PlaceTracker {
  private detected: Place | undefined;
  // Given by another extension: replaces detection until null hands back.
  private given: { place: Place | undefined } | undefined;
  private checking: Promise<void> | undefined;
  private again = false;
  private watching: PlaceWatch | undefined;
  private timer: NodeJS.Timeout | undefined;
  private settle: NodeJS.Timeout | undefined;
  private unfollow: (() => void) | undefined;
  private readonly listeners: (() => void)[] = [];

  constructor(
    private readonly onChange: () => void,
    private readonly onError: (e: unknown) => void,
    private readonly detect: () => Promise<Place | undefined> = () => detectPlace(),
  ) {}

  get current(): Place | undefined {
    return this.given ? this.given.place : this.detected;
  }

  /** Also told of each change, after onChange. */
  listen(fn: () => void): void {
    this.listeners.push(fn);
  }

  private changed(): void {
    this.onChange();
    for (const fn of this.listeners) fn();
  }

  /** Checks now, then on the multiplexer's changes and every so often, until stop. */
  watch(w: PlaceWatch = {}): void {
    if (this.watching) return;
    this.watching = w;
    this.arm();
    void this.refresh();
  }

  stop(): void {
    this.watching = undefined;
    clearInterval(this.timer);
    clearTimeout(this.settle);
    this.timer = this.settle = undefined;
    const u = this.unfollow;
    this.unfollow = undefined;
    u?.();
  }

  private arm(): void {
    clearInterval(this.timer);
    const w = this.watching;
    if (!w) return;
    const ms = this.unfollow ? (w.followedPollMs ?? PLACE_FOLLOWED_POLL_MS) : (w.pollMs ?? PLACE_POLL_MS);
    this.timer = setInterval(() => void this.refresh(), ms);
    this.timer.unref?.();
  }

  private readonly moved = (): void => {
    if (this.settle || !this.watching) return;
    this.settle = setTimeout(() => {
      this.settle = undefined;
      void this.refresh();
    }, MOVED_SETTLE_MS);
    this.settle.unref?.();
  };

  // Following starts once a place it can follow is found; one that ends
  // is started again by a later check.
  private follow(p: Place | undefined): void {
    const f = this.watching?.follow;
    if (!f || this.unfollow || !p) return;
    const me: { stop?: () => void; ended?: boolean } = {};
    me.stop = f(p, this.moved, () => {
      me.ended = true;
      if (!me.stop || this.unfollow !== me.stop) return;
      this.unfollow = undefined;
      this.arm();
    });
    if (!me.stop || me.ended) return;
    this.unfollow = me.stop;
    this.arm();
  }

  // From the pirc:place event.
  give(data: unknown): void {
    const before = key(this.current);
    const p = parseGiven(data);
    this.given = p === null ? undefined : { place: p };
    // Handing back shows what was detected last at once, then checks it.
    if (key(this.current) !== before) this.changed();
    if (p === null) void this.refresh();
  }

  // Checks again; concurrent calls share one check, and a call during one
  // runs another after it.
  refresh(): Promise<void> {
    if (this.given) return Promise.resolve();
    if (this.checking) {
      this.again = true;
      return this.checking;
    }
    this.checking = (async () => {
      do {
        this.again = false;
        let p: Place | undefined;
        try {
          p = await this.detect();
        } catch (e) {
          // A multiplexer gone, or slow: keep what was known.
          this.onError(e);
          continue;
        }
        if (this.given) return;
        this.follow(p);
        if (key(p) !== key(this.detected)) {
          this.detected = p;
          this.changed();
        }
      } while (this.again);
    })().finally(() => (this.checking = undefined));
    return this.checking;
  }
}

function key(p: Place | undefined): string {
  return p ? JSON.stringify([p.kind, p.group, p.groupNumber, p.window, p.windowNumber, p.pane, p.display]) : "";
}
