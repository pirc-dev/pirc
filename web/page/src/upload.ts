// What a message's files on their way to the computer say: under its
// bubble, and on its session's row in the list.
import type { Upload } from "../../core/pending.ts";

const MB = 1024 * 1024;

export function percent(sent: number, total: number): number {
  return total > 0 ? Math.min(100, Math.floor((sent / total) * 100)) : 0;
}

// "80 of 210 MB", in the unit of the whole.
export function ofTotal(sent: number, total: number): string {
  if (total >= 1024 * MB) {
    const g = (n: number) => (n / (1024 * MB)).toFixed(1).replace(/\.0$/, "");
    return `${g(sent)} of ${g(total)} GB`;
  }
  if (total >= MB) return `${Math.round(sent / MB)} of ${Math.round(total / MB)} MB`;
  return `${Math.round(sent / 1024)} of ${Math.max(1, Math.round(total / 1024))} KB`;
}

// The time left, at bytes a second; none until there is a rate.
export function timeLeft(left: number, rate: number | undefined): string | undefined {
  if (!rate || rate <= 0) return undefined;
  const s = left / rate;
  if (s < 45) return "under a minute";
  const m = Math.round(s / 60);
  if (m < 90) return `about ${Math.max(1, m)} min`;
  return `about ${Math.round(m / 60)} h`;
}

// The grey line under the bubble while it uploads; failed has its own.
export function uploadLine(u: { sent: number; total: number; upload: "sending" | "paused" }, rate: number | undefined, web: boolean): string {
  if (u.upload === "paused") return "Paused · picks up where it stopped";
  const left = timeLeft(u.total - u.sent, rate);
  return [ofTotal(u.sent, u.total), left, web ? "Keep this tab open" : "Keep PiRC open"].filter(Boolean).join(" · ");
}

// The row's line: the one file's name, or how many.
export function rowSending(uploads: Upload[], sent: number, total: number): string {
  const what = uploads.length === 1 ? uploads[0].name : `${uploads.length} files`;
  return `Sending ${what} · ${percent(sent, total)}%`;
}

// The kind of file on its card: its extension, else "File".
export function kindOf(name: string): string {
  const dot = name.lastIndexOf(".");
  const ext = dot > 0 ? name.slice(dot + 1) : "";
  return ext && ext.length <= 5 ? ext.toUpperCase() : "File";
}

// The rate from the bytes sent over the time since the first sample of
// this run (a pause starts a new run); undefined for the first 2 seconds.
export class Rate {
  private from?: { at: number; sent: number };
  sample(sent: number, at: number, running: boolean): number | undefined {
    if (!running) {
      this.from = undefined;
      return undefined;
    }
    if (!this.from || sent < this.from.sent) this.from = { at, sent };
    const dt = (at - this.from.at) / 1000;
    return dt >= 2 ? (sent - this.from.sent) / dt : undefined;
  }
}
