// Every case in cases/v2alpha1/session/: the reducer applied to its events
// must hold exactly the state each "state" step gives. A "snapshot" step is
// a client taking a Snapshot's state whole (channel.proto); an "older" step
// a client taking an OlderPage, or not ("taken").
import { fromJson, toJson } from "@bufbuild/protobuf";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { applyEvent, applyOlder, emptyState, ItemSchema, SessionEventSchema, SessionStateSchema } from "../session.ts";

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
        const p = st.older.page;
        const page = { items: (p.items ?? []).map((x: any) => fromJson(ItemSchema, x)), moreBefore: !!p.moreBefore, floorOrder: BigInt(p.floorOrder ?? 0), run: p.run ?? "", beforeOrder: BigInt(p.beforeOrder ?? 0), childId: p.childId ?? "" };
        assert.equal(applyOlder(s, page, !!st.older.changed), st.older.taken, `${f} step ${i}: taken`);
      }
      else if (st.state) assert.deepEqual(toJson(SessionStateSchema, s), toJson(SessionStateSchema, fromJson(SessionStateSchema, st.state)), `${f} step ${i}`);
    });
  });
}
