import assert from "node:assert/strict";
import net from "node:net";
import test from "node:test";
import { startNullRtmp } from "../../scripts/bench/lib/rtmp-null.mjs";

function amfStr(s) {
  const d = Buffer.from(s);
  const b = Buffer.alloc(3 + d.length);
  b[0] = 2;
  b.writeUInt16BE(d.length, 1);
  d.copy(b, 3);
  return b;
}
function amfNum(n) {
  const b = Buffer.alloc(9);
  b[0] = 0;
  b.writeDoubleBE(n, 1);
  return b;
}
function amfObj(pairs) {
  const parts = [Buffer.from([3])];
  for (const [k, v] of pairs) {
    const key = Buffer.alloc(2 + Buffer.byteLength(k));
    key.writeUInt16BE(Buffer.byteLength(k), 0);
    key.write(k, 2);
    parts.push(key, v);
  }
  parts.push(Buffer.from([0, 0, 9]));
  return Buffer.concat(parts);
}

function chunk(csid, type, streamId, payload, chunkSize = 128) {
  const parts = [];
  let off = 0;
  let first = true;
  do {
    const n = Math.min(chunkSize, payload.length - off);
    if (first) {
      const hdr = Buffer.alloc(12);
      hdr[0] = csid & 0x3f;
      hdr[4] = (payload.length >> 16) & 0xff;
      hdr[5] = (payload.length >> 8) & 0xff;
      hdr[6] = payload.length & 0xff;
      hdr[7] = type;
      hdr.writeUInt32LE(streamId, 8);
      parts.push(hdr, payload.subarray(off, off + n));
      first = false;
    } else {
      parts.push(Buffer.from([0xc0 | (csid & 0x3f)]), payload.subarray(off, off + n));
    }
    off += n;
  } while (off < payload.length);
  return Buffer.concat(parts);
}

function reader(socket) {
  let buf = Buffer.alloc(0);
  let wait = null;
  socket.on("data", (d) => {
    buf = Buffer.concat([buf, d]);
    if (wait && wait()) wait = null;
  });
  return {
    until(pred, ms = 3000) {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`timeout after ${buf.length} bytes`)), ms);
        const check = () => {
          if (!pred(buf)) return false;
          clearTimeout(timer);
          resolve(buf);
          return true;
        };
        if (!check()) wait = check;
      });
    },
  };
}

test("null RTMP accepts a publish and discards media", async () => {
  const srv = await startNullRtmp({ port: 0 });
  try {
    const socket = net.connect(srv.port, "127.0.0.1");
    await new Promise((r, j) => {
      socket.once("connect", r);
      socket.once("error", j);
    });
    const read = reader(socket);
    const c1 = Buffer.alloc(1536);
    c1.writeUInt32BE(1, 0);
    socket.write(Buffer.concat([Buffer.from([3]), c1]));
    const handshake = await read.until((b) => b.length >= 1 + 1536 + 1536);
    assert.equal(handshake[0], 3);
    socket.write(handshake.subarray(1, 1 + 1536));
    const app = "x".repeat(200);
    const connect = Buffer.concat([
      amfStr("connect"),
      amfNum(1),
      amfObj([
        ["app", amfStr(app)],
        ["type", amfStr("nonprivate")],
        ["flashVer", amfStr("FMLE/3.0")],
        ["tcUrl", amfStr(`rtmp://127.0.0.1:${srv.port}/live`)],
      ]),
    ]);
    socket.write(chunk(3, 0x14, 0, connect, 128));
    const reply = await read.until((b) => b.includes("NetConnection.Connect.Success"));
    assert.match(reply.toString("latin1"), /NetConnection\.Connect\.Success/);
    const publish = Buffer.concat([
      amfStr("publish"),
      amfNum(4),
      amfNullish(),
      amfStr("bench"),
      amfStr("live"),
    ]);
    socket.write(chunk(4, 0x14, 1, publish, 128));
    const started = await read.until((b) => b.includes("NetStream.Publish.Start"));
    assert.match(started.toString("latin1"), /NetStream\.Publish\.Start/);
    socket.write(chunk(6, 9, 1, Buffer.alloc(300, 1), 128));
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(srv.published(), 1);
    assert.ok(srv.mediaBytes() >= 300);
    socket.end();
  } finally {
    await srv.close();
  }
});

function amfNullish() {
  return Buffer.from([5]);
}
