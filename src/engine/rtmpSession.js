// The server side of one RTMP publish, as OBS's RTMP output speaks it (rtmpBridge.js): the handshake, the chunk stream,
// the connect / createStream / publish commands and their answers, then the stream's metadata, audio and video
// messages. It only receives one publish on this PC; it never plays anything back. Pure apart from `write`, so it is
// tested against a real RTMP publisher (tests/engine/rtmpBridge.test.mjs) and in pieces (tests/engine/rtmpSession.test.mjs).
//
// Events: "publish" (the key matched; media follows), "metadata" (onMetaData's object), "audio" / "video"
// (timestamp in ms, the message body: an FLV tag's data), "unpublish" (OBS ended the publish).
import { randomBytes, timingSafeEqual } from "node:crypto";
import { EventEmitter } from "node:events";
import { amfDecodeAll, amfEncode } from "./amf0.js";

const HANDSHAKE = 1536;
/** The largest message accepted (an encoded frame; 1440p60 keyframes stay far below this). */
export const MAX_MESSAGE = 16 * 1024 * 1024;
const OUT_CHUNK = 4096;
const WINDOW = 5_000_000;

const sameKey = (a, b) => {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
};

export class RtmpSession extends EventEmitter {
  /** write(buffer): sends bytes to the publisher. key: the only stream name accepted. app: the only app accepted. */
  constructor({ write, key, app = "live" }) {
    super();
    this.write = write;
    this.key = key;
    this.app = app;
    this.buf = Buffer.alloc(0);
    this.stage = "c0c1";
    this.inChunk = 128;
    this.outChunk = 128;
    this.streams = new Map();
    this.ackWindow = 0;
    this.received = 0;
    this.acked = 0;
    this.publishing = false;
    this.done = false;
  }

  /** Bytes from the publisher. Throws on anything that isn't a well-formed publish of this key. */
  push(chunk) {
    if (this.done) return;
    this.received += chunk.length;
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    if (this.stage === "c0c1") {
      if (this.buf.length < 1 + HANDSHAKE) return;
      if (this.buf[0] !== 3) throw new Error(`RTMP version ${this.buf[0]} isn't supported`);
      const c1 = this.buf.subarray(1, 1 + HANDSHAKE);
      // S0, then S1 (time, zero, random) and S2 (the publisher's C1 echoed): the plain handshake OBS's RTMP accepts.
      const s1 = Buffer.alloc(HANDSHAKE);
      randomBytes(HANDSHAKE - 8).copy(s1, 8);
      this.write(Buffer.concat([Buffer.from([3]), s1, c1]));
      this.buf = this.buf.subarray(1 + HANDSHAKE);
      this.stage = "c2";
    }
    if (this.stage === "c2") {
      if (this.buf.length < HANDSHAKE) return;
      this.buf = this.buf.subarray(HANDSHAKE);
      this.stage = "chunks";
    }
    while (!this.done && this.readChunk()) {
      /* one chunk at a time */
    }
    this.acknowledge();
  }

  /** Reads one whole chunk (header and payload) when it has all arrived; false when it needs more bytes. */
  readChunk() {
    const b = this.buf;
    if (b.length < 1) return false;
    const fmt = b[0] >> 6;
    let csid = b[0] & 0x3f;
    let o = 1;
    if (csid === 0) {
      if (b.length < 2) return false;
      csid = 64 + b[1];
      o = 2;
    } else if (csid === 1) {
      if (b.length < 3) return false;
      csid = 64 + b[1] + b[2] * 256;
      o = 3;
    }
    const prev = this.streams.get(csid);
    if (fmt !== 0 && !prev) throw new Error("RTMP chunk without a starting header");
    const headerLen = [11, 7, 3, 0][fmt];
    if (b.length < o + headerLen) return false;
    let field = prev?.field ?? 0;
    let length = prev?.length ?? 0;
    let type = prev?.type ?? 0;
    let sid = prev?.sid ?? 0;
    if (fmt <= 2) field = b.readUIntBE(o, 3);
    if (fmt <= 1) {
      length = b.readUIntBE(o + 3, 3);
      type = b[o + 6];
    }
    if (fmt === 0) sid = b.readUInt32LE(o + 7);
    o += headerLen;
    // A timestamp too large for 3 bytes comes after the header, on every chunk of that stream (fmt 3 included).
    const extended = fmt <= 2 ? field === 0xffffff : !!prev?.extended;
    if (extended) {
      if (b.length < o + 4) return false;
      field = b.readUInt32BE(o);
      o += 4;
    }
    if (length > MAX_MESSAGE) throw new Error("RTMP message too large");
    const starting = !prev || prev.remaining === 0;
    const remaining = starting ? length : prev.remaining;
    const take = Math.min(this.inChunk, remaining);
    if (b.length < o + take) return false;
    // Committed: the whole chunk is here.
    let ts = prev?.ts ?? 0;
    if (starting) ts = fmt === 0 ? field : (ts + field) >>> 0;
    const st = prev ?? {};
    Object.assign(st, { field, length, type, sid, extended, ts });
    if (starting) {
      st.parts = [];
      st.got = 0;
    }
    st.parts.push(b.subarray(o, o + take));
    st.got += take;
    st.remaining = remaining - take;
    this.streams.set(csid, st);
    this.buf = b.subarray(o + take);
    if (st.remaining === 0) {
      const body = st.parts.length === 1 ? Buffer.from(st.parts[0]) : Buffer.concat(st.parts);
      st.parts = [];
      this.message(type, st.ts, sid, body);
    }
    return true;
  }

