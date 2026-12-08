// The app's side of the native engine: starts engine-host.cjs (host.js) as a utility process, sends it Studio's
// calls and passes its events back to the Studio window that started it.
//
// Only the downloadable app has the engine, and only when obs-studio-node was packaged with it (resources/
// obs-studio-node). Studio checks `whosliveDesktop.engine` and keeps its browser capture and encoder when it's absent.
import { app, BrowserWindow, screen, utilityProcess } from "electron";
import fs from "node:fs";
import path from "node:path";
import { CallWaits } from "./callWaits.js";
import { earlyDevices } from "./early.js";
import { noteStream } from "./live.js";
import { reportPriority } from "./priority.js";
import { RECORDINGS_FOLDER } from "./recording.js";

const DIST = __dirname;

/** Where obs-studio-node is: next to the app's resources when installed, vendor/ when run from the repo. */
export function engineDir() {
  if (app.isPackaged) return path.join(process.resourcesPath, "obs-studio-node");
  // From the repo (npm start, CI's smoke test): vendor/, or WL_ENGINE_DIR.
  return path.resolve(process.env.WL_ENGINE_DIR || path.join(app.getAppPath(), "vendor", "obs-studio-node"));
}

/** Windows, with OBS's engine packaged in. */
export function engineAvailable() {
  if (process.platform !== "win32") return false;
  const dir = engineDir();
  return fs.existsSync(path.join(dir, "obs64.exe")) && fs.existsSync(path.join(dir, "index.js"));
}

/** Where Record and Clip save: Videos\WhosLive Studio (recording.js). The app decides it, never the page. */
export function recordingsDir() {
  return path.join(app.getPath("videos"), RECORDINGS_FOLDER);
}

/** Calls Studio may make, and how long each may take (a stream start waits for the relay; a recording's stop waits for
 *  OBS to finish the file). */
const CALLS = { init: 60_000, devices: 20_000, setScene: 10_000, setVerticalScene: 10_000, setAudio: 5_000, preview: 5_000, outputWindow: 5_000, startStream: 60_000, stopStream: 10_000, reconnectStream: 60_000, startRecording: 15_000, stopRecording: 30_000, saveClip: 20_000, setOverlayPace: 5_000 };

export class EngineClient {
  constructor({ version, log = () => void 0, onLive = () => void 0, onPreview = () => void 0, onStartup = () => void 0 }) {
    this.version = version;
    this.log = log;
    this.onLive = onLive;
    this.onPreview = onPreview;
    /** How long parts of the engine's start took ({ step, ms, ... }), for app-events.log. */
    this.onStartup = onStartup;
    this.proc = null;
    this.ready = null;
    this.seq = 0;
    this.waits = new CallWaits({ limits: CALLS });
    /** OBS started at the app's launch (warm): its device list, fetched right after, for Studio's first `devices`. */
    this.early = null;
    this.owner = null;
    /** "main" / "vertical" -> that picture is streaming. */
    this.streams = new Map();
    this.streaming = false;
    /** Last process / GPU priority the engine reported, for the memory report. */
    this.priority = { process: null, gpu: null };
    /** Where each preview tile is, in DIP from the window's content origin, so the update notice can miss it. */
    this.tiles = new Map();
  }

  /** The Studio window that gets the engine's events (the last one that called it). */
  setOwner(wc) {
    if (this.owner === wc) return;
    this.owner = wc;
    wc.once("destroyed", () => {
      if (this.owner !== wc) return;
      this.owner = null;
      // Nobody is looking at Studio any more: finish any recording's file, end any stream cleanly and let OBS go.
      void this.call("stopRecording")
        .catch(() => undefined)
        .then(() => this.call("stopStream"))
        .catch(() => undefined)
        .finally(() => this.stop());
    });
  }

  send(event, data) {
    const wc = this.owner;
    if (wc && !wc.isDestroyed()) wc.send("engine:event", event, data);
  }

