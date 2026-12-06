// pircd, the computer's one endpoint on a hosted relay (docs/design.md,
// section 4), shipped as pircd.js beside the extension. A pi starts it,
// detached, with a clean environment, when none answers on the account's
// socket:
//
//   node pircd.js
//
// It serves the account folder PIRC_CONFIG names (else the default
// host.json's), and exits about a minute after the last pi has gone. With
// the launcher on, launchd or systemd runs it (PIRC_PIRCD_SERVICE=1,
// service.ts) and it never idles out; on a self-hosted relay it then only
// offers the computer's starts_agents session.

const DAY_MS = 24 * 60 * 60 * 1000;
import { statSync } from "node:fs";
import { userInfo } from "node:os";

import { accountDir, hasAccount, readInfo, readSecrets, signingKeyOf } from "./account.ts";
import { configPath, loadConfig, pircdSettings, updateConfigAsync } from "./config.ts";
import { HOSTED_PAYLOAD_BYTES } from "./hosted.ts";
import { runnable } from "./launch.ts";
import { exec, latestOnNpm, newerRelease, RELEASE_CHECK_MS } from "./launcher.ts";
import { Launching, parseLaunch } from "./launching.ts";
import { Carry } from "./pircd/carry.ts";
import { INSTANCE_FILE, pircdPaths, privateDir } from "./pircd/files.ts";
import { LAUNCHES_FILE, Machine } from "./pircd/machine.ts";
import { SelfHosted } from "./pircd/selfhosted.ts";
import { fileLog, keptInstance, Pircd } from "./pircd/server.ts";
import { EXIT_RESTART, SERVICE_ENV } from "./service.ts";

// Set by sh/release.sh when it bundles the extension; "dev" from source.
declare const PIRC_VERSION: string | undefined;
const VERSION = typeof PIRC_VERSION === "string" ? PIRC_VERSION : "dev";

