// The built-in stream bridge: what ffmpeg.exe does in relay.js, done inside the app. OBS's RTMP output publishes to it
// on this PC (127.0.0.1, the link's own random key), and it rewraps the stream, untouched, as live Matroska for the
// relay. Used when ffmpeg.exe can't run on this PC (antivirus that blocks or removes it, say): the stream itself is the
// same. No second program, no codec work: H.264 and AAC are copied as they are.
//
// Events: "data" (Matroska bytes, in order), "error" (the publish broke or wasn't OBS's), "close" (OBS's connection ended).
import { EventEmitter } from "node:events";
import net from "node:net";
import { LiveMkv } from "./mkvLive.js";
import { RtmpSession } from "./rtmpSession.js";

export class RtmpBridge extends EventEmitter {
  constructor({ key, app = "live", host = "127.0.0.1" }) {
    super();
    this.key = key;
    this.app = app;
    this.host = host;
    this.server = null;
    this.sock = null;
    this.port = 0;
    this.closed = false;
    this.paused = false;
  }

  /** Listens on a free port on this PC; resolves with it. */
  listen() {
    return new Promise((resolve, reject) => {
      const server = net.createServer((sock) => this.accept(sock));
      this.server = server;
      server.once("error", reject);
      server.listen(0, this.host, () => {
        server.off("error", reject);
        server.on("error", (e) => this.fail(e));
        this.port = server.address().port;
        resolve(this.port);
      });
    });
  }

  accept(sock) {
    // One publish per link: anything after the first connection is refused.
    if (this.sock || this.closed) {
      sock.destroy();
      return;
    }
    this.sock = sock;
    sock.setNoDelay(true);
    if (this.paused) sock.pause();
    const mkv = new LiveMkv({ onData: (b) => this.emit("data", b) });
    const session = new RtmpSession({ key: this.key, app: this.app, write: (b) => { if (!sock.destroyed) sock.write(b); } });
    session.on("metadata", (m) => mkv.metadata(m));
    session.on("video", (ts, body) => mkv.video(ts, body));
    session.on("audio", (ts, body) => mkv.audio(ts, body));
    session.on("unpublish", () => mkv.end());
    sock.on("data", (d) => {
      try {
        session.push(d);
      } catch (e) {
        session.close();
        sock.destroy();
        this.fail(e);
      }
    });
    sock.on("error", () => undefined); // "close" follows
    sock.on("close", () => {
      try {
        mkv.end();
      } catch {
        /* closing anyway */
      }
      if (!this.closed) this.emit("close");
    });
  }

  fail(e) {
    if (this.closed) return;
    this.emit("error", e instanceof Error ? e : new Error(String(e)));
  }

  /** Backpressure, as with ffmpeg: stop reading OBS's publish while the relay link is full. */
  pause() {
    this.paused = true;
    this.sock?.pause();
  }

  resume() {
    this.paused = false;
    this.sock?.resume();
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    try {
      this.sock?.destroy();
    } catch {
      /* gone */
    }
    try {
      this.server?.close();
    } catch {
      /* gone */
    }
  }
}
