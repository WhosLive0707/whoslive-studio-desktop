// A white circle on a clear background, for OBS's mask filter (alpha). PNG, zlib-compressed, no extra dependency.
import { deflateSync } from "node:zlib";

function crc32(buf) {
  let c = ~0;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1;
  }
  return ~c >>> 0;
}

/**
 * One PNG chunk: the data's length, the type and the data, then the checksum of the type and the data, with nothing in
 * between. (Four stray bytes before the checksum made every mask unreadable to OBS, so round layers came out square.)
 */
function chunk(type, data) {
  const body = Buffer.concat([Buffer.from(type), data]);
  const out = Buffer.alloc(4 + body.length + 4);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE(crc32(body), 4 + body.length);
  return out;
}

/** A PNG of `w` x `h` pixels, white, with alpha from `alpha(x, y)` (0-255) at each pixel. */
function alphaPng(w, h, alpha) {
  const row = w * 4 + 1;
  const raw = Buffer.alloc(row * h);
  for (let y = 0; y < h; y++) {
    const o = y * row;
    raw[o] = 0;
    for (let x = 0; x < w; x++) {
      const i = o + 1 + x * 4;
      raw[i] = 255;
      raw[i + 1] = 255;
      raw[i + 2] = 255;
      raw[i + 3] = alpha(x, y);
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 6; // RGBA
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

/** A round layer's box shape, as the aspect (width over height) it's saved under: two decimals, 0.1 to 10. */
export const roundAspect = (w, h) => Math.round(Math.max(0.1, Math.min(10, w / h)) * 100) / 100;

/**
 * Studio's round layer as a mask, for a box `aspect` times as wide as it's tall: a circle in a square box, and in a
 * longer box the pill CSS draws (both ends fully round). Square PNG, `size` pixels: OBS stretches it over the box, so
 * each pixel stands for the same fraction of the box both ways. Smooth edge, one pixel wide.
 */
export function roundMaskPng(aspect = 1, size = 1024) {
  const n = Math.max(16, Math.min(2048, Math.round(size)));
  const w = Math.max(0.1, Math.min(10, aspect)); // the box, 1 tall
  const r = Math.min(w, 1) / 2;
  const px = Math.max(w, 1) / n; // one pixel, in box units (the longer way)
  return alphaPng(n, n, (i, j) => {
    const x = ((i + 0.5) / n) * w;
    const y = (j + 0.5) / n;
    const cx = Math.max(r, Math.min(w - r, x));
    const cy = Math.max(r, Math.min(1 - r, y));
    const d = Math.hypot(x - cx, y - cy);
    return Math.round(255 * Math.max(0, Math.min(1, (r - d) / px + 0.5)));
  });
}

/** `size` x `size` PNG, opaque white inside the circle and transparent outside. */
export function circlePng(size = 256) {
  const w = Math.max(16, Math.min(1024, Math.round(size)));
  const h = w;
  const row = w * 4 + 1;
  const raw = Buffer.alloc(row * h);
  const cx = (w - 1) / 2;
  const cy = cx;
  const r2 = cx * cx;
  for (let y = 0; y < h; y++) {
    const o = y * row;
    raw[o] = 0;
    for (let x = 0; x < w; x++) {
      const dx = x - cx;
      const dy = y - cy;
      const a = dx * dx + dy * dy <= r2 ? 255 : 0;
      const i = o + 1 + x * 4;
      raw[i] = 255;
      raw[i + 1] = 255;
      raw[i + 2] = 255;
      raw[i + 3] = a;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 6; // RGBA
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}