  start() {
    if (this.ready) return this.ready;
    this.ready = new Promise((resolve, reject) => {
      const proc = utilityProcess.fork(path.join(DIST, "engine-host.cjs"), [], { serviceName: "WhosLive Studio Engine", stdio: "pipe" });
      this.proc = proc;
      proc.stdout?.on("data", (d) => this.log("engine", "info", String(d).trim()));
      proc.stderr?.on("data", (d) => this.log("engine", "error", String(d).trim()));
      let hello = false;
      proc.on("message", (m) => {
        if (m && typeof m.id === "number") {
          this.waits.settle(m.id, !!m.ok, m.ok ? m.result : new Error(m.error || "Engine error"));
          return;
        }
        if (m?.event === "hello" && !hello) {
          hello = true;
          resolve(proc);
          return;
        }
        if (m?.event === "log") this.log(m.data?.stage ?? "engine", m.data?.level ?? "info", m.data?.msg ?? "");
        // Loading OBS's browser source holds the engine for a moment: calls wait for it instead of failing.
        else if (m?.event === "busy") this.waits.pause();
        else if (m?.event === "idle") this.waits.resume();
        else if (m?.event === "startup") this.onStartup(m.data ?? {});
        else if (m?.event) {
          this.watchLive(m.event, m.data);
          this.send(m.event, m.data);
        }
      });
      proc.on("exit", (code) => {
        const crashed = this.proc === proc && !this.stopping;
        this.proc = null;
        this.ready = null;
        this.initDone = null;
        this.early = null;
        this.stopping = false;
        this.waits.failAll(new Error("The engine stopped"));
        this.clearLive();
        this.dropTiles();
        if (!hello) reject(new Error(`The engine couldn't start (exit ${code})`));
        // Studio shows it and falls back; the next call starts a fresh engine.
        if (crashed) this.send("crashed", { code });
      });
    });
    return this.ready;
  }

  async call(type, args) {
    if (!(type in CALLS)) throw new Error(`Unknown engine call ${type}`);
    // Where OBS is and its data folder come from the app, never from the page: Studio's init carries no settings.
    if (type === "init") return this.init();
    if (!this.proc) {
      // Nothing is running: nothing to stop, and nothing to clip (never start OBS for these).
      if (type === "stopStream") return { ok: true };
      if (type === "stopRecording") return { state: "stopped", file: "", seconds: 0 };
      if (type === "saveClip") throw new Error("Clips work while you're live.");
      // The output window only shows the picture OBS already makes: never start OBS for it.
      if (type === "outputWindow") return { shown: false };
      await this.init();
    }
    // Studio's first device list, when the app already asked for it at launch (warm) and it's still fresh. If that
    // one failed, Studio's own call asks again.
    if (type === "devices") {
      const early = earlyDevices(this.early, Date.now());
      this.early = null;
      if (early) return early.catch(() => this.call("devices", args));
    }
    return this.post(type, args);
  }

  async post(type, args) {
    const proc = await this.start();
    const id = ++this.seq;
    const answer = this.waits.add(id, type);
    proc.postMessage({ id, type, args });
    return answer;
  }

  /**
   * Starts OBS before Studio asks for it (at the app's launch, main.js): Studio's first page load and OBS's own start
   * then happen at the same time, and its device list is fetched right after, ready for Studio's first `devices`.
   * Resolves with how long OBS took to start ({ ms }, or { error }); never rejects.
   */
  warm() {
    const t0 = Date.now();
    if (this.initDone) return this.initDone.then(() => ({ ms: 0, already: true }), (e) => ({ error: String(e?.message ?? e) }));
    return this.init().then(
      () => {
        const ms = Date.now() - t0;
        // Only when nobody asked for a list meanwhile; a failed one is fetched again when Studio asks.
        if (this.proc && !this.early) {
          const devices = this.post("devices", {});
          devices.catch(() => undefined);
          this.early = { at: Date.now(), devices };
        }
        return { ms };
      },
      (e) => ({ error: String(e?.message ?? e) }),
    );
  }

