// A local RTMP server that accepts one publish and throws the media away.
// OBS and Streamlabs stream here. Studio's engine does not: it publishes to its own ffmpeg and a WebSocket.
import net from "node:net";

const u24 = (b, o) => (b[o] << 16) | (b[o + 1] << 8) | b[o + 2];
const u32be = (n) => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n >>> 0);
  return b;
};

function amfNum(n) {
  const b = Buffer.alloc(9);
  b[0] = 0x00;
  b.writeDoubleBE(n, 1);
  return b;
}
function amfStr(s) {
  const d = Buffer.from(String(s));
  const b = Buffer.alloc(3 + d.length);
  b[0] = 0x02;
  b.writeUInt16BE(d.length, 1);
  d.copy(b, 3);
  return b;
}
const amfNull = () => Buffer.from([0x05]);
function amfObj(pairs) {
  const parts = [Buffer.from([0x03])];
  for (const [k, v] of pairs) {
    const key = Buffer.alloc(2 + Buffer.byteLength(k));
    key.writeUInt16BE(Buffer.byteLength(k), 0);
    key.write(k, 2);
    parts.push(key, v);
  }
  parts.push(Buffer.from([0x00, 0x00, 0x09]));
  return Buffer.concat(parts);
}

function readAmf(buf, st) {
  if (st.off >= buf.length) throw new Error("amf truncated");
  const t = buf[st.off++];
  if (t === 0x02) {
    const n = buf.readUInt16BE(st.off);
    st.off += 2;
    const s = buf.toString("utf8", st.off, st.off + n);
    st.off += n;
    return s;
  }
  if (t === 0x00) {
    const n = buf.readDoubleBE(st.off);
    st.off += 8;
    return n;
  }
  if (t === 0x01) return !!buf[st.off++];
  if (t === 0x05 || t === 0x06) return null;
  if (t === 0x03) {
    const obj = {};
    while (st.off + 3 <= buf.length) {
      const n = buf.readUInt16BE(st.off);
      st.off += 2;
      if (n === 0 && buf[st.off] === 0x09) {
        st.off++;
        break;
      }
      const k = buf.toString("utf8", st.off, st.off + n);
      st.off += n;
      obj[k] = readAmf(buf, st);
    }
    return obj;
  }
  throw new Error(`amf type ${t}`);
}

