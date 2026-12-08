// What New's chat shows of pi's work, each kept in this browser and turned
// on or off in Settings: pi's tool calls, folded into "Called N tools", and
// its thinking, folded under "Thinking". Both on unless turned off.
import { useSyncExternalStore } from "react";

function pref(key: string): { use: () => boolean; set: (on: boolean) => void } {
  let on = true;
  try {
    on = localStorage.getItem(key) !== "off";
  } catch {
    // Shown.
  }
  const listeners = new Set<() => void>();
  return {
    use: () => useSyncExternalStore((l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    }, () => on),
    set: (next) => {
      on = next;
      try {
        localStorage.setItem(key, next ? "on" : "off");
      } catch {
        // Kept for this visit only.
      }
      for (const l of listeners) l();
    },
  };
}

const tools = pref("pirc.toolsShown");
const thinking = pref("pirc.thinkingShown");
export const useToolsShown = tools.use;
export const setToolsShown = tools.set;
export const useThinkingShown = thinking.use;
export const setThinkingShown = thinking.set;
