// A stand-in for obs-studio-node with the same shapes the engine uses, recording what was done to it.
// Lets the engine's flow be tested on any OS; the real thing is exercised by the Windows smoke test in CI.
const fs = require("node:fs");
const log = [];
const file = process.env.MOCK_OSN_LOG;
const _push = log.push.bind(log);
log.push = (e) => {
  if (file) fs.appendFileSync(file, JSON.stringify(e) + "\n");
  return _push(e);
};
let nextItem = 1;
let videos = 0;
let worker = null;
let volCb = null;
// Like OBS: it loads obs-browser with its other plugins when obs-plugins/64bit/obs-browser.dll is there as it starts
// (a stand-in folder with no obs-plugins at all has the browser source from the start), else the engine loads it
// later (ModuleFactory). Chromium's helper processes need it at that exact path whenever a page starts.
// MOCK_BROWSER_LOAD_MS: how long that load holds OBS (it answers nothing meanwhile); MOCK_BROWSER_FAIL: it doesn't
// load (Windows blocked it).
const path = require("node:path");
let workDir = "";
let browserLoaded = false;
const browserDll = () => path.join(workDir, "obs-plugins", "64bit", "obs-browser.dll");

class Input {
  constructor(id, name, settings) {
    this.id = id;
    this.name = name;
    this.settings = { ...settings };
    this.outputFlags = /wasapi|dshow|browser|ffmpeg/.test(id) ? 3 : 1;
    this.width = id === "dshow_input" ? 1280 : 1920;
    this.height = id === "dshow_input" ? 720 : 1080;
    this._volume = 1;
    this._muted = false;
    this._monitoring = 0;
    this.syncOffset = { sec: 0, nsec: 0 };
    this.filters = [];
    this.released = false;
    this.properties = { get: (p) => ({ details: { items: [{ name: `${id} first`, value: `${id}:${p}:1` }, { name: "none", value: "" }] } }) };
    log.push(["input", id, name, { ...settings }]);
  }
  get muted() {
    return this._muted;
  }
  set muted(v) {
    this._muted = v;
    log.push(["muted", this.name, v]);
  }
  get monitoringType() {
    return this._monitoring;
  }
  set monitoringType(v) {
    this._monitoring = v;
    log.push(["monitoring", this.name, v]);
  }
  get volume() {
    return this._volume;
  }
  set volume(v) {
    // The real IInput.volume is broken in obs-studio-node 0.27.x: the client sends a 32-bit float, the server reads a
    // 64-bit double (osn-input.cpp SetVolume), and OBS gets a near-zero volume. The engine must never use it.
    log.push(["input-volume", this.name, v]);
    throw new Error("IInput.volume doesn't work in obs-studio-node 0.27 (use a fader)");
  }
  update(s) {
    Object.assign(this.settings, s);
    log.push(["update", this.name, s]);
  }
  release() {
    this.released = true;
    log.push(["release", this.name]);
  }
  addFilter(f) {
    this.filters.push(f);
  }
  removeFilter(f) {
    this.filters = this.filters.filter((x) => x !== f);
  }
}

class Item {
  constructor(input, scene) {
    this.id = nextItem++;
    this.source = input;
    this.scene = scene;
    this.deferred = 0;
  }
  deferUpdateBegin() {
    this.deferred++;
  }
  deferUpdateEnd() {
    this.deferred--;
    const { position, bounds, alignment, boundsType, scale, crop, visible, cropToBounds } = this;
    log.push(["transform", this.source.name, { position, bounds, alignment, boundsType, scale, crop, visible, cropToBounds }]);
  }
  remove() {
    this.scene.items = this.scene.items.filter((i) => i !== this);
    log.push(["remove-item", this.source.name, this.scene.name]);
  }
  move(n) {
    const a = this.scene.items.filter((i) => i !== this);
    a.splice(n, 0, this);
    this.scene.items = a;
  }
}

class Scene {
  constructor(name, priv = false) {
    this.name = name;
    this.items = [];
    this.private = priv;
    // A scene as a source (nested in another scene): drawn at the size of the canvas it's on.
    this.source = { id: "scene", name, width: 1080, height: 1920, outputFlags: 0, filters: [], addFilter(f) { this.filters.push(f); }, removeFilter() {}, release() {} };
    log.push(["scene", name, priv]);
  }
  add(input) {
    const it = new Item(input, this);
    this.items.push(it);
    log.push(["add-item", input.name, this.name]);
    return it;
  }
  getItems() {
    return this.items;
  }
  release() {}
}

class Streaming {
  constructor() {
    this.droppedFrames = 0;
    this.totalFrames = 600;
    this.kbitsPerSec = 6000;
  }
  start() {
    this.started = true;
    log.push(["stream-start", this.service.settings.server, this.videoEncoder.id, this.videoEncoder.settings]);
    setTimeout(() => this.signalHandler?.({ type: "streaming", signal: "start", code: 0 }), 5);
    // MOCK_NVENC_FAIL: the GPU encoder fails right after starting (a busy or outdated NVENC), like OBS reports it.
    if (process.env.MOCK_NVENC_FAIL && this.videoEncoder.id === "obs_nvenc_h264_tex")
      setTimeout(() => this.signalHandler?.({ type: "streaming", signal: "stop", code: -8, error: "NVENC session limit" }), 40);
  }
  stop() {
    this.started = false;
    log.push(["stream-stop"]);
  }
}

