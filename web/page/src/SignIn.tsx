// Signing in with a passkey, and making one from a pairing link
// (docs/web.md, section 2). The link's token is after "#", which the
// browser never sends; the page sends it once, to start the passkey.
import { startAuthentication, startRegistration } from "@simplewebauthn/browser";
import { useState } from "react";

import { api, live } from "./live.ts";
import { button, Screen } from "./screen.tsx";
import { useHold } from "./update.ts";

function message(e: unknown): string {
  const err = e as Error;
  // The person closed the passkey prompt.
  if (err.name === "NotAllowedError") return "No passkey was used.";
  return err.message || "Something went wrong.";
}

export function SignIn() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  useHold(busy);
  const go = async () => {
    setBusy(true);
    setError(undefined);
    try {
      const optionsJSON = await api.call<Parameters<typeof startAuthentication>[0]["optionsJSON"]>("/api/login/options", {});
      const response = await startAuthentication({ optionsJSON });
      await api.call("/api/login/verify", { response });
      await live.signedIn();
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Screen title="Your pi and Claude Code sessions, wherever you are." error={error}>
      <button className={button} disabled={busy} onClick={go}>Sign in with a passkey</button>
      <p className="text-center text-[13.5px] leading-snug text-ink3 text-balance">
        No passkey here yet? On the computer that runs PiRC's web app, run <code className="font-mono text-ink2">pirc-web pair</code> and open the link it prints in this browser.
      </p>
    </Screen>
  );
}

export function Pair(p: { done: () => void }) {
  const [token] = useState(() => location.hash.slice(1));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  useHold(busy);
  const go = async () => {
    setBusy(true);
    setError(undefined);
    try {
      const optionsJSON = await api.call<Parameters<typeof startRegistration>[0]["optionsJSON"]>("/api/pair/options", { token });
      const response = await startRegistration({ optionsJSON });
      await api.call("/api/pair/verify", { response });
      // The link is used up: keep it out of the history.
      history.replaceState(null, "", "/");
      await live.signedIn();
      p.done();
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  };
  const lead = "Make a passkey for PiRC in this browser. You will sign in with it from now on.";
  const missing = <>This link has no token. Open the whole link again, or make a new one with <code className="font-mono">pirc-web pair</code>.</>;
  return (
    <Screen title="Add this browser" lead={lead} error={token ? error : missing}>
      <button className={button} disabled={busy || !token} onClick={go}>Make a passkey</button>
    </Screen>
  );
}
