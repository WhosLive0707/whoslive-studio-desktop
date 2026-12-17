import { test } from "node:test";
import assert from "node:assert/strict";
import { BUSY_HEARD_MS, engineFrozen, HEARD_MS } from "../../src/engine/watchdog.js";

test("live and silent past the limit is frozen; just under it isn't", () => {
  const now = 1_000_000;
  assert.equal(engineFrozen({ streaming: true, busy: false, lastHeard: now - HEARD_MS - 1, now }), true);
  assert.equal(engineFrozen({ streaming: true, busy: false, lastHeard: now - HEARD_MS + 1000, now }), false);
});

test("never while not live: a preview freeze shows as Studio's own call failing", () => {
  const now = 1_000_000;
  assert.equal(engineFrozen({ streaming: false, busy: false, lastHeard: now - 10 * HEARD_MS, now }), false);
});

test("while OBS's browser source loads, the engine gets longer before it counts as frozen", () => {
  const now = 1_000_000;
  assert.equal(engineFrozen({ streaming: true, busy: true, lastHeard: now - HEARD_MS - 1, now }), false);
  assert.equal(engineFrozen({ streaming: true, busy: true, lastHeard: now - BUSY_HEARD_MS - 1, now }), true);
});

test("an engine that hasn't said anything yet isn't judged", () => {
  assert.equal(engineFrozen({ streaming: true, busy: false, lastHeard: 0, now: 1_000_000 }), false);
  assert.equal(engineFrozen({ streaming: true, busy: false, lastHeard: Number.NaN, now: 1_000_000 }), false);
});
