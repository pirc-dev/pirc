// `/pirc join` (docs/e2e.md, section 6): this computer joins a hosted
// account as a computer, with keys made fresh for it, by the new device's
// side of a join that every device shares (relay-client/join.ts); and the
// code's QR, drawn for the terminal.
import type { E2e } from "@pirc/e2e";
import type { Noise, SodiumStaticKey } from "@pirc/e2e/noise";
import type { OpenSocket } from "@pirc/relay-client/hosted";
import { DeviceJoin } from "@pirc/relay-client/join";
import { encode } from "uqr";

import { keysOf, newSecrets, selfDevice, type AccountInfo, type Secrets } from "./account.ts";

export { JOIN_MS } from "@pirc/relay-client/join";

export interface Joined {
  secrets: Secrets;
  info: AccountInfo;
  lists: { counter: bigint; bytes: Uint8Array }[];
  phoneName: string;
}

export interface JoinDeps {
  origin: string;
  e2e: E2e;
  noise: Noise;
  open: OpenSocket;
  random(n: number): Uint8Array;
  log(msg: string): void;
  /** For tests: how long the code works, JOIN_MS otherwise. */
  joinMs?: number;
  /** The wall clock in milliseconds, Date.now by default. */
  now?(): number;
  /** The wait asked of the relay; a phone pairing with it (DeviceJoinOptions). */
  onWaiting?(): void;
  onPaired?(): void;
}

/** One join of this computer, as a computer, with keys made fresh for it. */
export class ComputerJoin {
  readonly text: string;
  readonly lookup: string;
  private readonly secrets = newSecrets();
  private readonly staticKey: SodiumStaticKey;
  private readonly join: DeviceJoin;

  constructor(private readonly d: JoinDeps) {
    const keys = keysOf(this.secrets, (s) => {
      const k = d.noise.staticKey(s);
      const p = k.publicKey;
      k.dispose();
      return p;
    });
    this.staticKey = d.noise.staticKey(this.secrets.channel);
    this.join = new DeviceJoin({ ...d, self: selfDevice(keys), staticKey: this.staticKey, sign: async (m) => keys.sign(m) });
    this.text = this.join.text;
    this.lookup = this.join.lookup;
  }

  /** Waits under the lookup; the code works for ten minutes. */
  async start(): Promise<Joined> {
    try {
      const j = await this.join.start();
      return { secrets: this.secrets, info: { accountId: j.accountId, phoneKey: j.phoneKey, origin: this.d.origin }, lists: j.lists, phoneName: j.phoneName };
    } catch (e) {
      throw new Error((e as Error).message.replace("start the join again", "run /pirc join again"));
    } finally {
      this.staticKey.dispose();
    }
  }

  cancel(): void {
    this.join.cancel();
  }
}

// Dark on light whatever the terminal's colours, from the 256-colour
// palette's fixed cube, as pirc-relay's codes are drawn.
const QR_COLOURS = "\x1b[38;5;16;48;5;231m";
const QR_RESET = "\x1b[0m";

/** The text as a QR code, two rows of modules to a line in half blocks, with the standard's quiet zone. */
export function qrLines(text: string): string[] {
  const { data } = encode(text, { ecc: "M", border: 4 });
  const lines: string[] = [];
  for (let y = 0; y < data.length; y += 2) {
    let line = "";
    for (let x = 0; x < data.length; x++) {
      const top = data[y][x];
      const bottom = y + 1 < data.length && data[y + 1][x];
      line += top && bottom ? "█" : top ? "▀" : bottom ? "▄" : " ";
    }
    lines.push(QR_COLOURS + line + QR_RESET);
  }
  return lines;
}

const visible = (line: string) => line.replace(/\x1b\[[0-9;]*m/g, "").length;

// Words to lines of at most `width`, a word longer than that cut.
export function wrap(text: string, width: number): string[] {
  const lines: string[] = [];
  let line = "";
  for (let word of text.split(" ").filter(Boolean)) {
    if (line && line.length + 1 + word.length <= width) {
      line += ` ${word}`;
      continue;
    }
    if (line) lines.push(line);
    while (word.length > width) {
      lines.push(word.slice(0, width));
      word = word.slice(width);
    }
    line = word;
  }
  if (line || !lines.length) lines.push(line);
  return lines;
}

/**
 * /pirc join's widget, drawn rather than given as lines: pi cuts a widget
 * of lines at ten, which leaves the QR code unscannable. The text wraps to
 * the terminal, a space in from its edge as pi sets text; the QR code is
 * drawn whole, or left out, saying so, where it does not fit across.
 */
export function joinWidget(text: string[], qr: string[]): () => { render(width: number): string[]; invalidate(): void } {
  const qrWidth = Math.max(0, ...qr.map(visible));
  return () => ({
    render(width: number): string[] {
      const inner = Math.max(1, width - 1);
      const words = (t: string) => wrap(t, inner).map((l) => ` ${l}`);
      const out = text.flatMap(words);
      if (qrWidth <= inner) out.push(...qr.map((l) => ` ${l}`));
      else out.push(...words(`The QR code needs a terminal ${qrWidth + 1} columns wide: widen this one to see it, or paste the code above.`));
      return out;
    },
    invalidate() {},
  });
}
