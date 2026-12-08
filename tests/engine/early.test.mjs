import { test } from "node:test";
import assert from "node:assert/strict";
import { EARLY_FRESH_MS, earlyDevices, idleEarly } from "../../src/engine/early.js";

test("Studio's first device list comes from the one fetched at launch while it's fresh", () => {
  const devices = Promise.resolve({ cameras: [] });
  assert.equal(earlyDevices(null, 1000), null);
  assert.equal(earlyDevices({ at: 1000, devices: null }, 1000), null);
  assert.equal(earlyDevices({ at: 1000, devices }, 1000 + EARLY_FRESH_MS), devices);
  assert.equal(earlyDevices({ at: 1000, devices }, 1001 + EARLY_FRESH_MS), null);
});

test("an engine started at launch stops only when no Studio page has used it and nothing streams", () => {
  assert.equal(idleEarly({ owner: null, running: true, streaming: false }), true);
  assert.equal(idleEarly({ owner: {}, running: true, streaming: false }), false);
  assert.equal(idleEarly({ owner: null, running: false, streaming: false }), false);
  assert.equal(idleEarly({ owner: null, running: true, streaming: true }), false);
});
