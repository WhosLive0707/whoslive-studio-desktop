// The engine's stream to the WhosLive relay.
//
// OBS's own encoder and RTMP output publish to an ffmpeg on this PC (127.0.0.1, a fresh random key per stream),
// which rewraps the stream, untouched, as live Matroska. Its bytes go up the same WebSocket, with the same token
// and messages, that Studio's browser encoder uses (services/studio-relay in the web repo), so the relay, the
// platform keys (which never reach this PC) and billing are exactly as they are today. Nothing is re-encoded.
//
// Congestion: when the upload can't keep up, reading from ffmpeg pauses, so ffmpeg stops reading OBS's RTMP, so
// OBS sees a congested connection and drops frames properly. Its dynamic bitrate stays off (host.js): changing the
// encoder's bitrate mid-stream can stop a hardware encoder for good.
//
// When ffmpeg.exe can't run on a PC (antivirus that blocks or removes it), the link uses the built-in bridge instead
// (bridge: "js", rtmpBridge.js): OBS publishes to the app itself, and the same Matroska goes up the same WebSocket.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import net from "node:net";
import { RtmpBridge } from "./rtmpBridge.js";
import { hostCodeText } from "./startError.js";

/** ffmpeg's arguments: listen for one RTMP publish, write it as live Matroska to stdout. */
export function bridgeArgs(port, key) {
  return [
    "-hide_banner", "-nostdin", "-loglevel", "error",
    "-listen", "1", "-f", "flv", "-i", `rtmp://127.0.0.1:${port}/live/${key}`,
    "-map", "0", "-c", "copy",
    "-f", "matroska", "-live", "1", "-cluster_time_limit", "500", "-flush_packets", "1",
    "pipe:1",
  ];
}

/** The relay URL with the audio codec the relay should expect (OBS always sends AAC). */
export function relayUrl(url) {
  return `${url}${url.includes("?") ? "&" : "?"}a=aac`;
}

/** This PC can't use ffmpeg.exe: it couldn't start, it stopped before passing on a byte, or it ran but OBS couldn't
 *  reach it (OBS's "couldn't connect", -2, with nothing received: security software that lets ffmpeg.exe run but
 *  blocks its local port). */
export function ffmpegUnusable(link) {
  if (link?.bridge !== "ffmpeg" || link.received > 0) return false;
  return /^bridge:(spawn|exit:)/.test(link.closedWhy) || link.closedWhy === "obs:-2";
}

/** Only WhosLive's relays: relay 1, the scaler's rN relays, or a local one in tests. */
export function relayUrlOk(url) {
  return typeof url === "string" && (/^wss:\/\/(studio-|r[0-9]{1,3}\.)?relay\.whoslive\.io\/[^\s]*$/.test(url) || /^wss?:\/\/127\.0\.0\.1:\d+\/[^\s]*$/.test(url));
}