function main(): void {
  process.umask(0o077);
  const config = configPath();
  const settings = pircdSettings(config);
  const uid = userInfo().uid;
  const paths = pircdPaths(config, settings);
  privateDir(paths.stateDir, uid);
  const log = fileLog(paths.stateDir);
  const fail = (e: unknown) => {
    log(`${new Date().toISOString()} pircd failed: ${(e as Error)?.stack ?? String(e)}`);
    process.exit(1);
  };
  process.on("uncaughtException", fail);
  process.on("unhandledRejection", fail);
  const service = process.env[SERVICE_ENV] === "1";
  // The launcher's service runs pircd while the launcher is on, with
  // pircd off too, then only to launch: the pis connect directly.
  if (!settings.enabled && !(service && settings.launcher)) {
    log(`${new Date().toISOString()} pircd is turned off for ${config}; exiting`);
    process.exit(0);
  }
  // A newer release on npm, for an install from npm, said on the
  // launcher's session as today's launcher pi says it.
  let newer = "";
  if (service) {
    const look = async () => {
      const source = pircdSettings(config).service?.source ?? "";
      const latest = await latestOnNpm(source);
      newer = latest !== undefined && newerRelease(latest, VERSION) ? latest : "";
    };
    void look();
    setInterval(() => void look(), RELEASE_CHECK_MS).unref();
  }
  const stamp = (line: string) => log(`${new Date().toISOString()} ${line}`);
  const machineFor = (instanceId: string) => {
    // What its announcement says changed by itself (whether a Rex server
    // answers): whoever announces it is told (Machine.onChange).
    const m: Machine = new Machine({
      instanceId,
      version: VERSION,
      launcher: () => pircdSettings(config).launcher,
      setting: () => parseLaunch(pircdSettings(config).launch),
      service: () => pircdSettings(config).service,
      updateAvailable: () => newer,
      launching: new Launching({ log: stamp, onChange: () => m.onChange?.() }),
      maxPayloadBytes: HOSTED_PAYLOAD_BYTES,
      log: stamp,
      launchesFile: `${paths.stateDir}/${LAUNCHES_FILE}`,
    });
    return m;
  };
  // The person's choice, saved with the launcher: pi update of PiRC's
  // package once a day, after which pircd sees a different build and
  // exits to be started again.
  let updating = false;
  const everyCheck = () => {
    const s = pircdSettings(config).service;
    if (!service || updating || !s?.autoUpdate || !s.source) return;
    if (s.updatedAt !== undefined && Date.now() - s.updatedAt < DAY_MS) return;
    updating = true;
    void (async () => {
      try {
        const env = { ...process.env, PATH: s.path };
        const pi = await runnable(s.pi?.length ? s.pi : ["pi"], env);
        await exec(pi[0]!, [...pi.slice(1), "update", s.source], env);
        stamp(`updated ${s.source}`);
      } catch (e) {
        // Tried again tomorrow.
        stamp(`pi update: ${(e as Error).message}`);
      } finally {
        try {
          // Waiting for the lock never holds up pircd's pis.
          await updateConfigAsync((f) => ({ ...f, launcherService: { ...(f.launcherService ?? s), updatedAt: Date.now() } }), config);
        } catch (e) {
          stamp(`host.json: ${(e as Error).message}`);
        }
        updating = false;
      }
    })();
  };
  const dir = accountDir(config);
  if (!hasAccount(dir)) {
    const host = loadConfig();
    // A self-hosted relay: only the launcher's session, and only with the launcher on.
    if (settings.launcher && host.relay && !host.relay.startsWith("pirc-e2e:") && !host.removed) return selfHosted(host, machineFor, stamp, everyCheck);
    log(`${new Date().toISOString()} ${config} has joined no hosted account; exiting`);
    process.exit(0);
  }
  const info = readInfo(dir);
  const signingKey = signingKeyOf(readSecrets(dir).signing);
  const updated = updatedCheck();
  const pircd = new Pircd({
    paths,
    version: VERSION,
    idleMs: settings.idleMs,
    account: { accountId: info.accountId, signingKey },
    accountDir: dir,
    enabled: () => pircdSettings(config).enabled,
    updated,
    uid,
    log,
    exit: (code) => process.exit(code),
    service,
    launcher: () => pircdSettings(config).launcher,
    everyCheck,
    carry: (instanceId, ended) => new Carry({ accountDir: dir, instanceId, computerName: loadConfig().label, log: stamp, ended, machine: machineFor(instanceId) }),
  });
  void pircd.start().catch(fail);
}

// A different build at the path it runs from, newer or older, takes over.
function updatedCheck(): () => boolean {
  const entry = process.argv[1]!;
  const built = statSync(entry);
  return () => {
    try {
      const now = statSync(entry);
      return now.mtimeMs !== built.mtimeMs || now.size !== built.size;
    } catch {
      return false;
    }
  };
}

function selfHosted(host: ReturnType<typeof loadConfig>, machineFor: (instanceId: string) => Machine, log: (line: string) => void, everyCheck: () => void): void {
  const config = configPath();
  const paths = pircdPaths(config, pircdSettings(config));
  const instanceId = keptInstance(`${paths.stateDir}/${INSTANCE_FILE}`);
  const machine = machineFor(instanceId);
  const s = new SelfHosted({ config: host, instanceId, version: VERSION, machine, log });
  machine.onChange = () => s.announce();
  s.start();
  log(`pircd ${VERSION}: the launcher on the self-hosted relay ${host.relay}, instance ${instanceId}`);
  const updated = updatedCheck();
  let launch = JSON.stringify(pircdSettings(config).launch);
  const stop = (code: number, why: string) => {
    log(`stopping: ${why}`);
    s.stop();
    setTimeout(() => process.exit(code), 200).unref();
  };
  setInterval(() => {
    const now = pircdSettings(config);
    if (!now.launcher) return stop(0, "the launcher was turned off");
    if (updated()) return stop(EXIT_RESTART, "a different PiRC was installed");
    if (JSON.stringify(now.launch) !== launch) {
      launch = JSON.stringify(now.launch);
      s.announce();
    }
    everyCheck();
  }, 10_000);
  process.on("SIGTERM", () => stop(0, "pircd was asked to stop"));
  process.on("SIGINT", () => stop(0, "pircd was interrupted"));
}

main();
