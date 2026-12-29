// Loopback HTTP bridge the Elgato Stream Deck plugin talks to. Bound to 127.0.0.1 only; a random bearer token
// is written to streamdeck.json in the app's userData folder after the port is actually listening. Scene
// switches and control actions wait for Studio to confirm them (streamDeckHub.js) before HTTP 200.
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { STREAM_DECK_TIMEOUT_MS } from "./streamDeckHub.js";

export const STREAM_DECK_PORT = 48127;
export const STREAM_DECK_BETA_PORT = 48128;
export const STREAM_DECK_HOST = "127.0.0.1";
const MAX_BODY = 4096;

/** Prod listens on 48127; WhosLive Studio Beta on 48128, so both apps can run side by side. */
export function streamDeckPort(appId) {
  return appId === "io.whoslive.studio.dev" ? STREAM_DECK_BETA_PORT : STREAM_DECK_PORT;
}

export function isLoopbackAddress(addr) {
  return addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1";
}

export function hostAllowed(hostHeader, port) {
  if (typeof hostHeader !== "string" || !hostHeader) return false;
  const host = hostHeader.trim().toLowerCase();
  return host === `${STREAM_DECK_HOST}:${port}` || host === `localhost:${port}` || host === `[::1]:${port}`;
}

function tokensEqual(got, expected) {
  const a = Buffer.from(String(got ?? ""));
  const b = Buffer.from(String(expected ?? ""));
  if (a.length !== b.length) {
    timingSafeEqual(b, b);
    return false;
  }
  return timingSafeEqual(a, b);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error("too large"), { code: "BODY_TOO_LARGE" }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

export class StreamDeckBridge {
  constructor({
    dataDir,
    port = STREAM_DECK_PORT,
    timeoutMs = STREAM_DECK_TIMEOUT_MS,
    log = () => void 0,
    getScenes = () => ({ scenes: [], active: null }),
    getControls = () => ({ micMuted: false, desktopMuted: false, recording: false, live: false }),
    switchScene = async () => ({ status: 409, body: { ok: false, error: "Studio is not ready" } }),
    runAction = async () => ({ status: 409, body: { ok: false, error: "Studio is not ready" } }),
    openRecordings = async () => ({ status: 409, body: { ok: false, error: "Studio is not ready" } }),
  } = {}) {
    this.dataDir = dataDir;
    this.port = port;
    this.timeoutMs = timeoutMs;
    this.log = log;
    this.getScenes = getScenes;
    this.getControls = getControls;
    this.switchScene = switchScene;
    this.runAction = runAction;
    this.openRecordings = openRecordings;
    this.token = randomBytes(24).toString("base64url");
    this.server = null;
    this.boundPort = null;
  }

  configFile() {
    return path.join(this.dataDir, "streamdeck.json");
  }

  writeConfig() {
    fs.mkdirSync(this.dataDir, { recursive: true });
    const file = this.configFile();
    fs.writeFileSync(file, JSON.stringify({ host: STREAM_DECK_HOST, port: this.boundPort ?? this.port, token: this.token }, null, 2), { mode: 0o600 });
    try {
      fs.chmodSync(file, 0o600);
    } catch {
      /* Windows ignores POSIX modes */
    }
  }

  /**
   * Listen on 127.0.0.1. A port that is already taken is logged and left alone: Electron keeps running.
   * Resolves { ok, port } or { ok: false, error }.
   */
  async start() {
    if (this.server) return { ok: true, port: this.boundPort ?? this.port };
    const server = http.createServer((req, res) => {
      void this.handle(req, res);
    });
    server.on("clientError", (_err, socket) => {
      try {
        socket.destroy();
      } catch {
        /* already closed */
      }
    });
    try {
      await new Promise((resolve, reject) => {
        const onError = (err) => {
          server.off("listening", onListening);
          reject(err);
        };
        const onListening = () => {
          server.off("error", onError);
          resolve();
        };
        server.once("error", onError);
        server.once("listening", onListening);
        server.listen(this.port, STREAM_DECK_HOST);
      });
    } catch (err) {
      const code = err?.code || "LISTEN_FAILED";
      this.log("streamdeck-bind", { error: code, port: this.port, message: String(err?.message ?? err) });
      try {
        server.close();
      } catch {
        /* not listening */
      }
      return { ok: false, error: code };
    }
    const addr = server.address();
    this.boundPort = typeof addr === "object" && addr ? addr.port : this.port;
    this.server = server;
    server.on("error", (err) => this.log("streamdeck-error", { error: err?.code || String(err?.message ?? err) }));
    try {
      this.writeConfig();
    } catch (err) {
      this.log("streamdeck-config", { error: String(err?.message ?? err) });
    }
    this.log("streamdeck-listen", { port: this.boundPort });
    return { ok: true, port: this.boundPort };
  }

  stop() {
    try {
      fs.rmSync(this.configFile(), { force: true });
    } catch {
      /* shutting down anyway */
    }
    const server = this.server;
    this.server = null;
    this.boundPort = null;
    if (!server) return Promise.resolve();
    return new Promise((resolve) => server.close(() => resolve()));
  }

  authorized(req) {
    const header = req.headers.authorization;
    if (typeof header !== "string" || !header.startsWith("Bearer ")) return false;
    return tokensEqual(header.slice("Bearer ".length), this.token);
  }

  send(res, status, body) {
    res.statusCode = status;
    res.setHeader("Content-Type", "application/json");
    res.setHeader("Cache-Control", "no-store");
    res.end(JSON.stringify(body));
  }

  async handle(req, res) {
    const port = this.boundPort ?? this.port;
    if (!isLoopbackAddress(req.socket.remoteAddress)) {
      this.send(res, 403, { error: "Loopback only" });
      return;
    }
    if (!hostAllowed(req.headers.host, port)) {
      this.send(res, 403, { error: "Loopback only" });
      return;
    }
    if (!this.authorized(req)) {
      this.send(res, 401, { error: "Unauthorized" });
      return;
    }
    let url;
    try {
      url = new URL(req.url || "/", `http://${STREAM_DECK_HOST}:${port}`);
    } catch {
      this.send(res, 400, { error: "Invalid URL" });
      return;
    }
    if (req.method === "GET" && url.pathname === "/v1/scenes") {
      this.send(res, 200, this.getScenes());
      return;
    }
    if (req.method === "GET" && url.pathname === "/v1/controls") {
      this.send(res, 200, this.getControls());
      return;
    }
    if (req.method === "POST" && url.pathname === "/v1/recordings/open") {
      const result = await this.openRecordings();
      this.send(res, result.status, result.body);
      return;
    }
    if (req.method === "POST" && (url.pathname === "/v1/scenes/switch" || url.pathname === "/v1/controls/action")) {
      let payload;
      try {
        payload = JSON.parse((await readBody(req)) || "{}");
      } catch (err) {
        this.send(res, err?.code === "BODY_TOO_LARGE" ? 413 : 400, { error: err?.code === "BODY_TOO_LARGE" ? "Request too large" : "Invalid JSON" });
        return;
      }
      if (url.pathname === "/v1/scenes/switch") {
        const id = typeof payload?.id === "string" ? payload.id : "";
        const result = await this.switchScene(id);
        this.send(res, result.status, result.body);
        return;
      }
      const action = typeof payload?.action === "string" ? payload.action : "";
      const result = await this.runAction(action);
      this.send(res, result.status, result.body);
      return;
    }
    this.send(res, 404, { error: "Not found" });
  }
}
