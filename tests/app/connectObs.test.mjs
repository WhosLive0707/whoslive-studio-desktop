import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { opensObs } from "../../src/connectObs.js";

test("a Studio page may open OBS and no other program", () => {
  assert.equal(opensObs("whoslive-obs://open?site=live"), true);
  assert.equal(opensObs("whoslive-obs://open?site=beta"), true);
  for (const url of [undefined, "", "whoslive-obs://link?d=secret", "whoslive-obs://open?site=live&d=x", "ms-settings:", "file:///c:/x.exe", "https://whoslive.io/"])
    assert.equal(opensObs(url), false, String(url));
});

test("Studio may reach programs on this PC, not the rest of the network", () => {
  const main = readFileSync(new URL("../../src/main.js", import.meta.url), "utf8");
  const list = main.match(/STUDIO_PERMISSIONS = new Set\(\[([\s\S]*?)\]\)/)[1];
  assert.match(list, /"loopback-network"/);
  assert.doesNotMatch(list, /"local-network|"openExternal"/);
});
