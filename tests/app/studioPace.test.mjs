import { test } from "node:test";
import assert from "node:assert/strict";
import { STUDIO_FPS_FULL, STUDIO_FPS_LIVE, STUDIO_FPS_PAUSED, studioFrameRate } from "../../src/studioPace.js";

test("the Studio window slows only while the engine is live, and goes back to full rate after", () => {
  assert.equal(studioFrameRate({ live: false, minimized: false, visible: true }), STUDIO_FPS_FULL);
  assert.equal(studioFrameRate({ live: true, minimized: false, visible: true }), STUDIO_FPS_LIVE);
  assert.equal(studioFrameRate({ live: true, minimized: true, visible: true }), STUDIO_FPS_PAUSED);
  assert.equal(studioFrameRate({ live: true, minimized: false, visible: false }), STUDIO_FPS_PAUSED);
  assert.equal(studioFrameRate({ live: false, minimized: true, visible: false }), STUDIO_FPS_FULL);
  assert.ok(STUDIO_FPS_LIVE < STUDIO_FPS_FULL);
  assert.ok(STUDIO_FPS_PAUSED < STUDIO_FPS_LIVE);
});
