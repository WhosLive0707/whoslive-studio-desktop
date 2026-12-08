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

function chunk(type, data) {
  const body = Buffer.concat([Buffer.from(type), data]);
  const out = Buffer.alloc(12 + body.length);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE(crc32(body), 8 + body.length);
  return out;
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
