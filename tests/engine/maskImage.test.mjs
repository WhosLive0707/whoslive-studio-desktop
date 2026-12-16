import { test } from "node:test";
import assert from "node:assert/strict";
import { circlePng, roundAspect, roundMaskPng } from "../../src/engine/maskImage.js";
import { readPng } from "./fixtures/png.mjs";

/** A mask's alpha at (x, y), read the way OBS reads the file. */
const alphaOf = (png) => readPng(png).alpha;

test("every mask is a PNG OBS can read: each chunk's length and checksum right, nothing in between", () => {
  for (const [what, png] of [
    ["circle", roundMaskPng(1, 64)],
    ["wide pill", roundMaskPng(1.78, 64)],
    ["tall pill", roundMaskPng(0.56, 64)],
    ["full size", roundMaskPng(1, 1024)],
    ["circlePng", circlePng(32)],
  ]) {
    assert.doesNotThrow(() => readPng(png), what);
  }
  // The checks catch what made round layers square: four stray bytes before a chunk's checksum.
  const good = roundMaskPng(1, 64);
  const ihdrEnd = 8 + 8 + 13;
  const broken = Buffer.concat([good.subarray(0, ihdrEnd), Buffer.alloc(4), good.subarray(ihdrEnd)]);
  assert.throws(() => readPng(broken));
});

test("a round layer's mask: a circle for a square box, smooth at the edge", () => {
  const png = roundMaskPng(1, 64);
  const { w, h } = readPng(png);
  assert.equal(w, 64);
  assert.equal(h, 64);
  const a = alphaOf(png);
  assert.equal(a(32, 32), 255);
  assert.equal(a(0, 0), 0);
  assert.equal(a(63, 63), 0);
  assert.equal(a(32, 1), 255, "the top of the circle reaches the box");
  // Only a one-pixel ring is in between.
  let soft = 0;
  for (let y = 0; y < 64; y++) for (let x = 0; x < 64; x++) if (a(x, y) > 0 && a(x, y) < 255) soft++;
  assert.ok(soft > 0 && soft < 4 * 64, `${soft} edge pixels`);
});

test("a longer box gets the pill Studio draws (both ends round), not a squashed circle", () => {
  // Box 2 wide, 1 tall: ends of radius 0.5, straight sides between 0.5 and 1.5.
  const a = alphaOf(roundMaskPng(2, 64));
  // Near the top edge where the straight side starts (x = 0.5 of 2): inside the pill, outside an ellipse.
  assert.equal(a(16, 2), 255);
  // The box's corners are cut off.
  assert.equal(a(0, 0), 0);
  assert.equal(a(63, 63), 0);
  // The middle of each end reaches the box (its last pixel is the edge's).
  assert.ok(a(0, 32) >= 250 && a(63, 32) >= 250);
  assert.equal(a(1, 32), 255);
  // A tall box too.
  const t = alphaOf(roundMaskPng(0.5, 64));
  assert.equal(t(2, 16), 255);
  assert.equal(t(0, 0), 0);
});

test("box shapes are kept to two decimals, so a resize doesn't make a new image every pixel", () => {
  assert.equal(roundAspect(400, 400), 1);
  assert.equal(roundAspect(640, 360), 1.78);
  assert.equal(roundAspect(1, 100), 0.1);
  assert.equal(roundAspect(100, 1), 10);
});

test("the circle mask is a square transparent PNG", () => {
  const { w, h, alpha } = readPng(circlePng(32));
  assert.equal(w, 32);
  assert.equal(h, 32);
  assert.equal(alpha(16, 16), 255);
  assert.equal(alpha(0, 0), 0);
});
