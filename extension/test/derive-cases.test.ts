// Every case in cases/v2alpha1/derive/: what an old client asks, as the
// model command, computer request or reply derive.ts translate() makes of
// it. The app runs the same cases against hosted/model_requests.dart
// (app/test/derive_cases_test.dart).
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fromJson, toJson } from "@bufbuild/protobuf";
import { SessionMessageSchema } from "@pirc/protocol";
import { ComputerRequestSchema, ComputerSchema, SessionCommandSchema, SessionStateSchema } from "@pirc/protocol/v2";
import { create } from "@bufbuild/protobuf";
import { Derivation } from "../src/pircd/derive.ts";

const dir = join(import.meta.dirname, "../../cases/v2alpha1/derive");

for (const f of readdirSync(dir).filter((f) => f.endsWith(".json"))) {
  const file = JSON.parse(readFileSync(join(dir, f), "utf8"));
  for (const c of file.cases) {
    test(`derive case ${f}: ${c.name}`, () => {
      const computer = create(ComputerSchema, {});
      const d = new Derivation("pi-a", "s1", { computer: () => computer, budget: () => 1 << 20 }, 1000n);
      const s = fromJson(SessionStateSchema, c.state ?? file.state);
      const got = d.translate(fromJson(SessionMessageSchema, c.request), s);
      const norm = (schema: any, v: any) => toJson(schema, fromJson(schema, v));
      if (c.command) {
        assert.equal(got.kind, "command", JSON.stringify(got.kind === "reply" ? toJson(SessionMessageSchema, got.reply) : got.kind));
        assert.deepEqual(toJson(SessionCommandSchema, got.command), norm(SessionCommandSchema, c.command));
      } else if (c.computer) {
        assert.equal(got.kind, "computer");
        assert.deepEqual(toJson(ComputerRequestSchema, got.request), norm(ComputerRequestSchema, c.computer));
      } else if (c.reply) {
        assert.equal(got.kind, "reply");
        assert.deepEqual(toJson(SessionMessageSchema, got.reply), norm(SessionMessageSchema, c.reply));
      } else throw new Error(`${c.name}: no expected outcome`);
    });
  }
}
