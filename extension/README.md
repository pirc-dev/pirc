# pirc-extension

The [pi](https://github.com/earendil-works/pi) extension of
[PiRC](https://pirc.dev): it puts every interactive pi session on a PiRC
relay, so that you can follow and drive it from a phone or another
client.

The quickest way is PiRC's hosted relay, which is end-to-end encrypted:
install the PiRC app from the
[App Store](https://apps.apple.com/app/id6830395005) or
[Google Play](https://play.google.com/store/apps/details?id=dev.pirc.app),
make an account, then run `/pirc join` in pi and scan the QR code it
shows. How the encryption works:
[pirc.dev/security](https://pirc.dev/security/). Or run a relay of your
own, which is not end-to-end encrypted:
[`docs/self-hosting.md`](https://github.com/pirc-dev/pirc/blob/master/docs/self-hosting.md).

This repository holds releases only: the extension built into one file
(`pirc.js`); `loader.js`, which loads it; and `pi-parts.js`, which hands it
the parts of pi it draws images with. Its source is in PiRC's repository,
[pirc-dev/pirc](https://github.com/pirc-dev/pirc), where issues go too.

## Install

It is tested with pi 1.0.0 and the current pi on every change, and expects
pi 1.0.0 or later in 1.x; outside that, `/pirc status` says so.

From 0.3.8 it is on npm, as `pirc-extension`, published from each
release's own archive. Pin it to a release:

```sh
pi install npm:pirc-extension@X.Y.Z
```

To upgrade on a relay of your own, upgrade the relay first, then
install the newer version the same way. `pi update` keeps a pinned install where it is.

Or from this repository, with `git` and `npm`:

```sh
pi install git:github.com/pirc-dev/pirc-extension@vX.Y.Z
```

pi counts the two as different packages, so installed both ways it loads
two copies; the one loaded second does nothing but say so. To move from git
to npm, `pi remove git:github.com/pirc-dev/pirc-extension` first.

Installing without a version follows the latest release instead, on npm
or on this repository's default branch, which moves only when a release
is published: `pi update` then installs the latest release as soon as it
is out, before you have read it. The extension runs in pi, with pi's
access to your machine, so that is the publisher's next release running
there unseen, possibly ahead of your relay. Pin it, unless following along
is what you want.

## Enrol on a relay of your own

On the hosted relay, `/pirc join` is all it takes. On a relay of your
own, in pi:

```
/pirc enrol wss://<relay-address>:<port>
```

The footer reads "pirc: awaiting approval" until the host is approved: in
PiRC's web app, which lists the hosts asking to join, or on the relay,
where `pirc-relay pending` lists them and `pirc-relay approve <key>` admits
one. Compare the key with the one `/pirc status` shows here: the label is
whatever the host claims.

Or, to skip the approval, issue a host token on the relay first
(`pirc-relay add-host --label <name>`) and give it to the command:
`/pirc enrol wss://<relay-address>:<port> <token>`.

`/pirc status` shows the connection, and `/pirc reconnect` reconnects.
The enrolment is saved in `~/.config/pirc/host.json` (or the file
`PIRC_CONFIG` names), with the host's key beside it in `host.key`; every pi
process on the host uses the same key. `PIRC_RELAY` overrides the relay
URL, and `PIRC_TOKEN` supplies a registration token, so a host can be
enrolled without the command; a relay URL without a token asks for approval.

If the relay's certificate is self-signed or from a private CA, set
`NODE_EXTRA_CA_CERTS` to the CA's PEM file in the environment pi starts in.

## pircd

On a hosted relay (`/pirc join`), the pis of a computer share one
background process, pircd: it holds the computer's one connection to the
relay and one channel per client, and carries every pi's sessions. A pi
starts it, and it exits a minute after the last pi has gone. It is on by
default; `"pircd": false` in host.json (or `PIRC_PIRCD=0`) turns it off,
and each pi then connects by itself, as before. `/pirc status` shows it,
and `/pirc pircd restart` replaces it. On a self-hosted relay, pircd runs
only for the launcher (below).

## Where pi runs

Clients name a session by the terminal it runs in. In
[Rex](https://superlogical.com/rex), that is the Rex session and tab
(found through `$REX_BLOCK`, on the server in `$REX_SERVER` or Rex's
default one); in [herdr](https://herdr.dev), the workspace and tab
(through its socket); in [zellij](https://zellij.dev), the session and
tab (through `$ZELLIJ_SESSION_NAME` and `$ZELLIJ_PANE_ID`); in tmux, the
tmux session and window (found through `$TMUX_PANE`); in
[cmux](https://cmux.com), the workspace and tab (through
`$CMUX_SURFACE_ID`). Where several are present, Rex comes first, then
herdr, then zellij, then tmux, then cmux. Rex counts only when pi really runs in that Rex block: a tmux
started inside Rex passes Rex's variables on, and pi there is in tmux.
The names are checked again whenever pi does something: a prompt, a turn
starting or ending, a client's request. So a window renamed while pi sits
idle shows its new name after pi's next turn.

For any other terminal, or to name sessions your own way, another pi
extension can say where pi runs:

```ts
pi.events.emit("pirc:place", { kind: "wezterm", group: "work", window: "api" });
pi.events.emit("pirc:place", { display: "deploys" }); // shown as it is
pi.events.emit("pirc:place", {});   // show nothing
pi.events.emit("pirc:place", null); // back to PiRC's own detection
```

Fields: `kind`, `group` (a Rex or tmux session, a workspace),
`groupNumber`, `window` (a window, a tab), `windowNumber`, `pane` and
`display`, each
optional; names are cut to 128 bytes. A place given this way stands until
the next one, so the extension can update it whenever it likes.

## Questions

A dialog another extension shows in pi's terminal (`ctx.ui.select`,
`confirm`, `input`) is asked of PiRC's clients too, and whichever answers
first wins: an answer from a client closes the terminal's dialog. An
editor or a custom dialog is shown to clients as waiting, and answered
only in the terminal. This wraps pi's `ui` object, which pi does not
document; if a pi version stops allowing it, `/pirc status` says so.

## Opening new agents

A client can stop a pi, and open a new one beside it: in Rex, a tab in
pi's Rex session; in herdr, a tab in its workspace; in zellij, a tab in
its session (a pane in its current tab when no one has the session
open, since zellij then makes no tab); in tmux, a window after pi's; in
cmux, a tab in its workspace; each in the background, named as the
client asks. The new pi
runs in the folder the client chose, with this pi's `PI_*` and `PIRC_*`
settings, and `REX_SERVER`.

`"launch"` in host.json says how: `"auto"` (the default) opens beside
pi's Rex session, herdr workspace or tmux session, else in a background
session `pirc`: in Rex when a Rex server answers, else in tmux; `"rex"`,
`"tmux"`, `"herdr"`, `"zellij"` and `"cmux"` keep to one; or a command of your own
(`docs/design.md`, section 4, "Launching"). On a hosted relay pircd
opens every new agent this way.

With `"pircd": false` in host.json, `"launch"` is not read, and another
pi extension can give the launcher instead:

```ts
pi.events.emit("pirc:launcher", {
  name: "kitty",
  // command is the pi to run; env, the variables to add; name, the
  // window's ("" for none).
  launch: async ({ cwd, command, env, name }) => { /* open it */ },
});
pi.events.emit("pirc:launcher", false); // no launching from this pi
pi.events.emit("pirc:launcher", null);  // back to PiRC's own
```

### With no pi running

Off unless you turn it on. In pi, at the computer:

```
/pirc launcher on      # asks once whether PiRC may update itself
/pirc launcher off
/pirc launcher status
```

`on` installs a launchd agent (macOS) or a systemd user unit (Linux) that
keeps pircd running from login, so your devices can start an agent on this
computer even when no pi runs, opened as `"launch"` says (above). With
`"pircd": false`, it keeps one pi in the window `launcher` of the tmux
session `pirc` instead, with no conversation; new agents open beside it,
so `tmux attach -t pirc` shows them. It installs nothing by itself unless you said yes, which runs
`pi update` for PiRC only, once a day; after any update it restarts on the
new version. On Linux it runs while you are logged in, unless
`loginctl enable-linger` is on. From a shell, `node launcher.js enable
[--auto-update]`, `disable` and `status` do the same, with pi from the
`PATH`.

## Licence

MIT; see `LICENSE`. The bundle includes third-party code, listed in
`NOTICE`, under the licences in `third_party/`.
