// The native engine: OBS's engine (libobs, through obs-studio-node) in its own process.
//
// Runs as an Electron utility process (client.js starts it), so OBS's synchronous calls never block the app's
// window. OBS itself runs one more process down (obs64.exe, which obs-studio-node starts and talks to), so a crash
// in a capture driver or encoder takes down the engine, never Studio's window: client.js restarts it.
//
// Messages in: { id, type, args } (see HANDLERS). Replies: { id, ok, result | error }. Events out: { event, data }.
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { open as openFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { encoderFault, encoderInfo, encoderSettings, knownEncoderIds, pickEncoder, SILENT_OUTPUT_MS, SILENT_RETRY_LIMIT, silentOutputVerdict } from "./encoders.js";
import { ALIGN, BOUNDS, itemTransform, levelToFactor, sameTransform, smoothFactor } from "./layout.js";
import { roundAspect, roundMaskPng } from "./maskImage.js";
import { materializeSource, winMediaDir } from "./mediaFiles.js";
import { diffScene, emptyDiff, planScene } from "./scene.js";
import { CLIP_NAME, CLIP_SECONDS, CLIPS_ON, RECORDING_FORMAT, RECORDING_MUXER, RECORDING_NAME, recordingError, recordingKbps, replaySeconds } from "./recording.js";
import { ffmpegUnusable, RelayLink } from "./relay.js";
import { catalog, cleanSettings, describeProps, mayUseFilter, mayUseSource, OBS_ID, offered, pathKey, versionOf, withProp } from "./obsKit.js";
import { loadError } from "./plugins.js";
import { AUDIO_ONLY, MASK_ALPHA } from "./sources.js";
import { circleInner, circleItem } from "./circleLayer.js";
import { beginEnginePriority, processPriorityFor } from "./priority.js";
import { BROWSER_FILES_MS, BROWSER_SOURCE, browserLoadNow, browserPaths, parkBrowser, unparkBrowser, warmFiles } from "./browserEngine.js";
import { applyWindowsPriority } from "./winPriority.js";
import { hostError, hostStarted } from "./startError.js";
import { clipLayer, programItem, programLayer, programMap, programRegion } from "./vertical.js";
import { canvasOf, isExtraPicture, pictureWant, sharesMainMix } from "./pictures.js";

/* global require */
// Only ever runs bundled (dist/engine-host.cjs, CommonJS); obs-studio-node is loaded from its own folder at run time.
const req = require;
const parent = process.parentPort;

/** OBS enum values (obs-studio-node's const enums don't exist at runtime). */
const OBS = {
  success: 0,
  videoFormatNV12: 2,
  colorspace709: 2,
  rangePartial: 1,
  scaleBicubic: 2,
  fpsInteger: 1,
  faderIEC: 1,
  monitor: { off: 0, only: 1, output: 2 },
  renderMain: 0,
  // ESourceOutputFlags: the source makes sound.
  outputAudio: 1 << 1,
};

const st = {
  osn: null,
  dir: "",
  ctx: null, // the program's video context
  mainOut: null, // the size the program's context puts out ({ width, height }): a stream can scale it down
  scene: null,
  transition: null,
  plan: null,
  inputs: new Map(), // studio id -> IInput
  items: new Map(), // layer id -> { item, layer, last, input, prog }
  // The vertical picture (TikTok, Instagram, Shorts): its own canvas, its layers in a private scene nested on it, and
  // the main picture's copies its "@program" layers show (vertical.js).
  vctx: null,
  vplan: null,
  vscene: null,
  vnest: null,
  vitems: new Map(),
  progs: new Map(), // program source id -> { scene, blur, items }
  // Round layers, each drawn through its own nested scene with OBS's alpha mask (circleLayer.js).
  // "main:<layer id>" | "vertical:<layer id>" -> { id, scene, mask, items }
  circles: new Map(),
  outs: new Map(), // "main" | "vertical" | "r1"… -> { streaming, encoder, service, link, info, kbps, url, stopping }
  pics: new Map(), // extra picture key -> { ctx, scene, nest, inner }: its own canvas, only while that picture is live
  audioTrack: null,
  recordings: "", // the folder Record and Clip save to (the app's Videos\WhosLive Studio), from init
  rec: null, // Record: { out, encoder, info, startedAt, started, startPromise, stopped, stopping, stopPromise }
  recFailedEncoders: [], // encoders a recording failed on (kept apart from the stream's: a busy GPU can still stream)
  restoreCanvas: false, // a stream ended mid-recording: the canvas goes back to its own size when the recording ends
  clip: null, // Clip, while the main picture is live: { rb, holder, out, running, saving }; the replay buffer has { own, encoder, seconds } too
  filters: new Map(), // layer id -> opacity filter
  volmeters: new Map(), // studio id -> IVolmeter
  faders: new Map(), // studio id -> { fader, input }: how a source's volume is set (see setVolume)
  gains: new Map(), // studio id -> { filter, input }: OBS's Gain filter for a volume over 100%
  channels: new Map(), // studio id -> output channel (1-63) of a sound-only source (mic, desktop audio, app audio)
  levels: new Map(), // studio id -> dB (magnitude)
  sizes: new Map(), // studio id -> { width, height }
  // The selected layer's box in the main preview (syncSelectionBox): { input, item, on, last }, made on the first selection.
  selBox: null,
  // The same for the vertical picture's preview (syncVerticalSelectionBox), made on the first vertical selection.
  vselBox: null,
  factors: new Map(), // layer id -> current Scale to sound factor
  displays: new Map(), // "main" | "vertical" | "output" -> preview display name
  // Where Studio wants each picture's preview ({ hwnd, rect, show }): the vertical one is made once its canvas exists.
  // "output": the vertical picture in the app's output window (main.js), for TikTok LIVE Studio's Window capture.
  previews: new Map(),
  // Studio took the vertical picture away while the output window showed it: it goes once that window closes.
  vOffPending: false,
  failedEncoders: [],
  /** Per picture: silent outputs this broadcast that weren't an encoder's fault (each one a fresh link). */
  silentRetries: new Map(),
  /** Per picture: what its Go Live asked for, so a reconnect streams the same. */
  streamArgs: new Map(),
  /** How OBS's stream reaches the relay link: "ffmpeg" (ffmpeg.exe) until ffmpeg.exe can't run on this PC, then "js"
   *  (the built-in bridge, rtmpBridge.js) for the rest of the app's session. */
  bridge: "ffmpeg",
  timers: [],
  // Inputs a scene switch took out of every picture, kept alive (as OBS keeps a source that's in another scene) so
  // switching back reuses them instead of tearing down and restarting cameras, game captures and browser pages.
  // id -> { input, plan, at }. Released after PARK_MS unused, or oldest first past PARK_MAX (parkSweep).
  parked: new Map(),
  // Chroma key / mask we added, so a later scene can take them off without touching the opacity or gain filters.
  sourceFilters: new Map(), // studio id -> [{ spec, f }]
  filterKey: new Map(),
  // Overlay page id ("m0", "v1") -> fps the page asked for while it is or isn't animating. Not written into the plan,
  // so a scene update that still says 30 doesn't undo an idle page.
  pace: new Map(),
  /** What priority actually landed: { process, gpu }. Null names mean that part was refused or isn't Windows. */
  priority: { process: null, gpu: null },
  /** The process priority last asked of obs-studio-node (priority.js): Normal, Above Normal while streaming or recording. */
  processAsked: null,
  appData: "",
  mediaDir: "",
  // Round layers' mask images, by box shape (roundAspect) -> file.
  masks: new Map(),
  // OBS's browser source, parked while OBS starts (browserEngine.js) and loaded once Studio wants an overlay or a
  // browser page. `later`: this engine loads it on demand; `loaded`: tried (`ok`: and it loaded); `since`: when Studio
  // first asked for one; `warmMs`: how long the antivirus took over its files.
  browser: { later: false, loaded: false, ok: false, warmed: false, warmMs: null, since: null, timer: null, bin: "", data: "", folder: "" },
  // Files and folders (ending "\\") the streamer picked in the app's own dialog, as pathKey: what OBS sources may open.
  picked: new Set(),
  // What OBS has besides Studio's own sources (obsCatalog), read once plugins are in.
  catalog: null,
  // The streamer's own plugins that loaded ({ id, ok, error }).
  plugins: [],
  // A scene switch in progress: { tr, old, timer } (startTransition).
  switching: null,
  vcam: false,
  // When Studio's last call came in or finished: the overlay part loads in a quiet moment.
  lastCallAt: 0,
};

/** How long a source no scene shows stays ready, and how many are kept at most. Game capture and browser pages are
 *  not parked at all: a hooked game and a Chromium page are the memory that stacked up across scene switches. */
export const PARK_MS = 60_000;
export const PARK_MAX = 2;
/** Kinds that are never parked. Game capture holds a hook in the game; a browser source is a whole Chromium page
 *  (an overlay plane draws at 30 fps until it says it's idle). Sound-only sources stay on their own channel. The
 *  vertical picture's program copies are scenes. A media file is cheap to reopen and would keep looping unwatched. */
const NO_PARK = new Set(["overlay", "program", "program-blur", "mic", "speakers", "app-audio", "media", "game", "browser", "obs", "obs-sound"]);

const emit = (event, data) => parent.postMessage({ event, data });
const log = (stage, level, msg) => emit("log", { stage, level, msg: String(msg).slice(0, 500) });
const obsName = (id) => `wl-${id}`;
const fromObsName = (n) => (typeof n === "string" && n.startsWith("wl-") ? n.slice(3) : null);

/* ---------------- start and stop ---------------- */

function publishPriority(next) {
  if (st.priority.process === next.process && st.priority.gpu === next.gpu) return;
  st.priority = next;
  log("priority", "info", `process ${next.process ?? "unchanged"}, gpu ${next.gpu ?? "unchanged"}`);
}

/** OBS's default priority on obs64 (Normal), and OBS's GPU scheduling class. A missing API or a refused class stays at
 *  what Windows gave it. */
function raisePriority(osn) {
  beginEnginePriority({
    platform: process.platform,
    rootPid: process.pid,
    setProcess: (name) => {
      if (typeof osn.NodeObs.SetProcessPriority !== "function") return false;
      // Runs inside obs64 (obs-studio-node's server): SetPriorityClass, which needs no administrator.
      osn.NodeObs.SetProcessPriority(name);
      st.processAsked = name;
      return true;
    },
    applyNative: (pid) => applyWindowsPriority(pid),
    // The GPU class can land after a stream already raised the process priority: the report keeps the latest one.
    onResult: (r) => publishPriority({ ...r, process: r.process && (st.processAsked ?? r.process) }),
  });
  // OBS's graphics setting "force GPU as render device". Already the default; setting it keeps the config there.
  try {
    osn.NodeObs.SetForceGPURendering?.(true);
  } catch {
    /* the build doesn't expose it, or it refused: the engine still renders */
  }
}

function init({ dir, appData, version, recordings, failedEncoders, bridge, plugins, picked }) {
  addPicked({ paths: picked });
  if (typeof recordings === "string" && recordings) st.recordings = recordings;
  // An earlier engine this session found ffmpeg.exe unusable (the app remembers): straight to the built-in bridge.
  if (bridge === "js") st.bridge = "js";
  // Encoders an earlier engine found broken this session (the app remembers them across a restart): never tried again.
  for (const id of knownEncoderIds(failedEncoders)) if (!st.failedEncoders.includes(id)) st.failedEncoders.push(id);
  if (st.osn) return { ready: true, encoders: st.osn.VideoEncoderFactory.types(), priority: st.priority };
  st.dir = dir;
  st.appData = typeof appData === "string" ? appData : "";
  st.mediaDir = winMediaDir(st.appData);
  // OBS's browser source (browserEngine.js): parked while OBS starts, so OBS starts without it; its files are looked at
  // meanwhile, and it loads once Studio wants an overlay. Not parked (in use, a read-only install): OBS loads it now.
  const paths = browserPaths(dir);
  const parked = parkBrowser(paths, { existsSync, renameSync });
  const t0 = Date.now();
  Object.assign(st.browser, { later: false, loaded: false, ok: false, warmed: false, warmMs: null, since: null, bin: paths.bin, data: paths.data, folder: paths.folder });
  if (parked) {
    // Never waited on for more than BROWSER_FILES_MS: past that it loads anyway (and the antivirus finishes then).
    const capped = new Promise((r) => setTimeout(() => r({ ms: BROWSER_FILES_MS, files: -1 }), BROWSER_FILES_MS).unref?.());
    void Promise.race([warmFiles(paths.folder, openFile), capped]).then((r) => {
      st.browser.warmed = true;
      st.browser.warmMs = r.ms;
      emit("startup", { step: "overlay-files", ms: r.ms, files: r.files, sinceInit: Date.now() - t0 });
      browserSoon();
    });
  }
  const osn = req(path.join(dir, "index.js"));
  let code;
  try {
    // obs64.exe first. When it didn't start or answer, stop here with the reason (startError.js): the next call would
    // end this whole process with no word, and leave obs-browser parked.
    const hosted = osn.IPC.host(`whoslive-engine-${process.pid}-${Date.now()}`);
    if (!hostStarted(hosted)) throw new Error(hostError(hosted));
    osn.NodeObs.SetWorkingDirectory(dir);
    code = osn.NodeObs.OBS_API_initAPI({ language: "en-US", appDataPath: appData, version: String(version || "0"), crashServerUrl: "" });
  } finally {
    // Back under its own name straight away: OBS's Chromium helper processes load it from there. Still parked (it
    // couldn't be put back): the overlay part doesn't load this time, and its sources say they couldn't start.
    if (parked) {
      st.browser.later = unparkBrowser(paths, { existsSync, renameSync });
      if (!st.browser.later) {
        st.browser.loaded = true;
        log("browser", "error", "OBS's browser source couldn't be put back after OBS started");
      }
    }
  }
  if (code !== OBS.success) {
    try {
      osn.NodeObs.InitShutdownSequence();
      osn.IPC.disconnect();
    } catch {
      /* already down */
    }
    throw new Error(initError(code));
  }
  st.osn = osn;
  // CEF paints browser sources (overlay pages included) on the GPU. OBS reads this before the first browser source
  // starts; without it every overlay page is software-rendered on top of the encode.
  try {
    osn.NodeObs.SetBrowserAcceleration(true);
    log("browser", "info", "hardware acceleration on");
  } catch (e) {
    log("browser", "error", `hardware acceleration: ${e?.message ?? e}`);
  }
  raisePriority(osn);
  osn.NodeObs.RegisterVolmeterCallback(onLevels);
  // obs-studio-node only polls the meters from the worker that RegisterSourceCallback starts: without it no levels ever
  // arrive (every meter in Studio stays empty and Scale to sound never moves).
  osn.NodeObs.RegisterSourceCallback(() => undefined);
  loadPlugins(plugins);
  st.ctx = osn.VideoFactory.create();
  setCanvas({ width: 1920, height: 1080, fps: 60 });
  st.scene = osn.SceneFactory.create("wl-program");
  st.transition = osn.TransitionFactory.create("cut_transition", "wl-transition");
  st.transition.set(st.scene);
  osn.Global.setOutputSource(0, st.transition);
  // Scale to sound and source sizes (letterboxing needs each source's real size, which a camera only has once it runs).
  st.timers.push(setInterval(soundTick, 33));
  st.timers.push(setInterval(sizeTick, 500));
  st.timers.push(setInterval(statsTick, 1000));
  st.timers.push(setInterval(() => parkSweep(), 30_000));
  return { ready: true, encoders: osn.VideoEncoderFactory.types(), priority: st.priority };
}

/* ---------------- everything OBS has: its sources, filters, transitions and the streamer's plugins (obsKit.js) ---------------- */

/** Only from the app (main.js), after its own file dialog: never one of Studio's calls. */
function addPicked({ paths } = {}) {
  for (const p of Array.isArray(paths) ? paths.slice(0, 2000) : []) if (typeof p === "string" && p) st.picked.add(pathKey(p));
  return { ok: true };
}

/** A file OBS may open for a source or filter: picked by the streamer (or in a folder they picked), or the engine's own. */
function pathAllowed(p) {
  const key = pathKey(path.win32.normalize(String(p).trim()));
  if (key.split("\\").includes("..")) return false;
  if (st.picked.has(key)) return true;
  if (st.dir && key.startsWith(`${pathKey(st.dir)}\\data\\`)) return true;
  for (const f of st.picked) if (f.endsWith("\\") && (key.startsWith(f) || `${key}\\` === f)) return true;
  return false;
}

/**
 * The streamer's own plugins, which they turned on in the app (plugins.js): loaded before any source is made. The one
 * loading is written down first, so if it takes the engine with it the app knows which one and leaves it out next time.
 */
function loadPlugins(list) {
  const mark = st.appData ? path.join(st.appData, "plugin-loading.json") : "";
  for (const p of Array.isArray(list) ? list.slice(0, 100) : []) {
    if (typeof p?.id !== "string" || typeof p.bin !== "string" || !existsSync(p.bin)) continue;
    let error = "";
    const t0 = Date.now();
    try {
      if (mark) writeFileSync(mark, JSON.stringify({ id: p.id }));
      const m = st.osn.ModuleFactory.open(p.bin, typeof p.data === "string" ? p.data : "");
      if (m?.initialize?.() !== true) error = loadError("");
    } catch (e) {
      error = loadError(e?.message ?? e);
      log("plugin", "error", `${p.id}: ${e?.message ?? e}`);
    }
    if (mark) rmSync(mark, { force: true });
    st.plugins.push({ id: p.id, ok: !error, ...(error ? { error } : {}) });
    emit("startup", { step: "plugin", plugin: p.id, ok: !error, ms: Date.now() - t0 });
  }
}

const typesOf = (factory) => {
  try {
    return factory?.types?.() ?? [];
  } catch {
    return [];
  }
};

/** What Studio can add besides its own sources: OBS's and the plugins' sources, filters and transitions, by name. */
function obsCatalog() {
  const osn = st.osn;
  const flags = (id) => {
    try {
      return Number(osn.Global.getOutputFlagsFromId?.(id)) || 0;
    } catch {
      return 0;
    }
  };
  st.catalog ??= catalog({ sources: typesOf(osn.InputFactory), filters: typesOf(osn.FilterFactory), transitions: typesOf(osn.TransitionFactory) }, flags);
  return { ...st.catalog, plugins: st.plugins };
}

let looks = 0;
/**
 * The live OBS object a settings panel is about, or one made just to read its settings (`temp`). Never
 * InputFactory.createPrivate: obs-studio-node 0.27 reads four values there that its engine side never sends, whatever is
 * in memory past the end, and that took the engine down on some PCs.
 */
function obsTarget({ source, filter, type, obsId, settings }) {
  const osn = st.osn;
  const live = typeof source === "string" ? st.inputs.get(source) ?? st.parked.get(source)?.input : null;
  if (live && !filter) return { o: live, temp: false };
  if (live && filter) {
    const f = st.sourceFilters.get(source)?.find((x) => x.spec.name === `f-${filter}`)?.f;
    if (f) return { o: f, temp: false };
  }
  if (typeof obsId !== "string" || !OBS_ID.test(obsId)) return null;
  const clean = cleanSettings(settings, pathAllowed);
  const name = `wl-look-${++looks}`;
  if (type === "filter" && mayUseFilter(obsId)) return { o: osn.FilterFactory.create(obsId, name, clean), temp: true };
  if (type === "transition" && typesOf(osn.TransitionFactory).includes(obsId)) return { o: osn.TransitionFactory.createPrivate(obsId, name, clean), temp: true };
  if (type === "source" && mayUseSource(obsId)) return { o: osn.InputFactory.create(obsId, name, clean), temp: true };
  return null;
}

/**
 * One source's, filter's or transition's settings as OBS describes them, after an optional change (`set`: { name:
 * value }) or button press (`press`). A change is made on the live one, so it shows at once, and OBS then says which
 * other settings appear or go. Studio keeps `settings` and sends them with its scene.
 */
function obsProps(args) {
  const t = obsTarget(args ?? {});
  if (!t) return { props: [], settings: {}, gone: true };
  try {
    if (args.set && typeof args.set === "object") {
      const dropped = [];
      const change = cleanSettings(args.set, pathAllowed, dropped);
      if (dropped.length) for (const d of offered(describeProps(t.o.properties), dropped)) change[d.key] = d.path;
      if (Object.keys(change).length) {
        t.o.update(change);
        for (const name of Object.keys(change)) {
          try {
            withProp(t.o.properties, name, (p) => p.modified?.());
          } catch {
            /* a setting OBS has no field for */
          }
        }
      }
    }
    if (typeof args.press === "string") {
      withProp(t.o.properties, args.press, (p) => p.buttonClicked?.(t.o));
    }
    return { props: describeProps(t.o.properties), settings: { ...(t.o.settings ?? {}) } };
  } finally {
    if (t.temp) {
      try {
        t.o.release();
      } catch {
        /* gone */
      }
    }
  }
}

/** OBS's virtual camera: the main picture as a webcam in Zoom, Discord and so on. Windows asks before it's installed. */
function virtualCamera({ op } = {}) {
  const n = st.osn.NodeObs;
  const status = () => {
    let installed = 0;
    try {
      installed = Number(n.OBS_service_isVirtualCamPluginInstalled?.()) || 0;
    } catch {
      /* this build can't say */
    }
    return { installed: installed !== 0, on: st.vcam };
  };
  if (op === "install") n.OBS_service_installVirtualCamPlugin();
  else if (op === "start" && !st.vcam) {
    if (!status().installed) return status();
    n.OBS_service_createVirtualCam();
    n.OBS_service_updateVirtualCam(0, "");
    n.OBS_service_startVirtualCam();
    st.vcam = true;
  } else if (op === "stop" && st.vcam) {
    n.OBS_service_stopVirtualCam();
    st.vcam = false;
  }
  return status();
}

/** How long a transition's old picture is kept: a stinger's own video decides its length, up to this. */
const STINGER_MS = 20_000;

/**
 * What's on screen now as a scene of its own, showing the same sources (a camera opens once), each where it is. Item by
 * item: obs-studio-node's own scene copy comes back without the scene's methods. A private one, and dropCopy() takes its
 * items out before letting go: OBS keeps a public scene itself (with every source in it) until it's removed, so a copy
 * per switch piled up, and after a dozen the engine froze.
 */
let copies = 0;
function copyOfScene() {
  const old = { scene: st.osn.SceneFactory.createPrivate(`wl-program-before-${++copies}`), items: [] };
  for (const from of st.scene.getItems()) {
    const input = from.source;
    // The vertical picture and the preview's selection boxes live in the scene too, for their own canvas: not in the copy.
    if (!input || ["wl-vertical", "wl-selection-box", "wl-vertical-selection-box"].includes(input.name) || !from.visible) continue;
    const to = old.scene.add(input);
    old.items.push(to);
    try {
      to.video = st.ctx;
    } catch {
      /* one canvas only */
    }
    for (const k of ["alignment", "boundsType", "bounds", "boundsAlignment", "cropToBounds", "scale", "position", "crop"]) to[k] = from[k];
    to.visible = true;
  }
  return old;
}

/** The transition and the copy it ran from, gone from OBS. */
function dropCopy(tr, old) {
  for (const f of [() => tr?.release(), ...(old?.items ?? []).map((it) => () => it.remove()), () => old?.scene.release()]) {
    try {
      f();
    } catch {
      /* gone */
    }
  }
}

/**
 * A scene switch with one of OBS's transitions. Studio's scene stays the one OBS scene it always was: what's on screen
 * now is copied into a second one, the switch is made underneath, and the transition runs from the copy to the scene.
 * Returns what starts it (once the new layers are in), or null for a plain cut.
 */
function startTransition(t) {
  if (!t || typeof t !== "object" || !st.plan?.layers.length) return null;
  const obsId = typeof t.obsId === "string" ? t.obsId : "";
  if (versionOf(obsId).base === "cut_transition" || !typesOf(st.osn.TransitionFactory).includes(obsId)) return null;
  const osn = st.osn;
  endTransition();
  let old = null, tr = null;
  try {
    old = copyOfScene();
    tr = osn.TransitionFactory.createPrivate(obsId, `wl-switch-${Date.now()}`, cleanSettings(t.settings, pathAllowed));
    tr.set(old.scene);
  } catch (e) {
    log("transition", "error", `${obsId}: ${e?.message ?? e}`);
    dropCopy(tr, old);
    return null;
  }
  const ms = Math.max(50, Math.min(20_000, Math.round(Number(t.ms)) || 300));
  st.switching = { tr, old, timer: null };
  osn.Global.setOutputSource(0, tr);
  return () => {
    if (st.switching?.tr !== tr) return;
    tr.start(ms, st.scene);
    st.switching.timer = setTimeout(endTransition, versionOf(obsId).base === "obs_stinger_transition" ? STINGER_MS : ms + 250);
  };
}

/** The switch is over (or another one starts): the scene straight on air again, the copy gone. */
function endTransition() {
  const s = st.switching;
  if (!s) return;
  st.switching = null;
  clearTimeout(s.timer);
  try {
    st.osn?.Global.setOutputSource(0, st.transition);
  } catch {
    /* going down */
  }
  dropCopy(s.tr, s.old);
}

/* ---------------- the overlay part (OBS's browser source, loaded on demand) ---------------- */

/** Studio wants a browser source that doesn't exist yet (its scene asked before the overlay part loaded). */
function browserWanted() {
  for (const [id, input] of wanted(st.plan, st.vplan)) if (input.obsId === BROWSER_SOURCE && !st.inputs.has(id)) return true;
  return false;
}

/** Loads the overlay part when it's time (browserLoadNow), checking again shortly when it isn't yet. */
function browserSoon(delay = 0) {
  const b = st.browser;
  if (!b.later || b.loaded || b.timer) return;
  b.timer = setTimeout(() => {
    b.timer = null;
    if (!st.osn || b.loaded) return;
    const wants = browserWanted();
    // Studio took its overlays away before the load: nothing to load for until it asks again.
    if (!wants) b.since = null;
    const when = browserLoadNow({ wanted: wants, warmed: b.warmed, now: Date.now(), lastCall: st.lastCallAt, since: b.since ?? Date.now() });
    if (when.now) loadBrowser();
    else if (when.retryMs) browserSoon(when.retryMs);
  }, delay);
}

/**
 * Loads obs-browser into OBS, then makes the browser sources Studio asked for meanwhile and puts their layers in
 * place. OBS answers nothing while it loads (usually well under a second once its files were looked at): "busy" and
 * "idle" tell the app, which holds its calls' time limits meanwhile (client.js) so none of them fails for the wait.
 */
function loadBrowser() {
  const b = st.browser;
  const osn = st.osn;
  const t0 = Date.now();
  emit("busy", { why: "overlay" });
  let ok = false;
  try {
    const m = osn.ModuleFactory.open(b.bin, b.data);
    ok = m?.initialize?.() === true;
    if (!ok) log("browser", "error", "OBS's browser source didn't start");
  } catch (e) {
    log("browser", "error", `OBS's browser source couldn't load: ${e?.message ?? e}`);
  } finally {
    emit("idle", {});
  }
  // Tried once: what fails from here on says so as it always did ("This source couldn't start in the engine").
  b.loaded = true;
  b.ok = ok;
  emit("startup", { step: "overlay-engine", ok, ms: Date.now() - t0, waited: b.since ? t0 - b.since : null, filesMs: b.warmMs });
  for (const [id, input] of wanted(st.plan, st.vplan)) if (input.obsId === BROWSER_SOURCE && !st.inputs.has(id)) createInput(osn, input);
  if (st.plan) syncLayers(mainCol(), st.plan.layers);
  if (st.vplan) {
    syncLayers(vCol(), st.vplan.layers);
    syncPrograms();
  }
}

function initError(code) {
  if (code === -2) return "Your graphics card or driver can't run the engine (DirectX 11 is needed). Update your graphics driver.";
  if (code === -5) return "Part of the engine is missing. Reinstall WhosLive Studio.";
  return `The engine couldn't start (code ${code}).`;
}

async function shutdown() {
  // A recording is finished first, so its file is complete (the app gives the engine a few seconds to exit).
  if (st.clip?.own) await Promise.race([stopReplay(), new Promise((r) => setTimeout(r, 3000))]);
  if (st.rec) await Promise.race([stopRecording().catch(() => undefined), new Promise((r) => setTimeout(r, 3000))]);
  for (const t of st.timers) clearInterval(t);
  st.timers = [];
  clearTimeout(st.browser.timer);
  st.browser.timer = null;
  for (const out of [...st.outs.values()]) {
    try {
      stopOutput(true, out);
    } catch {
      /* going down */
    }
  }
  st.outs.clear();
  const osn = st.osn;
  if (!osn) return { ok: true };
  try {
    for (const name of st.displays.values()) osn.NodeObs.OBS_content_destroyDisplay(name);
    st.displays.clear();
    for (const v of st.volmeters.values()) v.destroy();
    for (const { fader } of st.faders.values()) fader.destroy();
    for (const ch of st.channels.values()) osn.Global.setOutputSource(ch, null);
    endTransition();
    if (st.vcam) virtualCamera({ op: "stop" });
    dropVertical();
    for (const key of [...st.pics.keys()]) dropExtraPicture(key);
    for (const { item } of st.items.values()) item.remove();
    dropCircles("main");
    for (const [id, p] of [...st.parked]) releaseParked(id, p);
    for (const [id, i] of st.inputs) if (!st.progs.has(id)) i.release();
    osn.Global.setOutputSource(0, null);
    st.transition?.release();
    dropSelectionBox();
    st.scene?.release();
    st.ctx?.destroy();
    osn.NodeObs.RemoveSourceCallback();
    osn.NodeObs.RemoveVolmeterCallback();
    osn.NodeObs.InitShutdownSequence();
    osn.IPC.disconnect();
  } catch (e) {
    log("shutdown", "error", e?.message ?? e);
  }
  st.osn = null;
  return { ok: true };
}

/* ---------------- video ---------------- */

function setCanvas(c, outSize) {
  setCanvasOf(st.ctx, c, outSize);
}

function setCanvasOf(ctx, { width, height, fps }, outSize) {
  if (ctx === st.ctx) st.mainOut = { width: outSize?.width ?? width, height: outSize?.height ?? height };
  ctx.video = {
    fpsNum: fps,
    fpsDen: 1,
    baseWidth: width,
    baseHeight: height,
    outputWidth: outSize?.width ?? width,
    outputHeight: outSize?.height ?? height,
    outputFormat: OBS.videoFormatNV12,
    colorspace: OBS.colorspace709,
    range: OBS.rangePartial,
    scaleType: OBS.scaleBicubic,
    fpsType: OBS.fpsInteger,
  };
}

/* ---------------- devices ---------------- */

/** Whether OBS has this kind of source (a plugin that didn't load has none). */
function hasInput(type) {
  try {
    return st.osn.InputFactory.types().includes(type);
  } catch {
    return false;
  }
}

/** Every camera/capture card, mic/line-in, speaker, monitor, window and app with sound, by the names Windows uses. */
/** Why NDI isn't there: "missing" (its runtime isn't installed), "old" (it's too old), or "" when OBS doesn't say. */
function ndiWhy() {
  try {
    const f = (st.osn.NodeObs.OBS_API_getModuleLoadFailures?.() ?? []).map((x) => String(x?.code));
    return f.includes("NDI_RUNTIME_VERSION_MISMATCH") ? "old" : f.includes("NDI_RUNTIME_NOT_FOUND") ? "missing" : "";
  } catch {
    return "";
  }
}

/** The lists that only read what's open or on the network: safe while live, unlike a look at every camera and mic. */
const LIVE_LISTS = {
  games: ["game_capture", "window"],
  windows: ["window_capture", "window"],
  ndi: ["ndi_source", "ndi_source_name"],
};

/** `only`: just these of LIVE_LISTS (a menu opened while live). Without it, everything. */
function devices(args) {
  const osn = st.osn;
  const list = (fn) => {
    try {
      return (osn.NodeObs[fn]() ?? []).map((d) => ({ id: String(d.id), name: String(d.description) }));
    } catch {
      return [];
    }
  };
  const fromProp = (type, prop) => {
    let input = null;
    try {
      input = osn.InputFactory.create(type, `wl-enum-${type}-${Date.now()}`, {});
      return (withProp(input.properties, prop, (p) => p.details?.items) ?? []).filter((i) => i.value !== "" && i.value !== undefined).map((i) => ({ id: String(i.value), name: String(i.name) }));
    } catch {
      return [];
    } finally {
      try {
        input?.release();
      } catch {
        /* ignore */
      }
    }
  };
  // NDI's sources, or null when the plugin didn't load: NDI's runtime isn't installed on this PC.
  const read = (name) => {
    const [type, prop] = LIVE_LISTS[name];
    if (name === "ndi" && !hasInput(type)) return null;
    return fromProp(type, prop);
  };
  if (Array.isArray(args?.only)) return Object.fromEntries(args.only.filter((k) => Object.hasOwn(LIVE_LISTS, k)).map((k) => [k, read(k)]));
  return {
    cameras: list("OBS_settings_getVideoDevices"),
    mics: list("OBS_settings_getInputAudioDevices"),
    speakers: list("OBS_settings_getOutputAudioDevices"),
    monitors: fromProp("monitor_capture", "monitor_id"),
    windows: read("windows"),
    games: read("games"),
    ndi: read("ndi"),
    ndiWhy: hasInput("ndi_source") ? "" : ndiWhy(),
    apps: fromProp("wasapi_process_output_capture", "window"),
    encoders: osn.VideoEncoderFactory.types().map((id) => encoderInfo(id)).filter((e) => e.vendor !== "unknown"),
  };
}

/* ---------------- the scene ---------------- */

/* Layers live in collections: the main picture (the program scene, main canvas), the vertical picture (a private
 * scene nested on the vertical canvas) and the main picture's copies for the vertical "@program" layers. Sources are
 * shared: one OBS input per Studio source, whichever pictures show it. */
const mainCol = () => ({ name: "main", scene: st.scene, video: st.ctx, items: st.items });
const vCol = () => ({ name: "vertical", scene: st.vscene, video: st.vctx, items: st.vitems });
/** A program copy: its layers are clipped to `region`, the part of the copy that shows (vertical.js). */
const progCol = (p, region) => ({ name: "program", scene: p.scene, video: st.vctx, items: p.items, region });
const allItems = () => [st.items, st.vitems, ...[...st.progs.values()].map((p) => p.items), ...[...st.circles.values()].map((c) => c.items)];
/** The OBS source a layer's item shows: its own, or for a round layer the nested scene it's drawn through. */
const inputOf = (l) => (l.circle ? (st.circles.get(l.circle.key)?.scene.source ?? null) : st.inputs.get(l.source));

/** Every input the pictures need: the main scene's, then the vertical one's. */
function wanted(main, vertical) {
  const m = new Map(main?.inputs ?? []);
  for (const [id, i] of vertical?.inputs ?? []) if (!m.has(id)) m.set(id, i);
  return m;
}

const NO_CANVAS = { width: 1920, height: 1080, fps: 60 };

/** Creates, recreates, updates and releases inputs to go from what was wanted to what is. */
function syncInputs(before, after) {
  const osn = st.osn;
  const d = diffScene({ canvas: NO_CANVAS, inputs: before, layers: [] }, { canvas: NO_CANVAS, inputs: after, layers: [] });
  const recreated = new Set(d.recreateInputs.map((i) => i.id));
  const gone = new Set([...d.removeInputs, ...recreated]);
  // Layers on a source that goes (or comes back as another kind) go first, everywhere.
  for (const items of allItems()) for (const [lid, it] of [...items]) if (gone.has(it.layer.source)) removeItemFrom(items, lid);
  for (const id of d.removeInputs) {
    const plan = before.get(id);
    if (plan && !NO_PARK.has(plan.kind) && st.inputs.has(id)) parkInput(id, plan);
    else removeInput(id);
  }
  for (const input of d.recreateInputs) {
    removeInput(input.id);
    createInput(osn, input);
  }
  for (const input of d.createInputs) if (!unparkInput(input)) createInput(osn, input);
  parkSweep();
  for (const u of d.updateInputs) {
    const i = st.inputs.get(u.id);
    if (!i) continue;
    if (Object.keys(u.settings).length) i.update(u.settings);
    if (u.audio !== undefined && after.get(u.id)?.kind === "camera") i.muted = !u.audio;
    if (u.filters) applyFilters(u.id, i, u.filters);
    const plan = after.get(u.id);
    if (plan?.kind === "overlay") reapplyPace(plan, i);
  }
  return !emptyDiff({ ...d, canvasChanged: false });
}

/** A collection's layers as `layers` (bottom to top): items added, moved, removed. True when anything changed. */
function syncLayers(col, wanted) {
  let changed = false;
  // A picture's round layers go through nested scenes of their own; the ones no longer round go after their items.
  const round = new Set();
  const layers = routeCircles(col, wanted, round);
  const want = new Map(layers.map((l) => [l.id, l]));
  for (const [id, it] of [...col.items]) {
    const l = want.get(id);
    if (!l || l.source !== it.layer.source || inputOf(l) !== it.input) {
      removeItemFrom(col.items, id, col.name === "main");
      changed = true;
    }
  }
  for (const l of layers) {
    const it = col.items.get(l.id);
    const regionMoved = !!it && JSON.stringify(it.region ?? null) !== JSON.stringify(col.region ?? null);
    if (it) it.region = col.region ?? null;
    if (!it) {
      if (addItem(col, l)) changed = true;
    } else if (regionMoved || JSON.stringify(it.layer) !== JSON.stringify(l)) {
      it.layer = l;
      applyTransform(it, true);
      if (col.name === "main") setOpacity(l);
      changed = true;
    }
  }
  if (!sameOrder(col, layers.map((l) => l.id))) {
    reorder(col, layers.map((l) => l.id));
    changed = true;
  }
  if (dropCircles(col.name, round)) changed = true;
  return changed;
}

/**
 * The main or vertical picture's layers, with each layer of a source that picture wants round (its plan's `circle`)
 * drawn through its own nested scene (circleLayer.js): the layer then shows that scene. `round` collects their keys.
 */
function routeCircles(col, layers, round) {
  if (col.name !== "main" && col.name !== "vertical") return layers;
  const plan = col.name === "main" ? st.plan : st.vplan;
  const canvas = plan?.canvas;
  if (!canvas) return layers;
  return layers.map((l) => {
    if (!plan.inputs.get(l.source)?.circle || !st.inputs.has(l.source)) return l;
    const key = `${col.name}:${l.id}`;
    const c = circleScene(col, key, l, canvas);
    if (!c) return l;
    round.add(key);
    // No OBS selection box on it: OBS sizes that box from the nested scene's size between frames, which can be the
    // other canvas's, so it would come out the wrong shape.
    return { ...l, source: c.id, selected: false, circle: { key, width: canvas.width, height: canvas.height } };
  });
}

/** A round layer's nested scene, made once, with OBS's alpha mask and the layer's picture stretched over it. */
function circleScene(col, key, layer, canvas) {
  let c = st.circles.get(key);
  const aspect = roundAspect(layer.w, layer.h);
  if (!c) {
    const id = `circle-${col.name === "main" ? "m" : "v"}-${layer.id}`;
    let scene = null;
    try {
      scene = st.osn.SceneFactory.createPrivate(obsName(id));
      const mask = st.osn.FilterFactory.create("mask_filter", obsName(`${id}-mask`), { type: MASK_ALPHA, image_path: roundMaskPath(aspect), stretch: true });
      scene.source.addFilter(mask);
      c = { id, scene, mask, aspect, items: new Map() };
      st.circles.set(key, c);
    } catch (e) {
      log("source", "error", `circle: ${e?.message ?? e}`);
      try {
        scene?.release();
      } catch {
        /* gone */
      }
      return null;
    }
  } else if (c.aspect !== aspect) {
    // A box that changed shape (a square circle stretched into a pill): its mask follows.
    try {
      c.mask.update({ image_path: roundMaskPath(aspect) });
      c.aspect = aspect;
    } catch (e) {
      log("source", "error", `circle mask: ${e?.message ?? e}`);
    }
  }
  // Its one item: the layer's picture over the whole canvas (the canvas is in the layer, so a new size re-lays it).
  const inner = { ...layer, selected: false, sound: null, opacity: 1, circleIn: { width: canvas.width, height: canvas.height } };
  syncLayers({ name: "circle", scene: c.scene, video: col.video, items: c.items }, [inner]);
  return c;
}

/** The picture's round layers that aren't in `keep` any more: their item, mask and nested scene go. */
function dropCircles(picture, keep = new Set()) {
  let dropped = false;
  for (const [key, c] of [...st.circles]) {
    if (!key.startsWith(`${picture}:`) || keep.has(key)) continue;
    for (const [lid] of [...c.items]) removeItemFrom(c.items, lid);
    try {
      c.scene.source.removeFilter(c.mask);
    } catch {
      /* gone */
    }
    try {
      c.mask.release();
    } catch {
      /* gone */
    }
    try {
      c.scene.release();
    } catch {
      /* gone */
    }
    st.circles.delete(key);
    dropped = true;
  }
  return dropped;
}

/** The main picture's copies for the vertical picture's "@program" layers, laid out where each shows. */
function syncPrograms() {
  let changed = false;
  for (const [id, p] of st.progs) {
    const box = st.vplan?.layers.find((l) => l.source === id) ?? null;
    const map = box && st.plan ? programMap(box, st.plan.canvas) : null;
    const layers = map ? st.plan.layers.map((l) => programLayer(l, map, p.blur)) : [];
    const region = box ? programRegion(box, st.vplan.canvas, p.blur) : null;
    if (syncLayers(progCol(p, region), layers)) changed = true;
  }
  return changed;
}

function setScene(scene) {
  const next = planScene(prepareScene(scene), pathAllowed);
  const canvasChanged = !st.plan || st.plan.canvas.width !== next.canvas.width || st.plan.canvas.height !== next.canvas.height || st.plan.canvas.fps !== next.canvas.fps;
  if (canvasChanged) {
    // A live stream keeps the picture it started with (the platforms need one resolution); so does a recording (one
    // size per file). The new size applies on the next scene once both are done.
    if (st.outs.has("main") || extraSharesMain() || (keepsCanvas() && st.plan)) next.canvas = st.plan?.canvas ?? next.canvas;
    else setCanvas(next.canvas);
  }
  const go = startTransition(scene?.transition);
  let changed = syncInputs(wanted(st.plan, st.vplan), wanted(next, st.vplan));
  st.plan = next;
  if (syncLayers(mainCol(), next.layers)) changed = true;
  go?.();
  syncSelectionBox();
  if (st.vplan) {
    if (syncLayers(vCol(), st.vplan.layers)) changed = true;
    if (syncPrograms()) changed = true;
  }
  return { changed: changed || canvasChanged, sizes: Object.fromEntries(st.sizes) };
}

/** The vertical picture's scene (null: none). Its canvas, the private scene nested on it, and the program copies. */
function setVerticalScene(scene) {
  const osn = st.osn;
  if (!scene || scene.off) {
    if (st.outs.has("vertical")) throw new Error("The vertical picture is live");
    // The output window shows it (TikTok LIVE Studio is capturing it): it stays until that window closes, so going
    // live, ending a stream or closing the 9:16 tile never turns TikTok's picture black.
    if (st.vctx && st.previews.get("output")?.show) {
      st.vOffPending = true;
      return { changed: false, kept: "output" };
    }
    st.vOffPending = false;
    const before = wanted(st.plan, st.vplan);
    dropVertical();
    syncInputs(before, wanted(st.plan, null));
    return { changed: true };
  }
  const next = planScene(prepareScene(scene), pathAllowed);
  st.vOffPending = false;
  if (!st.vctx) {
    st.vctx = osn.VideoFactory.create();
    setCanvasOf(st.vctx, next.canvas);
    st.vscene = osn.SceneFactory.createPrivate("wl-vertical");
    st.vnest = st.scene.add(st.vscene.source);
    try {
      st.vnest.video = st.vctx;
    } catch {
      /* single-canvas builds have no vertical picture */
    }
  } else if (!st.outs.has("vertical") && (st.vplan?.canvas.width !== next.canvas.width || st.vplan?.canvas.height !== next.canvas.height || st.vplan?.canvas.fps !== next.canvas.fps)) {
    setCanvasOf(st.vctx, next.canvas);
  } else if (st.outs.has("vertical")) next.canvas = st.vplan?.canvas ?? next.canvas;
  let changed = syncInputs(wanted(st.plan, st.vplan), wanted(st.plan, next));
  st.vplan = next;
  if (syncLayers(vCol(), next.layers)) changed = true;
  if (syncPrograms()) changed = true;
  syncVerticalSelectionBox();
  // Studio's vertical preview tile and the output window, asked for before the canvas existed (or after it was
  // recreated), show it now.
  for (const c of ["vertical", "output"]) {
    if (st.displays.has(c) || !st.previews.get(c)?.show) continue;
    try {
      placePreview(c);
    } catch (e) {
      log("preview", "error", `${c} preview: ${e?.message ?? e}`);
    }
  }
  return { changed };
}

/** The vertical picture goes: its items, its program copies, its nested scene and canvas. */
function dropVertical() {
  // Its previews go before its canvas (a display must never outlive the video context it draws), and so does the
  // stand-in for its selection box (an item on that canvas).
  dropDisplay("vertical");
  dropDisplay("output");
  dropVerticalSelectionBox();
  for (const [lid] of [...st.vitems]) removeItemFrom(st.vitems, lid);
  dropCircles("vertical");
  for (const p of st.progs.values()) for (const [lid] of [...p.items]) removeItemFrom(p.items, lid);
  try {
    st.vnest?.remove();
  } catch {
    /* gone */
  }
  try {
    st.vscene?.release();
  } catch {
    /* gone */
  }
  try {
    st.vctx?.destroy();
  } catch {
    /* gone */
  }
  st.vnest = st.vscene = st.vctx = st.vplan = null;
}

function createInput(osn, input) {
  try {
    if (input.kind === "program" || input.kind === "program-blur") {
      // The main picture's copy for the vertical picture: a private scene the vertical layer shows (vertical.js).
      const scene = osn.SceneFactory.createPrivate(obsName(input.id));
      const blur = input.kind === "program-blur";
      if (blur) {
        // Studio's soft backdrop is dimmed: 65% of the picture.
        const f = osn.FilterFactory.create("color_filter_v2", obsName(`${input.id}-dim`), { color_multiply: 0xffa6a6a6 });
        scene.source.addFilter(f);
      }
      st.progs.set(input.id, { scene, blur, items: new Map() });
      st.inputs.set(input.id, scene.source);
      return;
    }
    // An overlay or browser page before OBS's browser source has loaded: made (with its layers) once it has.
    if (input.obsId === BROWSER_SOURCE && st.browser.later && !st.browser.loaded) {
      st.browser.since ??= Date.now();
      browserSoon();
      return;
    }
    const i = osn.InputFactory.create(input.obsId, obsName(input.id), input.settings);
    if (input.kind === "camera") i.muted = !input.audio;
    st.inputs.set(input.id, i);
    // A sound-only source has no layer in any scene, and OBS only mixes what's on an output channel (the program's
    // transition on channel 0 and what it shows): without its own channel a mic or desktop audio is metered and
    // monitored but never reaches the stream.
    if (AUDIO_ONLY.has(input.kind)) addToMix(input.id, i);
    // Its mixer settings, when Studio has sent them (a camera's sound only while it's on).
    const mix = mixer.get(input.id);
    if (mix && (input.kind !== "camera" || input.audio)) applyMix(input.id, i, mix);
    if (i.outputFlags & OBS.outputAudio) {
      const v = osn.VolmeterFactory.create(OBS.faderIEC);
      v.attach(i);
      st.volmeters.set(input.id, v);
    }
    if (input.filters) applyFilters(input.id, i, input.filters);
    if (input.kind === "overlay") reapplyPace(input, i);
  } catch (e) {
    log("source", "error", `${input.kind}: ${e?.message ?? e}`);
    emit("source-error", { id: input.id, kind: input.kind, message: "This source couldn't start in the engine." });
  }
}

/** A source no picture shows any more: out of the mix and meters, but alive for when a scene shows it again.
 *  Silenced while parked: OBS still hands a live source's sound to audio monitoring (the streamer's headphones) when no
 *  scene shows it, so a parked browser page or capture card must never be heard. Muted and monitoring off; both are
 *  put back exactly when it's shown again (unparkInput), and a source that never comes back is released silent. */
function parkInput(id, plan) {
  const input = st.inputs.get(id);
  st.volmeters.get(id)?.destroy();
  st.volmeters.delete(id);
  st.levels.delete(id);
  st.inputs.delete(id);
  st.parked.delete(id);
  let was = null;
  try {
    was = { muted: input.muted, monitoringType: input.monitoringType };
    input.muted = true;
    input.monitoringType = OBS.monitor.off;
  } catch (e) {
    // Can't be silenced: don't keep it alive at all.
    log("source", "error", `park ${plan.kind}: ${e?.message ?? e}`);
    st.inputs.set(id, input);
    removeInput(id);
    return;
  }
  st.parked.set(id, { input, plan, at: Date.now(), was });
}

/** The same source coming back (same kind and OBS type): the parked input again, with any changed settings. */
function unparkInput(plan) {
  const p = st.parked.get(plan.id);
  if (!p) return false;
  st.parked.delete(plan.id);
  if (p.plan.kind !== plan.kind || p.plan.obsId !== plan.obsId) {
    releaseParked(plan.id, p);
    return false;
  }
  const i = p.input;
  try {
    const changed = {};
    let any = false;
    for (const [k, v] of Object.entries(plan.settings ?? {})) {
      if (JSON.stringify(p.plan.settings?.[k]) !== JSON.stringify(v)) {
        changed[k] = v;
        any = true;
      }
    }
    if (any) i.update(changed);
    // Its sound as it was before parking, then the camera rule and the mixer (which may have changed meanwhile).
    if (p.was) {
      i.monitoringType = p.was.monitoringType;
      i.muted = p.was.muted;
    }
    if (plan.kind === "camera") i.muted = !plan.audio;
    if (JSON.stringify(p.plan.filters ?? []) !== JSON.stringify(plan.filters ?? [])) applyFilters(plan.id, i, plan.filters ?? []);
  } catch (e) {
    log("source", "error", `reuse ${plan.kind}: ${e?.message ?? e}`);
    releaseParked(plan.id, p);
    return false;
  }
  st.inputs.set(plan.id, i);
  const mix = mixer.get(plan.id);
  if (mix && (plan.kind !== "camera" || plan.audio)) applyMix(plan.id, i, mix);
  try {
    if (i.outputFlags & OBS.outputAudio) {
      const v = st.osn.VolmeterFactory.create(OBS.faderIEC);
      v.attach(i);
      st.volmeters.set(plan.id, v);
    }
  } catch {
    /* meter only */
  }
  return true;
}

function releaseParked(id, p = st.parked.get(id)) {
  st.parked.delete(id);
  if (!p) return;
  dropFilters(id, p.input);
  dropVolume(id);
  dropNoise(id);
  st.sizes.delete(id);
  try {
    p.input.release();
  } catch {
    /* already gone */
  }
}

/** Parked sources unused for PARK_MS go. Past PARK_MAX, a color goes before a camera or capture, then the oldest. */
function parkVictim() {
  let pick = null;
  for (const [id, p] of st.parked) {
    if (!pick || (p.plan.kind === "color" && st.parked.get(pick).plan.kind !== "color")) pick = id;
  }
  return pick;
}
function parkSweep(now = Date.now()) {
  for (const [id, p] of [...st.parked]) if (now - p.at > PARK_MS) releaseParked(id, p);
  while (st.parked.size > PARK_MAX) releaseParked(parkVictim());
}

function removeInput(id) {
  if (st.parked.has(id)) releaseParked(id);
  dropFilters(id, st.inputs.get(id));
  dropNoise(id);
  st.volmeters.get(id)?.destroy();
  st.volmeters.delete(id);
  dropVolume(id);
  removeFromMix(id);
  st.levels.delete(id);
  st.sizes.delete(id);
  const p = st.progs.get(id);
  if (p) {
    for (const [lid] of [...p.items]) removeItemFrom(p.items, lid);
    st.progs.delete(id);
    st.inputs.delete(id);
    try {
      p.scene.release();
    } catch {
      /* gone */
    }
    return;
  }
  try {
    st.inputs.get(id)?.release();
  } catch {
    /* already gone */
  }
  st.inputs.delete(id);
}

function addItem(col, layer) {
  const input = inputOf(layer);
  if (!input || !col.scene) return false;
  const item = col.scene.add(input);
  try {
    item.video = col.video;
  } catch {
    /* a single-canvas build of obs-studio-node renders every item on its one canvas */
  }
  const it = { item, layer, last: null, input, region: col.region ?? null, prog: col.name === "vertical" ? (st.progs.get(layer.source) ?? null) : null };
  col.items.set(layer.id, it);
  applyTransform(it, true);
  if (col.name === "main") setOpacity(layer);
  return true;
}

function removeItemFrom(items, id, main = items === st.items) {
  const it = items.get(id);
  if (!it) return;
  try {
    it.item.remove();
  } catch {
    /* already gone */
  }
  items.delete(id);
  if (main) {
    // The layer's opacity filter goes with it (left on its source it keeps drawing, and stacks up every time the
    // layer comes back).
    const f = st.filters.get(id);
    if (f) {
      try {
        it.input?.removeFilter(f);
      } catch {
        /* source gone */
      }
      try {
        f.release();
      } catch {
        /* gone */
      }
    }
    st.filters.delete(id);
    st.factors.delete(id);
  }
}

function sameOrder(col, order) {
  const items = col.scene?.getItems?.() ?? [];
  const now = items.map((i) => [...col.items].find(([, it]) => it.item.id === i.id)?.[0]).filter(Boolean);
  return now.length === order.length && now.every((id, n) => id === order[n]);
}

/** Bottom to top, as Studio lists its layers. Items in the program scene that aren't a collection's stay below. */
function reorder(col, order) {
  if (sameOrder(col, order)) return;
  const others = (col.scene?.getItems?.() ?? []).filter((i) => ![...col.items.values()].some((it) => it.item.id === i.id)).length;
  order.forEach((id, n) => {
    const it = col.items.get(id);
    try {
      it?.item.move(others + n);
    } catch {
      /* removed meanwhile */
    }
  });
}

function applyTransform(it, force = false) {
  if (it.prog) return placeProgram(it, force);
  if (it.layer.circle) return placeCircle(it, force);
  const size = st.sizes.get(it.layer.source);
  const hidden = () => ({ ...it.layer, sound: null, visible: false });
  // In a program copy, the layer clipped to the part that shows (nothing of it: hidden). Inside a round layer's nested
  // scene, its picture stretched over the canvas (hidden until the source's size is known).
  const layer = it.region
    ? (clipLayer(it.layer, size, it.region) ?? hidden())
    : it.layer.circleIn
      ? (circleInner(it.layer, size, it.layer.circleIn) ?? hidden())
      : it.layer;
  const factor = layer.sound ? (st.factors.get(it.layer.id) ?? 1) : 1;
  const t = itemTransform(layer, size, factor);
  if (!force && sameTransform(it.last, t)) return;
  const item = it.item;
  item.deferUpdateBegin();
  try {
    item.alignment = t.alignment;
    item.boundsType = t.boundsType;
    item.bounds = t.bounds;
    item.boundsAlignment = t.boundsAlignment;
    item.cropToBounds = t.cropToBounds;
    item.scale = t.scale;
    item.position = t.position;
    item.crop = t.crop;
    item.visible = t.visible;
  } finally {
    item.deferUpdateEnd();
  }
  it.last = t;
}

/**
 * Studio's selected layer: OBS draws its own selection box and handles around it in the main preview, as in OBS, and
 * never in the stream. The box goes around a stand-in item on the layer's frame, not around the layer's own item:
 * OBS draws no box at all around an item whose source has no picture (a game capture that hasn't caught a game yet
 * is 0 x 0), nor the right shape around a round layer's nested scene. The stand-in is a see-through color that is
 * never shown, so nothing of it reaches the picture, a stream or a recording; it only gives OBS's preview a box to
 * draw the moment a layer is selected, for every kind of source.
 */
function syncSelectionBox() {
  const osn = st.osn;
  if (!osn || !st.scene) return;
  const layer = st.plan?.layers.find((l) => l.selected && l.visible) ?? null;
  let box = st.selBox;
  if (!layer) {
    if (box?.on) {
      try {
        box.item.selected = false;
      } catch {
        /* gone with OBS */
      }
      box.on = false;
    }
    return;
  }
  if (!box) {
    try {
      // Width and height only so OBS has a size to draw a box for; the layer's frame is the item's bounding box.
      const input = osn.InputFactory.create("color_source_v3", obsName("selection-box"), { color: 0, width: 16, height: 16 });
      const item = st.scene.add(input);
      item.visible = false;
      try {
        item.video = st.ctx;
      } catch {
        /* a single-canvas build of obs-studio-node renders every item on its one canvas */
      }
      box = st.selBox = { input, item, on: false, last: "" };
    } catch (e) {
      log("preview", "error", `selection box: ${e?.message ?? e}`);
      return;
    }
  }
  const frame = { x: layer.x, y: layer.y, w: Math.max(1, layer.w), h: Math.max(1, layer.h) };
  const key = JSON.stringify(frame);
  try {
    if (key !== box.last) {
      const item = box.item;
      item.deferUpdateBegin();
      try {
        item.alignment = ALIGN.left | ALIGN.top;
        item.boundsType = BOUNDS.stretch;
        item.bounds = { x: frame.w, y: frame.h };
        item.boundsAlignment = ALIGN.center;
        item.cropToBounds = false;
        item.scale = { x: 1, y: 1 };
        item.position = { x: frame.x, y: frame.y };
        item.crop = { left: 0, top: 0, right: 0, bottom: 0 };
        item.visible = false;
      } finally {
        item.deferUpdateEnd();
      }
      box.last = key;
    }
    if (!box.on) {
      box.item.selected = true;
      box.on = true;
    }
  } catch (e) {
    log("preview", "error", `selection box: ${e?.message ?? e}`);
  }
}

/** The stand-in for the selection box goes with the main scene. */
function dropSelectionBox() {
  const box = st.selBox;
  st.selBox = null;
  if (!box) return;
  try {
    box.item.remove();
  } catch {
    /* gone with OBS */
  }
  try {
    box.input.release();
  } catch {
    /* gone with OBS */
  }
}

/**
 * The vertical picture's selected layer: OBS draws the same selection box and handles in the vertical preview, as in
 * OBS, around a stand-in of its own on the layer's frame (vertical canvas pixels). OBS draws boxes only for the scene on
 * its output channel (the main scene) and, in each preview, only around items on that preview's canvas: so the stand-in
 * sits in the main scene, beside the nested vertical scene, on the vertical canvas. Like the main one it is a
 * see-through color that is never shown, so nothing of it reaches either picture, a stream, a recording or the TikTok
 * output window (whose preview draws no editing UI).
 */
function syncVerticalSelectionBox() {
  const osn = st.osn;
  if (!osn || !st.scene || !st.vctx) return;
  const layer = st.vplan?.layers.find((l) => l.selected && l.visible !== false) ?? null;
  let box = st.vselBox;
  if (!layer) {
    if (box?.on) {
      try {
        box.item.selected = false;
      } catch {
        /* gone with OBS */
      }
      box.on = false;
    }
    return;
  }
  if (!box) {
    let input = null;
    let item = null;
    try {
      input = osn.InputFactory.create("color_source_v3", obsName("vertical-selection-box"), { color: 0, width: 16, height: 16 });
      item = st.scene.add(input);
      item.visible = false;
      // On the vertical canvas or not at all: on the main one OBS would draw this box in the main preview.
      item.video = st.vctx;
      box = st.vselBox = { input, item, on: false, last: "" };
    } catch (e) {
      try {
        item?.remove();
      } catch {
        /* never added */
      }
      try {
        input?.release();
      } catch {
        /* never made */
      }
      log("preview", "error", `vertical selection box: ${e?.message ?? e}`);
      return;
    }
  }
  const frame = { x: layer.x, y: layer.y, w: Math.max(1, layer.w), h: Math.max(1, layer.h) };
  const key = JSON.stringify(frame);
  try {
    if (key !== box.last) {
      const item = box.item;
      item.deferUpdateBegin();
      try {
        item.alignment = ALIGN.left | ALIGN.top;
        item.boundsType = BOUNDS.stretch;
        item.bounds = { x: frame.w, y: frame.h };
        item.boundsAlignment = ALIGN.center;
        item.cropToBounds = false;
        item.scale = { x: 1, y: 1 };
        item.position = { x: frame.x, y: frame.y };
        item.crop = { left: 0, top: 0, right: 0, bottom: 0 };
        item.visible = false;
      } finally {
        item.deferUpdateEnd();
      }
      box.last = key;
    }
    if (!box.on) {
      box.item.selected = true;
      box.on = true;
    }
  } catch (e) {
    log("preview", "error", `vertical selection box: ${e?.message ?? e}`);
  }
}

/** The vertical stand-in goes with the vertical picture (before its canvas) or with the main scene. */
function dropVerticalSelectionBox() {
  const box = st.vselBox;
  st.vselBox = null;
  if (!box) return;
  try {
    box.item.remove();
  } catch {
    /* gone with OBS */
  }
  try {
    box.input.release();
  } catch {
    /* gone with OBS */
  }
}

/**
 * A vertical "@program" layer: the main picture's copy at the layer's box. Not cropped: the copy's layers are already
 * clipped to the box (vertical.js).
 */
function placeProgram(it, force) {
  const t = programItem(it.layer, st.vplan?.canvas ?? { width: 1080, height: 1920 }, it.prog.blur);
  if (!force && JSON.stringify(it.last) === JSON.stringify(t)) return;
  const item = it.item;
  item.deferUpdateBegin();
  try {
    item.alignment = 5; // top left
    item.boundsType = 0;
    item.position = t.position;
    item.scale = t.scale;
    item.crop = { left: 0, top: 0, right: 0, bottom: 0 };
    item.visible = t.visible;
  } finally {
    item.deferUpdateEnd();
  }
  it.last = t;
}

/**
 * A round layer's nested scene in its picture: at the layer's box, scaled down from the canvas (circleLayer.js). Not
 * cropped and anchored at its top-left corner, so the size OBS gives the nested scene never moves it.
 */
function placeCircle(it, force) {
  const factor = it.layer.sound ? (st.factors.get(it.layer.id) ?? 1) : 1;
  const t = circleItem(it.layer, it.layer.circle, factor);
  if (!force && JSON.stringify(it.last) === JSON.stringify(t)) return;
  const item = it.item;
  item.deferUpdateBegin();
  try {
    item.alignment = 5; // top left
    item.boundsType = 0;
    item.position = t.position;
    item.scale = t.scale;
    item.crop = { left: 0, top: 0, right: 0, bottom: 0 };
    item.visible = t.visible;
  } finally {
    item.deferUpdateEnd();
  }
  it.last = t;
}

/** Layer opacity: OBS's Color Correction filter, only on layers that aren't fully opaque. */
function setOpacity(layer) {
  const input = inputOf(layer);
  if (!input) return;
  let f = st.filters.get(layer.id);
  if (layer.opacity >= 0.999) {
    if (f) {
      input.removeFilter(f);
      f.release();
      st.filters.delete(layer.id);
    }
    return;
  }
  if (!f) {
    f = st.osn.FilterFactory.create("color_filter_v2", `wl-opacity-${layer.id}`, { opacity: layer.opacity });
    input.addFilter(f);
    st.filters.set(layer.id, f);
  } else f.update({ opacity: layer.opacity });
}

function sizeTick() {
  if (!st.osn) return;
  for (const [id, i] of st.inputs) {
    try {
      const w = i.width, h = i.height;
      const old = st.sizes.get(id);
      if (w > 0 && h > 0 && (!old || old.width !== w || old.height !== h)) {
        st.sizes.set(id, { width: w, height: h });
        for (const items of allItems()) for (const it of items.values()) if (it.layer.source === id) applyTransform(it);
        // Studio sizes a new layer to its source's own shape, as OBS does (no black bars).
        emit("source-size", { id, width: w, height: h });
      }
    } catch {
      /* source gone */
    }
  }
}

/* ---------------- sound ---------------- */

function onLevels(list) {
  for (const v of Array.isArray(list) ? list : []) {
    const id = fromObsName(v.sourceName);
    if (!id) continue;
    const mag = Array.isArray(v.magnitude) ? Math.max(...v.magnitude.map((x) => (x <= -65535 ? -90 : x))) : -90;
    const peak = Array.isArray(v.peak) ? Math.max(...v.peak.map((x) => (x <= -65535 ? -90 : x))) : -90;
    st.levels.set(id, { mag: Math.max(-90, mag), peak: Math.max(-90, peak) });
  }
}

let lastSound = Date.now();
let lastLevelsSent = 0;
function soundTick() {
  if (!st.osn) return;
  const now = Date.now();
  const dt = now - lastSound;
  lastSound = now;
  for (const it of st.items.values()) {
    const s = it.layer.sound;
    if (!s) continue;
    const db = st.levels.get(s.from)?.mag ?? -90;
    const cur = st.factors.get(it.layer.id) ?? 1;
    st.factors.set(it.layer.id, smoothFactor(cur, levelToFactor(db, s), dt, s));
    applyTransform(it);
  }
  // The vertical picture's layers and the main picture's copies scale with the same factor (by layer id).
  for (const items of allItems().slice(1)) for (const it of items.values()) if (it.layer.sound) applyTransform(it);
  // Mixer meters in Studio: 20 times a second is smooth enough.
  if (now - lastLevelsSent >= 50 && st.levels.size) {
    lastLevelsSent = now;
    emit("levels", Object.fromEntries([...st.levels].map(([id, l]) => [id, l])));
  }
}

/**
 * Mixer settings: { [sourceId]: { volume (0-4, Studio's slider goes to 400%), muted, monitor: "off"|"only"|"output", syncMs } }.
 * Kept per source: an input created or recreated later (a scene change, another device) starts with its own settings,
 * not OBS's defaults. Studio only sends the map again when it changes.
 */
const mixer = new Map();
function setAudio(map) {
  for (const [id, a] of Object.entries(map ?? {})) {
    if (!a || typeof a !== "object") continue;
    mixer.set(id, a);
    const i = st.inputs.get(id);
    if (i) applyMix(id, i, a);
  }
  return { ok: true };
}

function applyMix(id, i, a) {
  if (typeof a.volume === "number") setVolume(id, i, a.volume);
  if (typeof a.muted === "boolean") i.muted = a.muted;
  if (a.monitor in OBS.monitor) i.monitoringType = OBS.monitor[a.monitor];
  if (typeof a.syncMs === "number") {
    const ms = Math.max(0, Math.min(5000, Math.round(a.syncMs)));
    i.syncOffset = { sec: Math.floor(ms / 1000), nsec: (ms % 1000) * 1_000_000 };
  }
  if (typeof a.noiseSuppression === "boolean") setNoiseSuppression(id, i, a.noiseSuppression);
}

/**
 * A source's volume (0-4, Studio's 0-400%). Never through IInput.volume: obs-studio-node 0.27.x sends that value as a
 * 32-bit float and its server reads it as a 64-bit double (osn-input.cpp SetVolume: value_union.fp64), so OBS gets a
 * near-zero or garbage volume and the source goes silent (its meter, which is after the volume, goes flat with it).
 * IFader.mul goes through a call that reads the float it's sent (osn-fader.cpp SetMultiplier: fp32) but stops at
 * 100% (OBS's faders top out at 0 dB), so anything over 100% is OBS's own Gain filter on top.
 */
function setVolume(id, input, volume) {
  const v = Number.isFinite(volume) ? Math.max(0, Math.min(4, volume)) : 1;
  let f = st.faders.get(id);
  if (f && f.input !== input) {
    dropVolume(id); // the source was recreated: a fresh fader for the new one
    f = null;
  }
  try {
    if (!f) {
      const fader = st.osn.FaderFactory.create(OBS.faderIEC);
      fader.attach(input);
      f = { fader, input };
      st.faders.set(id, f);
    }
    f.fader.mul = Math.min(1, v);
  } catch (e) {
    log("audio", "error", `volume: ${e?.message ?? e}`);
  }
  const g = st.gains.get(id);
  const have = g && g.input === input ? g : null;
  if (g && !have) st.gains.delete(id);
  try {
    if (v > 1) {
      const db = Math.round(20 * Math.log10(v) * 100) / 100;
      if (have) have.filter.update({ db });
      else {
        const filter = st.osn.FilterFactory.create("gain_filter", obsName(`${id}-gain`), { db });
        input.addFilter(filter);
        st.gains.set(id, { filter, input });
      }
    } else if (have) {
      input.removeFilter(have.filter);
      have.filter.release();
      st.gains.delete(id);
    }
  } catch (e) {
    log("audio", "error", `gain: ${e?.message ?? e}`);
  }
}

/** A removed source's fader and gain filter. */
function dropVolume(id) {
  const f = st.faders.get(id);
  st.faders.delete(id);
  try {
    f?.fader.destroy();
  } catch {
    /* gone with OBS */
  }
  const g = st.gains.get(id);
  st.gains.delete(id);
  try {
    g?.filter.release();
  } catch {
    /* gone with its source */
  }
}

/** OBS's output channels: 0 is the program, 1-63 are free for sound-only sources. */
const MAX_CHANNELS = 64;
function addToMix(id, input) {
  const used = new Set(st.channels.values());
  let ch = st.channels.get(id);
  if (ch === undefined) {
    for (let c = 1; c < MAX_CHANNELS; c++) {
      if (!used.has(c)) {
        ch = c;
        break;
      }
    }
  }
  if (ch === undefined) {
    log("audio", "error", `no free output channel for ${id}`);
    return;
  }
  try {
    st.osn.Global.setOutputSource(ch, input);
    st.channels.set(id, ch);
  } catch (e) {
    log("audio", "error", `output channel ${ch}: ${e?.message ?? e}`);
  }
}

function removeFromMix(id) {
  const ch = st.channels.get(id);
  if (ch === undefined) return;
  st.channels.delete(id);
  try {
    st.osn.Global.setOutputSource(ch, null);
  } catch {
    /* gone with OBS */
  }
}

/** A removed source's noise filter (released, not left in the map). */
function dropNoise(id) {
  const n = noiseFilters.get(id);
  if (!n) return;
  noiseFilters.delete(id);
  try {
    n.filter.release();
  } catch {
    /* gone with its source */
  }
}

/** Studio's mic noise suppression, as OBS's own Noise Suppression filter (RNNoise), so a saved setup sounds the same. */
const noiseFilters = new Map();
function setNoiseSuppression(id, input, on) {
  const f = noiseFilters.get(id);
  if (f && f.input !== input) noiseFilters.delete(id); // the source was recreated: its old filter went with it
  const have = noiseFilters.get(id);
  try {
    if (on && !have) {
      const filter = st.osn.FilterFactory.create("noise_suppress_filter_v2", obsName(`${id}-noise`), { method: "rnnoise" });
      input.addFilter(filter);
      noiseFilters.set(id, { filter, input });
    } else if (!on && have) {
      input.removeFilter(have.filter);
      have.filter.release();
      noiseFilters.delete(id);
    }
  } catch (e) {
    log("audio", "error", `noise suppression: ${e?.message ?? e}`);
  }
}

/* ---------------- preview ---------------- */

/** The window handle as the Buffer OBS wants (it arrives as a Uint8Array after crossing processes). */
function handleBuffer(h) {
  if (Buffer.isBuffer(h)) return h;
  if (h instanceof Uint8Array) return Buffer.from(h);
  if (h && typeof h === "object") return Buffer.from(Object.values(h).map((n) => Number(n) & 0xff));
  throw new Error("No window to show the preview in");
}

/** Which picture a preview is about: "main" (default) or "vertical". */
const previewCanvas = (c) => (c === "vertical" ? "vertical" : "main");
const DISPLAY_NAMES = { main: "wl-preview", vertical: "wl-preview-vertical", output: "wl-output-vertical" };
/**
 * Room around the picture in each preview (main and vertical), in OBS pixels (OBS takes about half as much above and
 * below). OBS draws
 * the selection box 1 pixel outside the layer, so with no room the side of a layer that fills the picture lands
 * outside the preview and isn't drawn: the left side when the preview is a little taller than the picture, the bottom
 * when it's a little wider. For a 16:9 picture, 2 is the least that keeps all four sides of the box on screen (2 at
 * the sides, 1 above and below), and it moves the picture in by at most 2 pixels from where Studio placed the tile.
 */
export const PREVIEW_UI_ROOM = 2;

function dropDisplay(canvas) {
  const name = st.displays.get(canvas);
  if (!name) return;
  st.displays.delete(canvas);
  try {
    st.osn?.NodeObs.OBS_content_destroyDisplay(name);
  } catch {
    /* gone */
  }
}

/** Puts a picture's preview where Studio last asked (made the first time; the vertical one needs its canvas). */
function placePreview(canvas) {
  const osn = st.osn;
  const want = st.previews.get(canvas);
  // The output window shows the vertical picture too.
  const ctx = canvas === "main" ? st.ctx : st.vctx;
  let name = st.displays.get(canvas);
  if (!want?.show) {
    if (name) osn.NodeObs.OBS_content_moveDisplay(name, -32000, -32000);
    return { shown: false };
  }
  if (!ctx) return { shown: false, waiting: true };
  if (!name) {
    name = DISPLAY_NAMES[canvas];
    osn.NodeObs.OBS_content_createDisplay(handleBuffer(want.hwnd), name, OBS.renderMain, false, ctx);
    st.displays.set(canvas, name);
    // OBS's own editing UI in both previews: the selection box and handles around the selected layer, as in OBS.
    // Never in the output window: TikTok LIVE Studio captures all of it.
    osn.NodeObs.OBS_content_setShouldDrawUI(name, canvas !== "output");
    osn.NodeObs.OBS_content_setPaddingSize(name, canvas === "output" ? 0 : PREVIEW_UI_ROOM);
    // The output window is black around the picture (TikTok LIVE Studio captures all of it).
    if (canvas === "output") osn.NodeObs.OBS_content_setPaddingColor(name, 0, 0, 0);
    else osn.NodeObs.OBS_content_setPaddingColor(name, 5, 7, 15);
  }
  const { rect } = want;
  osn.NodeObs.OBS_content_moveDisplay(name, Math.round(rect.x), Math.round(rect.y));
  osn.NodeObs.OBS_content_resizeDisplay(name, Math.max(1, Math.round(rect.width)), Math.max(1, Math.round(rect.height)));
  return { shown: true };
}

/**
 * A picture in its Studio preview tile: a native child window over that part of Studio's window. canvas "vertical"
 * is the vertical picture's own canvas (its 9:16 tile); it shows once Studio has sent the vertical scene.
 */
function preview({ hwnd, rect, show, canvas }) {
  const c = previewCanvas(canvas);
  if (!show) {
    const had = st.previews.get(c);
    st.previews.set(c, { ...(had ?? {}), show: false });
    return placePreview(c);
  }
  st.previews.set(c, { hwnd, rect, show: true });
  return placePreview(c);
}

/**
 * The vertical picture in the app's output window ("WhosLive Output (TikTok)", main.js), for TikTok LIVE Studio's
 * Window capture: an OBS display filling that window. Called by main only, never by the page (main.js refuses it from
 * Studio): the window handle and its size come from the app. show false (the window closed or was minimized) takes
 * the display away; the next show makes one on whatever window main gives. While it shows, the vertical picture
 * stays even if Studio takes it away (setVerticalScene); that happens once the window is gone.
 */
function outputWindow({ hwnd, rect, show }) {
  const had = st.previews.get("output");
  if (!show || !hwnd || !rect) {
    st.previews.delete("output");
    dropDisplay("output");
    if (st.vOffPending) {
      try {
        setVerticalScene({ off: true });
      } catch (e) {
        log("preview", "error", `vertical off after the output window: ${e?.message ?? e}`);
      }
    }
    return { shown: false };
  }
  // Another window (closed and opened again): a new display on it.
  if (had?.hwnd && !handleBuffer(had.hwnd).equals(handleBuffer(hwnd))) dropDisplay("output");
  st.previews.set("output", { hwnd, rect, show: true });
  return placePreview("output");
}

/* ---------------- streaming ---------------- */

/** Events about a picture's stream say which (Studio's uploads listen for their own). */
const emitFor = (canvas, event, data) => emit(event, { ...data, canvas });

/** The main mix as it is going out now (a stream may have scaled the canvas down). */
function mainMix() {
  const cv = st.plan?.canvas ?? NO_CANVAS;
  const out = st.mainOut ?? cv;
  return { width: out.width, height: out.height, fps: cv.fps };
}

/** An extra picture's own canvas, showing the main scene, scaled to `want`. */
function extraContext(key, want) {
  const osn = st.osn;
  const cv = st.plan?.canvas ?? NO_CANVAS;
  let pic = st.pics.get(key);
  if (!pic) {
    const ctx = osn.VideoFactory.create();
    const scene = osn.SceneFactory.createPrivate(`wl-${key}`);
    const inner = scene.add(st.scene.source);
    inner.video = ctx;
    inner.boundsType = BOUNDS.stretch;
    inner.bounds = { x: cv.width, y: cv.height };
    // Nested on the program scene and drawn only on this canvas, like the vertical picture.
    const nest = st.scene.add(scene.source);
    nest.video = ctx;
    pic = { ctx, scene, nest, inner };
    st.pics.set(key, pic);
  } else {
    pic.inner.bounds = { x: cv.width, y: cv.height };
  }
  setCanvasOf(pic.ctx, { width: cv.width, height: cv.height, fps: want.fps }, { width: want.width, height: want.height });
  return pic.ctx;
}

/** The extra picture's canvas goes once its stream has ended. */
function dropExtraPicture(key) {
  const pic = st.pics.get(key);
  if (!pic) return;
  try {
    pic.nest?.remove();
  } catch {
    /* gone */
  }
  try {
    pic.scene?.release();
  } catch {
    /* gone */
  }
  try {
    pic.ctx?.destroy();
  } catch {
    /* gone */
  }
  st.pics.delete(key);
}

/** ffmpeg.exe can't be used on this PC (blocked or removed by antivirus, say): every stream from now on uses the
 *  built-in bridge, and the app remembers it if the engine restarts. The log says what gave it away. */
function useBuiltInBridge(why) {
  if (st.bridge === "js") return;
  st.bridge = "js";
  log("relay", "error", `ffmpeg.exe can't be used on this PC (${why || "unknown"}): streams use the built-in bridge from now on`);
  emit("bridge", { kind: "js" });
}

async function startStream({ url, kbps, audioKbps = 160, prefer, width, height, fps, reconnect = false, canvas: which, bridgeRetry = false }) {
  const canvas = canvasOf(which);
  const held = st.outs.get(canvas);
  if (held && !reconnect) {
    // A stream whose link already closed but was never cleared (its stop failed part way) isn't live: clear it, so this
    // Go Live works instead of failing with "Already live" until the app restarts.
    if (!held.link?.closed) throw new Error("Already live");
    log("output", "error", "cleared a stream that had already ended");
    stopOutput(true, held);
    st.outs.delete(canvas);
  }
  if (canvas === "vertical" && !st.vctx) throw new Error("The vertical picture isn't set up");
  if (isExtraPicture(canvas) && !st.plan) throw new Error("The picture isn't set up");
  if (!reconnect) {
    st.silentRetries.delete(canvas);
    st.streamArgs.set(canvas, { kbps, audioKbps, prefer, width, height, fps });
  }
  // Nothing came out even on a fresh link: Studio's reconnects now fail, so it ends the stream and says so.
  else if ((st.silentRetries.get(canvas) ?? 0) > SILENT_RETRY_LIMIT) throw new Error("Engine output failed: no video");
  const osn = st.osn;
  let enc = pickEncoder(osn.VideoEncoderFactory.types(), { prefer, failed: st.failedEncoders });
  if (!enc) throw new Error("No video encoder is available on this PC.");
  const extra = isExtraPicture(canvas);
  const plan = canvas === "vertical" ? st.vplan : st.plan;
  const cv = plan?.canvas ?? (canvas === "vertical" ? { width: 1080, height: 1920, fps: 30 } : NO_CANVAS);
  // The stream's own size (a 1440p canvas can stream 1080p); OBS scales it on the GPU. Not while recording: the
  // recording's picture can't change size mid-file (OBS too keeps one output size while anything records), so the
  // stream goes out at the size the recording has.
  const keepSize = canvas === "main" && keepsCanvas();
  let ctx = canvas === "vertical" ? st.vctx : st.ctx;
  let size;
  let outFps = cv.fps;
  if (extra) {
    // A second picture (Kick beside a higher YouTube encode, LinkedIn at 30 fps): its own encode, and its own
    // canvas only when the size or frame rate differs from the main mix.
    const want = pictureWant({ width, height, fps }, mainMix());
    ctx = sharesMainMix(mainMix(), want) ? st.ctx : extraContext(canvas, want);
    size = { width: want.width, height: want.height };
    outFps = want.fps;
  } else {
    if (!keepSize && width && height && (width !== cv.width || height !== cv.height)) setCanvasOf(ctx, cv, { width, height });
    size = keepSize ? (st.mainOut ?? cv) : { width: width ?? cv.width, height: height ?? cv.height };
  }
  const link = new RelayLink({ ffmpeg: path.join(st.dir, "ffmpeg.exe"), url, kbps, bridge: st.bridge, log, busy: (on) => emit(on ? "busy" : "idle", on ? { why: "bridge" } : {}) });
  const out = { canvas, link, info: encoderInfo(enc.id), kbps, url, stopping: false, streaming: null, encoder: null, service: null, startedAt: Date.now(), preparing: true };
  st.outs.set(canvas, out);
  link.on("relay", (msg) => emitFor(canvas, "relay", msg));
  link.on("stats", (s) => (out.linkStats = s));
  link.on("closed", (info) => {
    const unusable = ffmpegUnusable(link);
    if (unusable) useBuiltInBridge(link.closedWhy);
    stopOutput(false, out);
    if (st.outs.get(canvas) === out) {
      st.outs.delete(canvas);
      // Back to the canvas's own size (a stream may have been scaled down); with a recording running, once it ends.
      if (plan && canvas === "main" && keepsCanvas()) st.restoreCanvas = true;
      else if (plan && canvas === "main") {
        st.restoreCanvas = false;
        setCanvasOf(ctx, plan.canvas);
      } else if (plan && canvas === "vertical") {
        setCanvasOf(ctx, plan.canvas);
      }
      if (extra) dropExtraPicture(canvas);
    }
    // A start that failed because ffmpeg.exe can't run starts again on the built-in bridge (below): Studio hears
    // nothing. A live stream OBS couldn't get to ffmpeg.exe closes as usual, and Studio's reconnect goes out on the
    // built-in bridge.
    if (unusable && out.preparing) return;
    emitFor(canvas, "closed", info);
  });
  link.on("open", () => {
    try {
      out.streaming.start();
      emitFor(canvas, "open", { encoder: out.info, bridge: link.bridge });
      startClips(out);
      out.openAt = Date.now();
      out.silentTimer = setTimeout(() => checkSilentOutput(out), SILENT_OUTPUT_MS);
    } catch (e) {
      log("output", "error", e?.message ?? e);
      link.shut(4500, "The engine couldn't start the stream", "output:start");
    }
  });
  try {
    // A GPU encoder that won't open (busy, or its driver refuses) is skipped for the next one, as OBS falls back.
    for (;;) {
      out.encoder = osn.VideoEncoderFactory.create(enc.id, canvas === "main" ? "wl-video" : `wl-video-${canvas}`, encoderSettings(enc.id, { kbps }));
      if (!out.encoder.lastError) break;
      const why = out.encoder.lastError;
      releaseEncoder(out.encoder);
      out.encoder = null;
      encoderFailed(canvas, enc.id, `couldn't open: ${why}`);
      const next = pickEncoder(osn.VideoEncoderFactory.types(), { failed: st.failedEncoders });
      if (!next) throw new Error(`${enc.id}: ${why}`);
      enc = next;
      out.info = encoderInfo(enc.id);
    }
    // One sound for both pictures: the engine mixes once.
    ensureAudioTrack(audioKbps);
    const s = osn.AdvancedStreamingFactory.create();
    s.video = ctx;
    s.videoEncoder = out.encoder;
    s.audioTrack = 1;
    s.enforceServiceBitrate = false;
    s.enableTwitchVOD = false;
    out.service = osn.ServiceFactory.create("rtmp_custom", canvas === "main" ? "wl-local" : `wl-local-${canvas}`, { server: "rtmp://127.0.0.1:1/live", key: "x", use_auth: false, bwtest: false });
    s.service = out.service;
    const delay = osn.DelayFactory.create();
    delay.enabled = false;
    s.delay = delay;
    const rc = osn.ReconnectFactory.create();
    rc.enabled = true;
    rc.retryDelay = 1;
    rc.maxRetries = 5;
    s.reconnect = rc;
    const net = osn.NetworkFactory.create();
    net.bindIP = "default";
    // No dynamic bitrate. On a congested upload it changes the encoder's bitrate mid-stream, and a hardware encoder
    // can stop for good right after a change: in four failed streams on Dec 16 (Intel Arc, QuickSync), the encoder put
    // out no more frames after the last change, the stream sat at 0 kbps, and stopping it froze the engine ("The app's
    // engine froze"). OBS's developers advise it off for streams that drop to 0 kbps. OBS drops frames properly
    // instead, and the relay link still eases off the upload (relay.js).
    net.enableDynamicBitrate = false;
    net.enableOptimizations = false;
    net.enableLowLatency = false;
    s.network = net;
    s.signalHandler = (sig) => onSignal(out, sig);
    out.streaming = s;
    // The local listener first, so OBS has somewhere to publish; then the relay. OBS starts on the relay's "open".
    await link.prepare();
    out.preparing = false;
    if (st.outs.get(canvas) !== out || out.stopping || !out.service) throw new Error("The stream was stopped while starting");
    out.service.update({ server: link.rtmp.server, key: link.rtmp.key, use_auth: false, bwtest: false });
    emitFor(canvas, "format", { encoder: out.info, kbps, width: size.width, height: size.height, fps: outFps });
    link.connect();
    return { encoder: out.info };
  } catch (e) {
    out.preparing = false;
    link.shut(4500, "The engine couldn't start the stream", "output:start");
    stopOutput(true, out);
    if (st.outs.get(canvas) === out) st.outs.delete(canvas);
    if (extra) dropExtraPicture(canvas);
    // ffmpeg.exe couldn't run (it never got going): the same start again, once, on the built-in bridge.
    if (!bridgeRetry && ffmpegUnusable(link)) {
      useBuiltInBridge(link.closedWhy);
      return startStream({ url, kbps, audioKbps, prefer, width, height, fps, reconnect, canvas: which, bridgeRetry: true });
    }
    throw e;
  }
}

/** Frames OBS's output has sent so far (0 when it never got going; null when OBS can't say). */
function sentFrames(out) {
  try {
    const n = Number(out.streaming?.totalFrames);
    return Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}

function onSignal(out, sig) {
  emitFor(out.canvas, "output", { signal: sig?.signal, code: sig?.code, error: sig?.error ? String(sig.error).slice(0, 300) : "" });
  // OBS couldn't reach the local ffmpeg and is retrying: a silent output is then not the encoder's fault.
  if (sig?.signal === "reconnect") out.reconnecting = true;
  if (sig?.signal !== "stop" || out.stopping) return;
  const code = Number(sig.code) || 0;
  const frames = sentFrames(out);
  // Every stop Studio didn't ask for, with OBS's code: the only record of why a stream ended (app-events.log).
  log("output", "error", `stopped code=${code} frames=${frames ?? "?"} encoder=${out.info.id} ${sig.error ?? ""}`);
  // The encoder failed (a busy or outdated GPU encoder, or one that never started: OBS's -4 before a single frame):
  // the next start uses the next one, like OBS falls back. An unknown frame count counts as sent, so a doubt never
  // takes a working encoder away.
  if (encoderFault(code, frames ?? 1)) encoderFailed(out.canvas, out.info.id, `failed (${code}) ${sig.error ?? ""}`, code === -65);
  // OBS gave up on the local publish: close the relay link so Studio reconnects with a fresh token (as it does for
  // the browser encoder); the relay holds the platforms meanwhile.
  out.link.shut(4500, "Engine output stopped", Number.isInteger(sig.code) && Math.abs(sig.code) < 10_000 ? `obs:${sig.code}` : undefined);
}

/** This session's starts and reconnects skip the encoder from now on, and Studio hears which one failed. */
function encoderFailed(canvas, id, detail, outdatedDriver = false) {
  if (!st.failedEncoders.includes(id)) st.failedEncoders.push(id);
  log("encoder", "error", `${id} ${detail}`.slice(0, 500));
  emitFor(canvas, "encoder-failed", { encoder: encoderInfo(id), outdatedDriver });
}

function releaseEncoder(encoder) {
  try {
    encoder?.release();
  } catch {
    /* gone */
  }
}

/**
 * The stream is open but nothing came out of OBS. A GPU encoder that opened and then produced nothing is skipped (the
 * reconnect Studio makes after the close uses the next one); either way a fresh link tries again.
 */
function checkSilentOutput(out) {
  out.silentTimer = null;
  if (out.stopping || out.link.closed || st.outs.get(out.canvas) !== out) return;
  let framesSent = 0;
  try {
    framesSent = Number(out.streaming?.totalFrames) || 0;
  } catch {
    /* engine going down */
  }
  const verdict = silentOutputVerdict({ received: out.link.received, hardware: out.info.hardware, reconnecting: !!out.reconnecting, framesSent });
  if (!verdict) {
    st.silentRetries.delete(out.canvas);
    if (out.link.firstByteAt && out.openAt) log("output", "info", `first video ${out.link.firstByteAt - out.openAt} ms after the relay opened (${out.info.id})`);
    return;
  }
  if (verdict === "retry") st.silentRetries.set(out.canvas, (st.silentRetries.get(out.canvas) ?? 0) + 1);
  if (verdict === "next-encoder") encoderFailed(out.canvas, out.info.id, `sent no video in ${SILENT_OUTPUT_MS / 1000} s`);
  else log("output", "error", `no video in ${SILENT_OUTPUT_MS / 1000} s (${out.info.id}, OBS sent ${framesSent} frames${out.reconnecting ? ", OBS reconnecting" : ""})`);
  out.link.shut(4500, "Engine output stopped", "output:silent");
}

function stopOutput(force, out) {
  if (!out) return;
  if (out.silentTimer) clearTimeout(out.silentTimer);
  out.silentTimer = null;
  // Clip runs on this stream's encoder: it goes first, before that encoder is released.
  if (st.clip?.out === out) stopClips("The stream ended, so the clip couldn't be saved.");
  out.stopping = true;
  try {
    out.streaming?.stop(force);
  } catch {
    /* already stopped */
  }
  const osn = st.osn;
  try {
    if (out.streaming) osn.AdvancedStreamingFactory.destroy(out.streaming);
  } catch {
    /* gone */
  }
  try {
    if (out.service) osn.ServiceFactory.destroy(out.service);
  } catch {
    /* gone */
  }
  try {
    out.encoder?.release();
  } catch {
    /* gone */
  }
  out.streaming = out.service = out.encoder = null;
}

function stopStream({ canvas } = {}) {
  const out = st.outs.get(canvasOf(canvas));
  if (!out) return { ok: true };
  // The streamer ended it: a silence now says nothing about the encoder.
  if (out.silentTimer) clearTimeout(out.silentTimer);
  out.silentTimer = null;
  out.link.end(); // the relay ends each platform cleanly; "closed" follows and stops the output
  return { ok: true };
}

async function reconnectStream({ url, canvas: which }) {
  const canvas = canvasOf(which);
  const prev = st.outs.get(canvas);
  // The stream as Studio started it (bitrate, size, encoder pick): a reconnect after a close finds no output left.
  const args = st.streamArgs.get(canvas) ?? { kbps: prev ? prev.kbps : 6000 };
  if (prev) {
    prev.link.removeAllListeners("closed");
    prev.link.shut(4000, "reconnecting", "reconnect");
    stopOutput(false, prev);
    st.outs.delete(canvas);
  }
  return startStream({ ...args, url, reconnect: true, canvas });
}

/* ---------------- Record and Clip (recording.js) ---------------- */

/** Track 1, the sound the stream and a recording share (made by whichever starts first). */
function ensureAudioTrack(kbps = 160) {
  if (st.audioTrack) return;
  st.audioTrack = st.osn.AudioTrackFactory.create(Math.max(64, Math.min(320, kbps)), "wl-stream");
  st.osn.AudioTrackFactory.setAtIndex(st.audioTrack, 1);
}

function recordingsDir() {
  if (!st.recordings) throw new Error("There's no folder to save recordings to.");
  mkdirSync(st.recordings, { recursive: true });
  return st.recordings;
}

const recSeconds = (rec) => Math.max(0, Math.round((Date.now() - rec.startedAt) / 1000));
/** The file OBS last wrote, as a normal path: OBS can give "C:/Users/.../x.mp4", and Studio and the app get the system's form. */
function lastFileOf(o) {
  try {
    const f = String(o?.lastFile?.() ?? "");
    return f ? path.normalize(f) : "";
  } catch {
    return "";
  }
}

/**
 * Record: the main picture to an MP4 on its own encoder. Resolves { ok, encoder, startedAt } once OBS says it started.
 * Already recording (Studio reloaded mid-recording): the same, with `already`, so Studio shows it and can stop it.
 */
function startRecording() {
  const cur = st.rec;
  if (cur?.stopping) throw new Error("The last recording is still being saved.");
  if (cur?.startPromise && cur.started) return cur.startPromise;
  if (cur) return { ok: true, already: true, encoder: cur.info, startedAt: cur.startedAt };
  if (!st.plan) throw new Error("There's nothing to record yet.");
  const osn = st.osn;
  const dir = recordingsDir();
  const enc = pickEncoder(osn.VideoEncoderFactory.types(), { failed: [...st.failedEncoders, ...st.recFailedEncoders] });
  if (!enc) throw new Error("No video encoder is available on this PC.");
  ensureAudioTrack();
  // Its bitrate from the size the picture is recorded at (the stream's size, if a live stream scaled it down).
  const cv = st.plan.canvas;
  const kbps = recordingKbps({ width: st.mainOut?.width ?? cv.width, height: st.mainOut?.height ?? cv.height, fps: cv.fps });
  const encoder = osn.VideoEncoderFactory.create(enc.id, "wl-record-video", encoderSettings(enc.id, { kbps }));
  if (encoder.lastError) {
    const why = encoder.lastError;
    try {
      encoder.release();
    } catch {
      /* gone */
    }
    throw new Error(why);
  }
  const out = osn.AdvancedRecordingFactory.create();
  out.path = dir;
  out.format = RECORDING_FORMAT;
  out.muxerSettings = RECORDING_MUXER;
  out.fileFormat = RECORDING_NAME;
  out.overwrite = false;
  out.noSpace = false;
  out.video = st.ctx;
  out.mixer = 1; // track 1: the stream's sound
  out.useStreamEncoders = false;
  out.videoEncoder = encoder;
  const rec = { out, encoder, info: encoderInfo(enc.id), startedAt: Date.now(), started: null, startPromise: null, stopped: null, stopping: false, stopPromise: null };
  st.rec = rec;
  rec.startPromise = new Promise((resolve, reject) => {
    const t = setTimeout(() => {
      rec.started = null;
      dropRecording(rec, true);
      reject(new Error("The recording didn't start. Try again."));
    }, 10_000);
    rec.started = (err) => {
      clearTimeout(t);
      if (err) reject(err);
      else resolve({ ok: true, encoder: rec.info, startedAt: rec.startedAt });
    };
    out.signalHandler = (sig) => onRecordingSignal(rec, sig);
    try {
      out.start();
    } catch (e) {
      clearTimeout(t);
      rec.started = null;
      dropRecording(rec, true);
      reject(e);
    }
  });
  return rec.startPromise;
}

function onRecordingSignal(rec, sig) {
  // A late signal from a recording that's already finished (or gave up starting) changes nothing.
  if (rec.dropped) return;
  const s = sig?.signal;
  if (s === "start") {
    rec.startedAt = Date.now();
    const f = rec.started;
    rec.started = null;
    f?.(null);
    emit("recording", { state: "started", encoder: rec.info, startedAt: rec.startedAt });
    return;
  }
  if (s !== "stop") return;
  const code = Number(sig?.code ?? 0);
  const error = code !== 0 ? recordingError(sig) : "";
  if (error) log("recording", "error", `stopped (${code}) ${sig?.error ?? ""}`);
  // The encoder failed (a busy or outdated GPU encoder): the next recording uses the next one, like OBS falls back.
  if ((code === -8 || code === -65) && !st.recFailedEncoders.includes(rec.info.id)) st.recFailedEncoders.push(rec.info.id);
  const result = { state: "stopped", file: lastFileOf(rec.out), seconds: recSeconds(rec), ...(error ? { error } : {}) };
  const startWait = rec.started;
  rec.started = null;
  startWait?.(new Error(error || "The recording didn't start."));
  const stopWait = rec.stopped;
  rec.stopped = null;
  dropRecording(rec, false);
  stopWait?.(result);
  if (!startWait) emit("recording", result);
}

/** Stop recording: resolves with { state: "stopped", file, seconds } once OBS has finished the file. */
function stopRecording() {
  const rec = st.rec;
  if (!rec) {
    // Nothing recording here (the engine restarted after a crash): Studio still hears a stop, so it never waits on one.
    const none = { state: "stopped", file: "", seconds: 0 };
    emit("recording", none);
    return Promise.resolve(none);
  }
  if (rec.stopPromise) return rec.stopPromise;
  rec.stopping = true;
  rec.stopPromise = new Promise((resolve) => {
    // OBS never answered: stop it hard, and say what's there.
    const t = setTimeout(() => {
      rec.stopped = null;
      try {
        rec.out.stop(true);
      } catch {
        /* already stopped */
      }
      const result = { state: "stopped", file: lastFileOf(rec.out), seconds: recSeconds(rec), error: "The recording took too long to finish. What was recorded is saved." };
      dropRecording(rec, false);
      emit("recording", result);
      resolve(result);
    }, 20_000);
    rec.stopped = (r) => {
      clearTimeout(t);
      resolve(r);
    };
    try {
      rec.out.stop();
    } catch (e) {
      clearTimeout(t);
      rec.stopped = null;
      const result = { state: "stopped", file: lastFileOf(rec.out), seconds: recSeconds(rec), error: String(e?.message ?? e).slice(0, 200) };
      dropRecording(rec, false);
      emit("recording", result);
      resolve(result);
    }
  });
  return rec.stopPromise;
}

function dropRecording(rec, force) {
  if (rec.dropped) return;
  rec.dropped = true;
  if (st.rec === rec) st.rec = null;
  if (force) {
    try {
      rec.out.stop(true);
    } catch {
      /* not running */
    }
  }
  try {
    st.osn.AdvancedRecordingFactory.destroy(rec.out);
  } catch {
    /* gone */
  }
  try {
    rec.encoder.release();
  } catch {
    /* gone */
  }
  restoreCanvas();
}

/** A recording or a replay buffer is encoding the picture: its size can't change under it. */
const keepsCanvas = () => !!st.rec || !!st.clip?.own;
/** An extra picture encoding the main mix: that mix can't change size under it. */
const extraSharesMain = () => [...st.outs.keys()].some((k) => isExtraPicture(k) && !st.pics.has(k));
/** A stream that ended mid-recording left the canvas at the stream's size: back to its own size once nothing needs it. */
function restoreCanvas() {
  if (!st.restoreCanvas || keepsCanvas() || st.outs.has("main") || extraSharesMain()) return;
  st.restoreCanvas = false;
  if (st.plan) setCanvas(st.plan.canvas);
}

/**
 * Clip is off. Its replay buffer runs on the stream's encoder, and when the link to the relay dropped mid-stream,
 * tearing it down before the stream output had stopped hung OBS ("Timed out waiting for output stop before release"):
 * the engine froze, Studio never heard "closed", and it kept showing LIVE with nothing going out (Speeeedy1, five
 * times from 9 to 14 Dec 2026, each on AdvancedReplayBuffer::Destroy). Off until that teardown is made safe;
 * preload's capabilities.clips is false meanwhile, so Studio shows no Clip button. The switch is CLIPS_ON in recording.js.
 */

/**
 * Clip: OBS's replay buffer on the main stream's encoder, from the moment it's live. A recording that's never started
 * hands the replay buffer that encoder (obs-studio-node takes a replay buffer's encoder from a recording).
 */
function startClips(out) {
  if (!CLIPS_ON || out.canvas !== "main" || st.clip || !st.recordings || !out.streaming) return;
  const osn = st.osn;
  let holder = null;
  let rb = null;
  try {
    const dir = recordingsDir();
    holder = osn.AdvancedRecordingFactory.create();
    holder.path = dir;
    holder.format = RECORDING_FORMAT;
    holder.video = st.ctx;
    holder.mixer = 1;
    holder.useStreamEncoders = true;
    holder.streaming = out.streaming;
    rb = osn.AdvancedReplayBufferFactory.create();
    rb.path = dir;
    rb.format = RECORDING_FORMAT;
    rb.fileFormat = CLIP_NAME;
    rb.prefix = "";
    rb.suffix = "";
    rb.overwrite = false;
    rb.noSpace = false;
    rb.video = st.ctx;
    rb.duration = CLIP_SECONDS;
    rb.mixer = 1;
    rb.usesStream = true;
    rb.streaming = out.streaming;
    rb.recording = holder;
    const clip = { rb, holder, out, running: false, saving: null };
    rb.signalHandler = (sig) => onClipSignal(clip, sig);
    st.clip = clip;
    rb.start();
  } catch (e) {
    log("clips", "error", e?.message ?? e);
    if (st.clip) stopClips();
    else {
      try {
        if (rb) osn.AdvancedReplayBufferFactory.destroy(rb);
        if (holder) osn.AdvancedRecordingFactory.destroy(holder);
      } catch {
        /* gone */
      }
    }
  }
}

function onClipSignal(clip, sig) {
  const s = sig?.signal;
  if (s === "start") {
    clip.running = true;
    clip.started?.(null);
    if (st.clip === clip) emit("clips", { ready: true, seconds: clip.seconds ?? CLIP_SECONDS, ...(clip.own ? { replay: true } : {}) });
    return;
  }
  if (s === "wrote") {
    const w = clip.saving;
    clip.saving = null;
    w?.resolve({ ok: true, file: lastFileOf(clip.rb), seconds: clip.seconds ?? CLIP_SECONDS });
    return;
  }
  if (s === "writing_error") {
    const w = clip.saving;
    clip.saving = null;
    w?.reject(new Error(sig?.error ? `The clip couldn't be saved: ${String(sig.error).slice(0, 200)}` : "The clip couldn't be saved."));
    return;
  }
  if (s === "stop") {
    clip.running = false;
    if (Number(sig?.code ?? 0) !== 0) log("clips", "error", `replay buffer stopped (${sig.code}) ${sig.error ?? ""}`);
    if (clip.own) {
      // The encoder failed (a busy GPU): the next one uses the next encoder, as Record does.
      if ([-8, -65].includes(Number(sig?.code)) && !st.recFailedEncoders.includes(clip.info.id)) st.recFailedEncoders.push(clip.info.id);
      if (clip.started) clip.started(new Error("The replay buffer couldn't start on this PC."));
      // OBS stopped it on its own (a full disk, a failed encoder): the same way out.
      else if (!clip.stopPromise) void stopReplay();
      clip.stopped?.();
      return;
    }
    const w = clip.saving;
    clip.saving = null;
    w?.reject(new Error("The clip couldn't be saved."));
    if (st.clip === clip) stopClips();
  }
}

/**
 * The replay buffer, as in OBS: turned on and off by the streamer, live or not, on an encoder of its own (like Record).
 * What broke Clip was sharing the stream's encoder: taking the buffer down while the stream's output was still
 * stopping hung OBS. This one shares nothing with a stream, a stream ending never touches it, and OBS's objects are only
 * let go after OBS says the buffer has stopped (never while it's running, and never at all if OBS doesn't answer).
 */
function replay({ op, seconds } = {}) {
  if (op === "stop") return stopReplay();
  if (op !== "start") return replayStatus();
  const cur = st.clip;
  if (cur?.own) return cur.startPromise ?? replayStatus();
  if (cur) throw new Error("Clips are already on.");
  if (!st.plan) throw new Error("There's nothing to replay yet.");
  const osn = st.osn;
  const dir = recordingsDir();
  const enc = pickEncoder(osn.VideoEncoderFactory.types(), { failed: [...st.failedEncoders, ...st.recFailedEncoders] });
  if (!enc) throw new Error("No video encoder is available on this PC.");
  ensureAudioTrack();
  const cv = st.plan.canvas;
  const kbps = recordingKbps({ width: st.mainOut?.width ?? cv.width, height: st.mainOut?.height ?? cv.height, fps: cv.fps });
  const encoder = osn.VideoEncoderFactory.create(enc.id, `wl-replay-video-${Date.now()}`, encoderSettings(enc.id, { kbps }));
  if (encoder.lastError) {
    const why = encoder.lastError;
    try {
      encoder.release();
    } catch {
      /* gone */
    }
    throw new Error(why);
  }
  const holder = osn.AdvancedRecordingFactory.create();
  holder.path = dir;
  holder.format = RECORDING_FORMAT;
  holder.video = st.ctx;
  holder.mixer = 1;
  holder.useStreamEncoders = false;
  holder.videoEncoder = encoder;
  const rb = osn.AdvancedReplayBufferFactory.create();
  rb.path = dir;
  rb.format = RECORDING_FORMAT;
  rb.fileFormat = CLIP_NAME;
  rb.prefix = "";
  rb.suffix = "";
  rb.overwrite = false;
  rb.noSpace = false;
  rb.video = st.ctx;
  rb.duration = replaySeconds(seconds);
  rb.mixer = 1;
  rb.usesStream = false;
  rb.recording = holder;
  const clip = { rb, holder, encoder, own: true, seconds: rb.duration, info: encoderInfo(enc.id), out: null, running: false, saving: null, started: null, stopped: null, stopPromise: null, startPromise: null };
  st.clip = clip;
  clip.startPromise = new Promise((resolve, reject) => {
    const t = setTimeout(() => clip.started?.(new Error("The replay buffer didn't start. Try again.")), 10_000);
    clip.started = (err) => {
      clearTimeout(t);
      clip.started = clip.startPromise = null;
      if (!err) return resolve(replayStatus());
      reject(err);
      if (st.clip === clip) void stopReplay();
    };
  });
  const starting = clip.startPromise;
  rb.signalHandler = (sig) => onClipSignal(clip, sig);
  try {
    rb.start();
  } catch (e) {
    clip.started?.(e instanceof Error ? e : new Error(String(e)));
  }
  return starting;
}

const replayStatus = () => ({ on: !!st.clip?.own && st.clip.running, seconds: st.clip?.own ? st.clip.seconds : 0 });

/** Turns the replay buffer off. Resolves once OBS has stopped it (or hasn't answered in 10 s). */
function stopReplay() {
  const clip = st.clip;
  if (!clip?.own) return Promise.resolve(replayStatus());
  if (clip.stopPromise) return clip.stopPromise;
  clip.stopPromise = new Promise((resolve) => {
    let done = false;
    const end = (answered) => {
      if (done) return;
      done = true;
      clearTimeout(t);
      if (st.clip === clip) st.clip = null;
      const w = clip.saving;
      clip.saving = null;
      w?.reject(new Error("The replay buffer was turned off."));
      if (answered) {
        // On the next turn: OBS is still inside its own signal here.
        setImmediate(() => {
          for (const f of [() => st.osn.AdvancedReplayBufferFactory.destroy(clip.rb), () => st.osn.AdvancedRecordingFactory.destroy(clip.holder), () => clip.encoder.release()]) {
            try {
              f();
            } catch {
              /* gone */
            }
          }
        });
      } else log("clips", "error", "OBS didn't say the replay buffer stopped: left as it is");
      emit("clips", { ready: false });
      restoreCanvas();
      resolve(replayStatus());
    };
    const t = setTimeout(() => end(false), 10_000);
    clip.stopped = () => end(true);
    try {
      clip.rb.stop();
    } catch {
      end(true);
    }
  });
  return clip.stopPromise;
}

/** Save the last CLIP_SECONDS: resolves with { ok, file, seconds } once the file is written. */
function saveClip() {
  const clip = st.clip;
  if (!clip || !clip.running) throw new Error("Turn on the replay buffer first.");
  if (clip.saving) return clip.saving.promise;
  let resolve;
  let reject;
  const promise = new Promise((a, b) => {
    resolve = a;
    reject = b;
  });
  // OBS says "wrote" once the file is written. Should that signal not come, the replay buffer's last file changing to
  // a new file on disk says the same (OBS only gives it once the file is finished).
  const before = lastFileOf(clip.rb);
  const poll = setInterval(() => {
    const file = lastFileOf(clip.rb);
    if (file && file !== before && existsSync(file)) clip.saving?.resolve({ ok: true, file, seconds: clip.seconds ?? CLIP_SECONDS });
  }, 1000);
  const t = setTimeout(() => {
    clearInterval(poll);
    if (clip.saving?.promise === promise) clip.saving = null;
    reject(new Error("The clip took too long to save. Try again."));
  }, 15_000);
  const done = () => {
    clearTimeout(t);
    clearInterval(poll);
    if (clip.saving?.promise === promise) clip.saving = null;
  };
  clip.saving = {
    promise,
    resolve: (v) => {
      done();
      resolve(v);
    },
    reject: (e) => {
      done();
      reject(e);
    },
  };
  try {
    clip.rb.save();
  } catch (e) {
    const w = clip.saving;
    clip.saving = null;
    w.reject(e);
  }
  return promise;
}

function stopClips(why = "The clip couldn't be saved.") {
  const clip = st.clip;
  if (!clip) return;
  st.clip = null;
  try {
    clip.rb.stop(true);
  } catch {
    /* not running */
  }
  try {
    st.osn.AdvancedReplayBufferFactory.destroy(clip.rb);
  } catch {
    /* gone */
  }
  try {
    st.osn.AdvancedRecordingFactory.destroy(clip.holder);
  } catch {
    /* gone */
  }
  const w = clip.saving;
  clip.saving = null;
  w?.reject(new Error(why));
  emit("clips", { ready: false });
}

/* ---------------- stats ---------------- */

/**
 * Above Normal while a stream or a recording runs, OBS's default (Normal) otherwise (priority.js). Asked once per
 * change: a refusal is logged and not retried until the next change.
 */
function syncProcessPriority(osn) {
  if (typeof osn.NodeObs.SetProcessPriority !== "function") return;
  const want = processPriorityFor({ streaming: st.outs.size > 0, recording: keepsCanvas() });
  if (st.processAsked === want) return;
  st.processAsked = want;
  try {
    osn.NodeObs.SetProcessPriority(want);
    publishPriority({ ...st.priority, process: want });
  } catch (e) {
    log("priority", "error", `process ${want}: ${e?.message ?? e}`);
  }
}

function statsTick() {
  const osn = st.osn;
  if (!osn) return;
  syncProcessPriority(osn);
  try {
    const common = {
      cpu: Math.round(osn.Global.cpuPercentage * 10) / 10,
      fps: Math.round(osn.Global.currentFrameRate * 10) / 10,
      renderMs: Math.round(osn.Global.averageFrameRenderTime * 100) / 100,
      laggedFrames: osn.Global.laggedFrames,
    };
    const live = (out, ctx) =>
      out?.streaming
        ? {
            live: true,
            skippedFrames: ctx?.skippedFrames ?? 0,
            encodedFrames: ctx?.encodedFrames ?? 0,
            encoder: out.info,
            droppedFrames: out.streaming.droppedFrames,
            totalFrames: out.streaming.totalFrames,
            kbps: Math.round(out.streaming.kbitsPerSec),
            targetKbps: out.kbps,
            uploadKbps: out.linkStats?.uploadKbps ?? 0,
            bufferedMs: out.linkStats?.bufferedMs ?? 0,
            congested: !!out.linkStats?.paused,
            secs: Math.round((Date.now() - out.startedAt) / 1000),
          }
        : { live: false, skippedFrames: ctx?.skippedFrames ?? 0, encodedFrames: ctx?.encodedFrames ?? 0 };
    emit("stats", { ...common, ...live(st.outs.get("main"), st.ctx), priority: st.priority });
    const v = st.outs.get("vertical");
    if (v) emitFor("vertical", "stats", { ...common, ...live(v, st.vctx), priority: st.priority });
    for (const [key, pic] of st.pics) {
      const extra = st.outs.get(key);
      if (extra) emitFor(key, "stats", { ...common, ...live(extra, pic.ctx), priority: st.priority });
    }
    for (const [key, extra] of st.outs) {
      if (isExtraPicture(key) && extra && !st.pics.has(key)) emitFor(key, "stats", { ...common, ...live(extra, st.ctx), priority: st.priority });
    }
  } catch {
    /* engine going down */
  }
}

/* ---------------- messages ---------------- */

const need = (fn) => (args) => {
  if (!st.osn) throw new Error("The engine isn't running");
  return fn(args);
};

/**
 * What the engine has built, for the smoke test (not one of Studio's calls: the app's client never sends it): each
 * picture's items and where they are, and, with `shots`, screenshots of both canvases in this PC's temp folder.
 */
async function describe({ shots = false } = {}) {
  const one = (it) => {
    const i = it.item;
    const g = (k) => {
      try {
        return i[k];
      } catch {
        return null;
      }
    };
    return { layer: it.layer.id, source: it.layer.source, visible: g("visible"), position: g("position"), scale: g("scale"), crop: g("crop"), boundsType: g("boundsType"), bounds: g("bounds"), size: [it.input?.width, it.input?.height] };
  };
  const out = {
    main: [...st.items.values()].map(one),
    vertical: [...st.vitems.values()].map(one),
    programs: [...st.progs].map(([id, p]) => ({ id, size: [p.scene.source?.width, p.scene.source?.height], items: [...p.items.values()].map(one) })),
    circles: [...st.circles].map(([key, c]) => ({ key, id: c.id, items: [...c.items.values()].map(one) })),
    selection: st.selBox ? { on: st.selBox.on, frame: st.selBox.last ? JSON.parse(st.selBox.last) : null } : null,
    vselection: st.vselBox ? { on: st.vselBox.on, frame: st.vselBox.last ? JSON.parse(st.vselBox.last) : null } : null,
    nest: st.vnest ? one({ item: st.vnest, layer: { id: "vnest", source: "wl-vertical" }, input: st.vscene?.source }) : null,
    canvases: [st.ctx?.canvasId ?? null, st.vctx?.canvasId ?? null],
    displays: Object.fromEntries(st.displays),
    browser: { later: st.browser.later, loaded: st.browser.loaded, ok: st.browser.ok, filesMs: st.browser.warmMs },
  };
  if (shots) {
    const dir = path.join(os.tmpdir(), "wl-describe");
    mkdirSync(dir, { recursive: true });
    out.shots = {};
    for (const [name, ctx] of [["main", st.ctx], ["vertical", st.vctx]]) {
      if (!ctx) continue;
      try {
        const r = await Promise.race([st.osn.NodeObs.OBS_content_takeScreenshot(ctx, dir, `${name}-%CCYY`), new Promise((_, no) => setTimeout(() => no(new Error("no screenshot in 15 s")), 15_000))]);
        out.shots[name] = r?.path ?? null;
      } catch (e) {
        out.shots[name] = `failed: ${e?.message ?? e}`;
      }
    }
  }
  return out;
}

/** Bytes Studio sent for an image or video become a file in the engine's data folder before the scene is planned. */
function prepareScene(scene) {
  if (!scene || !Array.isArray(scene?.sources) || !st.mediaDir) return scene;
  let changed = false;
  const sources = scene.sources.map((s) => {
    if (!s || (s.kind !== "image" && s.kind !== "media") || s.file || (s.bytes == null && s.data == null)) return s;
    try {
      const next = materializeSource(s, st.mediaDir, (file, buf) => {
        mkdirSync(path.win32.dirname(file), { recursive: true });
        writeFileSync(file, buf);
      });
      if (next !== s) changed = true;
      return next;
    } catch (e) {
      log("source", "error", `file: ${e?.message ?? e}`);
      return s;
    }
  });
  return changed ? { ...scene, sources } : scene;
}

/**
 * OBS's mask filter needs a file: one per box shape (a circle for a square box, a pill for a longer one), shared by
 * every round layer of that shape. Large, so its edge stays sharp when it's stretched over a whole canvas
 * (circleLayer.js). A file already there is kept only when it's exactly this image: older versions wrote masks OBS
 * couldn't read, and a round layer drawn through one came out square. A new one is written beside it and moved into
 * place, so OBS never reads half a file.
 */
function roundMaskPath(aspect = 1) {
  const known = st.masks.get(aspect);
  if (known) return known;
  const dir = st.appData ? path.join(st.appData, "masks") : path.join(os.tmpdir(), "wl-masks");
  mkdirSync(dir, { recursive: true });
  const name = `round-${aspect.toFixed(2)}`;
  const png = roundMaskPng(aspect, 1024);
  let file = path.join(dir, `${name}.png`);
  if (!sameFile(file, png)) {
    const fresh = path.join(dir, `${name}-${process.pid}.png`);
    writeFileSync(fresh, png);
    try {
      renameSync(fresh, file);
    } catch (e) {
      // The old one can't be replaced right now (another program has it open): this run uses its own copy.
      log("source", "info", `circle mask: using ${path.basename(fresh)} (${e?.code ?? e?.message ?? e})`);
      file = fresh;
    }
  }
  st.masks.set(aspect, file);
  return file;
}

/** The file holds exactly these bytes (false when there's no file). */
function sameFile(file, buf) {
  try {
    return readFileSync(file).equals(buf);
  } catch {
    return false;
  }
}

function dropFilters(id, input) {
  const list = st.sourceFilters.get(id) ?? [];
  st.sourceFilters.delete(id);
  st.filterKey.delete(id);
  for (const f of list) {
    try {
      input?.removeFilter(f.f);
    } catch {
      /* source already gone */
    }
    try {
      f.f.release?.();
    } catch {
      /* gone */
    }
  }
}

/** A path a page asked for that isn't the streamer's own pick, when OBS itself lists it for that setting (a VST). */
function giveOffered(f, ask) {
  if (!ask?.length) return;
  for (const d of offered(describeProps(f.properties), ask)) f.update({ [d.key]: d.path });
}

/** Studio's chroma key and mask, then the streamer's own filters. Only the ones we added are touched; a moved slider
 *  changes the running filter instead of making it again (a VST would lose its window, a noise gate would pop). */
function applyFilters(id, input, filters) {
  const key = JSON.stringify(filters ?? []);
  if (st.filterKey.get(id) === key) return;
  const have = st.sourceFilters.get(id) ?? [];
  const same = have.length === (filters ?? []).length && have.every((h, i) => h.spec.name === filters[i].name && h.spec.obsId === filters[i].obsId);
  if (same && have.length) {
    have.forEach((h, i) => {
      const spec = filters[i];
      try {
        const before = JSON.stringify(h.spec.settings), after = JSON.stringify(spec.settings);
        if (before !== after) h.f.update({ ...spec.settings });
        if (JSON.stringify(h.spec.ask) !== JSON.stringify(spec.ask)) giveOffered(h.f, spec.ask);
        if ((h.spec.on !== false) !== (spec.on !== false)) h.f.enabled = spec.on !== false;
        h.spec = spec;
      } catch (e) {
        log("source", "error", `filter ${spec?.name}: ${e?.message ?? e}`);
      }
    });
    st.filterKey.set(id, key);
    return;
  }
  dropFilters(id, input);
  const made = [];
  for (const spec of filters ?? []) {
    try {
      const settings = { ...spec.settings };
      const f = st.osn.FilterFactory.create(spec.obsId, obsName(`${id}-${spec.name}`), settings);
      giveOffered(f, spec.ask);
      if (spec.on === false) f.enabled = false;
      input.addFilter(f);
      made.push({ spec, f });
    } catch (e) {
      log("source", "error", `filter ${spec?.name}: ${e?.message ?? e}`);
    }
  }
  st.sourceFilters.set(id, made);
  st.filterKey.set(id, key);
}

/** "m0" / "v1" from an overlay page URL, or null. */
function overlayPageOf(url) {
  try {
    const u = new URL(String(url ?? ""));
    const plane = u.searchParams.get("plane");
    if (!/^\d{1,2}$/.test(plane ?? "")) return null;
    return `${u.searchParams.get("canvas") === "v" ? "v" : "m"}${plane}`;
  } catch {
    return null;
  }
}

/** The stream's fps for this picture, so an overlay is never sampled faster than frames that actually go out. */
function streamFpsFor(page) {
  const plan = String(page).startsWith("v") ? st.vplan : st.plan;
  const n = Math.round(Number(plan?.canvas?.fps));
  return n >= 1 && n <= 60 ? n : 60;
}

function paceCap(page, fps) {
  return Math.max(1, Math.min(fps, streamFpsFor(page)));
}

/** The page's idle pace wins over the fps baked into the scene, until the page says it's animating again. */
function reapplyPace(plan, live) {
  const page = overlayPageOf(plan.settings?.url) ?? "";
  const asked = st.pace.get(page);
  if (!asked) return;
  const n = paceCap(page, asked);
  if (live.settings?.fps === n) return;
  try {
    live.update({ fps: n });
  } catch (e) {
    log("source", "error", `overlay fps: ${e?.message ?? e}`);
  }
}

function setOverlayPace({ page, fps }) {
  const n = Math.round(Number(fps));
  if (typeof page !== "string" || !/^[mv]\d{1,2}$/.test(page) || n < 1 || n > 60) return { ok: false };
  st.pace.set(page, n);
  const applied = paceCap(page, n);
  let updated = 0;
  for (const plan of [st.plan, st.vplan]) {
    if (!plan) continue;
    for (const [id, input] of plan.inputs) {
      if (input.kind !== "overlay" || overlayPageOf(input.settings?.url) !== page) continue;
      const live = st.inputs.get(id);
      if (!live || live.settings?.fps === applied) continue;
      try {
        live.update({ fps: applied });
        updated++;
      } catch (e) {
        log("source", "error", `overlay fps: ${e?.message ?? e}`);
      }
    }
  }
  return { ok: true, updated };
}

/** Smoke and unit tests. Not one of Studio's calls (the app's client never sends it). */
function debug(args) {
  if (args?.op === "parked") return { ids: [...st.parked.keys()], max: PARK_MAX, ms: PARK_MS };
  if (args?.op === "sweep") {
    parkSweep(Number.isFinite(args.now) ? args.now : Date.now());
    return { ids: [...st.parked.keys()] };
  }
  return { ok: false };
}

const HANDLERS = {
  init,
  shutdown,
  devices: need(devices),
  obsCatalog: need(obsCatalog),
  obsProps: need(obsProps),
  virtualCamera: need(virtualCamera),
  replay: need(replay),
  addPicked,
  setScene: need(setScene),
  setVerticalScene: need(setVerticalScene),
  setAudio: need(setAudio),
  preview: need(preview),
  outputWindow: need(outputWindow),
  startStream: need(startStream),
  stopStream: need(stopStream),
  reconnectStream: need(reconnectStream),
  startRecording: need(startRecording),
  stopRecording: need(stopRecording),
  saveClip: need(saveClip),
  setOverlayPace: need(setOverlayPace),
  describe: need(describe),
  debug: need(debug),
};

parent.on("message", async (e) => {
  const { id, type, args } = e.data ?? {};
  const fn = HANDLERS[type];
  if (!fn) return parent.postMessage({ id, ok: false, error: `Unknown engine call ${type}` });
  st.lastCallAt = Date.now();
  try {
    const result = await fn(args ?? {});
    parent.postMessage({ id, ok: true, result });
  } catch (err) {
    parent.postMessage({ id, ok: false, error: String(err?.message ?? err).slice(0, 500) });
  }
  st.lastCallAt = Date.now();
  if (type === "shutdown") setTimeout(() => process.exit(0), 200);
});

emit("hello", { pid: process.pid });
