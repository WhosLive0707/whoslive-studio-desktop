import { test } from "node:test";
import assert from "node:assert/strict";
import { captionPad, placeUpdateNotice } from "../../src/updatePlace.js";

const frame = {
  window: { x: 10, y: 20, width: 1600, height: 932 },
  content: { x: 10, y: 52, width: 1600, height: 900 },
  fullScreen: false,
};

test("the notice sits in the title bar, clear of the caption buttons and the page", () => {
  const rect = placeUpdateNotice(frame, { width: 300.2, height: 26 }, [
    { x: 1200, y: 0, width: 400, height: 500 },
  ], { captionPad: 156 });
  assert.deepEqual(rect, { x: 10 + 1600 - 156 - 301, y: 23, width: 301, height: 26 });
  assert.ok(rect.y >= frame.window.y);
  assert.ok(rect.y + rect.height <= frame.content.y);
});

test("a title strip drawn inside the page still holds the notice above the picture", () => {
  const overlaid = {
    window: { x: 10, y: 20, width: 1600, height: 900 },
    content: { x: 10, y: 20, width: 1600, height: 900 },
    fullScreen: false,
  };
  const rect = placeUpdateNotice(overlaid, { width: 300, height: 26 }, [
    { x: 200, y: 48, width: 1200, height: 700 },
  ], { captionPad: 156 });
  assert.deepEqual(rect, { x: 10 + 1600 - 156 - 300, y: 23, width: 300, height: 26 });
  assert.ok(rect.y + rect.height <= overlaid.content.y + 32);
});

test("full screen uses a corner that misses the preview tiles", () => {
  const full = {
    window: { x: 0, y: 0, width: 1920, height: 1080 },
    content: { x: 0, y: 0, width: 1920, height: 1080 },
    fullScreen: true,
  };
  const open = placeUpdateNotice(full, { width: 280, height: 26 }, [{ x: 400, y: 80, width: 1100, height: 700 }]);
  assert.deepEqual(open, { x: 1920 - 280 - 8, y: 8, width: 280, height: 26 });
  const blocked = placeUpdateNotice(full, { width: 280, height: 26 }, [{ x: 1400, y: 0, width: 520, height: 200 }]);
  assert.deepEqual(blocked, { x: 8, y: 8, width: 280, height: 26 });
});

test("a notice that cannot fit the title bar stays inside the page", () => {
  const rect = placeUpdateNotice(frame, { width: 1500, height: 26 }, [], { captionPad: 156 });
  assert.ok(rect.y >= frame.content.y);
  assert.ok(rect.x + rect.width <= frame.content.x + frame.content.width);
});

test("caption clearance is the Windows buttons, and the left side on macOS", () => {
  assert.equal(captionPad("win32"), 156);
  assert.equal(captionPad("linux"), 156);
  assert.equal(captionPad("darwin"), 12);
});