module.exports = {
  __log: log,
  IPC: { host() {}, disconnect() {} },
  NodeObs: {
    SetWorkingDirectory(dir) {
      workDir = dir;
    },
    OBS_API_initAPI: () => {
      browserLoaded = !fs.existsSync(path.join(workDir, "obs-plugins")) || fs.existsSync(browserDll());
      log.push(["init-browser", browserLoaded]);
      return 0;
    },
    // Like obs-studio-node: meter data only flows while the worker RegisterSourceCallback starts is running
    // (callback-manager.cpp). RegisterVolmeterCallback alone delivers nothing.
    RegisterVolmeterCallback(cb) {
      volCb = cb;
    },
    RemoveVolmeterCallback() {
      volCb = null;
    },
    RegisterSourceCallback() {
      log.push(["source-callback"]);
      worker ??= setInterval(() => volCb?.([{ sourceName: "wl-mic", magnitude: [-50, -52], peak: [-40, -41], inputPeak: [-40, -41] }]), 20);
      worker.unref?.();
    },
    RemoveSourceCallback() {
      clearInterval(worker);
      worker = null;
    },
    InitShutdownSequence() {},
    SetBrowserAcceleration(on) {
      log.push(["browser-hw", on === true]);
    },
    SetProcessPriority(name) {
      if (process.env.MOCK_PRIORITY_FAIL) throw new Error("access denied");
      log.push(["priority", String(name)]);
    },
    SetForceGPURendering(on) {
      log.push(["gpu-render", on === true]);
    },
    OBS_settings_getVideoDevices: () => [{ id: "Cam Link 4K:\\\\?\\usb#1", description: "Cam Link 4K" }],
    OBS_settings_getInputAudioDevices: () => [{ id: "default", description: "Default" }, { id: "{0.0.1}.{mic}", description: "Shure MV7" }],
    OBS_settings_getOutputAudioDevices: () => [{ id: "default", description: "Default" }],
    OBS_content_createDisplay: (...a) => log.push(["display", a[1], a[4]?.vid ?? null, a[3]]),
    OBS_content_setShouldDrawUI() {},
    OBS_content_setPaddingSize: (n, px) => log.push(["padding", n, px]),
    OBS_content_setPaddingColor() {},
    OBS_content_moveDisplay: (n, x, y) => log.push(["move", n, x, y]),
    OBS_content_resizeDisplay: (n, w, h) => log.push(["resize", n, w, h]),
    OBS_content_destroyDisplay: (n) => log.push(["display-destroy", n]),
  },
  VideoFactory: { create: () => ({ vid: ++videos, video: null, skippedFrames: 0, encodedFrames: 0, destroy() { log.push(["video-destroy"]); } }) },
  SceneFactory: { create: (n) => new Scene(n), createPrivate: (n) => new Scene(n, true) },
  TransitionFactory: { create: () => ({ set() {}, release() {} }) },
  Global: { setOutputSource: (ch, src) => log.push(["output-source", ch, src?.name ?? null]), cpuPercentage: 3.2, currentFrameRate: 60, averageFrameRenderTime: 1.1, laggedFrames: 0 },
  InputFactory: {
    create: (id, name, s) => {
      // Like OBS without obs-browser: no such source type.
      if (id === "browser_source" && !browserLoaded) throw new Error(`Failed to create input ${name}`);
      // The page's Chromium helper processes start from OBS's plugin folder.
      if (id === "browser_source" && fs.existsSync(path.join(workDir, "obs-plugins")) && !fs.existsSync(browserDll())) log.push(["cef-child-failed", name]);
      return new Input(id, name, s);
    },
  },
  // OBS's module loader (osn-module.cpp): open is obs_open_module, initialize obs_init_module.
  ModuleFactory: {
    open(bin, data) {
      log.push(["module-open", bin, data]);
      if (!fs.existsSync(bin)) throw new Error("Failed to create module.");
      const ms = Number(process.env.MOCK_BROWSER_LOAD_MS || 0);
      const end = Date.now() + ms;
      while (Date.now() < end) {
        /* OBS loading it: a synchronous call, the engine waits */
      }
      if (process.env.MOCK_BROWSER_FAIL) throw new Error("Failed to create module.");
      return {
        initialize() {
          browserLoaded = true;
          log.push(["module-init", bin]);
          return true;
        },
      };
    },
    modules: () => [],
  },
  // Like OBS's fader: mul sets the attached source's volume, capped at 100% (0 dB).
  FaderFactory: {
    create: () => ({
      src: null,
      _mul: 1,
      attach(i) {
        this.src = i;
        log.push(["fader-attach", i.name]);
      },
      destroy() {
        log.push(["fader-destroy", this.src?.name ?? null]);
      },
      get mul() {
        return this._mul;
      },
      set mul(v) {
        this._mul = Math.max(0, Math.min(1, v));
        if (this.src) this.src._volume = this._mul;
        log.push(["volume", this.src?.name ?? null, this._mul]);
      },
    }),
  },
  VolmeterFactory: { create: () => ({ attach() {}, destroy() {} }) },
  FilterFactory: {
    create: (id, name, s) => {
      log.push(["filter-add", name, id, { ...s }]);
      return { id, name, settings: { ...s }, update(x) { Object.assign(this.settings, x); log.push(["filter", name, { ...this.settings }]); }, release() { log.push(["filter-release", name]); } };
    },
  },
  VideoEncoderFactory: {
    types: () => ["obs_x264", "obs_nvenc_h264_tex"],
    create: (id, name, settings) => ({ id, name, settings, lastError: "", release() {} }),
  },
  AudioTrackFactory: { create: (b, n) => ({ bitrate: b, name: n }), setAtIndex() {} },
  AdvancedStreamingFactory: { create: () => new Streaming(), destroy() {} },
  ServiceFactory: { create: (id, n, s) => ({ id, settings: { ...s }, update(x) { Object.assign(this.settings, x); } }), destroy() {} },
  DelayFactory: { create: () => ({}) },
  ReconnectFactory: { create: () => ({}) },
  NetworkFactory: { create: () => ({}) },
};
