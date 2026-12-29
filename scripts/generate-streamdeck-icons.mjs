// Draws the Stream Deck plugin's PNG icons (no native image libraries). Marketplace art is the app icon.
import { deflateSync, inflateSync } from "node:zlib";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT = path.join(ROOT, "stream-deck", "com.whoslive.streamdeck.sdPlugin", "imgs");
const APP_ICON = path.join(ROOT, "assets", "icon.png");

const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC_TABLE[n] = c >>> 0;
}
const crc32 = (buf) => {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};

function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4);
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

export function encodePng(width, height, rgba) {
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width * 4 + 1)] = 0;
    rgba.copy(raw, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function decodePng(buf) {
  if (buf.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a") throw new Error("not a PNG");
  let offset = 8;
  let width = 0, height = 0, bitDepth = 0, colorType = 0;
  const idat = [];
  while (offset < buf.length) {
    const len = buf.readUInt32BE(offset);
    const type = buf.subarray(offset + 4, offset + 8).toString();
    const data = buf.subarray(offset + 8, offset + 8 + len);
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
    } else if (type === "IDAT") idat.push(data);
    else if (type === "IEND") break;
    offset += 12 + len;
  }
  if (bitDepth !== 8 || (colorType !== 6 && colorType !== 2)) throw new Error("unsupported PNG");
  const bpp = colorType === 6 ? 4 : 3;
  const inflated = inflateSync(Buffer.concat(idat));
  const rgba = Buffer.alloc(width * height * 4);
  const stride = width * bpp;
  let src = 0;
  let prev = Buffer.alloc(stride);
  for (let y = 0; y < height; y++) {
    const filter = inflated[src++];
    const row = Buffer.from(inflated.subarray(src, src + stride));
    src += stride;
    for (let i = 0; i < stride; i++) {
      const left = i >= bpp ? row[i - bpp] : 0;
      const up = prev[i];
      const upLeft = i >= bpp ? prev[i - bpp] : 0;
      if (filter === 1) row[i] = (row[i] + left) & 255;
      else if (filter === 2) row[i] = (row[i] + up) & 255;
      else if (filter === 3) row[i] = (row[i] + Math.floor((left + up) / 2)) & 255;
      else if (filter === 4) {
        const p = left + up - upLeft;
        const pa = Math.abs(p - left), pb = Math.abs(p - up), pc = Math.abs(p - upLeft);
        row[i] = (row[i] + (pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft)) & 255;
      }
    }
    for (let x = 0; x < width; x++) {
      const di = (y * width + x) * 4;
      const si = x * bpp;
      rgba[di] = row[si];
      rgba[di + 1] = row[si + 1];
      rgba[di + 2] = row[si + 2];
      rgba[di + 3] = bpp === 4 ? row[si + 3] : 255;
    }
    prev = row;
  }
  return { width, height, rgba };
}

function resize(src, sw, sh, size) {
  const out = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    const sy = Math.min(sh - 1, Math.floor((y + 0.5) * sh / size));
    for (let x = 0; x < size; x++) {
      const sx = Math.min(sw - 1, Math.floor((x + 0.5) * sw / size));
      src.copy(out, (y * size + x) * 4, (sy * sw + sx) * 4, (sy * sw + sx) * 4 + 4);
    }
  }
  return out;
}

function canvas(size) {
  return { size, px: Buffer.alloc(size * size * 4) };
}

function setPx(c, x, y, r, g, b, a = 255) {
  if (x < 0 || y < 0 || x >= c.size || y >= c.size) return;
  const i = (y * c.size + x) * 4;
  c.px[i] = r; c.px[i + 1] = g; c.px[i + 2] = b; c.px[i + 3] = a;
}

function fill(c, r, g, b, a = 255) {
  for (let i = 0; i < c.px.length; i += 4) {
    c.px[i] = r; c.px[i + 1] = g; c.px[i + 2] = b; c.px[i + 3] = a;
  }
}

function rect(c, x, y, w, h, color, fillIt = false) {
  const [r, g, b] = color;
  const x0 = Math.round(x), y0 = Math.round(y), x1 = Math.round(x + w), y1 = Math.round(y + h);
  for (let yy = y0; yy <= y1; yy++) {
    for (let xx = x0; xx <= x1; xx++) {
      if (fillIt || xx === x0 || yy === y0 || xx === x1 || yy === y1) setPx(c, xx, yy, r, g, b);
    }
  }
}

function line(c, x0, y0, x1, y1, color, thickness = 2) {
  const [r, g, b] = color;
  const steps = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0), 1);
  for (let i = 0; i <= steps; i++) {
    const x = x0 + (x1 - x0) * i / steps;
    const y = y0 + (y1 - y0) * i / steps;
    for (let dy = -thickness; dy <= thickness; dy++) {
      for (let dx = -thickness; dx <= thickness; dx++) {
        if (dx * dx + dy * dy <= thickness * thickness) setPx(c, Math.round(x + dx), Math.round(y + dy), r, g, b);
      }
    }
  }
}

function circle(c, cx, cy, rad, color, fillIt = false) {
  const [r, g, b] = color;
  const r2 = rad * rad;
  for (let y = Math.floor(cy - rad - 1); y <= cy + rad + 1; y++) {
    for (let x = Math.floor(cx - rad - 1); x <= cx + rad + 1; x++) {
      const d = (x - cx) ** 2 + (y - cy) ** 2;
      if (fillIt ? d <= r2 : Math.abs(Math.sqrt(d) - rad) <= 1.2) setPx(c, x, y, r, g, b);
    }
  }
}

