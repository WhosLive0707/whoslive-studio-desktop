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
import { killStrays } from "./strays.js";
import { engineFrozen, WATCH_MS } from "./watchdog.js";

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
const CALLS = { init: 60_000, restart: 75_000, devices: 20_000, obsCatalog: 10_000, obsProps: 15_000, virtualCamera: 60_000, replay: 15_000, addPicked: 5_000, setScene: 10_000, setVerticalScene: 10_000, setAudio: 5_000, preview: 5_000, outputWindow: 5_000, startStream: 60_000, stopStream: 10_000, reconnectStream: 60_000, startRecording: 15_000, stopRecording: 30_000, saveClip: 20_000, setOverlayPace: 5_000 };

export class EngineClient {
  constructor({ version, log = () => void 0, onLive = () => void 0, onPreview = () => void 0, onStartup = () => void 0, extras = () => ({}) }) {
    this.version = version;
    /** What the app itself adds to the engine's start: the streamer's plugins and the files they picked (obsExtras.js). */
    this.extras = extras;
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
    /** Encoders that failed this session ("encoder-failed"): a restarted engine never tries them again. */
    this.failedEncoders = new Set();
    /** "js" once the engine found ffmpeg.exe unusable on this PC ("bridge"): a restarted engine starts on the built-in
     *  bridge (rtmpBridge.js) instead of trying ffmpeg.exe again. */
    this.bridge = "ffmpeg";
    /** When the engine last said anything, and whether OBS's browser source is loading ("busy"): the watchdog's view. */
    this.lastHeard = 0;
    this.busy = false;
    this.watchTimer = null;
    /** A frozen engine's OBS processes being ended: the next engine waits for it. */
    this.cleaning = null;
    /** The last stop had to end the engine (it didn't shut down in time). */
    this.forced = false;
    /** Studio's last preview placement per picture, and the engine that has it: a fresh engine (after a crash or a
     *  restart) gets it again at once, since Studio only sends it again when its tile moves. */
    this.lastPreview = new Map();
    this.previewProc = null;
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
    // A frozen engine's leftovers go first: the new OBS needs the camera and the encoder they held.
    const after = this.cleaning ?? Promise.resolve();
    this.ready = after.then(() => new Promise((resolve, reject) => {
      const proc = utilityProcess.fork(path.join(DIST, "engine-host.cjs"), [], { serviceName: "WhosLive Studio Engine", stdio: "pipe" });
      this.proc = proc;
      this.lastHeard = Date.now();
      this.busy = false;
      this.watch(proc);
      proc.stdout?.on("data", (d) => this.log("engine", "info", String(d).trim()));
      proc.stderr?.on("data", (d) => this.log("engine", "error", String(d).trim()));
      let hello = false;
      proc.on("message", (m) => {
        if (this.proc === proc) this.lastHeard = Date.now();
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
        else if (m?.event === "busy") {
          this.busy = true;
          this.waits.pause();
        } else if (m?.event === "idle") {
          this.busy = false;
          this.waits.resume();
        }
        else if (m?.event === "startup") this.onStartup(m.data ?? {});
        else if (m?.event) {
          if (m.event === "encoder-failed" && typeof m.data?.encoder?.id === "string") this.failedEncoders.add(m.data.encoder.id);
          if (m.event === "bridge" && m.data?.kind === "js") this.bridge = "js";
          this.watchLive(m.event, m.data);
          this.send(m.event, m.data);
        }
      });
      proc.on("exit", (code) => {
        this.unwatch(proc);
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
    }));
    return this.ready;
  }

  /** Every few seconds while this engine runs: live and silent too long means OBS froze, so it's ended (Studio gets
   *  "crashed" and starts a fresh one) instead of holding a frozen stream until the streamer restarts the app. */
  watch(proc) {
    this.unwatch();
    this.watchTimer = setInterval(() => {
      if (this.proc !== proc || this.stopping) return;
      const now = Date.now();
      if (!engineFrozen({ streaming: this.streaming, busy: this.busy, lastHeard: this.lastHeard, now })) return;
      this.log("watchdog", "error", `the engine said nothing for ${Math.round((now - this.lastHeard) / 1000)}s while live: ending it so a fresh one can start`);
      this.kill();
    }, WATCH_MS);
    this.watchTimer.unref?.();
  }

  unwatch(proc) {
    if (proc && this.proc !== proc && this.proc) return;
    if (this.watchTimer) clearInterval(this.watchTimer);
    this.watchTimer = null;
  }

  /** Ends a frozen engine at once, and its OBS processes after it. Its exit sends Studio "crashed". */
  kill() {
    const proc = this.proc;
    if (!proc) return;
    this.unwatch();
    try {
      proc.kill();
    } catch {
      /* already gone */
    }
    this.cleanStrays();
  }

  cleanStrays() {
    if (this.cleaning) return this.cleaning;
    this.cleaning = killStrays(engineDir()).then((ended) => {
      this.log("watchdog", "error", ended ? "ended this install's left-over OBS processes" : "couldn't check for left-over OBS processes");
    }).finally(() => {
      this.cleaning = null;
    });
    return this.cleaning;
  }

  /** Studio's "restart": a fresh engine (OBS and its host), as a restart of the app would give, without one. Studio
   *  sends its scene, sound and preview again afterwards, as it does after a crash. */
  async restart() {
    this.forced = false;
    await this.stop(5000);
    // Only after an engine that had to be ended: one that shut down cleanly took its OBS with it (and a recording's file
    // was finished), so nothing is left to end.
    if (this.forced) await this.cleanStrays();
    return this.init();
  }

  async call(type, args) {
    if (!(type in CALLS)) throw new Error(`Unknown engine call ${type}`);
    // Where OBS is and its data folder come from the app, never from the page: Studio's init carries no settings.
    if (type === "init") return this.init();
    if (type === "restart") return this.restart();
    if (!this.proc) {
      // Nothing is running: nothing to stop, and nothing to clip (never start OBS for these).
      if (type === "stopStream") return { ok: true };
      if (type === "stopRecording") return { state: "stopped", file: "", seconds: 0 };
      if (type === "saveClip") throw new Error("Turn on the replay buffer first.");
      if (type === "replay" && args?.op !== "start") return { on: false, seconds: 0 };
      // The output window only shows the picture OBS already makes: never start OBS for it.
      if (type === "outputWindow") return { shown: false };
      await this.init();
    }
    // Studio's first device list, when the app already asked for it at launch (warm) and it's still fresh. If that
    // one failed, Studio's own call asks again.
    if (type === "devices" && !args?.only) {
      const early = earlyDevices(this.early, Date.now());
      this.early = null;
      if (early) return early.catch(() => this.call("devices", args));
    }
    if (type === "preview") {
      this.lastPreview.set(args?.canvas === "vertical" ? "vertical" : "main", args);
      this.previewProc = this.proc;
    }
    return this.post(type, args);
  }

  /** A fresh engine shows Studio's preview where it last was, without waiting for the tile to move. */
  replayPreview() {
    if (!this.proc || this.previewProc === this.proc || this.lastPreview.size === 0) return;
    this.previewProc = this.proc;
    for (const args of this.lastPreview.values()) void this.post("preview", args).catch(() => undefined);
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
      this.initDone = this.post("init", { dir: engineDir(), appData: path.join(app.getPath("userData"), "engine"), version: this.version, recordings: recordingsDir(), failedEncoders: [...this.failedEncoders], bridge: this.bridge, ...this.extras() }).then((r) => {
        if (r?.priority) this.priority = reportPriority(r.priority);
        this.replayPreview();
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
    this.forced = false;
    const exited = new Promise((res) => proc.once("exit", () => res()));
    const t = setTimeout(() => {
      // It didn't shut down in time: its OBS may be stuck too (restart() ends that as well).
      this.forced = true;
      proc.kill();
    }, killAfterMs);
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
