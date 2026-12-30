// PiRC's pi extension: puts every interactive pi session on a PiRC relay.
import { create } from "@bufbuild/protobuf";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { relayURL } from "@pirc/relay-client";
import { hostedOrigin } from "@pirc/relay-client/hosted";

import { accountDir, hasAccount, readInfo, readSecrets, signingKeyOf } from "./account.ts";
import { configPath, loadConfig, pircdSettings, saveRelay, selfHostedPircd, updateConfig } from "./config.ts";
import { claimLoad, installOf, packageRoot } from "./copies.ts";
import { Host } from "./host.ts";
import { watchMessages } from "./extmessages.ts";
import { errorText, SESSION_COMMANDS } from "./live.ts";
import { LAUNCHER_EVENT, onPath, piCommand, runnable } from "./launch.ts";
import { disable, enable, enabled, installedVersion, keptEnv, LAUNCHER_FLAG, latestOnNpm, newerInstalled, newerRelease, RELEASE_CHECK_MS, TMUX_SESSION, UPDATE_CHECK_MS } from "./launcher.ts";
import { loadPhotos, onConverted, PHOTO_ENTRY, photoRenderer, type PiParts } from "./photos.ts";
import { piVersion } from "./pi.ts";
import { herdrAt, ownReport, reportFrame, tmuxAt } from "./launching.ts";
import { pircdPaths } from "./pircd/files.ts";
import * as service from "./service.ts";
import { cleanEnv, pircdCommand, PircdLink } from "./pircd/link.ts";
import { MODEL_MINOR, type PiFrameKind } from "./pircd/wire.ts";
import { ModelAdapter } from "./model/adapter.ts";
import { ManifestSchema, RelayMode, type PircdWelcome } from "@pirc/protocol/local";
import { agent } from "@pirc/protocol/agents";
import { PLACE_EVENT, run } from "./place.ts";
import { rexHere } from "./rex.ts";
import { KIT_TESTED, KIT_TOOLS, kitVersion } from "./tuikit.ts";

// Set by sh/release.sh when it bundles the extension; "dev" from source.
declare const PIRC_VERSION: string | undefined;
// pi, as protocol/agents.json lists it.
const PI = agent("pi");
const EXTENSION_VERSION = typeof PIRC_VERSION === "string" ? PIRC_VERSION : "dev";

// Process-wide state, on globalThis: pi re-runs the factory for every
// session the process has, and can load the extension twice, as separate
// module instances, into one process. Each load gets its own `pi`; the
// host serves the session through the newest one (Host.bind), so the
// other load's handlers find no session and do nothing. Handlers look the
// host up when they run, since a newer load can replace it.
interface ProcessState {
  host: Host;
  // The code that made the host (LOAD).
  load?: string;
  // The event bus other extensions tell PiRC things on: the interactive
  // session's alone (listenOn). pi-subagents binds every extension, this
  // one included, onto each subagent's session in the same process; those
  // loads leave it be.
  bus?: ExtensionAPI["events"];
  stopAsk?: () => void;
  stopSubagents?: () => void;
  stopBackground?: () => void;
  // Why clients' photos cannot be shown in pi's chat, once said.
  photosProblem?: string;
  // That PiRC is installed twice, once said (copies.ts).
  twiceSaid?: boolean;
  // A launcher's look for a newer extension installed under it, and for
  // a newer release to say is available.
  updateWatch?: NodeJS.Timeout;
  releaseWatch?: NodeJS.Timeout;
  // The link to the computer's pircd, when it is turned on, and the code
  // that made it.
  pircd?: PircdLink;
  pircdLoad?: string;
  // The launcher's service looked at, once a process (service.ts).
  serviceChecked?: boolean;
}
// A release is known by its version; a build from source is new at every
// load, so that /reload always runs the code as it now is.
const LOAD = typeof PIRC_VERSION === "string" ? PIRC_VERSION : `dev ${randomBytes(4).toString("hex")}`;
const KEY = Symbol.for("pirc.extension");
const proc = ((globalThis as Record<symbol, unknown>)[KEY] ??= {}) as ProcessState;

