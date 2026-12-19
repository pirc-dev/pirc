// The hosted web client's screens (docs/web.md, section 7): joining the
// account by the phone's camera; then the web app's own screens, over the
// account's sessions run in the page (account.ts, engine.ts); and how it
// ends: left, removed by the phone, or stopped on a list it cannot trust.
import { load as loadE2e, type E2e } from "@pirc/e2e";
import { load as loadNoise, type Noise } from "@pirc/e2e/noise";
import { useCallback, useEffect, useRef, useState } from "react";

import { App } from "../App.tsx";
import { CopyButton } from "../Copy.tsx";
import { setTransport } from "../live.ts";
import { setHosted } from "../mode.ts";
import { Qr } from "../qr.tsx";
import { button, Screen } from "../screen.tsx";
import { BrowserAccount, type Status } from "./account.ts";
import { startJoin, type BrowserJoin } from "./join.ts";
import { current, forget, onChange, read, type Held } from "./store.ts";
import { evictable, support } from "./support.ts";

const quiet = "flex h-13 w-full items-center justify-center text-base font-semibold text-accent rounded-[14px]";
const small = "text-center text-[13.5px] leading-snug text-ink3 text-balance ";

type View =
  | { kind: "loading" }
  | { kind: "unsupported"; missing: string }
  | { kind: "failed"; message: string }
  | { kind: "join" }
  | { kind: "joined"; held: Held };

const sameKey = (a: Held, b: Held) => a.keys.self.signingKey.join() === b.keys.self.signingKey.join();

/** The relay a new join goes to: the deployment's own, from hosted.json beside the page. */
async function relayOrigin(): Promise<string> {
  const r = await fetch("/hosted.json", { cache: "no-store" });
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
      // Made once: the account's connection is made again whenever they change.
      setLibs((l) => l ?? { e2e, noise });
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

  if (view.kind === "loading") return <div className="h-app bg-paper" />;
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
  return <Joined key={`${held.keys.self.signingKey.join()} ${held.ended ?? ""}`} held={held} libs={libs!} again={again} refresh={refresh} />;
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

  const lead = "On the account's phone, open Settings, tap Add a phone or browser, and scan this code or paste its text.";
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
      <p className={small}>Keep this page open until the phone confirms.</p>
    </Screen>
  );
}

function Joined(p: { held: Held; libs: { e2e: E2e; noise: Noise }; again: () => void; refresh: () => Promise<void> }) {
  const [status, setStatus] = useState<Status>(() => (p.held.ended ? { kind: p.held.ended } : { kind: "connecting" }));
  const [leaving, setLeaving] = useState(false);
  const [going, setGoing] = useState(false);
  const account = useRef<BrowserAccount | undefined>(undefined);
  // The account's connection, and with it the page's server: the sessions
  // show once it exists, so that the page's live layer reaches it.
  const [ready, setReady] = useState(false);
  const shown = useRef(false);
  useEffect(() => {
    if (p.held.ended) return;
    const a = new BrowserAccount({ held: p.held, e2e: p.libs.e2e, noise: p.libs.noise, onStatus: setStatus, log: (m) => console.info(m) });
    account.current = a;
    setTransport(a.engine.transport());
    setHosted({
      leave: () => setLeaving(true),
      note: evictable() ? "Add this page to your Dock or Home Screen: otherwise Safari deletes its keys after seven days without use, and you will have to add it again." : undefined,
    });
    a.start().catch((e: unknown) => setStatus({ kind: "offline", reason: `this browser's keys could not be opened: ${(e as Error).message}` }));
    setReady(true);
    return () => a.stop();
  }, [p.held, p.libs]);
  useEffect(() => {
    // Asked, not counted on: a browser may keep the site's storage anyway.
    void navigator.storage?.persist?.().catch(() => false);
  }, []);
  if (ready && !leaving) shown.current = true;
  // An account that ends once its sessions were shown starts the page
  // afresh, which then shows what the record now holds: the page's live
  // layer holds that account's state.
  const ended = status.kind === "removed" || status.kind === "conflict" || status.kind === "left";
  useEffect(() => {
    if (ended && shown.current) location.reload();
    else if (status.kind === "left") void p.refresh();
  }, [ended, status.kind, p]);

  if (status.kind === "removed" && !shown.current) {
    return (
      <Screen title="Your phone removed this browser" lead="It no longer has access to your computers. To use it again, add it from your phone.">
        <button className={button} onClick={p.again}>Join again</button>
      </Screen>
    );
  }
  if (status.kind === "conflict" && !shown.current) {
    return (
      <Screen title="This browser stopped, to be safe" lead="Your account's phone signed two different versions of the account's list, so this browser cannot tell which is right. Add it again from your phone.">
        <button className={button} onClick={p.again}>Join again</button>
      </Screen>
    );
  }
  if (leaving) {
    return (
      <Screen title="Leave your account?" lead="This browser forgets its keys and loses access to your computers, and your phone takes it off the account.">
        <button className={button} disabled={going} onClick={() => void leave(account.current, p.held.keys.self.signingKey, setGoing)}>{going ? "Leaving…" : "Leave"}</button>
        <button className={quiet} onClick={() => setLeaving(false)}>Cancel</button>
      </Screen>
    );
  }
  if (!ready || ended) return <div className="h-app bg-paper" />;
  return <App />;
}

/**
 * Leaves the account: the relay told first, so that the account's phone
 * takes this browser off the list, then the keys forgotten, told or not
 * (offline, or a relay that does not know the request).
 */
export async function leave(account: Pick<BrowserAccount, "leave" | "stop"> | undefined, key: Uint8Array, busy: (b: boolean) => void, go: () => void = () => location.replace("/")): Promise<void> {
  busy(true);
  await account?.leave().catch(() => false);
  account?.stop();
  await forget(key);
  go();
}
