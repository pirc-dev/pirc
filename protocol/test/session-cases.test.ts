// Every case in cases/v2alpha1/session/: the reducer applied to its events
// must hold exactly the state each "state" step gives, and show the rows
// each "rows" step gives. A "snapshot" step is a client taking a Snapshot's
// state (channel.proto, session.ts applySnapshot), a "page" step a Page, a
// "childLog" step a ChildLog, a "dropChildLog" step a client that stops
// expanding a child. `filler: n` in any object stands for n letters x
// before its `text`.
import { fromJson, toJson } from "@bufbuild/protobuf";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
  applyChildLog,
  applyEvent,
  dropChildLog,
  applyPage,
  applySnapshot,
  emptyState,
  EntrySchema,
  PageSchema,
  rows,
  SessionEventSchema,
  SessionStateSchema,
} from "../session.ts";

const dir = join(import.meta.dirname, "../../cases/v2alpha1/session");

function fill(v: unknown): any {
  if (Array.isArray(v)) return v.map(fill);
  if (v && typeof v === "object") {
    const o: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) if (k !== "filler") o[k] = fill(x);
    if ("filler" in v) o.text = "x".repeat((v as { filler: number }).filler) + ((v as { text?: string }).text ?? "");
    return o;
  }
  return v;
}

for (const f of readdirSync(dir).filter((f) => f.endsWith(".json"))) {
  const c = fill(JSON.parse(readFileSync(join(dir, f), "utf8")));
  test(`session case ${f}: ${c.about}`, () => {
    const h = { allChildren: (c.holder ?? "all") === "all" };
    let s = emptyState();
    c.steps.forEach((st: any, i: number) => {
      const at = `${f} step ${i}`;
      if (st.start) s = fromJson(SessionStateSchema, st.start);
      else if (st.event) applyEvent(s, fromJson(SessionEventSchema, st.event), h);
      else if (st.snapshot) s = applySnapshot(s, fromJson(SessionStateSchema, st.snapshot));
      else if (st.page) applyPage(s, fromJson(PageSchema, st.page), h);
      else if (st.dropChildLog) dropChildLog(s, st.dropChildLog);
      else if (st.childLog) applyChildLog(s, st.childLog.childId, st.childLog.entries.map((e: any) => fromJson(EntrySchema, e)), st.childLog.leaf);
      else if (st.rows) {
        const r = rows(s, st.rows.childId ?? "");
        const got = r.rows.map((x) => ({ id: x.entry.id, ...(x.result ? { result: x.result.id } : {}), ...(x.running ? { running: true } : {}) }));
        assert.deepEqual(got, st.rows.rows, `${at}: rows`);
        assert.equal(r.missing, st.rows.missing, `${at}: missing`);
      } else if (st.state) assert.deepEqual(toJson(SessionStateSchema, s), toJson(SessionStateSchema, fromJson(SessionStateSchema, st.state)), at);
      else throw new Error(`${at}: unknown step`);
    });
  });
}
