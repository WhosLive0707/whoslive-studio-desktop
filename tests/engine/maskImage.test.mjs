import { test } from "node:test";
import assert from "node:assert/strict";
import { inflateSync } from "node:zlib";
import { circlePng, roundAspect, roundMaskPng } from "../../src/engine/maskImage.js";

/** A PNG's alpha at (x, y), unpacked. */
function alphaOf(png) {
  const w = png.readUInt32BE(16);
  const idat = png.indexOf(Buffer.from("IDAT"));
  const len = png.readUInt32BE(idat - 4);
  const raw = inflateSync(png.subarray(idat + 4, idat + 4 + len));
  return (x, y) => raw[y * (w * 4 + 1) + 1 + x * 4 + 3];
}

test("a round layer's mask: a circle for a square box, smooth at the edge", () => {
  const png = roundMaskPng(1, 64);
  assert.equal(png.readUInt32BE(16), 64);
  assert.equal(png.readUInt32BE(20), 64);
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
  const png = circlePng(32);
  assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  assert.equal(png.readUInt32BE(16), 32);
  assert.equal(png.readUInt32BE(20), 32);
  const idat = png.indexOf(Buffer.from("IDAT"));
  const len = png.readUInt32BE(idat - 4);
  const raw = inflateSync(png.subarray(idat + 4, idat + 4 + len));
  const row = 32 * 4 + 1;
  const at = (x, y) => raw[y * row + 1 + x * 4 + 3];
  assert.equal(at(16, 16), 255);
  assert.equal(at(0, 0), 0);
});
