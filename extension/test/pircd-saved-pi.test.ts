// pi's saved sessions listed by pircd while no pi runs: a computer running
// no agent offers its folders to start one in.
import { create } from "@bufbuild/protobuf";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ErrorCode } from "@pirc/protocol";
import { ComputerSchema, ListPastSessionsSchema } from "@pirc/protocol/v2";
import type { Manifest } from "@pirc/protocol/local";
import { piSavedSessions } from "../src/pircd/carry.ts";
import { computerOf } from "../src/pircd/computer.ts";
import { ModelHost } from "../src/pircd/model.ts";

const list = (o: { folder?: string; max?: number } = {}) => create(ListPastSessionsSchema, { agent: "pi", ...o });

const piManifest = (): Manifest =>
  ({ $typeName: "pirc.local.v1alpha1.Manifest", agent: { $typeName: "pirc.v2alpha1.Agent", id: "pi", name: "pi", version: "1", adapterVersion: "1.0.0" }, launchCommand: ["/x/pi"], launchEnv: {}, nameArgs: [], resumeArgs: [], catalogueCommand: [], minor: 7, headless: false }) as Manifest;

test("pi's saved sessions, read with pi's own package from the command that runs it: newest first, each with its folder", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pirc-saved-pi-"));
  try {
    const root = join(dir, "lib", "node_modules", "pi");
    mkdirSync(join(root, "dist"), { recursive: true });
    writeFileSync(join(root, "package.json"), JSON.stringify({ name: "@earendil-works/pi-coding-agent", main: "dist/index.js", type: "module" }));
    writeFileSync(join(root, "dist", "cli.js"), "");
    writeFileSync(
      join(root, "dist", "index.js"),
      `export const SessionManager = { listAll: async () => [
        { path: "/s/a.jsonl", id: "a", cwd: "/home/u/old", name: "old one", firstMessage: "hi", created: new Date(1000), modified: new Date(2000), messageCount: 3 },
        { path: "/s/b.jsonl", id: "b", cwd: "/home/u/new", firstMessage: "yo", created: new Date(3000), modified: new Date(4000), messageCount: 5 },
      ] };`,
    );
    const out = await piSavedSessions([process.execPath, join(root, "dist", "cli.js")], {}, list());
    assert.deepEqual(out.sessions.map((s) => [s.folder, s.id, s.sessionId, s.title, s.modifiedAt]), [
      ["/home/u/new", "/s/b.jsonl", "b", "", 4000n],
      ["/home/u/old", "/s/a.jsonl", "a", "old one", 2000n],
    ]);
    const one = await piSavedSessions([process.execPath, join(root, "dist", "cli.js")], {}, list({ folder: "/home/u/old" }));
    assert.deepEqual(one.sessions.map((s) => s.id), ["/s/a.jsonl"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("with no adapter of its agent connected, pircd answers past sessions it lists itself, and starts no catalogue", async () => {
  let catalogues = 0;
  const host = new ModelHost({
    pircdVersion: "1",
    computer: () => create(ComputerSchema, { name: "c" }),
    computerRequest: async () => ({}) as never,
    catalogue: () => (catalogues++, false),
    listSaved: (l) => (l.agent === "pi" ? piSavedSessions(["/x/pi"], {}, l, async () => [{ path: "/s/a", id: "a", cwd: "/f", created: new Date(1), modified: new Date(2), messageCount: 1 } as never]) : undefined),
    log: () => {},
    invalidCode: ErrorCode.INVALID,
  });
  const r = await host.pastSessions(list());
  assert.equal(r.$typeName, "pirc.v2alpha1.PastSessions");
  assert.deepEqual((r as { sessions: { folder: string }[] }).sessions.map((s) => s.folder), ["/f"]);
  assert.equal(catalogues, 0);
  // Another agent still goes to its catalogue, and without one is refused.
  const other = await host.pastSessions(create(ListPastSessionsSchema, { agent: "codex" }));
  assert.equal(other.$typeName, "pirc.v2alpha1.Rejection");
  assert.equal(catalogues, 1);
});

test("the computer says an agent's past sessions are listed when pircd lists them itself, connected or not", () => {
  const base = { name: "c", hostname: "h", pircdVersion: "1", launchers: () => [], launcher: () => "" };
  const without = computerOf(base, [], [piManifest()]);
  assert.equal(without.agents.find((a) => a.agent?.id === "pi")?.pastSessions, false);
  const listed = computerOf({ ...base, listsSaved: (a) => a === "pi" }, [], [piManifest()]);
  assert.equal(listed.agents.find((a) => a.agent?.id === "pi")?.pastSessions, true);
});
