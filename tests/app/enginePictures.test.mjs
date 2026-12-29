import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const preload = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "../../src/preload.js"), "utf8");

test("the desktop engine advertises version 4 and pictures so Studio can plan extra renditions", () => {
  assert.match(preload, /version:\s*4/);
  assert.match(preload, /pictures:\s*true/);
  assert.doesNotMatch(preload, /version:\s*3/);
});
