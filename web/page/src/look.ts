// The page's look: Native (the phone's own system: grouped cards, round
// status badges, the system font; the default, as the phone apps' look),
// Quiet (type and hairlines), Triage (cards on grey, one blue accent) or
// Cockpit (a terminal's pane: Catppuccin,
// monospace for names), or New, the redesign on trial: Native's layout
// with one palette of tinted greys, four text sizes, colour only where pi
// needs the person, and the work in one mono font (docs/web.md, "New"). All are the same screens with the same behaviour;
// the look is the palette, the fonts and the shape of things, chosen by
// data-look on the root element, with data-shape naming the shape it
// builds on: "page" (Quiet's, which Cockpit dresses) or "cards" (Triage's,
// which Native dresses). index.css redefines colours and fonts under them;
// classes prefixed "cards:" apply to both card looks, and "triage:",
// "native:" and "cockpit:" to one look only. Kept in this browser only,
// like which hosts are open.
import { useSyncExternalStore } from "react";

export type Look = "native" | "quiet" | "triage" | "cockpit" | "new";
export const LOOKS: Look[] = ["native", "quiet", "triage", "cockpit", "new"];

const SHAPE: Record<Look, "page" | "cards"> = { quiet: "page", triage: "cards", native: "cards", cockpit: "page", new: "cards" };

const KEY = "pirc.look";

// The browser's bar and the app's splash follow the page's paper. These
// are index.css's, which the meta tags must name before any CSS loads.
const PAPER: Record<Look, { light: string; dark: string }> = {
  quiet: { light: "#fbfbf9", dark: "#16171a" },
  triage: { light: "#f5f6f8", dark: "#111317" },
  native: { light: "#f2f2f7", dark: "#000000" },
  cockpit: { light: "#eff1f5", dark: "#1e1e2e" },
  new: { light: "#f1f1f4", dark: "#16171d" },
};

export function isLook(v: unknown): v is Look {
  return LOOKS.includes(v as Look);
}

function load(): Look {
  try {
    const v = localStorage.getItem(KEY);
    return isLook(v) ? v : "native";
  } catch {
    return "native";
  }
}

let look: Look = load();
// A look the page shows whatever the one chosen: the first pages', before
// a look can be chosen (screen.tsx).
let pinned: Look | undefined;
const listeners = new Set<() => void>();
const current = (): Look => pinned ?? look;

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
  const look = current();
  // New dresses Native: its markup is Native's, its own where it differs
  // (the new: variant, data-new).
  document.documentElement.dataset.look = look === "new" ? "native" : look;
  if (look === "new") document.documentElement.dataset.new = "";
  else delete document.documentElement.dataset.new;
  document.documentElement.dataset.shape = SHAPE[look];
  document.documentElement.dataset.scheme = shown();
  // The browser's bar: each tag's own scheme while the system's is the
  // choice; else the one chosen, whatever the system's.
  for (const meta of document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')) {
    const dark = scheme === "system" ? meta.media.includes("dark") : scheme === "dark";
    meta.content = dark ? PAPER[look].dark : PAPER[look].light;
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

export function setLook(next: Look): void {
  if (next === look) return;
  look = next;
  try {
    localStorage.setItem(KEY, next);
  } catch {
    // Not kept; it still applies for this visit.
  }
  applyLook();
  for (const f of listeners) f();
}

// Shows the page in one look until the returned function is called, the
// chosen one kept for after.
export function pinLook(l: Look): () => void {
  pinned = l;
  applyLook();
  for (const f of listeners) f();
  return () => {
    pinned = undefined;
    applyLook();
    for (const f of listeners) f();
  };
}

function subscribe(f: () => void): () => void {
  listeners.add(f);
  return () => listeners.delete(f);
}

// For the few places whose markup, not only style, differs by look.
export function useLook(): Look {
  return useSyncExternalStore(subscribe, current);
}

// The look chosen, whatever one is pinned: Settings' choice.
export function useChosenLook(): Look {
  return useSyncExternalStore(subscribe, () => look);
}
