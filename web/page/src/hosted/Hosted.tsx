// The hosted web client's first screens (docs/web.md, section 7): joining
// the account by the phone's camera, then this browser in the account,
// and how it ends: left, removed by the phone, or stopped on a list it
// cannot trust. What a joined browser shows of the sessions comes later.
import { load as loadE2e, type E2e } from "@pirc/e2e";
import { load as loadNoise, type Noise } from "@pirc/e2e/noise";
import { useCallback, useEffect, useRef, useState } from "react";

import { CopyButton } from "../Copy.tsx";
import { Qr } from "../qr.tsx";
import { button, Screen } from "../screen.tsx";
import { BrowserAccount, type Status } from "./account.ts";
import { startJoin, type BrowserJoin } from "./join.ts";
import { current, forget, onChange, read, type Held } from "./store.ts";
import { evictable, support } from "./support.ts";

const quiet = "flex h-13 w-full items-center justify-center rounded-full text-base font-semibold text-accent cards:rounded-[14px]";
const small = "text-center text-[13.5px] leading-snug text-ink3 text-balance cockpit:font-mono cockpit:text-xs";

type View =
  | { kind: "loading" }
  | { kind: "unsupported"; missing: string }
  | { kind: "failed"; message: string }
  | { kind: "join" }
  | { kind: "joined"; held: Held };

const sameKey = (a: Held, b: Held) => a.keys.self.signingKey.join() === b.keys.self.signingKey.join();

/** The relay a new join goes to: the deployment's own, from hosted.json beside the page. */
async function relayOrigin(): Promise<string> {
  const r = await fetch("hosted.json", { cache: "no-store" });
  if (!r.ok) throw new Error(`hosted.json: ${r.status}`);
  const j = (await r.json()) as { relay?: unknown };
  if (typeof j.relay !== "string" || !j.relay) throw new Error("hosted.json names no relay");
  return j.relay;
}

export function Hosted() {
  const [view, setView] = useState<View>({ kind: "loading" });
  const [libs, setLibs] = useState<{ e2e: E2e; noise: Noise }>();
  const refresh = useCallback(async () => {
    try {
      const s = await support();
      if (!s.ok) return setView({ kind: "unsupported", missing: s.missing });
      const [e2e, noise] = await Promise.all([loadE2e(), loadNoise()]);
      setLibs({ e2e, noise });
      const stored = await read();
      // Marked removed here if a list stored earlier already left it out.
      const held = stored && (await current(stored.keys.self.signingKey));
      // The same browser in the same state keeps its view, and with it its
      // connection; anything else, another tab's doing, replaces it.
      const same = (v: View) => (v.kind === "join" && !held) || (v.kind === "joined" && !!held && sameKey(v.held, held) && v.held.ended === held.ended);
      setView((v) => (same(v) ? v : held ? { kind: "joined", held } : { kind: "join" }));
    } catch (e) {
      setView({ kind: "failed", message: (e as Error).message });
    }
  }, []);
  useEffect(() => void refresh(), [refresh]);
  // Another tab joined, left or ended: this one follows.
  useEffect(() => onChange(() => void refresh()), [refresh]);

  if (view.kind === "loading") return <div className="h-dvh bg-paper" />;
  if (view.kind === "unsupported") {
    return <Screen title="This browser can't hold PiRC's keys" lead={`It lacks ${view.missing}. Use a recent version of Chrome, Firefox or Safari.`}>{null}</Screen>;
  }
  if (view.kind === "failed") {
    return (
      <Screen title="PiRC could not start" error={view.message}>
        <button className={button} onClick={() => void refresh()}>Try again</button>
      </Screen>
    );
  }
  if (view.kind === "join") return <Join libs={libs!} joined={(held) => setView({ kind: "joined", held })} />;
  const held = view.held;
  // Forgets only this browser's own record: one another tab joined since stays.
  const again = () => void forget(held.keys.self.signingKey).then(refresh);
  return <Joined key={`${held.keys.self.signingKey.join()} ${held.ended ?? ""}`} held={held} e2e={libs!.e2e} again={again} refresh={refresh} />;
}

type JoinState = { kind: "starting" } | { kind: "waiting"; join: BrowserJoin } | { kind: "paired"; join: BrowserJoin } | { kind: "failed"; message: string };

