import { test } from "node:test";
import assert from "node:assert/strict";
import { inflateSync } from "node:zlib";
import { circlePng } from "../../src/engine/maskImage.js";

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