/** A free TCP port on 127.0.0.1. */
export function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.unref();
    s.on("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

/** Backpressure thresholds in seconds of stream at the target bitrate. */
export const HIGH_S = 2;
/** ffmpeg's head start before OBS publishes, and how many ffmpegs a link starts before it gives up. */
export const BRIDGE_LISTEN_MS = 600;
export const BRIDGE_TRIES = 2;
export const LOW_S = 0.5;
export function pressure(bufferedBytes, kbps, paused) {
  const sec = bufferedBytes / ((Math.max(500, kbps) * 1000) / 8);
  if (!paused && sec > HIGH_S) return "pause";
  if (paused && sec < LOW_S) return "resume";
  return null;
}

/**
 * One link to the relay: an ffmpeg listener and a WebSocket. Events: "open" (media can flow: start OBS's output now),
 * "relay" (a relay message, passed through as is), "closed" ({ code, reason, wasOpen, why }), "stats".
 * `why` is a fixed tag for what closed it, with no paths or keys: "relay:<code>" (the relay closed it), "bridge:spawn"
 * (ffmpeg couldn't start), "bridge:exit:<code>" (ffmpeg stopped), "relay:not-open", "ended", or what the engine passes
 * to shut() ("obs:<code>", "output:start", "reconnect").
 * A reconnect is a new link (a new token): the relay needs each link to start with a fresh header and a keyframe.
 */
export class RelayLink extends EventEmitter {
  constructor({ ffmpeg, url, kbps, bridge = "ffmpeg", log = () => void 0, busy = () => void 0, WebSocketImpl = globalThis.WebSocket, spawnImpl = spawn, BridgeImpl = RtmpBridge }) {
    super();
    this.ffmpeg = ffmpeg;
    /** "ffmpeg": ffmpeg.exe rewraps OBS's publish; "js": the app does it itself (rtmpBridge.js). */
    this.bridge = bridge === "js" ? "js" : "ffmpeg";
    this.BridgeImpl = BridgeImpl;
    this.inner = null;
    /** The `why` this link closed with (closed only). */
    this.closedWhy = "";
    /** busy(true) right before starting ffmpeg.exe and busy(false) once Windows has: antivirus can hold a new program's
     *  start for half a minute, and the engine says nothing meanwhile (the app's watchdog allows for that). */
    this.busy = busy;
    this.url = url;
    this.kbps = kbps;
    this.log = log;
    this.WS = WebSocketImpl;
    this.spawn = spawnImpl;
    this.key = randomBytes(12).toString("hex");
    this.port = 0;
    this.proc = null;
    this.ws = null;
    this.opened = false;
    this.closed = false;
    this.paused = false;
    this.bytes = 0;
    /** Bytes the bridge (ffmpeg or the built-in one) has handed over: what OBS has actually put out. */
    this.received = 0;
    this.firstByteAt = 0;
    this.pending = [];
    this.timer = null;
  }

  /** Where OBS publishes: { server, key }. Valid after start(). */
  get rtmp() {
    return { server: `rtmp://127.0.0.1:${this.port}/live`, key: this.key };
  }

  /** Both steps: the local listener, then the relay. */
  async start() {
    await this.prepare();
    this.connect();
  }

  /** The local listener (ffmpeg, or the built-in bridge), ready for OBS to publish to (this.rtmp). Nothing goes to the relay yet. */
  async prepare() {
    if (!relayUrlOk(this.url)) throw new Error("Not a WhosLive relay address");
    if (this.bridge === "js") return this.prepareInner();
    for (let attempt = 1; ; attempt++) {
      const early = await this.startBridge();
      if (this.closed) throw new Error("Local stream bridge stopped");
      if (!early) return;
      this.log("relay", "error", `bridge ${early.text} (try ${attempt} of ${BRIDGE_TRIES})`);
      if (attempt < BRIDGE_TRIES) continue;
      this.shut(4500, early.reason, early.why);
      throw new Error(early.reason);
    }
  }

  /** One ffmpeg on a fresh port. Null once it has stayed up long enough to listen; why it didn't, otherwise. */
  async startBridge() {
    this.port = await freePort();
    // Shut while a port was found: no ffmpeg (one with -listen 1 would wait forever for OBS).
    if (this.closed) return null;
    // Starting a program can block this process for a long time (antivirus scanning a new ffmpeg.exe): the app is told,
    // so its watchdog waits longer meanwhile.
    this.busy(true);
    let proc;
    try {
      proc = this.spawn(this.ffmpeg, bridgeArgs(this.port, this.key), { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    } finally {
      this.busy(false);
    }
    this.proc = proc;
    let errText = "";
    let ready = false;
    let early = null;
    const failed = (f) => {
      if (this.closed || this.proc !== proc) return;
      if (!ready) {
        early ??= f;
        return;
      }
      this.log("relay", "error", `bridge ${f.text}`);
      this.shut(4500, f.reason, f.why);
    };
    proc.stderr.on("data", (d) => {
      errText = (errText + d.toString()).slice(-2000);
    });
    proc.on("error", (e) => failed({ reason: "Local stream bridge couldn't start", why: "bridge:spawn", text: `failed to start: ${e?.code ?? ""} ${e?.message ?? e}` }));
    proc.on("exit", (code) =>
      failed({
        reason: "Local stream bridge stopped",
        why: `bridge:exit:${code ?? "none"}`,
        text: `exited code=${code === null ? "none" : hostCodeText(code)} ${errText.replace(/rtmp:\/\/\S+/g, "rtmp://local").replace(/\s+/g, " ").trim().slice(-300)}`,
      }),
    );
    proc.stdout.on("data", (chunk) => {
      if (this.proc !== proc) return;
      this.firstByteAt ||= Date.now();
      this.received += chunk.byteLength;
      this.send(chunk);
    });
    // ffmpeg needs a moment to listen before OBS connects (OBS also retries a refused connection).
    await new Promise((r) => setTimeout(r, BRIDGE_LISTEN_MS));
    if (!early) {
      ready = true;
      return null;
    }
    this.proc = null;
    try {
      proc.kill();
    } catch {
      /* already gone */
    }
    return early;
  }

  /** The built-in bridge: listening at once, inside the app, no ffmpeg.exe. */
  async prepareInner() {
    const b = new this.BridgeImpl({ key: this.key });
    this.inner = b;
    b.on("data", (chunk) => {
      this.firstByteAt ||= Date.now();
      this.received += chunk.byteLength;
      this.send(chunk);
    });
    b.on("error", (e) => {
      if (!this.closed) this.log("relay", "error", `built-in bridge: ${e?.message ?? e}`);
      this.shut(4500, "Local stream bridge stopped", "bridge:js");
    });
    // OBS's connection ended: OBS stopped its output (its own stop signal closes the link first) or broke off.
    b.on("close", () => this.shut(4500, "Local stream bridge stopped", "bridge:js"));
    this.port = await b.listen();
    if (this.closed) throw new Error("Local stream bridge stopped");
  }

  /** The WebSocket to the relay. "open" means OBS can start publishing. */
  connect() {
    if (this.closed || this.ws) return;
    const ws = new this.WS(relayUrl(this.url));
    ws.binaryType = "arraybuffer";
    this.ws = ws;
    ws.onopen = () => {
      if (this.closed) return;
      this.opened = true;
      for (const c of this.pending.splice(0)) this.send(c);
      this.emit("open");
    };
    ws.onmessage = (m) => {
      if (typeof m.data !== "string") return;
      let msg;
      try {
        msg = JSON.parse(m.data);
      } catch {
        return;
      }
      this.emit("relay", msg);
    };
    ws.onclose = (e) => this.shut(e?.code ?? 1006, e?.reason ?? "", `relay:${Number(e?.code) || 1006}`);
    ws.onerror = () => void 0; // onclose follows with the code
    let last = 0, lastT = Date.now();
    this.timer = setInterval(() => {
      const now = Date.now();
      const kbps = Math.round(((this.bytes - last) * 8) / Math.max(0.001, (now - lastT) / 1000) / 1000);
      last = this.bytes;
      lastT = now;
      this.emit("stats", { uploadKbps: kbps, bufferedMs: Math.round((this.buffered() / ((this.kbps * 1000) / 8)) * 1000), paused: this.paused });
      this.balance();
    }, 1000);
  }

  buffered() {
    return this.ws?.bufferedAmount ?? 0;
  }

  /** Pause or resume reading from ffmpeg by how much is still waiting to go up. */
  balance() {
    const p = pressure(this.buffered(), this.kbps, this.paused);
    if (p === "pause") {
      this.paused = true;
      this.proc?.stdout.pause();
      this.inner?.pause();
    } else if (p === "resume") {
      this.paused = false;
      this.proc?.stdout.resume();
      this.inner?.resume();
    }
  }

  send(chunk) {
    if (this.closed) return;
    if (!this.opened || this.ws?.readyState !== 1) {
      this.pending.push(chunk);
      if (this.pending.length > 4000) this.shut(4500, "Relay didn't open", "relay:not-open");
      return;
    }
    this.ws.send(chunk);
    this.bytes += chunk.byteLength;
    if (!this.paused && this.buffered() > ((this.kbps * 1000) / 8) * HIGH_S) this.balance();
  }

  /** The streamer ended: the relay ends every platform cleanly, then the link closes. */
  end() {
    if (this.closed) return;
    try {
      if (this.ws?.readyState === 1) this.ws.send(JSON.stringify({ type: "end" }));
    } catch {
      /* closing anyway */
    }
    setTimeout(() => this.shut(1000, "streamer ended", "ended"), 1500);
  }

  /** `why`: a fixed label Studio records with the failure (never engine text). */
  shut(code, reason, why = "") {
    if (this.closed) return;
    this.closed = true;
    this.closedWhy = String(why || "");
    clearInterval(this.timer);
    try {
      if (this.ws && this.ws.readyState <= 1) this.ws.close(code >= 4000 || code === 1000 ? code : 1000, reason.slice(0, 100));
    } catch {
      /* already closed */
    }
    try {
      this.proc?.kill();
    } catch {
      /* already gone */
    }
    try {
      this.inner?.close();
    } catch {
      /* already gone */
    }
    this.emit("closed", { code, reason, wasOpen: this.opened, ...(why ? { why } : {}) });
  }
}
