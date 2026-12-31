// The browsers a page test runs in, on this platform. Playwright's WebKit
// on Linux has no X25519 in WebCrypto, so the page refuses to hold its keys
// there ("This browser can't hold PiRC's keys"): WebKit runs on macOS, whose
// WebKit is Safari's, or anywhere when PIRC_WEBKIT=1.
import type { BrowserType } from "playwright";

export function forThisPlatform(engines: [string, BrowserType][]): [string, BrowserType][] {
  if (process.platform === "darwin" || process.env.PIRC_WEBKIT === "1") return engines;
  const kept = engines.filter(([name]) => name !== "webkit");
  if (kept.length < engines.length) console.log("webkit skipped: Playwright's WebKit off macOS has no X25519 (PIRC_WEBKIT=1 runs it)");
  return kept;
}
