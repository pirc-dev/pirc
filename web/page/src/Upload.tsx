// A message's files while they upload, in its bubble: a video or picture
// as its preview with a ring of how much has gone and a ✕ to stop; any
// other file as a card with its kind, name and size over a thin bar.
import { useState } from "react";
import type { Upload } from "../../core/pending.ts";
import { size } from "./Files.tsx";
import { Icon } from "./icons.tsx";
import { kindOf, percent } from "./upload.ts";

export interface Sending {
  name: string;
  mimeType: string;
  size: number;
  // A preview of a video or picture, when the page has one.
  url?: string;
}

type State = "sending" | "paused" | "failed" | "sent";

export function Uploads(p: { files: Sending[]; uploads: Upload[]; state: State; stop?: () => void }) {
  return (
    <div className="flex flex-col items-end gap-1.5">
      {p.files.map((f, i) => {
        const u = p.uploads[i] ?? { name: f.name, sent: 0, total: f.size };
        const seen = f.url && (f.mimeType.startsWith("video/") || f.mimeType.startsWith("image/"));
        return seen
          ? <Preview key={i} file={f} upload={u} state={p.state} stop={p.stop} />
          : <Card key={i} file={f} upload={u} state={p.state} stop={p.stop} />;
      })}
    </div>
  );
}

function Stop(p: { name: string; stop: () => void; light?: boolean }) {
  return (
    <button
      className={`hit relative grid size-7 flex-none place-items-center rounded-full text-[13px] ${p.light ? "bg-black/45 text-white" : "text-ink2 hover:bg-wash hover:text-ink"}`}
      aria-label={`Stop sending ${p.name}`}
      title="Stop sending"
      onClick={(e) => {
        e.stopPropagation();
        p.stop();
      }}
    >
      <Icon name="close" />
    </button>
  );
}

const R = 24;
const ROUND = 2 * Math.PI * R;

function Preview(p: { file: Sending; upload: Upload; state: State; stop?: () => void }) {
  const [length, setLength] = useState<string>();
  const pc = percent(p.upload.sent, p.upload.total);
  const video = p.file.mimeType.startsWith("video/");
  const done = p.upload.sent >= p.upload.total;
  return (
    <span className="relative block h-[150px] w-[220px] max-w-full overflow-hidden rounded-[14px] bg-ink">
      {video
        ? (
          <video
            src={p.file.url}
            muted
            playsInline
            preload="metadata"
            className="size-full object-cover"
            aria-hidden="true"
            onLoadedMetadata={(e) => {
              const d = e.currentTarget.duration;
              if (Number.isFinite(d)) setLength(`${Math.floor(d / 60)}:${String(Math.round(d % 60)).padStart(2, "0")}`);
            }}
          />
        )
        : <img src={p.file.url} alt="" className="size-full object-cover" />}
      {!done && p.state !== "failed" && (
        <span className="absolute inset-0 grid place-items-center bg-black/25">
          <span className="relative grid size-[52px] place-items-center" role="progressbar" aria-label={`Sending ${p.file.name}`} aria-valuenow={pc} aria-valuemin={0} aria-valuemax={100}>
            <svg viewBox="0 0 52 52" className="absolute inset-0 size-full -rotate-90" aria-hidden="true">
              <circle cx="26" cy="26" r={R} fill="none" stroke="rgb(255 255 255 / 0.3)" strokeWidth="4" />
              <circle cx="26" cy="26" r={R} fill="none" stroke="#fff" strokeWidth="4" strokeLinecap="round" strokeDasharray={ROUND} strokeDashoffset={ROUND * (1 - pc / 100)} className="transition-[stroke-dashoffset] duration-200" />
            </svg>
            <span className="text-[12px] font-semibold text-white tabular-nums">{p.state === "paused" ? "❚❚" : `${pc}%`}</span>
          </span>
        </span>
      )}
      {length && <span className="absolute bottom-2 left-2 rounded-md bg-black/45 px-1.5 py-0.5 text-[11px] font-semibold text-white tabular-nums">{length}</span>}
      {p.stop && (p.state === "sending" || p.state === "paused") && <span className="absolute top-1.5 right-1.5"><Stop name={p.file.name} stop={p.stop} light /></span>}
    </span>
  );
}

function Card(p: { file: Sending; upload: Upload; state: State; stop?: () => void }) {
  const pc = percent(p.upload.sent, p.upload.total);
  const done = p.upload.sent >= p.upload.total;
  return (
    <span className="flex w-[260px] max-w-full flex-col gap-2 rounded-[14px] bg-card p-2.5 text-ink ring-1 ring-rule ring-inset">
      <span className="flex min-w-0 items-center gap-2.5">
        <span className="grid h-9 min-w-9 flex-none place-items-center rounded-lg bg-wash2 px-1 text-[10.5px] font-bold tracking-[0.03em] text-ink2">{kindOf(p.file.name)}</span>
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate text-[13.5px] font-medium" title={p.file.name}>{p.file.name}</span>
          <span className="text-[12px] text-ink3 tabular-nums">{size(p.file.size)}</span>
        </span>
        {p.stop && (p.state === "sending" || p.state === "paused") && <Stop name={p.file.name} stop={p.stop} />}
      </span>
      {!done && (
        <span className="block h-1 overflow-hidden rounded-full bg-wash2" role="progressbar" aria-label={`Sending ${p.file.name}`} aria-valuenow={pc} aria-valuemin={0} aria-valuemax={100}>
          <span className={`block h-full rounded-full transition-[width] duration-200 ${p.state === "failed" ? "bg-block" : p.state === "paused" ? "bg-ink3" : "bg-brand"}`} style={{ width: `${pc}%` }} />
        </span>
      )}
    </span>
  );
}
