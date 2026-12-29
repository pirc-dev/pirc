// Whether a reply's thinking shows open: folded under "Thinking" unless
// turned on in Settings, kept in this browser only.
import { useSyncExternalStore } from "react";

const KEY = "pirc.thinking";

function load(): boolean {
  try {
    return localStorage.getItem(KEY) === "open";
  } catch {
    return false;
  }
}

let open = load();
const listeners = new Set<() => void>();

export function setThinkingOpen(next: boolean): void {
  open = next;
  try {
    if (next) localStorage.setItem(KEY, "open");
    else localStorage.removeItem(KEY);
  } catch {
    // Kept for this visit only.
  }
  for (const l of listeners) l();
}

export function useThinkingOpen(): boolean {
  return useSyncExternalStore((l) => {
    listeners.add(l);
    return () => listeners.delete(l);
  }, () => open);
}
