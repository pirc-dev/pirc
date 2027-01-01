// Launches whose session has not announced itself (computer.proto,
// PendingLaunch). An agent can stop at startup before its plugins load, at
// a question in its terminal: a folder to trust, a sign-in, an update. For
// each launch, resume or restart that opened a pane, pircd waits a few
// seconds for the session to announce the launch's ID; until it does, it
// reads that pane's screen every few seconds for clients, and types their
// answers into it. Only that pane, by its exact ID: nothing else is read
// or sent keys, and nothing is stopped.
import { create } from "@bufbuild/protobuf";
import { PendingLaunchSchema, type PendingLaunch } from "@pirc/protocol/v2";

import { typable, type Key, type Pane } from "../pane.ts";

/**
 * How long a session has to announce itself before its pane is first read
 * and the launch listed. Clients hold a WAITING launch younger than 10 s
 * back from their lists, except where it was launched, so an ordinary start
 * shows no card.
 */
export const WAIT_MS = 2_000;
/** How often a waiting pane is read again. */
export const READ_MS = 3_000;
/** How long after its pane opened a launch is given up on. */
export const GIVE_UP_MS = 15 * 60_000;
/** How long an ended or given-up launch stays shown. */
export const KEEP_MS = 60 * 60_000;
/** The most launches kept: the oldest ended ones go first. */
const MAX = 32;
/** The most launch IDs remembered as announced. */
const ANNOUNCED_MAX = 1024;
/** How soon a pane is read again after keys. */
export const AFTER_KEYS_MS = 500;

export const WAITING = 1;
export const ENDED = 2;
export const GAVE_UP = 3;

/** What a launch was asked for, as clients see it. */
export interface Asked {
  agent: string;
  folder: string;
  name: string;
}

export interface PendingOptions {
  // Whether a session announces the launch's ID now; announcedId() says
  // so as it happens.
  announced: (launchId: string) => boolean;
  // What clients see of the computer changed.
  changed: () => void;
  log?: (line: string) => void;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
}

interface Entry {
  asked: Asked;
  pane?: Pane;
  why: string;
  openedAt: number;
  state: number;
  screen: string;
  screenAt: number;
  // Shown to clients: past the first wait, and not yet announced.
  shown: boolean;
  timer?: unknown;
  reading: boolean;
  // Keys came while the pane was read: read it again soon after.
  soon: boolean;
}

export class PendingLaunches {
  private readonly launches = new Map<string, Entry>();
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (t: unknown) => void;
  // Launch IDs a session has announced: once announced, a launch is done
  // with, even when the session later drops its ID (a new conversation).
  private readonly announcedIds = new Set<string>();
  private closed = false;
  // Clients told of a screen's change, when last; and the telling put off.
  private toldAt = 0;
  private toldTimer?: unknown;

  constructor(private readonly o: PendingOptions) {
    this.now = o.now ?? Date.now;
    this.setTimer = o.setTimer ?? ((fn, ms) => setTimeout(fn, ms).unref());
    this.clearTimer = o.clearTimer ?? ((t) => clearTimeout(t as NodeJS.Timeout));
  }

  /**
   * A launch opened `pane` (undefined where the launcher gives none: its
   * screen then cannot be read, `why`); watched until its session
   * announces itself.
   */
  opened(launchId: string, asked: Asked, pane: Pane | undefined, why = ""): void {
    if (!launchId || this.closed || this.launches.has(launchId) || this.isAnnounced(launchId)) return;
    const e: Entry = { asked, pane, why: pane ? "" : why || "this launcher does not say which pane it opened", openedAt: this.now(), state: WAITING, screen: "", screenAt: 0, shown: false, reading: false, soon: false };
    this.launches.set(launchId, e);
    this.trim();
    e.timer = this.setTimer(() => void this.tick(launchId), WAIT_MS);
  }

  /** A session announced the launch's ID: its card goes at once, for good. */
  announcedId(launchId: string): void {
    if (!launchId) return;
    this.remember(launchId);
    const e = this.launches.get(launchId);
    if (!e) return;
    this.stop(e);
    this.launches.delete(launchId);
    if (e.shown) this.o.changed();
  }

  private remember(launchId: string): void {
    this.announcedIds.add(launchId);
    if (this.announcedIds.size > ANNOUNCED_MAX) this.announcedIds.delete(this.announcedIds.values().next().value!);
  }

  private isAnnounced(launchId: string): boolean {
    if (this.announcedIds.has(launchId)) return true;
    if (!this.o.announced(launchId)) return false;
    this.remember(launchId);
    return true;
  }

  /** The launches shown to clients, oldest first. */
  list(): PendingLaunch[] {
    const old = this.now() - KEEP_MS;
    const out: PendingLaunch[] = [];
    for (const [id, e] of this.launches) {
      if (e.state !== WAITING && Math.max(e.screenAt, e.openedAt) < old) {
        this.launches.delete(id);
        continue;
      }
      if (!e.shown) continue;
      out.push(create(PendingLaunchSchema, { launchId: id, agent: e.asked.agent, folder: e.asked.folder, name: e.asked.name, state: e.state, screen: e.screen, openedAt: BigInt(e.openedAt), screenAt: BigInt(e.screenAt), why: e.why }));
    }
    return out;
  }

