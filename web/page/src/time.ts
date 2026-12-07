// The time now, kept up to date while a component shows it.
import { useEffect, useState } from "react";

// Re-renders every half minute, for times shown as "ago", or as often as
// asked.
export function useNow(every = 30_000): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), every);
    return () => clearInterval(t);
  }, [every]);
  return now;
}

// A message's time, in this device's zone: "9:41" today, "Mon 9:41" this
// week, "3 Dec 9:41" before.
export function clockOf(at: number, now = Date.now()): string {
  const d = new Date(at);
  const time = d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  const today = new Date(now);
  if (d.toDateString() === today.toDateString()) return time;
  if (now - at < 6 * 24 * 3600 * 1000) return `${d.toLocaleDateString(undefined, { weekday: "short" })} ${time}`;
  return `${d.toLocaleDateString(undefined, { day: "numeric", month: "short" })} ${time}`;
}
