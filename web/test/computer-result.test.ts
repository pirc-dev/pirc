// A computer request's answer as the web app takes it: Done (a folder
// checked, a pending launch answered or forgotten) is a reply with nothing
// in it, not a lost connection.
import assert from "node:assert/strict";
import { test } from "node:test";

import { create } from "@bufbuild/protobuf";
import { ComputerReplySchema } from "@pirc/protocol/v2";
import { computerReplyV1, computerResult, DROPPED } from "../core/hosted/model.ts";

test("Done is an empty reply, a rejection stays one, nothing is the connection dropped", () => {
  const done = computerResult({ case: "done", value: {} as never });
  assert.equal(done.$typeName, "pirc.v2alpha1.ComputerReply");
  assert.equal(computerReplyV1("r1", done).body.case, "accepted");

  const reply = create(ComputerReplySchema);
  assert.equal(computerResult({ case: "computer", value: reply }), reply);

  const no = computerResult({ case: "rejected", value: { $typeName: "pirc.v2alpha1.Rejection", code: 1, message: "no such folder" } as never });
  assert.equal(no.$typeName === "pirc.v2alpha1.Rejection" && no.message, "no such folder");

  const lost = computerResult(undefined);
  assert.equal(lost.$typeName === "pirc.v2alpha1.Rejection" && lost.message, DROPPED);
});