/** One accepted publish. `bytes` counts media payload only. */
export function startNullRtmp({ host = "127.0.0.1", port = 1935 } = {}) {
  let published = 0;
  let mediaBytes = 0;
  const server = net.createServer((socket) => {
    socket.setNoDelay(true);
    let stage = "c0";
    let buf = Buffer.alloc(0);
    let inChunk = 128;
    let outChunk = 128;
    const channels = new Map();
    let received = 0;
    let acked = 0;
    const s1 = Buffer.alloc(1536);
    s1.writeUInt32BE(0, 0);
    s1.writeUInt32BE(0, 4);

    const writeMsg = (csid, type, streamId, payload, timestamp = 0) => {
      const parts = [];
      let first = true;
      let off = 0;
      const len = payload.length;
      do {
        const n = Math.min(outChunk, Math.max(0, len - off));
        if (first) {
          const hdr = Buffer.alloc(12);
          hdr[0] = csid & 0x3f;
          hdr[1] = (timestamp >> 16) & 0xff;
          hdr[2] = (timestamp >> 8) & 0xff;
          hdr[3] = timestamp & 0xff;
          hdr[4] = (len >> 16) & 0xff;
          hdr[5] = (len >> 8) & 0xff;
          hdr[6] = len & 0xff;
          hdr[7] = type;
          hdr.writeUInt32LE(streamId, 8);
          parts.push(hdr, payload.subarray(off, off + n));
          first = false;
        } else {
          parts.push(Buffer.from([0xc0 | (csid & 0x3f)]), payload.subarray(off, off + n));
        }
        off += n;
      } while (off < len);
      socket.write(Buffer.concat(parts));
    };

    const command = (csid, streamId, payload) => writeMsg(csid, 0x14, streamId, payload);

    const onCommand = (msg, streamId) => {
      const st = { off: 0 };
      let name;
      let tx;
      try {
        name = readAmf(msg, st);
        tx = Number(readAmf(msg, st));
      } catch {
        return;
      }
      if (name === "connect") {
        command(3, 0, Buffer.concat([
          amfStr("_result"),
          amfNum(tx),
          amfObj([["fmsVer", amfStr("FMS/3,0,1,123")], ["capabilities", amfNum(31)], ["mode", amfNum(1)]]),
          amfObj([
            ["level", amfStr("status")],
            ["code", amfStr("NetConnection.Connect.Success")],
            ["description", amfStr("Connection succeeded.")],
            ["objectEncoding", amfNum(0)],
          ]),
        ]));
      } else if (name === "createStream") {
        command(3, 0, Buffer.concat([amfStr("_result"), amfNum(tx), amfNull(), amfNum(1)]));
      } else if (name === "releaseStream" || name === "FCPublish" || name === "FCUnpublish") {
        command(3, 0, Buffer.concat([amfStr("_result"), amfNum(Number.isFinite(tx) ? tx : 0), amfNull()]));
      } else if (name === "publish") {
        published++;
        command(4, streamId || 1, Buffer.concat([
          amfStr("onStatus"),
          amfNum(0),
          amfNull(),
          amfObj([
            ["level", amfStr("status")],
            ["code", amfStr("NetStream.Publish.Start")],
            ["description", amfStr("Start publishing")],
          ]),
        ]));
      }
    };

    const onMessage = (type, streamId, msg) => {
      if (type === 1 && msg.length >= 4) inChunk = Math.max(1, msg.readUInt32BE(0));
      else if (type === 0x14) onCommand(msg, streamId);
      else if (type === 8 || type === 9 || type === 0x12) mediaBytes += msg.length;
    };

    const ack = () => {
      if (received - acked < 2_500_000) return;
      writeMsg(2, 3, 0, u32be(received));
      acked = received;
    };

    const parse = () => {
      while (buf.length) {
        const fmt = buf[0] >> 6;
        let csid = buf[0] & 0x3f;
        let hlen = 1;
        if (csid === 0) {
          if (buf.length < 2) return;
          csid = buf[1] + 64;
          hlen = 2;
        } else if (csid === 1) {
          if (buf.length < 3) return;
          csid = buf.readUInt16LE(1) + 64;
          hlen = 3;
        }
        const ch = channels.get(csid) ?? { ts: 0, delta: 0, len: 0, type: 0, streamId: 0, got: 0, parts: [], ext: false };
        const headerBytes = [11, 7, 3, 0][fmt];
        if (buf.length < hlen + headerBytes) return;
        const tsField = fmt <= 2 ? u24(buf, hlen) : 0;
        const ext = fmt === 3 ? ch.ext : tsField === 0xffffff;
        if (buf.length < hlen + headerBytes + (ext ? 4 : 0)) return;
        let p = hlen;
        let ts = ch.ts;
        let delta = ch.delta;
        let len = ch.len;
        let type = ch.type;
        let streamId = ch.streamId;
        if (fmt === 0) {
          p += 3;
          len = u24(buf, p); p += 3;
          type = buf[p]; p += 1;
          streamId = buf.readUInt32LE(p); p += 4;
          ts = ext ? buf.readUInt32BE(p) : tsField;
          if (ext) p += 4;
          delta = 0;
        } else if (fmt === 1 || fmt === 2) {
          p += 3;
          if (fmt === 1) {
            len = u24(buf, p); p += 3;
            type = buf[p]; p += 1;
          }
          delta = ext ? buf.readUInt32BE(p) : tsField;
          if (ext) p += 4;
          ts = (ch.ts + delta) >>> 0;
        } else if (ext) {
          const d = buf.readUInt32BE(p);
          p += 4;
          if (ch.got === 0) {
            delta = d;
            ts = (ch.ts + d) >>> 0;
          }
        } else if (ch.got === 0) {
          ts = (ch.ts + ch.delta) >>> 0;
        }
        const left = fmt === 3 && ch.got > 0 ? len - ch.got : len;
        const take = Math.min(inChunk, left);
        if (buf.length < p + take) return;
        const piece = buf.subarray(p, p + take);
        received += p + take;
        buf = buf.subarray(p + take);
        if (fmt !== 3 || ch.got === 0) {
          ch.parts = [Buffer.from(piece)];
          ch.got = piece.length;
        } else {
          ch.parts.push(Buffer.from(piece));
          ch.got += piece.length;
        }
        ch.ts = ts;
        ch.delta = delta;
        ch.len = len;
        ch.type = type;
        ch.streamId = streamId;
        ch.ext = fmt === 3 ? ch.ext : tsField === 0xffffff;
        channels.set(csid, ch);
        if (ch.got >= len) {
          const msg = Buffer.concat(ch.parts);
          ch.got = 0;
          ch.parts = [];
          onMessage(type, streamId, msg);
        }
        ack();
      }
    };

    socket.on("data", (chunk) => {
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      try {
        if (stage !== "chunks") {
          if (stage === "c0") {
            if (buf.length < 1) return;
            buf = buf.subarray(1);
            stage = "c1";
          }
          if (stage === "c1") {
            if (buf.length < 1536) return;
            const c1 = buf.subarray(0, 1536);
            buf = buf.subarray(1536);
            socket.write(Buffer.concat([Buffer.from([0x03]), s1, c1]));
            stage = "c2";
          }
          if (stage === "c2") {
            if (buf.length < 1536) return;
            buf = buf.subarray(1536);
            stage = "chunks";
            writeMsg(2, 1, 0, u32be(4096));
            outChunk = 4096;
            writeMsg(2, 5, 0, u32be(2_500_000));
            writeMsg(2, 6, 0, Buffer.concat([u32be(2_500_000), Buffer.from([2])]));
          }
        }
        if (stage === "chunks") parse();
      } catch {
        socket.destroy();
      }
    });
    socket.on("error", () => {});
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      const addr = server.address();
      resolve({
        port: addr.port,
        url: `rtmp://127.0.0.1:${addr.port}/live`,
        key: "bench",
        published: () => published,
        mediaBytes: () => mediaBytes,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}