const USAGE = "usage: /pirc [status | enrol <relay-url> [token] | join [relay-origin] | leave | reconnect | launcher [on | off | status] | pircd restart]";
// The hosted relay /pirc join joins by default.
const HOSTED_ORIGIN = "wss://relay.pirc.dev";

// What launching beside this pi needs, for pircd (local version 3).
async function reportTo(link: PircdLink): Promise<void> {
  try {
    const command = await runnable(piCommand()).catch(() => piCommand());
    const r = await ownReport(process.env, command, () => tmuxAt(process.env), () => herdrAt(process.env), () => rexHere(process.env, run));
    r.agentPid = process.pid;
    const sent = link.sendFrame(reportFrame(r));
    proc.host.log(`pircd: ${sent ? "reported" : "could not report"} what launching beside this pi needs`);
  } catch (err) {
    proc.host.fail("launch report", err);
  }
}

// The launcher's item made to match "launcher" in host.json, which alone
// decides it, whatever this pi's environment says of pircd: installed
// while it is true (running pircd only to launch when pircd is off),
// removed while it is not. With pircd on here, a launcher from before
// pircd is moved into it first. Under the item's lock, so that two pis
// never change it at once. Says what it did at pi's terminal.
async function checkService(root: string, say: (text: string, level: "info" | "warning" | "error") => void): Promise<void> {
  if (!service.managed()) return;
  const config = configPath();
  const settings = pircdSettings(config);
  const paths = pircdPaths(config, settings);
  const log = `${paths.stateDir}/pircd.log`;
  // Nothing to change: no lock taken, nothing written.
  const work = (s: typeof settings) => (s.enabled && service.oldInstalled()) || s.launcher !== service.installed(paths.id);
  if (!work(settings)) return;
  const release = await service.lockService(config);
  try {
    if (settings.enabled) {
      const moved = await service.migrate({ id: paths.id, config, root, log, settings: (autoUpdate) => serviceSettings(root, autoUpdate) });
      if (moved) say(moved, "info");
    }
    const now = pircdSettings(config);
    const there = service.installed(paths.id);
    if (now.launcher && !there) {
      if (!now.service) return say('pirc: "launcher" is on in host.json but its settings are missing: /pirc launcher on', "warning");
      await service.install({ id: paths.id, config, root, service: now.service, log });
      proc.host.log("pircd: installed the launcher's service");
    } else if (!now.launcher && there) {
      await service.remove({ id: paths.id });
      proc.host.log("pircd: removed the launcher's service");
    }
  } finally {
    release();
  }
}

// The launcher's saved settings, from this pi: what a service's bare
// environment lacks.
function serviceSettings(root: string, autoUpdate: boolean) {
  const env = keptEnv(process.env);
  for (const k of ["SHELL", "TMUX_TMPDIR", "REX_SERVER"]) if (process.env[k]) env[k] = process.env[k]!;
  return { pi: piCommand(), path: process.env.PATH ?? "/usr/bin:/bin", env, source: installOf(root), autoUpdate };
}

