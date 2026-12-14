// The page's one look: grouped cards, one palette of tinted greys, four
// text sizes, colour only where the agent needs the person, and the work in
// one mono font (docs/web.md, "The look"), in light or dark. index.css
// holds its colours and fonts; data-scheme on the root element picks the
// palette.
import { useSyncExternalStore } from "react";

// The browser's bar and the app's splash follow the page's paper. These
// are index.css's, which the meta tags must name before any CSS loads.
const PAPER = { light: "#f1f1f4", dark: "#16171d" };

const listeners = new Set<() => void>();

// Light or dark: the system's (the default), or one chosen, kept in this
// browser only. index.css's dark palettes apply under data-scheme="dark",
// which follows the system while it is the choice.
export type Scheme = "system" | "light" | "dark";
export const SCHEMES: readonly Scheme[] = ["system", "light", "dark"];
const SCHEME_KEY = "pirc.scheme";
const systemDark = matchMedia("(prefers-color-scheme: dark)");
let scheme: Scheme = (() => {
  try {
    const s = localStorage.getItem(SCHEME_KEY);
    return s === "light" || s === "dark" ? s : "system";
  } catch {
    return "system";
  }
})();
const shown = (): "light" | "dark" => (scheme === "system" ? (systemDark.matches ? "dark" : "light") : scheme);
systemDark.addEventListener("change", () => {
  if (scheme === "system") applyLook();
});

// Puts the look on the page; main.tsx calls it before the first render, so
// that the page never shows in another look first.
export function applyLook(): void {
  document.documentElement.dataset.scheme = shown();
  // The browser's bar: each tag's own scheme while the system's is the
  // choice; else the one chosen, whatever the system's.
  for (const meta of document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')) {
    const dark = scheme === "system" ? meta.media.includes("dark") : scheme === "dark";
    meta.content = dark ? PAPER.dark : PAPER.light;
  }
  // The installed app's launch screen, on Android, is its manifest's
  // background colour, one only, fixed when it is installed (and when
  // Chrome updates it): the manifest of the colours shown, so that it opens
  // as it looks rather than always black.
  const manifest = document.querySelector<HTMLLinkElement>('link[rel="manifest"]');
  if (manifest) manifest.href = shown() === "dark" ? "/manifest-dark.webmanifest" : "/manifest.webmanifest";
}

export function setScheme(next: Scheme): void {
  if (next === scheme) return;
  scheme = next;
  try {
    localStorage.setItem(SCHEME_KEY, next);
  } catch {
    // Not kept; it still applies for this visit.
  }
  applyLook();
  for (const f of listeners) f();
}

export function useScheme(): Scheme {
  return useSyncExternalStore(subscribe, () => scheme);
}

function subscribe(f: () => void): () => void {
  listeners.add(f);
  return () => listeners.delete(f);
}