  message(type, ts, sid, body) {
    switch (type) {
      case 1: {
        if (body.length < 4) throw new Error("RTMP chunk size message too short");
        const size = body.readUInt32BE(0) & 0x7fffffff;
        if (size < 1 || size > 0xffffff) throw new Error("RTMP chunk size out of range");
        this.inChunk = size;
        return;
      }
      case 2: {
        if (body.length >= 4) {
          const st = this.streams.get(body.readUInt32BE(0));
          if (st) {
            st.remaining = 0;
            st.parts = [];
          }
        }
        return;
      }
      case 4:
        // A ping (6) is answered with a pong (7) carrying the same time.
        if (body.length >= 6 && body.readUInt16BE(0) === 6) this.send(2, 4, 0, Buffer.concat([Buffer.from([0, 7]), body.subarray(2, 6)]));
        return;
      case 5:
        if (body.length >= 4) this.ackWindow = body.readUInt32BE(0);
        return;
      case 8:
        if (this.publishing) this.emit("audio", ts, body);
        return;
      case 9:
        if (this.publishing) this.emit("video", ts, body);
        return;
      case 15:
      case 18: {
        const values = amfDecodeAll(type === 15 ? body.subarray(1) : body);
        const meta = values[0] === "@setDataFrame" && values[1] === "onMetaData" ? values[2] : values[0] === "onMetaData" ? values[1] : null;
        if (meta && typeof meta === "object") this.emit("metadata", meta);
        return;
      }
      case 17:
        return this.command(amfDecodeAll(body.subarray(1)), sid);
      case 20:
        return this.command(amfDecodeAll(body), sid);
      default:
        return;
    }
  }

  command(values, sid) {
    const [name, txn = 0, , ...args] = values;
    if (name === "connect") {
      const app = String(values[2]?.app ?? "").replace(/\/+$/, "");
      if (app !== this.app) throw new Error("RTMP connect to the wrong app");
      this.control(5, WINDOW);
      const bw = Buffer.alloc(5);
      bw.writeUInt32BE(WINDOW, 0);
      bw[4] = 2;
      this.send(2, 6, 0, bw);
      this.control(1, OUT_CHUNK);
      this.outChunk = OUT_CHUNK;
      this.send(3, 20, 0, amfEncode("_result", txn, { fmsVer: "FMS/3,0,1,123", capabilities: 31 }, { level: "status", code: "NetConnection.Connect.Success", description: "Connection succeeded.", objectEncoding: 0 }));
      return;
    }
    if (name === "releaseStream" || name === "FCPublish") {
      if (txn) this.send(3, 20, 0, amfEncode("_result", txn, null, undefined));
      return;
    }
    if (name === "createStream") {
      this.send(3, 20, 0, amfEncode("_result", txn, null, 1));
      return;
    }
    if (name === "publish") {
      const stream = String(args[0] ?? "").split("?")[0];
      if (!sameKey(stream, this.key)) throw new Error("RTMP publish with the wrong key");
      const id = sid || 1;
      const begin = Buffer.alloc(6);
      begin.writeUInt32BE(id, 2);
      this.send(2, 4, 0, begin);
      this.send(5, 20, id, amfEncode("onStatus", 0, null, { level: "status", code: "NetStream.Publish.Start", description: "Publishing.", details: "live" }));
      this.publishing = true;
      this.emit("publish");
      return;
    }
    if (name === "FCUnpublish" || name === "deleteStream" || name === "closeStream") {
      if (this.publishing) {
        this.publishing = false;
        this.emit("unpublish");
      }
    }
  }

  /** A 4-byte protocol control message (chunk size, window size). */
  control(type, value) {
    const b = Buffer.alloc(4);
    b.writeUInt32BE(value >>> 0, 0);
    this.send(2, type, 0, b);
  }

  /** Acknowledges what arrived each time the publisher's window has been received, as RTMP asks. */
  acknowledge() {
    if (!this.ackWindow || this.stage !== "chunks" || this.received - this.acked < this.ackWindow) return;
    this.acked = this.received;
    this.control(3, this.received);
  }

  /** One message out, split into chunks of the size this side announced. */
  send(csid, type, sid, payload) {
    const head = Buffer.alloc(12);
    head[0] = csid & 0x3f;
    head.writeUIntBE(0, 1, 3);
    head.writeUIntBE(payload.length, 4, 3);
    head[7] = type;
    head.writeUInt32LE(sid, 8);
    const parts = [head];
    for (let i = 0; i < payload.length; i += this.outChunk) {
      if (i > 0) parts.push(Buffer.from([0xc0 | (csid & 0x3f)]));
      parts.push(payload.subarray(i, i + this.outChunk));
    }
    this.write(Buffer.concat(parts));
  }

  close() {
    this.done = true;
    this.buf = Buffer.alloc(0);
  }
}
