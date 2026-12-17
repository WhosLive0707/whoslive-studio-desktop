// AMF0, the value format inside RTMP commands and stream metadata (rtmpBridge.js). Only what OBS sends and what a
// publish needs answered: numbers, booleans, strings, objects, ECMA and strict arrays, null and undefined, dates.
// Pure, so it is tested without OBS (tests/engine/amf0.test.mjs).

const MAX_DEPTH = 16;

/** Every value in `buf` from `offset`, in order. Throws on a value it can't read (a broken or hostile message). */
export function amfDecodeAll(buf, offset = 0) {
  const values = [];
  let o = offset;
  while (o < buf.length) {
    const [v, next] = readValue(buf, o, 0);
    values.push(v);
    o = next;
  }
  return values;
}

function need(buf, o, n) {
  if (o + n > buf.length) throw new Error("AMF0 value runs past the message");
}

function readString(buf, o) {
  need(buf, o, 2);
  const len = buf.readUInt16BE(o);
  need(buf, o + 2, len);
  return [buf.toString("utf8", o + 2, o + 2 + len), o + 2 + len];
}

function readProps(buf, o, depth, into) {
  for (;;) {
    need(buf, o, 3);
    // An empty key followed by the object-end marker closes the object.
    if (buf.readUInt16BE(o) === 0 && buf[o + 2] === 0x09) return o + 3;
    const [key, afterKey] = readString(buf, o);
    const [v, next] = readValue(buf, afterKey, depth + 1);
    if (key !== "__proto__") into[key] = v;
    o = next;
  }
}

function readValue(buf, o, depth) {
  if (depth > MAX_DEPTH) throw new Error("AMF0 value nested too deep");
  need(buf, o, 1);
  const type = buf[o];
  o += 1;
  switch (type) {
    case 0x00:
      need(buf, o, 8);
      return [buf.readDoubleBE(o), o + 8];
    case 0x01:
      need(buf, o, 1);
      return [buf[o] !== 0, o + 1];
    case 0x02:
      return readString(buf, o);
    case 0x03: {
      const obj = {};
      return [obj, readProps(buf, o, depth, obj)];
    }
    case 0x05:
      return [null, o];
    case 0x06:
      return [undefined, o];
    case 0x08: {
      // ECMA array: a count (not trusted), then properties like an object.
      need(buf, o, 4);
      const obj = {};
      return [obj, readProps(buf, o + 4, depth, obj)];
    }
    case 0x0a: {
      need(buf, o, 4);
      const n = buf.readUInt32BE(o);
      if (n > 4096) throw new Error("AMF0 array too long");
      let p = o + 4;
      const arr = [];
      for (let i = 0; i < n; i++) {
        const [v, next] = readValue(buf, p, depth + 1);
        arr.push(v);
        p = next;
      }
      return [arr, p];
    }
    case 0x0b:
      need(buf, o, 10);
      return [new Date(buf.readDoubleBE(o)), o + 10];
    case 0x0c: {
      need(buf, o, 4);
      const len = buf.readUInt32BE(o);
      need(buf, o + 4, len);
      return [buf.toString("utf8", o + 4, o + 4 + len), o + 4 + len];
    }
    default:
      throw new Error(`AMF0 type ${type} isn't supported`);
  }
}

/** The AMF0 bytes for `values`: numbers, booleans, strings, null, undefined and plain objects. */
export function amfEncode(...values) {
  return Buffer.concat(values.map((v) => writeValue(v, 0)));
}

function writeValue(v, depth) {
  if (depth > MAX_DEPTH) throw new Error("AMF0 value nested too deep");
  if (v === null) return Buffer.from([0x05]);
  if (v === undefined) return Buffer.from([0x06]);
  if (typeof v === "number") {
    const b = Buffer.alloc(9);
    b[0] = 0x00;
    b.writeDoubleBE(v, 1);
    return b;
  }
  if (typeof v === "boolean") return Buffer.from([0x01, v ? 1 : 0]);
  if (typeof v === "string") {
    const s = Buffer.from(v, "utf8");
    if (s.length > 0xffff) {
      const h = Buffer.alloc(5);
      h[0] = 0x0c;
      h.writeUInt32BE(s.length, 1);
      return Buffer.concat([h, s]);
    }
    const h = Buffer.alloc(3);
    h[0] = 0x02;
    h.writeUInt16BE(s.length, 1);
    return Buffer.concat([h, s]);
  }
  if (typeof v === "object") {
    const parts = [Buffer.from([0x03])];
    for (const [key, value] of Object.entries(v)) {
      const k = Buffer.from(key, "utf8");
      const kh = Buffer.alloc(2);
      kh.writeUInt16BE(k.length, 0);
      parts.push(kh, k, writeValue(value, depth + 1));
    }
    parts.push(Buffer.from([0x00, 0x00, 0x09]));
    return Buffer.concat(parts);
  }
  throw new Error(`AMF0 can't write a ${typeof v}`);
}
