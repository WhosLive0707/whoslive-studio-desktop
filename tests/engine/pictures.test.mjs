import { test } from "node:test";
import assert from "node:assert/strict";
import { canvasOf, fitKick, isExtraPicture, kickFits, KICK_INGEST, pictureWant, sharesMainMix } from "../../src/engine/pictures.js";

test("stream canvases: main, vertical, and extra pictures r1…", () => {
  assert.equal(canvasOf(undefined), "main");
  assert.equal(canvasOf("main"), "main");
  assert.equal(canvasOf("vertical"), "vertical");
  assert.equal(canvasOf("r1"), "r1");
  assert.equal(canvasOf("r2"), "r2");
  assert.equal(canvasOf("nope"), "main");
  assert.equal(isExtraPicture("r1"), true);
  assert.equal(isExtraPicture("main"), false);
});

test("an extra picture shares the main mix only when size and fps match", () => {
  const main = { width: 1920, height: 1080, fps: 60 };
  assert.equal(sharesMainMix(main, { width: 1920, height: 1080, fps: 60 }), true);
  assert.equal(sharesMainMix(main, { width: 1280, height: 720, fps: 60 }), false);
  assert.equal(sharesMainMix(main, { width: 1920, height: 1080, fps: 30 }), false);
});

test("pictureWant falls back to the main mix and keeps a known fps", () => {
  const main = { width: 2560, height: 1440, fps: 60 };
  assert.deepEqual(pictureWant({}, main), main);
  assert.deepEqual(pictureWant({ width: 1920, height: 1080, fps: 30 }, main), { width: 1920, height: 1080, fps: 30 });
  assert.equal(pictureWant({ fps: 59 }, main).fps, 60);
});

test("unknown or missing canvas stays the main picture, as a single planned rendition sends", () => {
  assert.equal(canvasOf(undefined), "main");
  assert.equal(canvasOf("main"), "main");
  assert.equal(canvasOf(""), "main");
});

test("Kick ingest is held to 1080p60, 8000 kbps and 2 s keyframes", () => {
  assert.deepEqual(KICK_INGEST, { width: 1920, height: 1080, fps: 60, kbps: 8000, keyintSec: 2 });
  assert.deepEqual(fitKick({ width: 2560, height: 1440, fps: 60, kbps: 18000 }), { width: 1920, height: 1080, fps: 60, kbps: 8000, keyintSec: 2 });
  assert.equal(kickFits({ width: 1920, height: 1080, fps: 60, kbps: 8000 }), true);
  assert.equal(kickFits({ width: 2560, height: 1440, fps: 60, kbps: 8000 }), false);
  assert.equal(kickFits({ width: 1920, height: 1080, fps: 60, kbps: 12000 }), false);
});
