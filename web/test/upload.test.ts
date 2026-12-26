import assert from "node:assert/strict";
import { test } from "node:test";
import { kindOf, ofTotal, percent, Rate, rowSending, timeLeft, uploadLine } from "../page/src/upload.ts";

const MB = 1024 * 1024;

test("an upload's line: sent of the whole, the time left once known, and to keep the page open", () => {
  assert.equal(uploadLine({ sent: 80 * MB, total: 210 * MB, upload: "sending" }, undefined, true), "80 of 210 MB · Keep this tab open");
  assert.equal(uploadLine({ sent: 80 * MB, total: 210 * MB, upload: "sending" }, 2 * MB, false), "80 of 210 MB · about 1 min · Keep PiRC open");
  assert.equal(uploadLine({ sent: 80 * MB, total: 210 * MB, upload: "paused" }, 2 * MB, true), "Paused · picks up where it stopped");
  assert.equal(ofTotal(MB, 3.1 * 1024 * MB), "0 of 3.1 GB");
  assert.equal(ofTotal(100 * 1024, 300 * 1024), "100 of 300 KB");
  assert.equal(timeLeft(10 * MB, MB), "under a minute");
  assert.equal(timeLeft(600 * MB, 0.05 * MB), "about 3 h");
});

test("a row while its message uploads: the file, or how many, and how far", () => {
  assert.equal(rowSending([{ name: "ScreenRecording.mp4", sent: 80, total: 210 }], 80, 210), "Sending ScreenRecording.mp4 · 38%");
  assert.equal(rowSending([{ name: "a", sent: 1, total: 2 }, { name: "b", sent: 0, total: 2 }], 1, 4), "Sending 2 files · 25%");
  assert.equal(percent(5, 0), 0);
  assert.equal(kindOf("sales-2026.xlsx"), "XLSX");
  assert.equal(kindOf("Makefile"), "File");
});

test("the rate counts from the start of a run, and a pause starts a new one", () => {
  const r = new Rate();
  assert.equal(r.sample(0, 0, true), undefined);
  assert.equal(r.sample(MB, 1000, true), undefined);
  assert.equal(r.sample(4 * MB, 2000, true), 2 * MB);
  assert.equal(r.sample(4 * MB, 3000, false), undefined);
  assert.equal(r.sample(4 * MB, 4000, true), undefined);
  assert.equal(r.sample(6 * MB, 6000, true), MB);
});
