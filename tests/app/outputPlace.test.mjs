import assert from "node:assert/strict";
import { test } from "node:test";
import { OUTPUT_PAGE, OUTPUT_TITLE, outputRect, outputSize, unminimize } from "../../src/outputPlace.js";

test("the output window is titled the way Studio's steps name it", () => {
  assert.equal(OUTPUT_TITLE, "WhosLive Output (TikTok)");
  assert.ok(decodeURIComponent(OUTPUT_PAGE).includes(`<title>${OUTPUT_TITLE}</title>`));
  assert.ok(decodeURIComponent(OUTPUT_PAGE).includes("background:#000"));
});

test("its first size is 9:16, most of the screen's height, within limits", () => {
  assert.deepEqual(outputSize({ height: 1040 }), { width: 540, height: 960 });
  assert.deepEqual(outputSize({ height: 2120 }), { width: 720, height: 1280 });
  assert.deepEqual(outputSize({ height: 500 }), { width: 270, height: 480 });
  assert.deepEqual(outputSize(undefined), { width: 540, height: 960 });
});

test("OBS draws over the whole content area, in physical pixels", () => {
  assert.deepEqual(outputRect([540, 960], 1), { x: 0, y: 0, width: 540, height: 960 });
  assert.deepEqual(outputRect([540, 960], 1.5), { x: 0, y: 0, width: 810, height: 1440 });
  assert.deepEqual(outputRect([0, 0], 2), { x: 0, y: 0, width: 1, height: 1 });
  assert.deepEqual(outputRect([400, 711], Number.NaN), { x: 0, y: 0, width: 400, height: 711 });
});

// TikTok LIVE Studio can't capture a minimized window: a minimized output window comes straight back, without focus.
test("a minimized output window is put back without taking focus", () => {
  const calls = [];
  const fake = (minimized, { destroyed = false, staysMinimized = false } = {}) => {
    let min = minimized;
    return {
      isDestroyed: () => destroyed,
      isMinimized: () => min,
      showInactive: () => { calls.push("showInactive"); if (!staysMinimized) min = false; },
      restore: () => { calls.push("restore"); min = false; },
    };
  };
  unminimize(fake(true));
  assert.deepEqual(calls.splice(0), ["showInactive"], "shown without focus, and that's enough");
  unminimize(fake(true, { staysMinimized: true }));
  assert.deepEqual(calls.splice(0), ["showInactive", "restore"], "restored when showing didn't bring it back");
  unminimize(fake(false));
  unminimize(fake(true, { destroyed: true }));
  unminimize(null);
  assert.deepEqual(calls, [], "nothing for a window that's up, gone or missing");
});