// Links this pi to the computer's pircd (docs/design.md, section 4) when
// it is turned on and the computer is in a hosted account; a newer load
// replaces an older load's link.
// The host is told how to reach the relay as the link's state and pircd's
// relay connection say (host.ts, usePircd). `again` makes a new link even
// for this load: after a join or a leave.
function linkPircd(root: string, again = false): void {
  const config = configPath();
  const settings = pircdSettings(config);
  const dir = accountDir(config);
  if (proc.pircd && proc.pircdLoad === LOAD && !again) return;
  proc.pircd?.close();
  proc.pircd = undefined;
  // On a self-hosted relay, only with the session model (host.ts, selfHostedPircd).
  const served = () => hasAccount(dir) || selfHostedPircd(loadConfig());
  if (!settings.enabled || !served()) return;
  let mode = RelayMode.UNSPECIFIED;
  let version = 0;
  // On the session model (local version 4), when opted in and pircd
  // offers it: one adapter for this link, its sessions kept across
  // reconnects.
  let model: ModelAdapter | undefined;
  // How pircd starts a pi, for its Manifest: known a moment later, and
  // sent again then.
  let launch: string[] = [];
  if (settings.model) {
    void proc.host.piCommand().then(
      (c) => {
        launch = c;
        model?.manifestChanged();
      },
      () => {},
    );
  }
  const adapter = () =>
    (model ??= new ModelAdapter(
      { sendFrame: (f) => link.sendFrame(f as PiFrameKind) },
      () => create(ManifestSchema, {
        agent: { id: PI.id, name: PI.name, version: proc.host.versions.pi, adapterVersion: EXTENSION_VERSION },
        launchCommand: launch,
        nameArgs: ["--name", "{}"],
        resumeArgs: ["--session", "{}"],
        minor: MODEL_MINOR,
      }),
      (line) => proc.host.log(line),
      (list) => proc.host.pastSessions(list),
    ));
  const carried = (welcome: PircdWelcome) => ({ kind: "carried" as const, send: (k: PiFrameKind) => link.sendFrame(k), signingKey: welcome.signingKey, ...(welcome.version >= 4 ? { model: adapter() } : {}) });
  const uid = process.getuid?.() ?? -1;
  const node = existsSync(process.execPath) ? process.execPath : (onPath("node", process.env.PATH) ?? "node");
  const link = new PircdLink({
    paths: pircdPaths(config, settings),
    uid,
    instanceId: proc.host.instanceId,
    version: EXTENSION_VERSION,
    expected: () => {
      try {
        // A self-hosted relay's pircd names no account.
        if (!hasAccount(dir)) return selfHostedPircd(loadConfig()) ? { accountId: new Uint8Array(), signingKey: new Uint8Array() } : undefined;
        return { accountId: readInfo(dir).accountId, signingKey: signingKeyOf(readSecrets(dir).signing) };
      } catch {
        return undefined;
      }
    },
    enabled: () => pircdSettings(config).enabled && served(),
    command: () => pircdCommand(root, node),
    ...(settings.model ? { maxVersion: 5 } : {}),
    // One pircd per computer, the newest build: with the model, which the
    // agents' other packages share.
    ...(settings.model ? { build: { version: EXTENSION_VERSION, file: join(root, "pircd.js") } } : {}),
    env: cleanEnv(process.env, settings.model),
    cwd: homedir(),
    systemd: process.platform === "linux" && existsSync(`/run/user/${uid}/systemd/private`),
    startService: async () => {
      const id = pircdPaths(config, pircdSettings(config)).id;
      if (!service.managed() || !pircdSettings(config).launcher || !service.installed(id)) return false;
      await service.start({ id });
      return true;
    },
    log: (line) => proc.host.log(line),
    say: (text, level) => proc.host.notify(text, level),
    onState: (st) => {
      if (proc.pircd !== link) return;
      switch (st.kind) {
        case "connected":
          version = st.welcome.version;
          mode = RelayMode.UNSPECIFIED;
          if (version >= 4) {
            adapter().onConnected(version);
            const replies = proc.host.keptReplies();
            if (replies.length) link.sendFrame({ case: "keptReplies", value: { replies } });
          } else model?.lost();
          if (version >= 3) void reportTo(link);
          // Version 1 carries nothing: this pi keeps its own connection.
          return proc.host.usePircd(version >= 2 ? carried(st.welcome) : { kind: "direct" });
        case "connecting":
          model?.lost();
          return proc.host.usePircd({ kind: "waiting" });
        case "direct":
          model?.lost();
          return proc.host.usePircd({ kind: "direct" });
        case "stopped":
          model?.lost();
          return proc.host.usePircd({ kind: "stopped", why: st.why });
      }
    },
    onFrame: (f) => {
      if (proc.pircd !== link) return;
      if (model?.onFrame(f)) return;
      const k = f.kind;
      switch (k.case) {
        case "relay": {
          proc.host.pircdRelayState(k.value);
          if (k.value.mode === mode || link.state.kind !== "connected") return;
          mode = k.value.mode;
          return proc.host.usePircd(mode === RelayMode.DIRECT ? { kind: "direct" } : carried(link.state.welcome));
        }
        case "request":
          return proc.host.carriedRequest(k.value.id, k.value.sessionId, k.value.clientKey, k.value.message);
        case "pushed":
          return proc.host.pushed(k.value.sessionId, k.value.number);
      }
    },
  });
  proc.pircd = link;
  proc.pircdLoad = LOAD;
  link.start();
}