  init() {
    if (!this.initDone) {
      this.initDone = this.post("init", { dir: engineDir(), appData: path.join(app.getPath("userData"), "engine"), version: this.version, recordings: recordingsDir() }).then((r) => {
        if (r?.priority) this.priority = reportPriority(r.priority);
        return r;
      }).catch((e) => {
        this.initDone = null;
        throw e;
      });
    }
    return this.initDone;
  }

  /** Studio's preview tile rectangle (CSS pixels in its page) as the native preview window's place in this window.
   *  canvas: "vertical" for the vertical picture's 9:16 tile, the main picture otherwise. */
  previewArgs(wc, { rect, show, canvas }) {
    const which = canvas === "vertical" ? "vertical" : "main";
    const bw = BrowserWindow.fromWebContents(wc);
    if (!bw || !show || !rect) {
      this.rememberTile(which, null);
      return { show: false, canvas: which };
    }
    const zoom = wc.getZoomFactor();
    const scale = screen.getDisplayMatching(bw.getBounds()).scaleFactor * zoom;
    const n = (v) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
    this.rememberTile(which, {
      x: n(rect.x) * zoom,
      y: n(rect.y) * zoom,
      width: Math.max(1, n(rect.width) * zoom),
      height: Math.max(1, n(rect.height) * zoom),
    });
    return {
      show: true,
      canvas: which,
      hwnd: bw.getNativeWindowHandle(),
      rect: { x: n(rect.x) * scale, y: n(rect.y) * scale, width: Math.max(1, n(rect.width) * scale), height: Math.max(1, n(rect.height) * scale) },
    };
  }

  /** Preview tiles in DIP, from the content origin. Empty when a picture's preview is hidden. */
  previewRects() {
    return [...this.tiles.values()];
  }

  rememberTile(which, rect) {
    const prev = this.tiles.get(which) ?? null;
    if (rect && prev && prev.x === rect.x && prev.y === rect.y && prev.width === rect.width && prev.height === rect.height) return;
    if (!rect && !this.tiles.has(which)) return;
    if (rect) this.tiles.set(which, rect);
    else this.tiles.delete(which);
    this.onPreview();
  }

  dropTiles() {
    if (!this.tiles.size) return;
    this.tiles.clear();
    this.onPreview();
  }

  /** open / closed / stats from the engine. Either picture streaming counts as live. */
  watchLive(event, data) {
    if (event === "stats") {
      if (data?.priority) this.priority = reportPriority(data.priority);
      this.noteLive(data?.canvas, data?.live);
    } else if (event === "open") this.noteLive(data?.canvas, true);
    else if (event === "closed") this.noteLive(data?.canvas, false);
  }

  noteLive(canvas, live) {
    const next = noteStream(this.streams, canvas, live);
    this.streams = next.map;
    if (next.streaming === this.streaming) return;
    this.streaming = next.streaming;
    this.onLive(this.streaming);
  }

  clearLive() {
    if (!this.streaming && this.streams.size === 0) return;
    this.streams = new Map();
    const was = this.streaming;
    this.streaming = false;
    if (was) this.onLive(false);
  }

  /** Asks the engine to shut down (killed after `killAfterMs`); resolves once it has exited. */
  stop(killAfterMs = 8000) {
    const proc = this.proc;
    if (!proc) return Promise.resolve();
    const exited = new Promise((res) => proc.once("exit", () => res()));
    const t = setTimeout(() => proc.kill(), killAfterMs);
    proc.once("exit", () => clearTimeout(t));
    if (!this.stopping) {
      this.initDone = null;
      this.stopping = true;
      const id = ++this.seq;
      proc.postMessage({ id, type: "shutdown", args: {} });
    }
    return exited;
  }
}