const WHITE = [246, 250, 255];
const TEAL = [0, 229, 176];
const DARK = [7, 11, 18];
const MUTED = [255, 92, 122];

function draw(kind, size, key) {
  const c = canvas(size);
  if (key) fill(c, ...DARK);
  const s = size / 72;
  const ink = key ? TEAL : WHITE;
  const stroke = Math.max(1, Math.round(2.2 * s));
  if (kind === "category") {
    circle(c, 36 * s, 36 * s, 24 * s, WHITE, false);
    line(c, 30 * s, 24 * s, 30 * s, 48 * s, WHITE, stroke);
    line(c, 30 * s, 24 * s, 50 * s, 36 * s, WHITE, stroke);
    line(c, 30 * s, 48 * s, 50 * s, 36 * s, WHITE, stroke);
  } else if (kind === "folder") {
    rect(c, 12 * s, 22 * s, 48 * s, 34 * s, WHITE);
    rect(c, 12 * s, 16 * s, 22 * s, 8 * s, WHITE);
    line(c, 30 * s, 36 * s, 30 * s, 50 * s, ink, stroke);
    line(c, 30 * s, 36 * s, 44 * s, 43 * s, ink, stroke);
    line(c, 30 * s, 50 * s, 44 * s, 43 * s, ink, stroke);
  } else if (kind === "scene") {
    rect(c, 10 * s, 16 * s, 34 * s, 26 * s, WHITE);
    rect(c, 28 * s, 30 * s, 34 * s, 26 * s, ink);
  } else if (kind === "mic") {
    rect(c, 30 * s, 14 * s, 12 * s, 26 * s, WHITE, true);
    circle(c, 36 * s, 40 * s, 14 * s, WHITE, false);
    line(c, 36 * s, 54 * s, 36 * s, 60 * s, WHITE, stroke);
    line(c, 26 * s, 60 * s, 46 * s, 60 * s, WHITE, stroke);
  } else if (kind === "mic-muted") {
    rect(c, 30 * s, 14 * s, 12 * s, 26 * s, WHITE, true);
    circle(c, 36 * s, 40 * s, 14 * s, WHITE, false);
    line(c, 18 * s, 18 * s, 54 * s, 54 * s, MUTED, stroke + 1);
  } else if (kind === "desktop") {
    rect(c, 14 * s, 16 * s, 44 * s, 30 * s, WHITE);
    line(c, 28 * s, 52 * s, 44 * s, 52 * s, WHITE, stroke);
    line(c, 36 * s, 46 * s, 36 * s, 52 * s, WHITE, stroke);
  } else if (kind === "desktop-muted") {
    rect(c, 14 * s, 16 * s, 44 * s, 30 * s, WHITE);
    line(c, 18 * s, 18 * s, 54 * s, 54 * s, MUTED, stroke + 1);
  } else if (kind === "record") {
    circle(c, 36 * s, 36 * s, 16 * s, MUTED, true);
  } else if (kind === "recording") {
    rect(c, 24 * s, 24 * s, 24 * s, 24 * s, MUTED, true);
  } else if (kind === "clip") {
    circle(c, 36 * s, 36 * s, 18 * s, WHITE, false);
    circle(c, 36 * s, 36 * s, 6 * s, ink, true);
  } else if (kind === "go-live") {
    line(c, 26 * s, 20 * s, 26 * s, 52 * s, WHITE, stroke);
    line(c, 26 * s, 20 * s, 52 * s, 36 * s, WHITE, stroke);
    line(c, 26 * s, 52 * s, 52 * s, 36 * s, WHITE, stroke);
  } else if (kind === "live") {
    circle(c, 36 * s, 36 * s, 16 * s, MUTED, true);
  } else if (kind === "end-stream") {
    rect(c, 24 * s, 24 * s, 24 * s, 24 * s, WHITE, true);
  } else if (kind === "end-stream-on") {
    rect(c, 24 * s, 24 * s, 24 * s, 24 * s, MUTED, true);
  }
  if (key) line(c, 12 * s, 64 * s, 60 * s, 64 * s, TEAL, Math.max(1, Math.round(1.2 * s)));
  return encodePng(size, size, c.px);
}

function write(rel, buf) {
  const file = path.join(OUT, rel);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, buf);
}

const ACTIONS = {
  "open-folder": "folder",
  "switch-scene": "scene",
  "toggle-mic": "mic",
  "toggle-mic-muted": "mic-muted",
  "toggle-desktop": "desktop",
  "toggle-desktop-muted": "desktop-muted",
  "toggle-record": "record",
  "toggle-record-on": "recording",
  "save-clip": "clip",
  "start-stream": "go-live",
  "start-stream-on": "live",
  "toggle-live": "go-live",
  "toggle-live-on": "live",
  "end-stream": "end-stream",
  "end-stream-on": "end-stream-on",
};

for (const scale of [1, 2]) {
  const suffix = scale === 2 ? "@2x" : "";
  write(`plugin/category-icon${suffix}.png`, draw("category", 28 * scale, false));
  for (const [folder, kind] of Object.entries(ACTIONS)) {
    write(`actions/${folder}/icon${suffix}.png`, draw(kind, 20 * scale, false));
    write(`actions/${folder}/key${suffix}.png`, draw(kind, 72 * scale, true));
  }
}

const logo = decodePng(readFileSync(APP_ICON));
write("plugin/marketplace.png", encodePng(288, 288, resize(logo.rgba, logo.width, logo.height, 288)));
write("plugin/marketplace@2x.png", encodePng(512, 512, resize(logo.rgba, logo.width, logo.height, 512)));
console.log(`wrote Stream Deck icons to ${OUT}`);
