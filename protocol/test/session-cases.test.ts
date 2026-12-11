// Every case in cases/v2alpha1/session/: the reducer applied to its events
// must hold exactly the state each "state" step gives. A "snapshot" step is
// a client taking a Snapshot's state whole (channel.proto); an "older" step
// what a client does with an OlderPage ("result").
import { fromJson, toJson } from "@bufbuild/protobuf";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { OlderPageSchema } from "../gen/pirc/v2alpha1/channel_pb.ts";
import { applyEvent, applyOlder, emptyState, SessionEventSchema, SessionStateSchema } from "../session.ts";

const dir = join(import.meta.dirname, "../../cases/v2alpha1/session");

for (const f of readdirSync(dir).filter((f) => f.endsWith(".json"))) {
  const c = JSON.parse(readFileSync(join(dir, f), "utf8"));
  test(`session case ${f}: ${c.about}`, () => {
    const h = { allChildren: (c.holder ?? "all") === "all" };
    let s = emptyState();
    c.steps.forEach((st: any, i: number) => {
      if (st.start) s = fromJson(SessionStateSchema, st.start);
      else if (st.event) applyEvent(s, fromJson(SessionEventSchema, st.event), h);
      else if (st.snapshot) s = fromJson(SessionStateSchema, st.snapshot.state);
      else if (st.older) {
        const p = fromJson(OlderPageSchema, st.older.page);
        assert.equal(applyOlder(s, p, !!st.older.changed), st.older.result, `${f} step ${i}: result`);
      }
      else if (st.state) assert.deepEqual(toJson(SessionStateSchema, s), toJson(SessionStateSchema, fromJson(SessionStateSchema, st.state)), `${f} step ${i}`);
    });
  });
}
