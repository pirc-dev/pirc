// pircd starting while the system cannot look the user up (os.userInfo
// throws, as for a while after a macOS login): what it needs, the uid and
// the home, come without that lookup.
import assert from "node:assert/strict";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import { test } from "node:test";

import { Launching } from "../src/launching.ts";
import { thisPlatform } from "../src/pircd/files.ts";

test("with the user's passwd entry not found, pircd's platform and launcher still have the uid and home", (t) => {
  const real = os.userInfo;
  os.userInfo = () => {
    throw Object.assign(new Error("A system error occurred: uv_os_get_passwd returned ENOENT"), { code: "ERR_SYSTEM_ERROR" });
  };
  syncBuiltinESMExports();
  t.after(() => {
    os.userInfo = real;
    syncBuiltinESMExports();
  });
  const p = thisPlatform();
  assert.equal(p.uid, process.getuid?.() ?? -1);
  assert.equal(p.home, os.homedir());
  assert.doesNotThrow(() => new Launching());
});
