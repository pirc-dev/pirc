// Settings, a screen of its own at /settings, where a chat would be: on a
// phone over the list, on a laptop beside it; leaving goes back to the
// chat or list it was opened from. This browser's settings (notifications,
// light or dark and the keys, each kept in it), then the hosts and the clients
// registered with the relay (docs/web.md, section 5).
import type { DeviceView } from "../../core/view.ts";
import { useEffect, useId, useRef, useState } from "react";

import { Devices } from "./Devices.tsx";
import { hostedMode } from "./mode.ts";
import { Icon } from "./icons.tsx";
import { SideToggle } from "./SideToggle.tsx";
import { free, setKeys, useKey, useKeyboard, useKeys } from "./keys.ts";
import { SCHEMES, setScheme, useScheme } from "./look.ts";
import { setThinkingOpen, useThinkingOpen } from "./thinking.ts";
import { live } from "./live.ts";
import { unblock, unsubscribe, useNotify } from "./Notify.tsx";

export function Settings(p: { back: () => void; wide: boolean; devices: DeviceView[]; connected: boolean }) {
  const hosted = hostedMode();
  // Focus comes to the title, so that a screen reader starts here.
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => heading.current?.focus({ preventScroll: true }), []);
  // Esc goes back, as from a sheet, whether or not the keys are on.
  useKey(true, (e) => {
    if (e.key !== "Escape" || !free(e)) return;
    e.preventDefault();
    p.back();
  });
  return (
    <div className="min-h-0 flex-1 overflow-y-auto bg-paper pb-[max(2.5rem,env(safe-area-inset-bottom))]">
      {/* Beside the list, at the start of the pane as in a chat; at its
          end Done, the way back that the phone's "Sessions" is (Esc too). */}
      {p.wide && (
        <div className="flex min-h-12 items-center justify-between pr-1 pl-1">
          <SideToggle />
          <button className="min-h-11 px-4 font-semibold text-[17px] text-accent" onClick={p.back} aria-keyshortcuts="Escape" title="Done (Esc)">
            Done
          </button>
        </div>
      )}
      <div className="mx-auto max-w-[40rem]">
        <header className={`px-4 ${p.wide ? "" : "pt-3"}`}>
          {!p.wide && (
            <div className="-ml-1 flex min-h-8 items-center">
              <button className="flex min-h-11 items-center gap-0.5 text-accent text-[17px]" onClick={p.back}>
                <Icon name="back" className="size-5" />Sessions
              </button>
            </div>
          )}
          <h1 ref={heading} tabIndex={-1} className={`truncate outline-none font-read leading-tight mb-2.5 text-[34px] font-bold tracking-[0.01em] ${p.wide ? "mt-0" : "mt-0.5 "}`}>Settings</h1>
        </header>
        {hosted ? (
          <Section title="This browser" sub="Kept here: each browser has its own.">
            <SchemeChoice />
            <Thinking />
            <Keys />
            {hosted.note && <Row label="Keep this browser" sub={hosted.note} />}
            <Leave leave={hosted.leave} />
          </Section>
        ) : (
          <Section title="This browser" sub="Kept here: each browser has its own.">
            <Notifications />
            <SchemeChoice />
            <Thinking />
            <Keys />
            <SignOut />
          </Section>
        )}
        <Section title={hosted ? "Computers" : "Hosts"} sub={hosted ? "Computers running PiRC, whose sessions show here. Your phone adds and removes them." : "Computers running PiRC, whose sessions show here."}>
          <Devices role="host" devices={p.devices} connected={p.connected} readOnly={!!hosted} />
        </Section>
        <Section title={hosted ? "Phones and browsers" : "Clients"} sub={hosted ? "Each reaches every computer. Your phone adds and removes them." : "This web app and the phone apps, each reaching every host."}>
          <Devices role="client" devices={p.devices} connected={p.connected} readOnly={!!hosted} />
        </Section>
      </div>
    </div>
  );
}

