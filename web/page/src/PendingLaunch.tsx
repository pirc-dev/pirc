// A launch waiting at startup (computer.proto, PendingLaunch): an agent
// whose session has not announced itself, its pane's screen as the
// computer read it, and keys for it. The screen is a program's output,
// untrusted: shown as plain text in a monospace block, never as Markdown
// or HTML.
import { useState } from "react";

import { agentInfo } from "@pirc/protocol/agents";

import type { PendingLaunchView } from "../../core/model.ts";
import type { SessionView } from "../../core/view.ts";
import { hostOf } from "./beside.ts";
import { live } from "./live.ts";
import { noFill } from "./fill.ts";

const WAITING = 1;
const ENDED = 2;

// AnswerLaunch.key's values, with their labels.
const KEYS: { key: number; label: string; name: string }[] = [
  { key: 3, label: "↑", name: "Up" },
  { key: 4, label: "↓", name: "Down" },
  { key: 5, label: "←", name: "Left" },
  { key: 6, label: "→", name: "Right" },
  { key: 1, label: "Enter", name: "Enter" },
  { key: 2, label: "Esc", name: "Escape" },
  { key: 7, label: "Tab", name: "Tab" },
  { key: 8, label: "⌫", name: "Backspace" },
];
// A line typed and not yet sent, by launch: kept while the card is drawn
// again, and shared by its cards in the list and in a sheet.
const drafts = new Map<string, string>();

// Typed as they are, without Enter: a menu's number, a yes or no.
const TYPED = ["1", "2", "3", "y", "n"];

/** The pending launches of a session's computer, each once, from any of its sessions that knows them; with the session a request for it goes through. */
export function pendingOn(sessions: SessionView[], host: string): { launch: PendingLaunchView; via: SessionView }[] {
  const out = new Map<string, { launch: PendingLaunchView; via: SessionView }>();
  for (const s of sessions) {
    if (hostOf(s) !== host) continue;
    // A session's, or a launcher's where the computer runs none.
    for (const l of s.sessionModel?.pendingLaunches ?? s.pendingLaunches ?? []) {
      const had = out.get(l.launchId);
      if (!had || l.screenAt > had.launch.screenAt) out.set(l.launchId, { launch: l, via: s });
    }
  }
  return [...out.values()].sort((a, b) => a.launch.openedAt - b.launch.openedAt);
}

/** The pending launch under `launchId` on the computer of `beside`, if it is shown. */
export function pendingFor(sessions: SessionView[], beside: SessionView, launchId: string | undefined): { launch: PendingLaunchView; via: SessionView } | undefined {
  if (!launchId) return undefined;
  return pendingOn([beside, ...sessions], hostOf(beside)).find((x) => x.launch.launchId === launchId);
}


function agentLabel(l: PendingLaunchView, via: SessionView): string {
  return via.sessionModel?.agentsHere.find((a) => a.id === l.agent)?.name || agentInfo(l.agent)?.name || l.agent || "The agent";
}

const key = "min-w-11 h-10 rounded-[10px] border border-rule bg-card px-2.5 text-[14px] font-medium text-ink disabled:opacity-40 active:bg-wash";

/** Keys for a waiting launch's pane, and a line to type into it. */
export function PendingKeys(p: { launch: PendingLaunchView; via: SessionView }) {
  const l = p.launch;
  const [text, setOwn] = useState(drafts.get(l.launchId) ?? "");
  const setText = (t: string) => {
    if (t) drafts.set(l.launchId, t);
    else drafts.delete(l.launchId);
    setOwn(t);
  };
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const send = async (answer: { key?: number; text?: string; enter?: boolean }) => {
    setBusy(true);
    setError("");
    const r = await live.computer(p.via.id, { answerLaunch: { launchId: l.launchId, ...answer } }).catch((e: Error) => ({ ok: false as const, code: "", message: e.message }));
    setBusy(false);
    if (!r.ok) return setError(r.message ? r.message.charAt(0).toUpperCase() + r.message.slice(1) : "Not sent");
    if (answer.text !== undefined) setText("");
  };
  return (
    <>
      <div className="flex flex-wrap gap-1.5 pt-2.5" role="group" aria-label="Keys">
        {KEYS.map((k) => (
          <button key={k.key} className={key} disabled={busy} aria-label={k.name} onClick={() => void send({ key: k.key })}>
            {k.label}
          </button>
        ))}
        {TYPED.map((t) => (
          <button key={t} className={key} disabled={busy} aria-label={`Type ${t}`} onClick={() => void send({ text: t })}>
            {t}
          </button>
        ))}
      </div>
      <form
        className="flex gap-1.5 pt-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (text) void send({ text, enter: true });
        }}
      >
        <input {...noFill}
          value={text}
          onChange={(e) => setText(e.target.value)}
          aria-label="Text to type, then Enter"
          placeholder="Type a line, then Enter"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          maxLength={1000}
          className="min-w-0 flex-1 min-h-10 rounded-[10px] border border-rule bg-card px-3 text-[15px] text-ink outline-none placeholder:text-ink3 touch:text-base! focus:border-accent"
        />
        <button className={key} disabled={busy || !text}>Send</button>
      </form>
      {error && <p className="pt-2 text-[13.5px] text-block" role="alert">{error}</p>}
    </>
  );
}

export function PendingLaunchCard(p: { launch: PendingLaunchView; via: SessionView; compact?: boolean }) {
  const l = p.launch;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const name = agentLabel(l, p.via);
  const forget = async () => {
    setBusy(true);
    setError("");
    const r = await live.computer(p.via.id, { forgetLaunch: { launchId: l.launchId } }).catch((e: Error) => ({ ok: false as const, code: "", message: e.message }));
    setBusy(false);
    if (!r.ok) setError(r.message ? r.message.charAt(0).toUpperCase() + r.message.slice(1) : "Not sent");
  };
  const waiting = l.state === WAITING;
  const head = waiting ? `${name} is waiting at startup` : l.state === ENDED ? `${name} ended at startup` : `PiRC stopped waiting for ${name}`;
  const sub = waiting
    ? "It has not connected to PiRC yet. Its terminal shows this; answer it here."
    : l.state === ENDED
      ? "It closed before connecting to PiRC. Its terminal last showed this."
      : "It did not connect to PiRC within 15 minutes. Its terminal last showed this.";
  return (
    <section className={`${p.compact ? "mx-3.5" : "mx-4"} my-2 rounded-[14px] border border-rule bg-paper p-3`} aria-label={head}>
      <p className="text-[15px] font-semibold text-ink">{head}</p>
      <p className="pb-2 text-[13px] text-ink2">{[l.name && l.name !== l.folder ? l.name : "", l.folder].filter(Boolean).join(" · ")}</p>
      <p className="pb-2 text-[13.5px] text-ink2">{l.why || sub}</p>
      {l.screen && (
        <pre aria-label={`${name}'s terminal`} className="max-h-[min(22rem,45vh)] overflow-auto rounded-[10px] bg-wash px-3 py-2 font-mono text-[12px] leading-[1.4] whitespace-pre text-ink">
          {l.screen}
        </pre>
      )}
      {waiting && !l.why && <PendingKeys launch={l} via={p.via} />}
      {!waiting && (
        <div className="pt-2.5">
          <button className={key} disabled={busy} onClick={() => void forget()}>Dismiss</button>
        </div>
      )}
      {error && <p className="pt-2 text-[13.5px] text-block" role="alert">{error}</p>}
    </section>
  );
}
