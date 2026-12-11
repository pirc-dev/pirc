// Every case in cases/v2alpha1/session/: the reducer applied to its events,
// and a client's keep rule to its snapshots, must hold exactly the state
// each "state" step gives.
import { fromJson, toJson } from "@bufbuild/protobuf";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { applyEvent, applySnapshot, emptyState, SessionEventSchema, SessionStateSchema } from "../session.ts";

const dir = join(import.meta.dirname, "../../cases/v2alpha1/session");

for (const f of readdirSync(dir).filter((f) => f.endsWith(".json"))) {
  const c = JSON.parse(readFileSync(join(dir, f), "utf8"));
  test(`session case ${f}: ${c.about}`, () => {
    const h = { allChildren: (c.holder ?? "all") === "all" };
    let s = emptyState();
    c.steps.forEach((st: any, i: number) => {
      if (st.start) s = fromJson(SessionStateSchema, st.start);
      else if (st.event) applyEvent(s, fromJson(SessionEventSchema, st.event), h);
      else if (st.snapshot) s = applySnapshot(s, fromJson(SessionStateSchema, st.snapshot.state), !!st.snapshot.dropOlder);
      else if (st.state) assert.deepEqual(toJson(SessionStateSchema, s), toJson(SessionStateSchema, fromJson(SessionStateSchema, st.state)), `${f} step ${i}`);
    });
  });
}