// Leaving a hosted account: this browser forgets its keys (hosted/Hosted.tsx
// asks first).
function Leave(p: { leave: () => void }) {
  return (
    <Row
      label="Leave this account"
      sub="This browser forgets its keys and loses access to your computers."
      end={
        <button className="edge min-h-11 flex-none px-4 text-[15px] font-semibold text-block ring-block ring-inset bg-block-wash ring-0 rounded-xl" onClick={p.leave}>
          Leave
        </button>
      }
    />
  );
}

// Signing out of this browser, as on a computer that is not one's own:
// its notifications stop too, which otherwise outlive a sign-in.
function SignOut() {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();
  const out = async () => {
    setBusy(true);
    setProblem(undefined);
    try {
      await unsubscribe().catch(() => {});
      await live.signOut();
    } catch (e) {
      setProblem((e as Error).message);
      setBusy(false);
    }
  };
  return (
    <Row
      label="Sign out"
      sub={problem ? <span className="text-block" role="alert">{problem}</span> : "Ends this browser's sign-in and its notifications. The passkey stays, to sign in again."}
      end={
        <button className="edge min-h-11 flex-none px-4 text-[15px] font-semibold text-block ring-block ring-inset disabled:opacity-40 bg-block-wash ring-0 rounded-xl" disabled={busy} onClick={() => void out()}>
          Sign out
        </button>
      }
    />
  );
}

function Section(p: { title: string; sub: string; children: React.ReactNode }) {
  const id = useId();
  return (
    <section aria-labelledby={id} className="pt-5">
      <h2 id={id} className="text-ink2 uppercase px-8 text-[13px] leading-[calc(1/0.75)] font-normal tracking-[0.03em]">{p.title}</h2>
      <p className="pt-1 pb-2.5 text-[13px] text-ink3 px-8">{p.sub}</p>
      <div className="border-rule overflow-hidden rounded-[14px] bg-card mx-4 border-0">{p.children}</div>
    </section>
  );
}

// A row: a label, a line under it, and its control at the end; or, with
// below, a control under the label.
function Row(p: { label: string; labelId?: string; sub?: React.ReactNode; end?: React.ReactNode; below?: React.ReactNode; children?: React.ReactNode }) {
  return (
    <div className="border-t border-rule py-3 first:border-t-0 px-4">
      <div className="flex min-h-8 items-center gap-3">
        <div className="min-w-0 flex-1">
          <div id={p.labelId} className="text-base">{p.label}</div>
          {p.sub && <div className="mt-0.5 text-[13px] text-ink2">{p.sub}</div>}
        </div>
        {p.end}
      </div>
      {p.below}
    </div>
  );
}

// An on/off switch, as the phone's own: its state is what it shows. One
// that cannot be used now stays where Tab reaches it, with the line saying
// why read with it.
function Switch(p: { on: boolean; disabled?: boolean; busy?: boolean; labelledBy: string; describedBy?: string; set: (on: boolean) => void }) {
  return (
    <button
      role="switch"
      aria-checked={p.on}
      aria-labelledby={p.labelledBy}
      aria-describedby={p.describedBy}
      aria-disabled={p.disabled || undefined}
      aria-busy={p.busy || undefined}
      onClick={() => !p.disabled && p.set(!p.on)}
      className="edge relative h-[31px] w-[51px] flex-none rounded-full bg-wash2 transition-colors duration-150 aria-disabled:opacity-40 aria-checked:bg-[#34c759]"
    >
      <span className={`absolute top-[2px] left-[2px] size-[27px] rounded-full bg-white shadow-[0_1px_3px_rgb(0_0_0/0.25)] transition-transform duration-150 ${p.on ? "translate-x-5" : ""}`} />
    </button>
  );
}