  /** Keys for a waiting launch's pane; why not, in words for the person. */
  async answer(launchId: string, a: { key?: Key; text?: string; enter?: boolean }): Promise<string | undefined> {
    if (this.isAnnounced(launchId)) {
      this.announcedId(launchId);
      return "its session has started: answer it there";
    }
    const e = this.launches.get(launchId);
    if (!e || !e.shown) return "no launch waits under that ID";
    if (e.state !== WAITING) return e.state === ENDED ? "the agent has ended" : "PiRC stopped waiting for this launch";
    if (!e.pane) return e.why;
    try {
      if (a.key) await e.pane.key(a.key);
      else if (a.text !== undefined) {
        if (!typable(a.text)) return "the text must be printable, without line breaks, at most 1,000 characters";
        await e.pane.text(a.text, !!a.enter);
      } else return "no key or text";
    } catch (err) {
      return `the keys were not sent: ${(err as Error).message}`;
    }
    // What the keys did, soon: after the read under way, if one is.
    if (e.reading) e.soon = true;
    else this.again(launchId, AFTER_KEYS_MS);
    return undefined;
  }

  /** A launch no longer shown. */
  forget(launchId: string): void {
    const e = this.launches.get(launchId);
    if (!e) return;
    this.stop(e);
    this.launches.delete(launchId);
    if (e.shown) this.o.changed();
  }

  /** Every timer stopped, and none set again (pircd stopping). */
  close(): void {
    this.closed = true;
    for (const e of this.launches.values()) this.stop(e);
    if (this.toldTimer !== undefined) this.clearTimer(this.toldTimer);
    this.toldTimer = undefined;
  }

  private stop(e: Entry): void {
    if (e.timer !== undefined) this.clearTimer(e.timer);
    e.timer = undefined;
  }

  private again(launchId: string, ms: number): void {
    const e = this.launches.get(launchId);
    if (!e || e.state !== WAITING || this.closed) return;
    this.stop(e);
    e.timer = this.setTimer(() => void this.tick(launchId), ms);
  }

  // Clients told that a screen changed: at most once per READ_MS, however
  // many launches wait.
  private screenChanged(): void {
    if (this.toldTimer !== undefined || this.closed) return;
    const wait = this.toldAt + READ_MS - this.now();
    if (wait <= 0) {
      this.toldAt = this.now();
      this.o.changed();
      return;
    }
    this.toldTimer = this.setTimer(() => {
      this.toldTimer = undefined;
      if (this.closed) return;
      this.toldAt = this.now();
      this.o.changed();
    }, wait);
  }

  private async tick(launchId: string): Promise<void> {
    const e = this.launches.get(launchId);
    if (!e || e.state !== WAITING || this.closed) return;
    e.timer = undefined;
    if (this.isAnnounced(launchId)) return this.announcedId(launchId);
    if (e.reading) {
      e.soon = true;
      return;
    }
    // A change clients must hear of now, or only a screen's.
    let changed = !e.shown;
    let screen = false;
    e.shown = true;
    if (e.pane) {
      e.reading = true;
      try {
        const seen = await e.pane.read();
        if (!seen) {
          e.state = ENDED;
        } else {
          if (seen.screen !== e.screen) {
            e.screen = seen.screen;
            screen = true;
          }
          e.screenAt = this.now();
          if (seen.ended) e.state = ENDED;
        }
      } catch (err) {
        this.o.log?.(`launch ${launchId}: its pane was not read: ${(err as Error).message}`);
      } finally {
        e.reading = false;
      }
      if (this.launches.get(launchId) !== e || this.closed) return;
      // Announced while the pane was read.
      if (this.isAnnounced(launchId)) return this.announcedId(launchId);
      if (e.state === ENDED) changed = true;
    }
    if (e.state === WAITING && this.now() - e.openedAt >= GIVE_UP_MS) {
      e.state = GAVE_UP;
      changed = true;
    }
    const soon = e.soon;
    e.soon = false;
    if (e.state === WAITING) this.again(launchId, soon ? AFTER_KEYS_MS : READ_MS);
    else if (e.state === GAVE_UP || e.state === ENDED) this.o.log?.(`launch ${launchId}: ${e.state === ENDED ? "its agent ended before its session announced itself" : "no session announced itself; stopped watching its pane"}`);
    if (changed) {
      this.toldAt = this.now();
      this.o.changed();
    } else if (screen) this.screenChanged();
  }

  // The oldest launches no longer waiting go first, past the most kept.
  private trim(): void {
    if (this.launches.size <= MAX) return;
    for (const [id, e] of this.launches) {
      if (this.launches.size <= MAX) return;
      if (e.state !== WAITING) this.launches.delete(id);
    }
    for (const [id, e] of this.launches) {
      if (this.launches.size <= MAX) return;
      this.stop(e);
      this.launches.delete(id);
    }
  }
}
