import { test } from "node:test";
import assert from "node:assert/strict";
import { noteStream } from "../../src/engine/live.js";

test("either picture being live counts, and stopping one keeps the other", () => {
  const main = noteStream(new Map(), undefined, true);
  assert.equal(main.streaming, true);
  assert.equal(main.map.get("main"), true);
  const both = noteStream(main.map, "vertical", true);
  assert.equal(both.streaming, true);
  const mainDown = noteStream(both.map, "main", false);
  assert.equal(mainDown.streaming, true);
  assert.equal(mainDown.map.get("vertical"), true);
  const off = noteStream(mainDown.map, "vertical", false);
  assert.equal(off.streaming, false);
});

test("an extra picture counts as live on its own canvas", () => {
  const extra = noteStream(new Map(), "r1", true);
  assert.equal(extra.streaming, true);
  assert.equal(extra.map.get("r1"), true);
  assert.equal(extra.map.get("main"), undefined);
  const both = noteStream(extra.map, "main", true);
  const extraDown = noteStream(both.map, "r1", false);
  assert.equal(extraDown.streaming, true);
  assert.equal(noteStream(extraDown.map, "main", false).streaming, false);
});