function Notifications() {
  const n = useNotify();
  const label = useId();
  const line = useId();
  const s = n.state;
  const sub =
    s.kind === "checking" ? "…"
    : s.kind === "unsupported" ? s.why
    : s.kind === "blocked" ? unblock()
    : s.kind === "busy" ? (s.was === "off" ? "Turning on…" : "Turning off…")
    : s.kind === "on" ? "On in this browser: when a turn ends or an agent asks."
    : "When a turn ends or an agent asks.";
  // While turning on or off, it shows what was, until the browser answers.
  const on = s.kind === "on" || (s.kind === "busy" && s.was === "on");
  return (
    <>
      <Row
        label="Notifications"
        labelId={label}
        sub={<span id={line} aria-live="polite">{sub}</span>}
        end={<Switch on={on} disabled={!["on", "off"].includes(s.kind)} busy={s.kind === "busy"} labelledBy={label} describedBy={line} set={(v) => void (v ? n.on() : n.off())} />}
        below={n.problem && <p className="pt-2 text-[13px] text-block" role="alert">{n.problem}</p>}
      />
      {s.kind === "on" && (
        <button className="flex min-h-12 w-full items-center border-t border-rule text-left text-base active:bg-wash text-accent px-4" onClick={() => void n.test(s.endpoint)}>
          Send a test notification
        </button>
      )}
    </>
  );
}

// Light or dark: as the system is, or one of them whatever it is.
function SchemeChoice() {
  const scheme = useScheme();
  const label = useId();
  return (
    <Row
      label="Light or dark"
      labelId={label}
      below={
        <div className="mt-2.5 grid grid-cols-3 gap-[3px] bg-wash p-[3px] rounded-xl" role="group" aria-labelledby={label}>
          {SCHEMES.map((x) => (
            <button
              key={x}
              aria-pressed={scheme === x}
              className="edge hit relative min-h-9 px-1 text-[14px] text-ink2 capitalize aria-pressed:font-semibold aria-pressed:text-ink aria-pressed:shadow-[0_1px_3px_rgb(0_0_0/0.12)] rounded-[10px] aria-pressed:bg-card"
              onClick={() => setScheme(x)}
            >
              {x}
            </button>
          ))}
        </div>
      }
    />
  );
}

// Whether replies show their thinking open, or folded under "Thinking".
function Thinking() {
  const on = useThinkingOpen();
  const label = useId();
  return (
    <Row
      label="Show thinking"
      labelId={label}
      sub={on ? "Open on every reply." : "Off: folded under Thinking."}
      end={<Switch on={on} labelledBy={label} set={setThinkingOpen} />}
    />
  );
}

// The keys, on a computer, and a switch to turn them off: a letter alone
// can be pressed by mistake, or by voice control.
function Keys() {
  const keyboard = useKeyboard();
  const on = useKeys();
  const label = useId();
  if (!keyboard) return null;
  const k = (name: string) => <kbd className="rounded-[3px] border border-rule px-1 font-mono text-[11.5px] text-ink2">{name}</kbd>;
  return (
    <Row
      label="Keyboard shortcuts"
      labelId={label}
      sub={on ? undefined : "Off: letters do nothing outside the message box."}
      end={<Switch on={on} labelledBy={label} set={setKeys} />}
      below={on && (
        <p className="mt-1.5 flex flex-wrap gap-x-3 gap-y-1 text-[13px] text-ink2">
          <span>{k("j")} {k("k")} move</span>
          <span>{k("⏎")} open</span>
          <span>{k("n")} next waiting</span>
          <span>{k(/Mac|iP/.test(navigator.platform) ? "⌘K" : "Ctrl+K")} go to anything</span>
          <span>{k(/Mac|iP/.test(navigator.platform) ? "⌘." : "Ctrl+.")} Activity</span>
          <span>{k("esc")} stop turn</span>
          <span>{k("1")}–{k("9")} answer a question</span>
          <span>{k("?")} settings</span>
        </p>
      )}
    />
  );
}

