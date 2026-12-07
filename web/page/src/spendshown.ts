// Whether New's chat header shows the session's context and cost: off
// unless turned on in Settings, kept in this browser. They are always in
// the session's actions.
import { useSyncExternalStore } from "react";

const KEY = "pirc.spendShown";

function load(): boolean {
  try {
    return localStorage.getItem(KEY) === "on";
  } catch {
    return false;
  }
}

let on = load();
const listeners = new Set<() => void>();

export function setSpendShown(next: boolean): void {
  on = next;
  try {
    localStorage.setItem(KEY, next ? "on" : "off");
  } catch {
    // Kept for this visit only.
  }
  for (const l of listeners) l();
}

export function useSpendShown(): boolean {
  return useSyncExternalStore((l) => {
    listeners.add(l);
    return () => listeners.delete(l);
  }, () => on);
}
