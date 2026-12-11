// One pircd per computer, the newest installed (extension/src/pircd/builds.ts):
// releases are ordered as semver orders them, each package's bundle is put
// in the builds folder once, the newest is found, a source build never
// takes part, and old builds are pruned but for the one running. Then, as
// real processes: a pircd started from an older build hands over to the
// newest in the folder, with its arguments.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { BUILD_FILE, compareReleases, isRelease, newerInstalled, newestBuild, pruneBuilds, publishBuild, sameFile } from "../src/pircd/builds.ts";

const scratch = mkdtempSync(join(tmpdir(), "pirc-builds-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

function bundle(name: string, body: string): string {
  const f = join(scratch, name);
  writeFileSync(f, body);
  return f;
}

test("releases order as semver orders them", () => {
  const ordered = ["0.9.9", "1.0.0-alpha", "1.0.0-alpha.1", "1.0.0-alpha.beta", "1.0.0-beta.2", "1.0.0-beta.11", "1.0.0-rc.1", "1.0.0", "1.0.1", "1.10.0"];
  for (let i = 0; i < ordered.length - 1; i++) {
    assert.ok(compareReleases(ordered[i]!, ordered[i + 1]!) < 0, `${ordered[i]} < ${ordered[i + 1]}`);
    assert.ok(compareReleases(ordered[i + 1]!, ordered[i]!) > 0);
  }
  assert.equal(compareReleases("1.2.3", "1.2.3"), 0);
  for (const v of ["dev", "dev+abc123", "1.2", "1.2.3+build", ""]) assert.equal(isRelease(v), false, v);
});

test("each release is kept once; the newest is found; a source build takes no part", () => {
  const dir = join(scratch, "b1");
  publishBuild(dir, "0.4.0", bundle("a.js", "a"));
  publishBuild(dir, "0.5.0", bundle("b.js", "b"));
  publishBuild(dir, "0.5.0", bundle("c.js", "other")); // already there: kept as it was
  publishBuild(dir, "dev", bundle("d.js", "dev")); // source: never kept
  publishBuild(dir, "0.6.0", join(scratch, "missing.js")); // no file: nothing
  publishBuild(dir, "0.7.0", bundle("e.ts", "ts")); // not a bundle: nothing
  assert.deepEqual(readdirSync(dir).sort(), ["0.4.0", "0.5.0"]);
  assert.equal(readFileSync(join(dir, "0.5.0", BUILD_FILE), "utf8"), "b");
  assert.deepEqual(newestBuild(dir), { version: "0.5.0", file: join(dir, "0.5.0", BUILD_FILE) });
  assert.equal(newerInstalled(dir, "0.4.0")?.version, "0.5.0");
  assert.equal(newerInstalled(dir, "0.5.0"), undefined);
  assert.equal(newerInstalled(dir, "0.5.0-rc.1")?.version, "0.5.0");
  assert.equal(newerInstalled(dir, "dev"), undefined, "a source build never hands over");
  assert.equal(newestBuild(join(scratch, "none")), undefined);
});

test("pruning keeps the newest few and the one running", () => {
  const dir = join(scratch, "b2");
  for (const v of ["0.1.0", "0.2.0", "0.3.0", "0.4.0", "0.5.0", "0.6.0"]) publishBuild(dir, v, bundle(`p${v}.js`, v));
  pruneBuilds(dir, "0.1.0");
  assert.deepEqual(readdirSync(dir).sort(), ["0.1.0", "0.3.0", "0.4.0", "0.5.0", "0.6.0"]);
});

test("sameFile", () => {
  const f = bundle("s.js", "s");
  assert.ok(sameFile(f, join(scratch, ".", "s.js")));
  assert.ok(!sameFile(f, bundle("t.js", "s")));
  assert.ok(!sameFile(f, join(scratch, "nope.js")));
});

// The hand-over as pircd-cli does it, in a small stand-in: an older build
// finds a newer one and runs it in its place, arguments kept.
test("an older build hands over to the newest, in its place", () => {
  const dir = join(scratch, "b3");
  const handOver = `
    import { newerInstalled, publishBuild, sameFile } from ${JSON.stringify(join(import.meta.dirname, "../src/pircd/builds.ts"))};
    const [dir, version] = process.argv.slice(2);
    publishBuild(dir, version, process.argv[1]);
    const n = newerInstalled(dir, version);
    if (n && !sameFile(n.file, process.argv[1])) process.execve(process.execPath, [process.execPath, ...process.execArgv, n.file, ...process.argv.slice(2)], process.env);
    console.log("ran " + version);
  `;
  const older = bundle("older.js", handOver);
  const newer = bundle("newer.mjs", `console.log("newest ran with " + process.argv.slice(2).join(" "));`);
  publishBuild(dir, "0.9.0", newer);
  const r = spawnSync(process.execPath, [...process.execArgv, older, dir, "0.8.0"], { encoding: "utf8" });
  assert.equal(r.stderr, "");
  assert.equal(r.stdout.trim(), `newest ran with ${dir} 0.8.0`);
  assert.ok(existsSync(join(dir, "0.8.0", BUILD_FILE)), "the older build was kept too");
  const s = spawnSync(process.execPath, [...process.execArgv, join(dir, "0.9.0", BUILD_FILE), dir, "0.9.0"], { encoding: "utf8" });
  assert.equal(s.stdout.trim(), `newest ran with ${dir} 0.9.0`);
});

test("a build counts while a package that put it there still has it: a downgrade takes it out", async () => {
  const { utimesSync } = await import("node:fs");
  const dir = join(scratch, "downgrade");
  const pkg = bundle("pkg-pircd.js", "// 1.2.0");
  publishBuild(dir, "1.1.0", bundle("other-pircd.js", "// 1.1.0"));
  publishBuild(dir, "1.2.0", pkg);
  assert.equal(newestBuild(dir)?.version, "1.2.0");
  writeFileSync(pkg, "// 1.0.0, downgraded");
  utimesSync(pkg, new Date(), new Date(Date.now() + 5000));
  assert.equal(newestBuild(dir)?.version, "1.1.0");
  pruneBuilds(dir, "1.1.0");
  assert.deepEqual(readdirSync(dir).sort(), ["1.1.0"]);
});

test("a build run from the folder does not vouch for itself", () => {
  const dir = join(scratch, "self");
  const pkg = bundle("self-pircd.js", "// 2.0.0");
  publishBuild(dir, "2.0.0", pkg);
  const copy = newestBuild(dir)!.file;
  rmSync(pkg);
  publishBuild(dir, "2.0.0", copy);
  assert.equal(newestBuild(dir), undefined);
});
