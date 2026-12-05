// pircd, the computer's one endpoint on a hosted relay (docs/design.md,
// section 4), shipped as pircd.js beside the extension. A pi starts it,
// detached, with a clean environment, when none answers on the account's
// socket:
//
//   node pircd.js
//
// It serves the account folder PIRC_CONFIG names (else the default
// host.json's), and exits about a minute after the last pi has gone.
import { statSync } from "node:fs";
import { userInfo } from "node:os";

import { accountDir, hasAccount, readInfo, readSecrets, signingKeyOf } from "./account.ts";
import { configPath, loadConfig, pircdSettings } from "./config.ts";
import { Carry } from "./pircd/carry.ts";
import { pircdPaths, privateDir } from "./pircd/files.ts";
import { fileLog, Pircd } from "./pircd/server.ts";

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
  if (!settings.enabled) {
    log(`${new Date().toISOString()} pircd is turned off for ${config}; exiting`);
    process.exit(0);
  }
  const dir = accountDir(config);
  if (!hasAccount(dir)) {
    log(`${new Date().toISOString()} ${config} has joined no hosted account; exiting`);
    process.exit(0);
  }
  const info = readInfo(dir);
  const signingKey = signingKeyOf(readSecrets(dir).signing);
  // A different build at the path it runs from, newer or older, takes over.
  const entry = process.argv[1]!;
  const built = statSync(entry);
  const updated = () => {
    try {
      const now = statSync(entry);
      return now.mtimeMs !== built.mtimeMs || now.size !== built.size;
    } catch {
      return false;
    }
  };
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
    carry: (instanceId, ended) => new Carry({ accountDir: dir, instanceId, computerName: loadConfig().label, log: (line) => log(`${new Date().toISOString()} ${line}`), ended }),
  });
  void pircd.start().catch(fail);
}

main();
