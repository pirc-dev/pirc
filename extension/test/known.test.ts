import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { create, fromJson } from "@bufbuild/protobuf";
import { ManifestSchema, PiFrameSchema } from "@pirc/protocol/local";
import { ComputerRequestSchema } from "@pirc/protocol/v2";
import { ComputerService, type AgentLaunch } from "../src/pircd/computer.ts";
import { KnownAgents } from "../src/pircd/known.ts";
import { ModelHost } from "../src/pircd/model.ts";

function scratch(): { dir: string; bin: string; done: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "pirc-known-"));
  const bin = join(dir, "claude");
  writeFileSync(bin, "#!/bin/sh\n");
  chmodSync(bin, 0o755);
  return { dir, bin, done: () => rmSync(dir, { recursive: true, force: true }) };
}

const manifest = (id: string, command: string[], adapterVersion = "1.0.0") =>
  create(ManifestSchema, { agent: { id, name: id, adapterVersion }, launchCommand: command, resumeArgs: ["--resume", "{}"] });

test("an agent that connected is kept across pircd restarts, and offered only while its command is there to run", () => {
  const s = scratch();
  try {
    const file = join(s.dir, "agents.json");
    const k = new KnownAgents(file);
    k.remember([manifest("claude-code", [s.bin]), manifest("none", [])]);
    k.remember([manifest("claude-code", [s.bin], "0.9.0")]);
    const again = new KnownAgents(file);
    assert.deepEqual(again.list().map((m) => [m.agent?.id, m.agent?.adapterVersion]), [["claude-code", "1.0.0"]]);
    rmSync(s.bin);
    assert.deepEqual(new KnownAgents(file).list(), [], "uninstalled: not offered");
    writeFileSync(file, "not json");
    assert.deepEqual(new KnownAgents(file, () => {}).list(), []);
  } finally {
    s.done();
  }
});

test("a known agent none of whose sessions runs is offered, and starts by its kept manifest", async () => {
  const s = scratch();
  try {
    const known = new KnownAgents();
    known.remember([manifest("claude-code", [s.bin])]);
    const m = new ModelHost({ pircdVersion: "dev", computer: () => svc.computer(), log: () => {}, invalidCode: 4 });
    const a = { instance: "pi-1", send: () => {} };
    m.adapterConnected(a);
    m.adapterFrame(a, fromJson(PiFrameSchema, { manifest: { agent: { id: "pi", name: "pi", adapterVersion: "1.0.0" }, launchCommand: ["pi"] } }));
    const launched: AgentLaunch[] = [];
    const svc = new ComputerService({ name: "c", hostname: "h", pircdVersion: "dev", model: m, launchers: () => [{ id: "tmux", name: "tmux" }], launcher: () => "tmux", folder: (g: string) => ({ path: g }), launch: async (l) => void launched.push(l), newLaunchId: () => "L", known: () => known.list() });
    const c = svc.computer();
    assert.deepEqual(c.agents.map((x) => [x.agent?.id, x.launch, x.pastSessions]), [["pi", true, true], ["claude-code", true, false]]);
    assert.deepEqual(c.parts.map((p) => p.name), ["pircd", "pi adapter"], "no part for an adapter not connected");
    const r = await svc.request(create(ComputerRequestSchema, { idempotencyKey: "k", body: { case: "launch", value: { agent: "claude-code", folder: "/tmp" } } }), "client");
    assert.ok(r.$typeName === "pirc.v2alpha1.ComputerReply" && r.body.case === "launched");
    assert.deepEqual(launched[0]?.manifest?.launchCommand, [s.bin]);
  } finally {
    s.done();
  }
});
