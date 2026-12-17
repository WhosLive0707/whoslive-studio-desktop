import { test } from "node:test";
import assert from "node:assert/strict";
import { killStrays, straysScript } from "../../src/engine/strays.js";

const DIR = "C:\\Users\\Sam O'Neil\\AppData\\Local\\Programs\\WhosLive Studio\\resources\\obs-studio-node";

test("only obs64.exe from this install's own engine folder, with the folder as a quoted literal", () => {
  const s = straysScript(DIR);
  assert.match(s, /Name='obs64\.exe'/);
  // The folder ends in a backslash, so "...\obs-studio-node-other" can't match, and its quote is doubled.
  assert.ok(s.includes("$d = 'C:\\Users\\Sam O''Neil\\AppData\\Local\\Programs\\WhosLive Studio\\resources\\obs-studio-node\\'"));
  assert.match(s, /StartsWith\(\$d, \[System\.StringComparison\]::OrdinalIgnoreCase\)/);
  assert.match(s, /Stop-Process -Id \$_\.ProcessId -Force/);
  // A trailing backslash isn't doubled.
  assert.ok(straysScript(DIR + "\\").includes("obs-studio-node\\'"));
  assert.ok(!straysScript(DIR + "\\").includes("obs-studio-node\\\\'"));
});

test("Windows only, best effort: resolves either way and never throws", async () => {
  assert.equal(await killStrays(DIR, { platform: "linux" }), false);
  assert.equal(await killStrays("", { platform: "win32" }), false);
  let got = null;
  const ok = await killStrays(DIR, {
    platform: "win32",
    execFileImpl: (file, args, opts, cb) => {
      got = { file, args, opts };
      cb(null);
    },
  });
  assert.equal(ok, true);
  assert.equal(got.file, "powershell.exe");
  assert.equal(got.opts.windowsHide, true);
  assert.ok(got.args.includes("-NonInteractive"));
  assert.equal(await killStrays(DIR, { platform: "win32", execFileImpl: (f, a, o, cb) => cb(new Error("no powershell")) }), false);
  assert.equal(await killStrays(DIR, { platform: "win32", execFileImpl: () => { throw new Error("blocked"); } }), false);
});