function Join(p: { libs: { e2e: E2e; noise: Noise }; joined: (h: Held) => void }) {
  const [state, setState] = useState<JoinState>({ kind: "starting" });
  const [attempt, setAttempt] = useState(0);
  const joined = useRef(p.joined);
  joined.current = p.joined;
  useEffect(() => {
    let live = true;
    let join: BrowserJoin | undefined;
    void (async () => {
      try {
        const origin = await relayOrigin();
        join = await startJoin({ origin, ...p.libs, onPaired: () => live && join && setState({ kind: "paired", join }) });
        if (!live) return join.cancel();
        setState({ kind: "waiting", join });
        const held = await join.done;
        if (live) joined.current(held);
      } catch (e) {
        if (live) setState({ kind: "failed", message: (e as Error).message });
      }
    })();
    return () => {
      live = false;
      join?.cancel();
    };
  }, [p.libs, attempt]);

  const lead = "On the account's phone, open Settings, tap Add a device, and scan this code or paste its text.";
  if (state.kind === "failed") {
    return (
      <Screen title="Add this browser" lead={lead} error={`The join did not work: ${state.message}.`}>
        <button className={button} onClick={() => setAttempt((n) => n + 1)}>Show a new code</button>
      </Screen>
    );
  }
  if (state.kind === "paired") {
    return (
      <Screen title="Confirm on your phone" lead="Your phone has the code. Check that it names this browser, then confirm there.">
        <p className={small} role="status">Waiting for your phone…</p>
      </Screen>
    );
  }
  const text = state.kind === "waiting" ? state.join.text : "";
  return (
    <Screen title="Add this browser" lead={lead}>
      {text ? <Qr text={text} label="QR code to join this browser to your account" /> : <div className="mx-auto aspect-square w-full max-w-64 rounded-xl bg-wash2" />}
      <div className="flex items-start gap-2 rounded-xl bg-wash px-3 py-2.5">
        <code className="min-w-0 flex-1 font-mono text-[12.5px] leading-snug break-all text-ink2" data-testid="join-text">{text}</code>
        {text && <CopyButton text={() => text} label="Copy the code's text" />}
      </div>
      <p className={small}>The code works once, for ten minutes. Use it only from your own phone.</p>
    </Screen>
  );
}

function statusLine(s: Status): string {
  switch (s.kind) {
    case "connecting":
      return "Connecting to the relay…";
    case "connected":
      return s.computers === 1 ? "Connected. Your account has 1 computer." : `Connected. Your account has ${s.computers} computers.`;
    case "offline":
      return `Not connected: ${s.reason}. Trying again.`;
    case "unsupported":
      return `The relay does not take this version of PiRC: ${s.reason}.`;
    default:
      return "";
  }
}

function Joined(p: { held: Held; e2e: E2e; again: () => void; refresh: () => Promise<void> }) {
  const [status, setStatus] = useState<Status>(() => (p.held.ended ? { kind: p.held.ended } : { kind: "connecting" }));
  const [leaving, setLeaving] = useState(false);
  useEffect(() => {
    if (p.held.ended) return;
    const a = new BrowserAccount({ held: p.held, e2e: p.e2e, onStatus: setStatus });
    a.start();
    return () => a.stop();
  }, [p.held, p.e2e]);
  useEffect(() => {
    // Asked, not counted on: a browser may keep the site's storage anyway.
    void navigator.storage?.persist?.().catch(() => false);
  }, []);
  // Left, or joined again, in another tab: show what the record now holds.
  const { refresh } = p;
  useEffect(() => {
    if (status.kind === "left") void refresh();
  }, [status.kind, refresh]);

  if (status.kind === "removed") {
    return (
      <Screen title="Your phone removed this browser" lead="It no longer has access to your computers. To use it again, add it from your phone.">
        <button className={button} onClick={p.again}>Join again</button>
      </Screen>
    );
  }
  if (status.kind === "conflict") {
    return (
      <Screen title="This browser stopped, to be safe" lead="Your account's phone signed two different versions of the account's list, so this browser cannot tell which is right. Add it again from your phone.">
        <button className={button} onClick={p.again}>Join again</button>
      </Screen>
    );
  }
  if (leaving) {
    return (
      <Screen title="Leave your account?" lead="This browser forgets its keys and loses access to your computers. Your phone keeps listing it until you remove it there.">
        <button className={button} onClick={p.again}>Leave</button>
        <button className={quiet} onClick={() => setLeaving(false)}>Cancel</button>
      </Screen>
    );
  }
  const name = p.held.account.phoneName;
  return (
    <Screen title="This browser is in your account" lead={name ? `Added by ${name}.` : "Added by your phone."}>
      <p className={small} role="status" data-testid="status">{statusLine(status)}</p>
      {evictable() && <p className={small}>Add this page to your Dock or Home Screen: otherwise Safari deletes its keys after seven days without use, and you will have to add it again.</p>}
      <button className={quiet} onClick={() => setLeaving(true)}>Leave this account</button>
    </Screen>
  );
}