async function pircdReport(): Promise<string> {
  const link = proc.pircd;
  if (!link) return pircdSettings(configPath()).enabled ? "pircd: on, but this computer has joined no hosted account" : "";
  const lines = [link.describe()];
  const st = await link.status();
  if (st) {
    const up = Math.round((Date.now() - Number(st.startedMs)) / 60_000);
    lines.push(`pircd up ${up} min, ${st.pis} pi${st.pis === 1 ? "" : "s"} connected, ${st.channels} channel${st.channels === 1 ? "" : "s"} open`);
  }
  return lines.join("\n");
}

// What other extensions run, watch and ask beside the session, heard on the
// served session's bus: at its start, so that a subagent's session, whose
// load of this extension runs in the same process, never takes them over.
function listenOn(events: ExtensionAPI["events"]): void {
  proc.bus = events;
  // Questionnaires another extension asks (questions.ts).
  proc.stopAsk?.();
  proc.stopAsk = proc.host.dialogs.listen(events);
  // What pi-subagents runs beside the session (pi/subagents.ts).
  proc.stopSubagents?.();
  proc.stopSubagents = proc.host.subagents.listen(events);
  // What other extensions run or watch beside it (pi/background.ts).
  proc.stopBackground?.();
  proc.stopBackground = proc.host.background.listen(events);
}

