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
// MOCK_HOST_FAIL=<code>: obs64.exe didn't start or answer, and IPC.host returns why (253: Windows wouldn't run it).
// Like obs-studio-node, a call with no connection then ends the whole process at once, with exit code 1 and no word.
let hostCode = 0;
// Like OBS: it loads obs-browser with its other plugins when obs-plugins/64bit/obs-browser.dll is there as it starts
// (a stand-in folder with no obs-plugins at all has the browser source from the start), else the engine loads it
// later (ModuleFactory). Chromium's helper processes need it at that exact path whenever a page starts.
// MOCK_BROWSER_LOAD_MS: how long that load holds OBS (it answers nothing meanwhile); MOCK_BROWSER_FAIL: it doesn't
// load (Windows blocked it).
const path = require("node:path");
let workDir = "";
let browserLoaded = false;
let connectFails = 0;
const browserDll = () => path.join(workDir, "obs-plugins", "64bit", "obs-browser.dll");

class Input {
  constructor(id, name, settings) {
    this.id = id;
    this.name = name;
    this.settings = { ...settings };
    this.outputFlags = /wasapi|dshow|browser|ffmpeg/.test(id) ? 3 : 1;
    this.width = id === "dshow_input" ? 1280 : 1920;
    this.height = id === "dshow_input" ? 720 : 1080;
    // MOCK_NO_PICTURE=<OBS source types>: like a game capture that hasn't caught a game yet, 0 x 0.
    if ((process.env.MOCK_NO_PICTURE || "").split(",").includes(id)) this.width = this.height = 0;
    this._volume = 1;
    this._muted = false;
    this._monitoring = 0;
    this.syncOffset = { sec: 0, nsec: 0 };
    this.filters = [];
    this.released = false;
    log.push(["input", id, name, { ...settings }]);
  }
  get properties() {
    return propertiesOf(this);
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

// OBS's own description of a source's settings (IProperties), for the types the tests use.
const PROPS = {
  compressor_filter: () => [
    { name: "ratio", description: "Ratio", type: 3, details: { type: 1, min: 1, max: 32, step: 0.5 } },
    { name: "sidechain", description: "Sidechain source", type: 6, details: { items: [{ name: "None", value: "none" }] } },
    { name: "attack", description: "Attack", type: 2, details: { type: 0, min: 1, max: 500, step: 1 }, visibleWhen: (v) => v.sidechain !== "none" },
  ],
  vst_filter: () => [
    { name: "plugin_path", description: "VST plugin", type: 6, details: { items: [{ name: "Reverb", value: "C:\\Program Files\\VSTPlugins\\reverb.dll" }] } },
    { name: "open_ui", description: "Open plugin interface", type: 8 },
  ],
  slideshow_v2: () => [{ name: "loop", description: "Loop", type: 1 }, { name: "files", description: "Image files", type: 10, details: { filter: "Images (*.png *.jpg)" } }],
  wipe_transition: () => [{ name: "luma_softness", description: "Softness", type: 3, details: { type: 1, min: 0, max: 1, step: 0.05 } }],
};
function propertiesOf(o) {
  const list = (PROPS[o.id]?.() ?? []).filter((p) => !p.visibleWhen || p.visibleWhen(o.settings));
  // As the real one: made on a Properties object, at a number. next() hands out one whose list nothing holds, and reading
  // that crashed the engine: never to be used.
  class Prop {
    constructor(props, i) {
      if (!list[i]) return;
      Object.assign(this, list[i], { value: o.settings[list[i].name], enabled: true, visible: true });
      this.modified = () => (log.push(["modified", o.name, list[i].name]), true);
      this.buttonClicked = () => log.push(["button", o.name, list[i].name]);
    }
    next() {
      throw new Error("next() isn't safe");
    }
  }
  const at = (i) => (list[i] ? new Prop(null, i) : undefined);
  return {
    count: () => list.length,
    first: () => at(0),
    get: (n) => at(list.findIndex((p) => p.name === n)) ?? (PROPS[o.id] ? undefined : { details: { items: [{ name: `${o.id} first`, value: `${o.id}:${n}:1` }, { name: "none", value: "" }] } }),
  };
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
  // OBS's selection (what its preview draws a box around), logged as ["selected", source name, on].
  get selected() {
    return this._selected === true;
  }
  set selected(v) {
    this._selected = v;
    log.push(["selected", this.source.name, v]);
  }
  // The canvas an item is drawn on, logged as ["item-video", source name, vid].
  get video() {
    return this._video ?? null;
  }
  set video(v) {
    this._video = v;
    log.push(["item-video", this.source.name, v?.vid ?? null]);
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
    return [...this.items];
  }
  duplicate(name, type) {
    // As the real one: what comes back has none of a scene's methods.
    log.push(["scene-copy", this.name, name, type]);
    return {};
  }
  release() {
    log.push(["scene-release", this.name]);
  }
}

class Streaming {
  constructor() {
    this.droppedFrames = 0;
    this.kbitsPerSec = 6000;
  }
  // MOCK_SILENT_ENCODER=<id>: that encoder opens but OBS sends no frame (a GPU encoder that produces nothing). A failed
  // start below sets the count itself.
  get totalFrames() {
    if (this.framesSet !== undefined) return this.framesSet;
    return process.env.MOCK_SILENT_ENCODER === this.videoEncoder?.id ? 0 : 600;
  }
  set totalFrames(n) {
    this.framesSet = n;
  }
  start() {
    this.started = true;
    log.push(["stream-start", this.service.settings.server, this.videoEncoder.id, this.videoEncoder.settings, { dynamicBitrate: !!this.network?.enableDynamicBitrate }]);
    setTimeout(() => this.signalHandler?.({ type: "streaming", signal: "start", code: 0 }), 5);
    // MOCK_NVENC_FAIL: the GPU encoder fails right after starting (a busy or outdated NVENC), like OBS reports it.
    if (process.env.MOCK_NVENC_FAIL && this.videoEncoder.id === "obs_nvenc_h264_tex")
      setTimeout(() => this.signalHandler?.({ type: "streaming", signal: "stop", code: -8, error: "NVENC session limit" }), 40);
    // MOCK_CONNECT_FAIL=<n>: the first n starts can't reach the local listener: OBS's "couldn't connect", -2, before a
    // single frame.
    if (connectFails < Number(process.env.MOCK_CONNECT_FAIL ?? 0)) {
      connectFails += 1;
      this.totalFrames = 0;
      setTimeout(() => this.signalHandler?.({ type: "streaming", signal: "stop", code: -2, error: "Couldn't connect" }), 20);
    }
    // MOCK_START_FAIL=<code>: the GPU encoder never starts, and OBS stops the output with that code before a single frame
    // goes out (OBS's general error, -4, when NVENC/AMF/QuickSync won't open on this PC).
    if (process.env.MOCK_START_FAIL && this.videoEncoder.id === "obs_nvenc_h264_tex") {
      this.totalFrames = 0;
      setTimeout(() => this.signalHandler?.({ type: "streaming", signal: "stop", code: Number(process.env.MOCK_START_FAIL), error: "Starting the output failed" }), 20);
    }
  }
  stop() {
    this.started = false;
    log.push(["stream-stop"]);
  }
}

// OBS's file outputs: the file name from fileFormat (OBS's %CCYY-style codes, fixed digits here), unique per file.
let files = 0;
function fileName(o) {
  const name = String(o.fileFormat || "file").replace(/%[A-Za-z]+/g, "00") + ` ${++files}`;
  return require("node:path").join(o.path, `${name}.${o.format || "mp4"}`);
}

// AdvancedRecording: start/stop signals like OBS; the file is written when it stops. MOCK_REC_FAIL=<code>: OBS stops it
// on its own a moment after it starts, with that code (-7 disk full, -8 encoder error).
class Recording {
  constructor() {
    this.path = "";
    this.format = "";
    this.fileFormat = "";
    this.muxerSettings = "";
    this.mixer = 0;
    this.useStreamEncoders = false;
    this.videoEncoder = null;
    this.streaming = null;
    this.video = null;
    this.active = false;
    this.file = "";
  }
  start() {
    this.active = true;
    this.file = fileName(this);
    log.push(["rec-start", { path: this.path, format: this.format, fileFormat: this.fileFormat, muxerSettings: this.muxerSettings, mixer: this.mixer, useStreamEncoders: this.useStreamEncoders, encoder: this.videoEncoder?.name ?? null, encoderId: this.videoEncoder?.id ?? null, settings: this.videoEncoder?.settings ?? null, video: this.video?.vid ?? null }]);
    setTimeout(() => this.signalHandler?.({ type: "recording", signal: "start", code: 0 }), 5);
    const failCode = Number(process.env.MOCK_REC_FAIL || 0);
    if (failCode) setTimeout(() => this.finish(failCode, failCode === -7 ? "No space left" : "Encoder error"), 60);
  }
  stop(force) {
    log.push(["rec-stop", force === true]);
    setTimeout(() => this.finish(0, ""), 10);
  }
  finish(code, error) {
    if (!this.active) return;
    this.active = false;
    fs.writeFileSync(this.file, "mp4");
    this.signalHandler?.({ type: "recording", signal: "stop", code, error });
  }
  lastFile() {
    return this.file;
  }
}

// AdvancedReplayBuffer: save() writes the last `duration` seconds to a new file, then signals "writing" and "wrote".
// MOCK_RB_NO_WROTE: no "wrote" signal (the file still appears, and lastFile gives it).
class ReplayBuffer {
  constructor() {
    this.path = "";
    this.format = "";
    this.fileFormat = "";
    this.prefix = "Replay";
    this.suffix = "";
    this.duration = 20;
    this.mixer = 0;
    this.usesStream = false;
    this.streaming = null;
    this.recording = null;
    this.video = null;
    this.active = false;
    this.file = "";
  }
  start() {
    this.active = true;
    log.push(["rb-start", { path: this.path, format: this.format, fileFormat: this.fileFormat, prefix: this.prefix, suffix: this.suffix, duration: this.duration, mixer: this.mixer, usesStream: this.usesStream, sharesStream: !!this.streaming && this.recording?.streaming === this.streaming && this.recording?.useStreamEncoders === true, encoder: this.recording?.videoEncoder?.name ?? null, video: this.video?.vid ?? null }]);
    if (process.env.MOCK_RB_FAIL) return void setTimeout(() => ((this.active = false), this.signalHandler?.({ type: "replay-buffer", signal: "stop", code: -8, error: "no" })), 5);
    setTimeout(() => this.signalHandler?.({ type: "replay-buffer", signal: "start", code: 0 }), 5);
  }
  save() {
    log.push(["rb-save"]);
    if (!this.active) throw new Error("replay buffer isn't running");
    setTimeout(() => this.signalHandler?.({ type: "replay-buffer", signal: "writing", code: 0 }), 5);
    setTimeout(() => {
      this.file = fileName(this);
      fs.writeFileSync(this.file, "mp4");
      if (!process.env.MOCK_RB_NO_WROTE) this.signalHandler?.({ type: "replay-buffer", signal: "wrote", code: 0 });
    }, 30);
  }
  stop(force) {
    log.push(["rb-stop", force === true]);
    if (!this.active) return;
    this.active = false;
    if (process.env.MOCK_RB_NO_STOP) return;
    setTimeout(() => this.signalHandler?.({ type: "replay-buffer", signal: "stop", code: 0 }), 5);
  }
  lastFile() {
    return this.file;
  }
}

module.exports = {
  __log: log,
  IPC: {
    host() {
      hostCode = Number(process.env.MOCK_HOST_FAIL || 0);
      log.push(["ipc-host", hostCode]);
      return hostCode;
    },
    disconnect() {},
  },
  NodeObs: {
    OBS_service_isVirtualCamPluginInstalled: () => Number(process.env.MOCK_VCAM ?? 2),
    OBS_service_installVirtualCamPlugin: () => log.push(["vcam", "install"]),
    OBS_service_createVirtualCam: () => log.push(["vcam", "create"]),
    OBS_service_updateVirtualCam: (...a) => log.push(["vcam", "update", ...a]),
    OBS_service_startVirtualCam: () => log.push(["vcam", "start"]),
    OBS_service_stopVirtualCam: () => log.push(["vcam", "stop"]),
    OBS_API_getModuleLoadFailures: () => (process.env.MOCK_NO_NDI ? [{ module: "obs-ndi", code: "NDI_RUNTIME_NOT_FOUND", message: "" }] : []),
    SetWorkingDirectory(dir) {
      if (hostCode) process.exit(1);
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
    OBS_content_setShouldDrawUI: (n, on) => log.push(["draw-ui", n, on]),
    OBS_content_setPaddingSize: (n, px) => log.push(["padding", n, px]),
    OBS_content_setPaddingColor() {},
    OBS_content_moveDisplay: (n, x, y) => log.push(["move", n, x, y]),
    OBS_content_resizeDisplay: (n, w, h) => log.push(["resize", n, w, h]),
    OBS_content_destroyDisplay: (n) => log.push(["display-destroy", n]),
  },
  // A video context; setting its video (canvas and output size) is logged as ["video-set", vid, base w, base h, out w, out h].
  VideoFactory: {
    create: () => {
      const v = { vid: ++videos, _video: null, skippedFrames: 0, encodedFrames: 0, destroy() { log.push(["video-destroy"]); } };
      Object.defineProperty(v, "video", {
        get() {
          return this._video;
        },
        set(x) {
          this._video = x;
          log.push(["video-set", this.vid, x.baseWidth, x.baseHeight, x.outputWidth, x.outputHeight]);
        },
      });
      return v;
    },
  },
  SceneFactory: { create: (n) => new Scene(n), createPrivate: (n) => new Scene(n, true) },
  TransitionFactory: {
    types: () => ["cut_transition", "fade_transition", "wipe_transition", "obs_stinger_transition"],
    create: (id, name, settings) => ({
      id, name, settings: { ...settings },
      set(x) { log.push(["transition-set", name, x.name]); },
      start(ms, x) { log.push(["transition-start", id, ms, x.name]); },
      release() { log.push(["transition-release", name]); },
      update(x) { Object.assign(this.settings, x); },
      get properties() { return propertiesOf(this); },
    }),
    createPrivate(id, name, settings) { return this.create(id, name, settings); },
  },
  Global: { getOutputFlagsFromId: (id) => ({ asio_input_capture: 2, compressor_filter: 2, vst_filter: 2, wasapi_input_capture: 2 })[id] ?? 1, setOutputSource: (ch, src) => log.push(["output-source", ch, src?.name ?? null]), cpuPercentage: 3.2, currentFrameRate: 60, averageFrameRenderTime: 1.1, laggedFrames: 0 },
  InputFactory: {
    // MOCK_NO_NDI: a PC without NDI's runtime, where OBS's NDI plugin doesn't load.
    types: () => ["game_capture", "window_capture", "browser_source", "color_source", "color_source_v2", "color_source_v3", "slideshow_v2", "asio_input_capture", "my_plugin_source", ...(process.env.MOCK_NO_NDI ? [] : ["ndi_source"])],
    create: (id, name, s) => {
      // Like OBS without obs-browser: no such source type.
      if (id === "browser_source" && !browserLoaded) throw new Error(`Failed to create input ${name}`);
      // The page's Chromium helper processes start from OBS's plugin folder.
      if (id === "browser_source" && fs.existsSync(path.join(workDir, "obs-plugins")) && !fs.existsSync(browserDll())) log.push(["cef-child-failed", name]);
      return new Input(id, name, s);
    },
    // The real one reads past the end of its engine's answer and can crash: never to be used.
    createPrivate() { throw new Error("InputFactory.createPrivate isn't safe"); },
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
    types: () => ["compressor_filter", "vst_filter", "chroma_key_filter", "chroma_key_filter_v2", "crop_filter", "mask_filter"],
    create: (id, name, s) => {
      log.push(["filter-add", name, id, { ...s }]);
      return { id, name, settings: { ...s }, get properties() { return propertiesOf(this); }, set enabled(v) { log.push(["filter-on", name, v]); }, update(x) { Object.assign(this.settings, x); log.push(["filter", name, { ...this.settings }]); }, release() { log.push(["filter-release", name]); } };
    },
  },
  VideoEncoderFactory: {
    types: () => ["obs_x264", "obs_nvenc_h264_tex"],
    create: (id, name, settings) => {
      log.push(["encoder", id, name, { ...settings }]);
      // MOCK_ENCODER_OPEN_FAIL=<id>: that encoder won't open (a GPU encoder that's busy or refused by its driver).
      const lastError = process.env.MOCK_ENCODER_OPEN_FAIL === id ? "Failed to open NVENC codec: Resource temporarily unavailable" : "";
      return { id, name, settings, lastError, release() { log.push(["encoder-release", name]); } };
    },
  },
  AudioTrackFactory: {
    create: (b, n) => {
      log.push(["audio-track", b, n]);
      return { bitrate: b, name: n };
    },
    setAtIndex: (t, i) => log.push(["audio-track-at", t?.name ?? null, i]),
  },
  AdvancedRecordingFactory: {
    create: () => new Recording(),
    destroy: (r) => log.push(["rec-destroy", r.active]),
  },
  AdvancedReplayBufferFactory: {
    create: () => new ReplayBuffer(),
    destroy: (r) => log.push(["rb-destroy", r.active]),
  },
  AdvancedStreamingFactory: { create: () => new Streaming(), destroy() {} },
  ServiceFactory: { create: (id, n, s) => ({ id, settings: { ...s }, update(x) { Object.assign(this.settings, x); } }), destroy() {} },
  DelayFactory: { create: () => ({}) },
  ReconnectFactory: { create: () => ({}) },
  NetworkFactory: { create: () => ({}) },
};
