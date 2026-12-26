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

/** How long a session has to announce itself before its pane is read. */
export const WAIT_MS = 10_000;
/** How often a waiting pane is read again. */
export const READ_MS = 3_000;
/** How long after its pane opened a launch is given up on. */
export const GIVE_UP_MS = 15 * 60_000;
/** How long an ended or given-up launch stays shown. */
export const KEEP_MS = 60 * 60_000;
/** The most launches kept: the oldest ended ones go first. */
const MAX = 32;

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
  // Whether a session has announced the launch's ID.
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
}

export class PendingLaunches {
  private readonly launches = new Map<string, Entry>();
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (t: unknown) => void;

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
    if (!launchId || this.launches.has(launchId)) return;
    const e: Entry = { asked, pane, why: pane ? "" : why || "this launcher does not say which pane it opened", openedAt: this.now(), state: WAITING, screen: "", screenAt: 0, shown: false, reading: false };
    this.launches.set(launchId, e);
    this.trim();
    e.timer = this.setTimer(() => void this.tick(launchId), WAIT_MS);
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
    // What the keys did, soon.
    this.again(launchId, 500);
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

  /** Every timer stopped (pircd stopping). */
  close(): void {
    for (const e of this.launches.values()) this.stop(e);
  }

  private stop(e: Entry): void {
    if (e.timer !== undefined) this.clearTimer(e.timer);
    e.timer = undefined;
  }

  private again(launchId: string, ms: number): void {
    const e = this.launches.get(launchId);
    if (!e || e.state !== WAITING) return;
    this.stop(e);
    e.timer = this.setTimer(() => void this.tick(launchId), ms);
  }

  private async tick(launchId: string): Promise<void> {
    const e = this.launches.get(launchId);
    if (!e || e.state !== WAITING) return;
    e.timer = undefined;
    if (this.o.announced(launchId)) {
      this.launches.delete(launchId);
      if (e.shown) this.o.changed();
      return;
    }
    if (e.reading) return this.again(launchId, READ_MS);
    let changed = !e.shown;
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
            changed = true;
          }
          e.screenAt = this.now();
          if (seen.ended) e.state = ENDED;
        }
      } catch (err) {
        this.o.log?.(`launch ${launchId}: its pane was not read: ${(err as Error).message}`);
      } finally {
        e.reading = false;
      }
      if (this.launches.get(launchId) !== e) return;
      // Announced while the pane was read.
      if (this.o.announced(launchId)) {
        this.launches.delete(launchId);
        this.o.changed();
        return;
      }
      if (e.state === ENDED) changed = true;
    }
    if (e.state === WAITING && this.now() - e.openedAt >= GIVE_UP_MS) {
      e.state = GAVE_UP;
      changed = true;
    }
    if (e.state === WAITING) this.again(launchId, READ_MS);
    else if (e.state === GAVE_UP || e.state === ENDED) this.o.log?.(`launch ${launchId}: ${e.state === ENDED ? "its agent ended before its session announced itself" : "no session announced itself; stopped watching its pane"}`);
    if (changed) this.o.changed();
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