export default async function (pi: ExtensionAPI): Promise<void> {
  // Another install of PiRC that pi loaded first runs instead (copies.ts),
  // and has the host: this copy only says so, once a process.
  const twice = claimLoad(pi.events, packageRoot(import.meta.url));
  if (twice) {
    pi.on("session_start", (_e, ctx: ExtensionContext) => {
      if (ctx.mode !== "tui" || proc.twiceSaid) return;
      proc.twiceSaid = true;
      proc.host?.log(twice);
      ctx.ui.notify(twice, "error");
    });
    return;
  }
  // A pi that only starts agents, kept by the launcher's service
  // (launcher.ts).
  pi.registerFlag(LAUNCHER_FLAG, { description: "PiRC: only start agents for clients, with no conversation (the launcher's service runs this)", type: "boolean", default: false });
  // The first load in a process makes its host. In the factory, not when
  // the module is evaluated, so that a copy that does not run never makes
  // one.
  if (!proc.host) {
    proc.host = Host.succeeding(undefined, randomBytes(8).toString("hex"), { pi: piVersion(), extension: EXTENSION_VERSION });
    proc.load = LOAD;
  }
  // Only interactive sessions are put on the relay; `pi -p` runs are not.
  let active = false;

  // Runs a handler for the session this `pi` belongs to, and never lets an
  // error of ours reach pi.
  const on = <T>(where: string, fn: (live: NonNullable<ReturnType<Host["liveFor"]>>, e: T) => void) => (e: T) => {
    const live = proc.host.liveFor(pi);
    if (!live) return;
    try {
      fn(live, e);
    } catch (err) {
      proc.host.fail(where, err);
    }
  };

  // A client's images, after its message in pi's chat (photos.ts). The
  // renderer needs pi-tui by the time pi draws a chat, which it can before
  // session_start; pi waits for this function.
  // The published package's pi-parts.js leaves pi's own modules for it.
  const photos = await loadPhotos((globalThis as Record<symbol, PiParts | undefined>)[Symbol.for("pirc.piParts")]);
  pi.registerEntryRenderer(PHOTO_ENTRY, photoRenderer(
    (id) => {
      // An older load's host, kept by a newer one, may lack it.
      const e = proc.host.entry?.(id);
      return e?.type === "message" ? e.message : undefined;
    },
    () => pi.getSettings(),
  ));
  onConverted(() => proc.host.redraw());

  pi.on("session_start", (e, ctx: ExtensionContext) => {
    if (ctx.mode !== "tui") return;
    active = true;
    // /reload after an update loads new code into a process whose host the
    // old code made (any version, also those from before LOAD was kept): the
    // new code takes its session over, else it would run on the old code
    // until pi restarts. Only here, as the interactive session starts: other
    // loads in the same process (a subagent's session, which pi-subagents
    // loads from disk in print mode) never bind the session, and taking the
    // host there would drop the session's events from then on.
    if (proc.load !== LOAD) {
      proc.host = Host.succeeding(proc.host, randomBytes(8).toString("hex"), { pi: piVersion(), extension: EXTENSION_VERSION });
      proc.load = LOAD;
    }
    try {
      listenOn(pi.events);
      proc.host.startsAgents = pi.getFlag(LAUNCHER_FLAG) === true;
      // A launcher restarts once pi update has put a newer extension under
      // it: it has no conversation to lose, and its service starts it again.
      if (proc.host.startsAgents) ctx.ui.notify("pirc: this pi only starts agents for your devices; /pirc launcher off turns that off", "info");
      if (proc.host.startsAgents && !proc.updateWatch) {
        const root = packageRoot(import.meta.url);
        proc.updateWatch = setInterval(() => {
          if (newerInstalled(EXTENSION_VERSION, installedVersion(root))) ctx.shutdown();
        }, UPDATE_CHECK_MS);
        proc.updateWatch.unref();
        const look = async () => {
          const latest = await latestOnNpm(installOf(root));
          const newer = latest !== undefined && newerRelease(latest, EXTENSION_VERSION) ? latest : "";
          if (newer !== proc.host.newerRelease) {
            proc.host.newerRelease = newer;
            proc.host.announceAgain();
          }
        };
        void look();
        proc.releaseWatch = setInterval(() => void look(), RELEASE_CHECK_MS);
        proc.releaseWatch.unref();
      }
      // Said once a process: why clients' photos cannot be shown.
      if (photos.problem && !proc.photosProblem) {
        proc.photosProblem = photos.problem;
        proc.host.fail("photos", new Error(photos.problem));
        ctx.ui.notify(`pirc: clients' photos cannot be shown in this pi's chat: ${photos.problem}`, "warning");
      }
      proc.host.dialogs.install(ctx.ui, () => proc.host.dialogs);
      proc.host.widgets.install(ctx.ui, () => proc.host.widgets);
      proc.host.messagesProblem = watchMessages(ctx.sessionManager, (m) => proc.host.extensionMessage(m));
      const root = packageRoot(import.meta.url);
      // A link to pircd tells it, and pircd stops (a leave) or makes way for
      // one of the new account (a join); with no link, one is made.
      proc.host.onAccountChanged = () => {
        if (proc.pircd?.sendFrame({ case: "accountChanged", value: {} })) return;
        try {
          linkPircd(root, true);
        } catch (err) {
          proc.host.fail("pircd", err);
          proc.host.usePircd({ kind: "direct" });
        }
      };
      proc.host.bind(pi, ctx, e);
      proc.host.log(`photos: ${photos.from}`);
      if (!proc.serviceChecked) {
        proc.serviceChecked = true;
        void checkService(root, (text, level) => ctx.ui.notify(text, level)).catch((err) => proc.host.fail("launcher service", err));
      }
      try {
        linkPircd(root);
      } catch (err) {
        proc.host.fail("pircd", err);
        proc.host.usePircd({ kind: "direct" });
      }
      // A chat pi drew before the session was the extension's has its
      // photos to draw now.
      proc.host.redraw();
    } catch (err) {
      proc.host.fail("session_start", err);
    }
  });
  // Other extensions send their tasks again (pi/background.ts); apart from
  // the handler above, so nothing failing there skips it.
  pi.on("session_start", (_e, ctx: ExtensionContext) => {
    if (ctx.mode === "tui") proc.host.background.sessionStarted();
  });
  pi.on("session_shutdown", (e) => {
    // A subagent's session, or a `pi -p` run: not the one served.
    if (!active) return;
    // Other extensions' buses take no posts from here on (pi/background.ts),
    // and the next session's load listens on its own.
    proc.host.subagents.shutdown();
    proc.host.background.shutdown(e.reason);
    if (proc.bus === pi.events) proc.bus = undefined;
    offPlace();
    offLauncher();
    try {
      proc.host.unbind(pi, e.reason, e.targetSessionFile);
    } catch (err) {
      proc.host.fail("session_shutdown", err);
    }
  });

  pi.on("message_start", on("message_start", (live, e) => live.onMessageStart(e.message)));
  pi.on("message_update", on("message_update", (live, e) => live.onMessageUpdate(e)));
  pi.on("message_end", on("message_end", (live, e) => live.onMessageEnd(e.message)));
  pi.on("tool_execution_start", on("tool_execution_start", (live, e) => live.onToolStart(e.toolCallId)));
  pi.on("tool_execution_update", on("tool_execution_update", (live, e) => live.onToolUpdate(e)));
  pi.on("tool_execution_end", on("tool_execution_end", (live, e) => live.onToolEnd(e.toolCallId)));
  // Questionnaires asked through pi-tui-kit (tuikit.ts): known by the tool.
  const kitTested = (tool: string) => {
    const path = pi.getAllTools().find((t) => t.name === tool)?.sourceInfo?.path ?? "";
    return path !== "" && KIT_TESTED.test(kitVersion(path));
  };
  pi.on("tool_execution_start", (e) => {
    try {
      if (!Object.hasOwn(KIT_TOOLS, e.toolName)) return;
      proc.host.dialogs.toolStarted(e.toolCallId, e.toolName, e.args, kitTested(e.toolName));
    } catch (err) {
      proc.host.fail("tool_execution_start", err);
    }
  });
  // And its menus PiRC knows, where the tools that use it load a kit
  // checked.
  // pi's /mcp manager is answered from clients on the pi versions it was
  // checked against (questions.ts, mcpScreens).
  const MCP_TESTED = /^1\.1[0-2]\./;
  const menusTested = () => {
    try {
      proc.host.dialogs.menusTested = Object.keys(KIT_TOOLS).some(kitTested);
      proc.host.dialogs.mcpTested = MCP_TESTED.test(piVersion());
    } catch (err) {
      proc.host.fail("pi-tui-kit", err);
    }
  };
  pi.on("session_start", menusTested);
  pi.on("agent_start", menusTested);
  pi.on("tool_execution_end", (e) => {
    try {
      proc.host.dialogs.toolEnded(e.toolCallId);
    } catch (err) {
      proc.host.fail("tool_execution_end", err);
    }
  });
  // A prompt on its way to a run (pi's input comes after commands, before
  // before_agent_start): what a question asked meanwhile holds up.
  pi.on("input", (e) => {
    on("input", (live) => live.onInput())(e);
    return { action: "continue" };
  });
  pi.on("agent_start", on("agent_start", (live) => {
    // pi may have made a new ui object since.
    proc.host.dialogs.install(live.ctx.ui, () => proc.host.dialogs);
    proc.host.widgets.install(live.ctx.ui, () => proc.host.widgets);
    live.onWorking(true);
    void proc.host.places.refresh();
  }));
  pi.on("agent_settled", on("agent_settled", (live) => {
    live.onWorking(false);
    void proc.host.places.refresh();
  }));

  // Another extension can say where pi runs (docs/design.md, section 4):
  // an object with names, an empty one for none, or null for detection.
  // Heard on every load's bus, before its session starts too, and taken
  // from the bus the served session listens on, or any while none does.
  const ours = () => proc.bus === undefined || proc.bus === pi.events;
  const offPlace = pi.events.on(PLACE_EVENT, (data) => {
    if (!ours()) return;
    try {
      proc.host.places.give(data);
    } catch (err) {
      proc.host.fail(PLACE_EVENT, err);
    }
  });
  // Another extension can open new pis for this one (docs/design.md,
  // section 4): a launcher, false for none, or null for the built-in ones.
  // With pircd on the event is retired: the "launch" setting says how.
  const offLauncher = pi.events.on(LAUNCHER_EVENT, (data) => {
    if (!ours()) return;
    try {
      proc.host.launchers.give(data);
    } catch (err) {
      proc.host.fail(LAUNCHER_EVENT, err);
    }
  });
  pi.on("session_info_changed", on("session_info_changed", (live) => live.onAnnouncementChanged()));
  pi.on("model_select", on("model_select", (live) => live.onAnnouncementChanged()));
  pi.on("thinking_level_select", on("thinking_level_select", (live) => live.onAnnouncementChanged()));
  pi.on("session_before_compact", on("session_before_compact", (live) => live.onCompactStart()));
  pi.on("session_compact", on("session_compact", (live, e) => live.onCompact(e.compactionEntry)));
  pi.on("session_compact_failed", on("session_compact_failed", (live) => live.onCompactEnd()));

  pi.on("session_tree", on("session_tree", (live, e) => live.onTree(e.newLeafId)));

  // A client's NewSession, Fork, Clone, Resume, Reload and NavigateTree
  // (SESSION_COMMANDS). After a replacement, this pi's session is gone.
  for (const [which, c] of Object.entries(SESSION_COMMANDS) as [keyof typeof SESSION_COMMANDS, (typeof SESSION_COMMANDS)[keyof typeof SESSION_COMMANDS]][]) {
    pi.registerCommand(c.name, {
      description: c.description,
      handler: async (args, ctx) => {
        proc.host.liveFor(pi)?.onCommandStart(which);
        let failed: string | undefined;
        try {
          failed = await c.run(args.trim(), ctx);
        } catch (err) {
          failed = errorText(err);
        }
        proc.host.liveFor(pi)?.onCommandRan(which, failed);
      },
    });
  }

  pi.registerCommand("pirc", {
    description: "PiRC: status, enrol <relay-url> [token], join [relay-origin], leave, reconnect",
    handler: async (args, ctx) => {
      const [sub = "status", ...rest] = args.trim().split(/\s+/).filter(Boolean);
      switch (sub) {
        case "status": {
          const p = await pircdReport();
          ctx.ui.notify(p ? `${proc.host.statusReport()}\n${p}` : proc.host.statusReport(), "info");
          return;
        }
        case "pircd": {
          if (rest.length !== 1 || rest[0] !== "restart") return ctx.ui.notify(USAGE, "error");
          if (!proc.pircd) return ctx.ui.notify(pircdSettings(configPath()).enabled ? "pirc: pircd runs only for a computer in a hosted account" : "pirc: pircd is off here; without \"pircd\": false in host.json (and PIRC_PIRCD=0) it is on", "error");
          try {
            const config = configPath();
            const s = pircdSettings(config);
            if (s.launcher && s.service && service.managed()) {
              // The service's item now points at this pi's install, and restarts it.
              const paths = pircdPaths(config, s);
              const release = await service.lockService(config);
              try {
                await service.install({ id: paths.id, config, root: packageRoot(import.meta.url), service: s.service, log: `${paths.stateDir}/pircd.log`, restart: true });
              } finally {
                release();
              }
              return ctx.ui.notify("pirc: pircd restarted from this pi's PiRC, by the launcher's service", "info");
            }
            await proc.pircd.restart();
            ctx.ui.notify("pirc: pircd restarted from this pi's PiRC", "info");
          } catch (err) {
            ctx.ui.notify(`pirc: ${(err as Error).message}`, "error");
          }
          return;
        }
        case "enrol":
        case "enroll": {
          // Without a token, the relay holds the key for its operator to
          // approve.
          const [url, token] = rest;
          if (!url || rest.length > 2) return ctx.ui.notify(USAGE, "error");
          if (proc.host.inAccount()) return ctx.ui.notify("pirc: this computer is in a hosted account; /pirc leave first", "error");
          try {
            relayURL(url);
            saveRelay(url);
          } catch (err) {
            return ctx.ui.notify(`pirc: ${(err as Error).message}`, "error");
          }
          proc.host.connect(token);
          // With the session model, pircd holds the sessions there: a link
          // to it, made again where one stopped (a removal stops pircd).
          if (!token && selfHostedPircd(loadConfig())) proc.host.onAccountChanged?.();
          ctx.ui.notify(`pirc: enrolling with ${url}; /pirc status shows the result`, "info");
          return;
        }
        case "join": {
          // Only at pi's own terminal: the code gives control of this machine.
          if (!ctx.hasUI || rest.length > 1) return ctx.ui.notify(ctx.hasUI ? USAGE : "pirc: /pirc join runs only in pi's terminal", "error");
          let origin: string;
          try {
            origin = hostedOrigin(rest[0] ?? HOSTED_ORIGIN);
          } catch (err) {
            return ctx.ui.notify(`pirc: ${(err as Error).message}`, "error");
          }
          proc.host.join(origin, ctx.ui);
          return;
        }
        case "leave":
          if (!ctx.hasUI || rest.length) return ctx.ui.notify(ctx.hasUI ? USAGE : "pirc: /pirc leave runs only in pi's terminal", "error");
          try {
            ctx.ui.notify(proc.host.leave(), "info");
          } catch (err) {
            ctx.ui.notify(`pirc: ${(err as Error).message}`, "error");
          }
          return;
        case "reconnect":
          proc.host.connect();
          ctx.ui.notify("pirc: reconnecting", "info");
          return;
        case "launcher": {
          // Only at the machine: it lets your devices start agents here.
          const [what = "status"] = rest;
          if (rest.length > 1 || !["on", "off", "status"].includes(what)) return ctx.ui.notify(USAGE, "error");
          const ps = pircdSettings(configPath());
          // With pircd on, or its launcher kept on after pircd was turned
          // off, the launcher is a setting, and pircd its service.
          if (ps.enabled || ps.launcher) {
            if (what === "status") return ctx.ui.notify(ps.launcher ? "pirc: this computer starts agents for your devices with no pi running (pircd runs from login); /pirc launcher off stops it" : "pirc: this computer starts agents only while a pi runs; /pirc launcher on lets your devices start one with none running", "info");
            if (!ctx.hasUI) return ctx.ui.notify("pirc: /pirc launcher runs only in pi's terminal", "error");
            try {
              const root = packageRoot(import.meta.url);
              if (what === "off") {
                updateConfig((f) => ({ ...f, launcher: false }));
                await checkService(root, (text, level) => ctx.ui.notify(text, level));
                return ctx.ui.notify("pirc: this computer no longer starts agents with no pi running; the agents it started go on", "info");
              }
              const autoUpdate = await ctx.ui.confirm("PiRC launcher", "Keep PiRC up to date automatically? It would run pi update for PiRC only, once a day. No leaves updates to you.");
              updateConfig((f) => ({ ...f, launcher: true, launcherService: serviceSettings(root, autoUpdate) }));
              await checkService(root, (text, level) => ctx.ui.notify(text, level));
              return ctx.ui.notify(`pirc: this computer now starts agents for your devices with no pi running: pircd runs from login (${autoUpdate ? "PiRC updates itself daily" : "you update it with pi update"}); /pirc launcher off stops it`, "info");
            } catch (err) {
              return ctx.ui.notify(`pirc: ${(err as Error).message}`, "error");
            }
          }
          if (what === "status") {
            return ctx.ui.notify(enabled(configPath()) ? `pirc: this computer starts agents for your devices (tmux session "${TMUX_SESSION}"); /pirc launcher off stops it` : "pirc: this computer starts agents only beside a running pi; /pirc launcher on lets your devices start one with none running", "info");
          }
          if (!ctx.hasUI) return ctx.ui.notify("pirc: /pirc launcher runs only in pi's terminal", "error");
          try {
            if (what === "off") return ctx.ui.notify(await disable({ config: configPath() }), "info");
            const autoUpdate = await ctx.ui.confirm("PiRC launcher", "Keep PiRC up to date automatically? It would run pi update for PiRC only, once a day. No leaves updates to you.");
            const root = packageRoot(import.meta.url);
            const settings = { pi: piCommand(), path: process.env.PATH ?? "/usr/bin:/bin", env: keptEnv(process.env), source: installOf(root), autoUpdate };
            ctx.ui.notify(await enable({ config: configPath(), root, settings }), "info");
          } catch (err) {
            ctx.ui.notify(`pirc: ${(err as Error).message}`, "error");
          }
          return;
        }
        default:
          ctx.ui.notify(USAGE, "error");
      }
    },
  });
}
