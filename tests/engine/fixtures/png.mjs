// A PNG read the way an image decoder reads it (OBS's, which is ffmpeg's or Windows' own): the signature, then chunks
// of length, type, data and the checksum of type and data, back to back, IEND last with nothing after it. Throws on
// anything else, the way OBS refuses the file.
import assert from "node:assert/strict";
import { crc32, inflateSync } from "node:zlib";

/** An 8-bit RGBA PNG's size and the alpha at (x, y). */
export function readPng(png) {
  assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a", "PNG signature");
  const chunks = [];
  let at = 8;
  while (at < png.length) {
    assert.ok(at + 12 <= png.length, `a chunk at byte ${at} runs past the end of the file`);
    const len = png.readUInt32BE(at);
    const type = png.subarray(at + 4, at + 8).toString("latin1");
    assert.ok(at + 12 + len <= png.length, `the ${JSON.stringify(type)} chunk at byte ${at} (${len} bytes) runs past the end of the file`);
    assert.equal(png.readUInt32BE(at + 8 + len), crc32(png.subarray(at + 4, at + 8 + len)), `the ${type} chunk's checksum`);
    chunks.push({ type, data: png.subarray(at + 8, at + 8 + len) });
    at += 12 + len;
  }
  assert.equal(chunks[0]?.type, "IHDR", "IHDR first");
  assert.equal(chunks.at(-1)?.type, "IEND", "IEND last");
  const ihdr = chunks[0].data;
  const w = ihdr.readUInt32BE(0);
  const h = ihdr.readUInt32BE(4);
  assert.equal(ihdr[8], 8, "8 bits a channel");
  assert.equal(ihdr[9], 6, "RGBA");
  const raw = inflateSync(Buffer.concat(chunks.filter((c) => c.type === "IDAT").map((c) => c.data)));
  assert.equal(raw.length, h * (w * 4 + 1), "every row of pixels");
  return { w, h, alpha: (x, y) => raw[y * (w * 4 + 1) + 1 + x * 4 + 3] };
}
