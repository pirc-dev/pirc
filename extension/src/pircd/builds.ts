// One pircd per computer, the newest installed build (docs/design.md,
// section 4). pircd ships in more than one package (the pi extension, the
// Claude Code and Codex plugins), each at its own release. Each package
// puts its pircd bundle, by its PiRC release, in one folder of the
// computer's (`builds`, beside the accounts' state folders); whichever
// package starts pircd, pircd hands over to the newest build there, and a
// pircd that finds a newer build than itself installed stops, so the pis
// start the newer one. A build from source ("dev", or anything that is not
// a release) is never put there and never handed over to.
import { copyFileSync, existsSync, mkdirSync, readdirSync, realpathSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";

/** The file a build is kept as, in its release's folder. */
export const BUILD_FILE = "pircd.js";
/** Builds kept besides the newest, for pircds still running them. */
const KEEP = 3;

/** The computer's builds folder, beside the accounts' state folders. */
export function buildsDir(stateDir: string): string {
  return join(dirname(stateDir), "builds");
}

type Release = { n: [number, number, number]; pre?: string };

function parse(v: string): Release | undefined {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(v.trim());
  return m ? { n: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] } : undefined;
}

/** Whether a version is a release this scheme takes: x.y.z, or x.y.z-pre. */
export function isRelease(v: string): boolean {
  return parse(v) !== undefined;
}

/**
 * Orders two releases: negative when a is older. A pre-release is older
 * than its release; pre-releases compare as text. Not releases: 0.
 */
export function compareReleases(a: string, b: string): number {
  const x = parse(a);
  const y = parse(b);
  if (!x || !y) return 0;
  for (let i = 0; i < 3; i++) if (x.n[i] !== y.n[i]) return x.n[i]! - y.n[i]!;
  if (x.pre === y.pre) return 0;
  if (x.pre === undefined) return 1;
  if (y.pre === undefined) return -1;
  // As semver orders pre-releases: by dot-separated parts, numbers by
  // value and below words, a shorter list first.
  const p = x.pre.split(".");
  const q = y.pre.split(".");
  for (let i = 0; i < Math.max(p.length, q.length); i++) {
    if (p[i] === undefined) return -1;
    if (q[i] === undefined) return 1;
    const pn = /^\d+$/.test(p[i]!);
    const qn = /^\d+$/.test(q[i]!);
    if (pn && qn && Number(p[i]) !== Number(q[i])) return Number(p[i]) - Number(q[i]);
    if (pn !== qn) return pn ? -1 : 1;
    if (p[i] !== q[i]) return p[i]! < q[i]! ? -1 : 1;
  }
  return 0;
}

/**
 * Puts a bundle in the builds folder under its release, unless one is
 * there already. Copied beside its place and renamed in, so a reader
 * never sees half a file, and two packages putting the same release at
 * once leave one whole copy. A source build, or no file, puts nothing.
 */
export function publishBuild(dir: string, version: string, file: string): void {
  if (!isRelease(version) || !/\.m?js$/.test(file) || !existsSync(file)) return;
  const target = join(dir, version, BUILD_FILE);
  if (existsSync(target)) return;
  mkdirSync(join(dir, version), { recursive: true, mode: 0o700 });
  const temp = `${target}.${process.pid}.${Date.now()}`;
  copyFileSync(file, temp);
  try {
    renameSync(temp, target);
  } catch (e) {
    rmSync(temp, { force: true });
    if (!existsSync(target)) throw e;
  }
}

/** The newest build in the folder, if any. */
export function newestBuild(dir: string): { version: string; file: string } | undefined {
  let best: { version: string; file: string } | undefined;
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return undefined;
  }
  for (const v of names) {
    if (!isRelease(v)) continue;
    const file = join(dir, v, BUILD_FILE);
    if (!existsSync(file)) continue;
    if (!best || compareReleases(v, best.version) > 0) best = { version: v, file };
  }
  return best;
}

/** Whether a build newer than `version` is in the folder; never for a source build. */
export function newerInstalled(dir: string, version: string): { version: string; file: string } | undefined {
  if (!isRelease(version)) return undefined;
  const n = newestBuild(dir);
  return n && compareReleases(n.version, version) > 0 ? n : undefined;
}

/**
 * Removes all but the newest few builds, and never `keep` (the one
 * running). A pircd running a removed build has it loaded already.
 */
export function pruneBuilds(dir: string, keep?: string): void {
  let names: string[];
  try {
    names = readdirSync(dir).filter(isRelease);
  } catch {
    return;
  }
  names.sort((a, b) => compareReleases(b, a));
  for (const v of names.slice(KEEP + 1)) {
    if (v === keep) continue;
    rmSync(join(dir, v), { recursive: true, force: true });
  }
}

/** Whether two paths name the same file. */
export function sameFile(a: string, b: string): boolean {
  try {
    if (realpathSync(a) === realpathSync(b)) return true;
    const x = statSync(a);
    const y = statSync(b);
    return x.dev === y.dev && x.ino === y.ino;
  } catch {
    return false;
  }
}
