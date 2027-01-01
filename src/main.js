import { app, BrowserWindow, desktopCapturer, dialog, globalShortcut, ipcMain, Menu, net, session, shell, webContents } from "electron";
import { autoUpdater } from "electron-updater";
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { BrowserSources } from "./browserSources.js";
import { captureKeyOk, findAgain, rememberPick } from "./captureMemory.js";
import { CHANNEL, OFFICIAL } from "./channel.js";
import { closeConfirmed, closeDecision, LIVE_CLOSE_DIALOG } from "./closeGuard.js";
import { EngineClient, engineAvailable, recordingsDir } from "./engine/client.js";
import { EARLY_IDLE_MS, idleEarly } from "./engine/early.js";
import { OverlayFeed } from "./engine/overlayFeed.js";
import { OutputWindow } from "./outputWindow.js";
import { insideFolder } from "./engine/recording.js";
import { dialogFilters, ObsExtras } from "./obsExtras.js";
import { memoryReportOf, parseObsProcessCsv, scopedObsMemory } from "./obsMemory.js";
import { watchQuiet } from "./studioPace.js";
import { STUDIO_SELECTION_CSS } from "./selectionChrome.js";
import { problemQuery, retryDelay, studioAnswered } from "./studioRetry.js";
import { AUTOPLAY_FREE, DATA_DIR, UA_FALLBACK } from "./names.js";
import { ObsReader } from "./obs.js";
import { kindOf, pickCaptureSource } from "./picker.js";
import { promptText } from "./prompt.js";
import { loadSettings, MAX_LOCAL_PAGES, saveSettings } from "./settings.js";
import { parseSignInReturn, signInLink } from "./signIn.js";
import { chromeIdentity, cleanStudioUrl, isBlank, MENU_ACTIONS, openTarget, originOf, STUDIO_CHOICES, trustedOrigins } from "./studio.js";
import { opensObs } from "./connectObs.js";
import { UpdateBanner } from "./updateBanner.js";
import { AppUpdates } from "./updates.js";
import { createAppLog } from "./appLog.js";
import { createHotkeys } from "./hotkeys.js";
import { StreamDeckBridge, streamDeckPort } from "./streamDeckBridge.js";
import { createStreamDeckHub } from "./streamDeckHub.js";

const DIST = __dirname;
const ICON = path.join(DIST, "icon.png");
const PAGE = (name) => path.join(DIST, "pages", name);
const PAGES_URL = pathToFileURL(path.join(DIST, "pages") + path.sep).href;
app.commandLine.appendSwitch("disable-background-timer-throttling");
app.commandLine.appendSwitch("disable-renderer-backgrounding");
app.commandLine.appendSwitch("disable-backgrounding-occluded-windows");
app.commandLine.appendSwitch("autoplay-policy", AUTOPLAY_FREE);
app.setAppUserModelId(CHANNEL.appId);
// The official app never runs with a debugger attached: started with a remote-debugging switch, it quits.
if (OFFICIAL && ["remote-debugging-port", "remote-debugging-pipe"].some((s) => app.commandLine.hasSwitch(s))) app.exit(0);
// And no window of it keeps DevTools open, whichever way they were opened (menu, shortcut, a page's own call).
if (OFFICIAL) app.on("web-contents-created", (_e, wc) => wc.on("devtools-opened", () => wc.closeDevTools()));
const settings = { studioUrl: "", bounds: null, maximized: false, localPages: [], capturePicks: {} };
let override = cleanStudioUrl(process.argv.find((a) => a.startsWith("--studio-url="))?.slice("--studio-url=".length));
const studioUrl = () => override ?? settings.studioUrl;
let trusted = new Set();
const refreshTrusted = () => trusted = trustedOrigins(studioUrl());
const isTrusted = (url) => {
  const o = url ? originOf(url) : null;
  return !!o && trusted.has(o);
};
let win = null;
/** The streamer already chose to end the live stream, so the close and the quit after it are not asked again. */
let closeOk = false;
/** A live-close dialog is already up. Another close or quit must not stack a second one. */
let asking = false;
/** Windows is shutting down, restarting, or logging off. A dialog here would hang the session. */
let sessionEnding = false;
let updates = null;
/** Title-bar update notice. Not part of the page and not an OBS source. */
let banner = null;
let sources;
const obs = new ObsReader();
/** app-events.log (appLog.js): why a stream ended when the engine only says "stopped". */
let appLogFn = null;
const appLog = (event, fields) => (appLogFn ??= createAppLog(app.getPath(DATA_DIR)))(event, { live: !!engine?.streaming, ...fields });
/** OBS's engine (libobs) for capture, encoding and streaming in the downloadable app: started at the app's launch
 *  (startEngineEarly), so it's up, or nearly, when Studio's page has loaded and asks for it. */
let engine = null;
/** The files the streamer picked for OBS sources, and their OBS plugins (obsExtras.js). */
let extrasStore = null;
const useExtras = () => extrasStore ??= new ObsExtras({ dir: app.getPath("userData"), engineDir: path.join(app.getPath("userData"), "engine") });
const useEngine = () => engine ??= new EngineClient({
  version: app.getVersion(),
  extras: () => useExtras().forEngine(),
  log: (stage, level, msg) => {
    if (stage === "priority") console.log(`[engine] ${msg}`);
    else if (level === "error") {
      console.error(`[engine] ${stage}: ${msg}`);
      appLog("engine-error", { stage, msg });
    }
  },
  onLive: (live) => updates?.setLive(live),
  onPreview: () => banner?.place(),
  // How long OBS's browser source took to get ready ({ step: "overlay-files" | "overlay-engine", ms, ... }).
  onStartup: (s) => appLog("engine-startup", s),
});
/**
 * OBS starts with the app instead of when Studio's page asks for it, so the page's load and OBS's start overlap and
 * the streamer's setup comes up sooner. Nobody using it within EARLY_IDLE_MS (signed out, say): it stops, and starts
 * again when Studio asks. The second copy of the app (which hands over to the first and quits) never starts one.
 */
function startEngineEarly() {
  if (!engineAvailable() || !app.hasSingleInstanceLock()) return;
  const client = useEngine();
  void client.warm().then((r) => appLog("engine-ready", { early: true, ...r }));
  setTimeout(() => {
    if (engine !== client || !idleEarly({ owner: client.owner, running: !!client.proc, streaming: client.streaming })) return;
    appLog("engine-idle-stop", {});
    void client.stop();
  }, EARLY_IDLE_MS).unref?.();
}
/** Studio's overlays for the engine's stream (overlayFeed.js): started on Studio's first call. */
let overlayFeed = null;
// The vertical picture's own window for TikTok LIVE Studio's Window capture (outputWindow.js).
const output = new OutputWindow({
  engine: () => useEngine(),
  icon: ICON,
  notify: (owner, open) => {
    if (owner && !owner.isDestroyed()) owner.send("engine:event", "output-window", { open });
  },
});
/** The Studio page the overlay pages answer (its side of their video connections). */
let overlayStudio = null;
const useOverlayFeed = () => overlayFeed ??= new OverlayFeed({
  log: (stage, level, msg) => { if (level === "error") console.error(`[engine] ${stage}: ${msg}`); },
  onPage: (m) => {
    // The overlay page's own pace. Studio doesn't need it; an older page never sends it.
    if (m?.type === "pace") {
      if (engine?.proc) void engine.call("setOverlayPace", { page: m.page, fps: m.fps }).catch(() => undefined);
      return;
    }
    if (overlayStudio && !overlayStudio.isDestroyed()) overlayStudio.send("engine:event", "overlay", m);
  }
});
let pendingAudio = null;
/** The next screen share's picker is for this capture of Studio's: what's picked is remembered (capture.next). */
let pendingCapture = null;
/** Global shortcuts Studio registered (the agent's talk key), and the page each one presses. */
const shortcuts = new Map();
const MAX_SHORTCUTS = 4;
const accelOk = (a) => typeof a === "string" && /^[\w+]{1,60}$/.test(a);
/** Studio names keys as the browser does (KeyboardEvent.code); Electron's accelerators call some of them otherwise. */
const KEY_NAMES = {
  Backquote: "`", Minus: "-", Equal: "=", BracketLeft: "[", BracketRight: "]", Backslash: "\\", Semicolon: ";", Quote: "'",
  Comma: ",", Period: ".", Slash: "/", ArrowUp: "Up", ArrowDown: "Down", ArrowLeft: "Left", ArrowRight: "Right",
  NumpadAdd: "numadd", NumpadSubtract: "numsub", NumpadMultiply: "nummult", NumpadDivide: "numdiv", NumpadDecimal: "numdec"
};
const electronAccel = (a) => a.split("+").map((k) => KEY_NAMES[k] ?? k.replace(/^Numpad(\d)$/, "num$1")).join("+");
function dropShortcuts(wc) {
  for (const [a, owner] of shortcuts) {
    if (owner !== wc) continue;
    globalShortcut.unregister(electronAccel(a));
    shortcuts.delete(a);
  }
}
/** Studio's hotkeys while another app is in front (hotkeys.js); the talk key above keeps its own way in. */
const hotkeys = createHotkeys({
  shortcut: globalShortcut,
  focused: () => BrowserWindow.getFocusedWindow() !== null,
  busy: (a) => [...shortcuts.keys()].some((k) => electronAccel(k) === a),
});
/** Stream Deck talks to a loopback HTTP bridge; Studio confirms each scene switch and control action. */
let streamDeckBridge = null;
const streamDeck = createStreamDeckHub({
  sendSwitch: (payload) => {
    if (!win || win.isDestroyed() || !isTrusted(win.webContents.getURL())) return false;
    win.webContents.send("desktop:scene-switch", payload);
    return true;
  },
  sendAction: (payload) => {
    if (!win || win.isDestroyed() || !isTrusted(win.webContents.getURL())) return false;
    win.webContents.send("desktop:control-action", payload);
    return true;
  },
});
const menuItems = new Map();
if (!app.requestSingleInstanceLock()) app.quit();
app.on("second-instance", (_e, argv) => {
  const link = signInLink(argv, SCHEME);
  if (link) return void signInReturn(link);
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.focus();
});
app.on("open-url", (e, url) => {
  e.preventDefault();
  signInReturn(url);
});
/**
 * Google sign-in finishes in the browser (whoslive.io's /auth/desktop with app=<scheme>), which hands the approval back
 * as <scheme>://auth?h=<handoff>&g=<grant>. Windows gives that link to this app; the trusted Studio page gets
 * { handoffId, grant } and claims its own sign-in with it. The grant is useless without the secret only that page holds.
 */
const SCHEME = CHANNEL.scheme;
let schemeReady = false;
function registerScheme() {
  try {
    schemeReady = app.isPackaged
      ? app.setAsDefaultProtocolClient(SCHEME)
      : process.defaultApp && process.argv[1]
        ? app.setAsDefaultProtocolClient(SCHEME, process.execPath, [path.resolve(process.argv[1])])
        : false;
  } catch {
    schemeReady = false;
  }
}
function signInReturn(link) {
  if (!win || win.isDestroyed()) return;
  if (win.isMinimized()) win.restore();
  win.focus();
  const r = parseSignInReturn(link, SCHEME);
  const wc = win.webContents;
  if (r && isTrusted(wc.getURL())) wc.send("desktop:signin-return", r);
}
const STUDIO_PERMISSIONS = new Set([
  "media",
  "display-capture",
  "clipboard-read",
  "clipboard-sanitized-write",
  "fullscreen",
  "notifications",
  "window-management",
  "speaker-selection",
  "fileSystem",
  "screen-wake-lock",
  // Connect OBS hands its request to the WhosLive plugin in the OBS on this PC.
  "loopback-network"
]);
function setUpSession() {
  const s = session.defaultSession;
  s.setPermissionRequestHandler((wc, permission, cb, details) => {
    const allowed = STUDIO_PERMISSIONS.has(permission) || (permission === "openExternal" && opensObs(details.externalURL));
    cb(allowed && isTrusted(details.requestingUrl || wc.getURL()));
  });
  s.setPermissionCheckHandler((wc, permission, origin) => STUDIO_PERMISSIONS.has(permission) && isTrusted(origin || wc?.getURL()));
  s.setDisplayMediaRequestHandler((req, cb) => {
    const deny = () => cb(null);
    void (async () => {
      if (!req.frame || !isTrusted(req.frame.url)) return deny();
      const owner = webContents.fromFrame(req.frame);
      const p = pendingAudio;
      pendingAudio = null;
      if (p && owner && p.owner === owner && Date.now() - p.at < 1e4) {
        const frame = sources.frameOf(owner, p.id);
        if (frame) return cb({ video: frame, audio: frame, enableLocalEcho: p.hear });
      }
      const pc = pendingCapture;
      pendingCapture = null;
      const remember = !!pc && !!owner && pc.owner === owner && Date.now() - pc.at < 1e4;
      const parent = owner && BrowserWindow.fromWebContents(owner) || win;
      const pick = await pickCaptureSource(parent, {
        audio: req.audioRequested,
        exclude: new Set(BrowserWindow.getAllWindows().map((w) => w.getMediaSourceId())),
        preload: path.join(DIST, "picker-preload.cjs"),
        page: PAGE("picker.html"),
        icon: ICON
      });
      if (!pick) return deny();
      // Studio asked for this to be remembered: the same screen or window comes back the next time it opens.
      if (remember) {
        settings.capturePicks = rememberPick(settings.capturePicks, pc.key, { id: pick.source.id, name: pick.source.name, audio: pick.audio }, Date.now());
        saveSettings(settings);
      }
      cb(pick.audio ? { video: pick.source, audio: "loopback" } : { video: pick.source });
    })().catch(deny);
  });
}
const pageKey = (p) => process.platform === "win32" ? path.resolve(p).toLowerCase() : path.resolve(p);
function localPageOk(url) {
  if (typeof url !== "string") return true;
  if (!/^file:/i.test(url.trim())) return true;
  try {
    return settings.localPages.includes(pageKey(fileURLToPath(url.trim())));
  } catch {
    return false;
  }
}
function sender(e) {
  if (!isTrusted(e.senderFrame?.url)) throw new Error("Not a Studio page");
  return e.sender;
}
function setUpBridge() {
  ipcMain.on("desktop:hello", (e) => {
    const ok = isTrusted(e.senderFrame?.url);
    e.returnValue = { trusted: ok, version: app.getVersion(), platform: process.platform, engine: engineAvailable(), signIn: ok && schemeReady ? SCHEME : null, streamDeck: ok };
  });
  ipcMain.handle("desktop:scenes-register", (e, data) => {
    const owner = sender(e);
    return streamDeck.registerScenes(owner, data ?? {});
  });
  ipcMain.handle("desktop:scenes-armed", (e, on) => {
    const owner = sender(e);
    if (on) streamDeck.armSwitch(owner);
    else streamDeck.disarmSwitch(owner);
    return true;
  });
  ipcMain.on("desktop:scene-switch-result", (e, payload) => {
    let owner;
    try {
      owner = sender(e);
    } catch {
      return;
    }
    streamDeck.confirmSwitch(owner, payload?.requestId, payload);
  });
  ipcMain.handle("desktop:controls-register", (e, data) => {
    const owner = sender(e);
    return streamDeck.registerControls(owner, data ?? {});
  });
  ipcMain.handle("desktop:controls-armed", (e, on) => {
    const owner = sender(e);
    if (on) streamDeck.armAction(owner);
    else streamDeck.disarmAction(owner);
    return true;
  });
  ipcMain.on("desktop:control-action-result", (e, payload) => {
    let owner;
    try {
      owner = sender(e);
    } catch {
      return;
    }
    streamDeck.confirmAction(owner, payload?.requestId, payload);
  });
  ipcMain.handle("bs:open", (e, o) => {
    const owner = sender(e);
    if (!localPageOk(o?.url)) throw new Error("A local page opens only after an OBS import brought it in");
    return { id: sources.open(owner, o ?? {}) };
  });
  // The native engine (src/engine): Studio's calls, from the trusted Studio page only. The preview's window handle
  // and its place in physical pixels come from here, never from the page.
  ipcMain.handle("engine:call", async (e, type, args) => {
    const owner = sender(e);
    if (!engineAvailable()) throw new Error("The engine isn't part of this install");
    // The output window's handle and size come from the app (engine:outputWindow), never from the page.
    if (type === "outputWindow") throw new Error("Not a Studio call");
    // What the streamer picked comes from the app's dialog (engine:pickPath), never from the page.
    if (type === "addPicked") throw new Error("Not a Studio call");
    const client = useEngine();
    client.setOwner(owner);
    const result = await client.call(String(type), type === "preview" ? client.previewArgs(owner, args ?? {}) : args ?? {});
    // An engine that started (again, after a crash): the open output window gets its picture back.
    if (type === "init" || type === "restart") output.place();
    return result;
  });
  // The vertical picture's own window, for TikTok LIVE Studio's Window capture: open (or bring forward), close, or
  // ask whether it's open. Trusted Studio page only. The "output-window" event says when it opens and closes.
  ipcMain.handle("engine:outputWindow", (e, o) => {
    const owner = sender(e);
    if (!engineAvailable()) throw new Error("The engine isn't part of this install");
    if (o?.query) return { open: output.isOpen() };
    if (o?.open === false) {
      output.close();
      return { open: false };
    }
    return output.open(owner);
  });
  // A file or folder for an OBS source or filter: the app's own dialog, and only what's picked there may be opened.
  ipcMain.handle("engine:pickPath", async (e, o) => {
    const owner = sender(e);
    if (!engineAvailable()) throw new Error("The engine isn't part of this install");
    const parent = BrowserWindow.fromWebContents(owner) ?? win;
    const folder = o?.folder === true, saveAs = o?.save === true && !folder;
    const opts = { filters: folder ? [] : dialogFilters(o?.filter) };
    const r = saveAs ? await dialog.showSaveDialog(parent, opts) : await dialog.showOpenDialog(parent, { ...opts, properties: [folder ? "openDirectory" : "openFile"] });
    const file = saveAs ? r.filePath : r.filePaths?.[0];
    if (r.canceled || !file) return null;
    const kept = useExtras().addPicked(file, folder);
    if (useEngine().proc) await useEngine().call("addPicked", { paths: [kept] });
    return { path: file };
  });
  // The streamer's OBS plugins. A plugin is a program that runs on this PC, so turning one on is always asked here.
  ipcMain.handle("engine:plugins", (e) => {
    sender(e);
    return engineAvailable() ? useExtras().list() : [];
  });
  ipcMain.handle("engine:pluginSet", async (e, id, on) => {
    const owner = sender(e);
    if (!engineAvailable()) throw new Error("The engine isn't part of this install");
    const p = useExtras().list().find((x) => x.id === id);
    if (!p) return { ok: false };
    if (useEngine().streaming) return { ok: false, live: true };
    if (on && !p.on) {
      const parent = BrowserWindow.fromWebContents(owner) ?? win;
      const r = await dialog.showMessageBox(parent, {
        type: "question", title: "WhosLive Studio", message: `Use the plugin "${p.name}" in Studio?`,
        detail: "Plugins are programs other people made, and they run on your PC. Only use ones you trust.\n\nStudio's preview restarts for a moment.",
        buttons: ["Use plugin", "Cancel"], defaultId: 0, cancelId: 1, noLink: true,
      });
      if (r.response !== 0) return { ok: false, cancelled: true };
    }
    // Asked while a stream started meanwhile: nothing restarts under it.
    if (useEngine().streaming) return { ok: false, live: true };
    if (!useExtras().set(id, !!on)) return { ok: false };
    appLog("plugin", { plugin: id, on: !!on });
    return { ok: true, restart: true };
  });
  ipcMain.handle("engine:pluginFolder", (e) => {
    sender(e);
    void shell.openPath(useExtras().folder());
    return true;
  });
  // Studio's overlays (chat, text, alerts, images...) for the engine's stream: where the overlay page connects, and
  // Studio's compositor messages for it. Trusted Studio page only.
  ipcMain.handle("engine:overlayEndpoint", (e) => {
    overlayStudio = sender(e);
    if (!engineAvailable()) throw new Error("The engine isn't part of this install");
    return useOverlayFeed().start(originOf(e.senderFrame?.url));
  });
  ipcMain.on("engine:overlay", (e, msg) => {
    if (!overlayFeed || !isTrusted(e.senderFrame?.url)) return;
    overlayFeed.post(msg);
  });
  // "Show in folder" for a recording or clip Record/Clip just saved: only a file in the recordings folder, never
  // anywhere else the page names.
  ipcMain.handle("engine:showFile", (e, file) => {
    sender(e);
    if (!insideFolder(file, recordingsDir()) || !existsSync(file)) return false;
    shell.showItemInFolder(path.resolve(file));
    return true;
  });
  ipcMain.handle("bs:update", (e, id, o) => {
    const owner = sender(e);
    if (o?.url !== void 0 && !localPageOk(o.url)) return false;
    return sources.update(owner, String(id), o ?? {});
  });
  ipcMain.handle("bs:reload", (e, id) => sources.reload(sender(e), String(id)));
  ipcMain.handle("bs:close", (e, id) => sources.close(sender(e), String(id)));
  ipcMain.handle("bs:audio", (e, id, o) => {
    const owner = sender(e);
    if (!sources.frameOf(owner, String(id))) return false;
    pendingAudio = { owner, id: String(id), at: Date.now(), hear: o?.hear === true };
    return true;
  });
  // Screen shares the app remembers: next(key) before Studio's share picker, restore(key) when Studio opens again.
  ipcMain.handle("capture:next", (e, key) => {
    const owner = sender(e);
    if (!captureKeyOk(key)) return false;
    pendingCapture = { owner, key, at: Date.now() };
    return true;
  });
  ipcMain.handle("capture:restore", async (e, key) => {
    sender(e);
    const pick = captureKeyOk(key) ? settings.capturePicks[key] : void 0;
    if (!pick) return null;
    const own = new Set(BrowserWindow.getAllWindows().map((w) => w.getMediaSourceId()));
    const list = await desktopCapturer.getSources({ types: [kindOf(pick.id)], thumbnailSize: { width: 0, height: 0 } }).then((all) => all.filter((s) => !own.has(s.id))).catch(() => []);
    const s = findAgain(pick, list);
    // System sound comes along on Windows only (as in the picker).
    return s ? { sourceId: s.id, audio: pick.audio && process.platform === "win32" } : null;
  });
  // The agent's talk key while another app (a game) has focus: one page per key, let go when that page reloads or closes.
  ipcMain.handle("shortcut:register", (e, accel) => {
    const owner = sender(e);
    if (!accelOk(accel)) return false;
    if (shortcuts.has(accel)) {
      globalShortcut.unregister(electronAccel(accel));
      shortcuts.delete(accel);
    } else if (shortcuts.size >= MAX_SHORTCUTS) return false;
    let ok = false;
    try {
      ok = globalShortcut.register(electronAccel(accel), () => {
        if (!owner.isDestroyed()) owner.send("shortcut:press", accel);
      });
    } catch {
      /* not a key Electron knows */
    }
    if (ok) shortcuts.set(accel, owner);
    return ok;
  });
  ipcMain.handle("shortcut:unregister", (e, accel) => {
    const owner = sender(e);
    if (shortcuts.get(accel) !== owner) return false;
    globalShortcut.unregister(electronAccel(accel));
    shortcuts.delete(accel);
    return true;
  });
  ipcMain.handle("hotkeys:set", (e, keys) => hotkeys.set(sender(e), keys));
  ipcMain.handle("desktop:memory", (e) => (sender(e), memoryReport()));
  ipcMain.handle("obs:list", (e) => (sender(e), obs.collections()));
  ipcMain.handle("obs:read", async (e, file2) => {
    sender(e);
    const r = await obs.read(String(file2));
    const pages = (r?.files ?? []).filter((f) => /\.html?$/i.test(f)).map(pageKey);
    if (pages.length) {
      settings.localPages = [...new Set([...settings.localPages, ...pages])].slice(-MAX_LOCAL_PAGES);
      saveSettings(settings);
    }
    return r;
  });
  ipcMain.handle("obs:file", (e, p) => (sender(e), obs.file(String(p))));
  ipcMain.on("desktop:open-external", (e, url) => {
    try {
      sender(e);
    } catch {
      return;
    }
    if (typeof url === "string" && /^https?:\/\//i.test(url)) void shell.openExternal(url);
  });
  ipcMain.on("desktop:menu-items", (e, actions) => {
    let wc;
    try {
      wc = sender(e);
    } catch {
      return;
    }
    const known = Array.isArray(actions) ? actions.filter((a) => typeof a === "string" && a in MENU_ACTIONS) : [];
    menuItems.set(wc, [...new Set(known)]);
    buildMenu();
  });
  ipcMain.on("app:choose-studio", (e) => {
    if (e.senderFrame?.url.startsWith(PAGES_URL)) void chooseStudio();
  });
}
/**
 * Studio's page couldn't open (no answer, or the site said 404 or 5xx, say while a new version is being published).
 * The problem page shows, and the app keeps checking on its own (2 s, 4 s, 8 s, then every 15 s) and puts Studio back
 * the moment the site answers (studioRetry.js). A stream keeps going meanwhile: the engine streams, not the page.
 */
const studioRetry = { timer: null, attempt: 0 };
function showProblem(code, url) {
  if (!win || win.isDestroyed()) return;
  const live = !!engine?.streaming;
  appLog("studio-unavailable", { code, live, attempt: studioRetry.attempt });
  void win.loadFile(PAGE("offline.html"), { query: problemQuery(code, url, live) });
  retryStudioLater();
}
function retryStudioLater() {
  clearTimeout(studioRetry.timer);
  studioRetry.timer = setTimeout(() => void retryStudio(), retryDelay(studioRetry.attempt++));
}
/** Studio opened: no more checks, and the next problem starts from the shortest wait. */
function studioOpened() {
  clearTimeout(studioRetry.timer);
  studioRetry.timer = null;
  studioRetry.attempt = 0;
}
const onProblemPage = () => !!win && !win.isDestroyed() && win.webContents.getURL().startsWith(PAGES_URL);
async function retryStudio() {
  // Only while the problem page is up: Try again, or another address, may already have taken over.
  if (!onProblemPage()) return;
  const url = studioUrl();
  let status = 0;
  try {
    const probe = new URL(url);
    probe.searchParams.set("wlcheck", String(Date.now()));
    status = (await net.fetch(probe.toString(), { method: "GET", signal: AbortSignal.timeout(10_000) })).status;
  } catch {
    /* no answer yet */
  }
  if (!onProblemPage()) return;
  if (!studioAnswered(status)) return retryStudioLater();
  appLog("studio-back", { live: !!engine?.streaming, attempt: studioRetry.attempt });
  void win.loadURL(url).catch(() => void 0);
}
let lastGone = 0;
/** Studio's address with why its page went (gone=reason&code=exit code), read once by Studio for its crash count. */
function withGone(url, d) {
  try {
    const u = new URL(url);
    u.searchParams.set("gone", String(d?.reason ?? "unknown").slice(0, 32));
    if (Number.isFinite(d?.exitCode)) u.searchParams.set("code", String(d.exitCode));
    return u.toString();
  } catch {
    return url;
  }
}
/** Memory of the app's own processes, and on Windows of the OBS this app started (not another OBS the creator has open). */
async function memoryReport() {
  const metrics = app.getAppMetrics();
  const procs = metrics.map((m) => ({
    type: m.type,
    name: m.name ?? m.serviceName ?? null,
    mb: Math.round((m.memory?.privateBytes ?? m.memory?.workingSetSize ?? 0) / 1024),
    cpu: Math.round((m.cpu?.percentCPUUsage ?? 0) * 10) / 10
  }));
  const roots = metrics.map((m) => m.pid);
  if (engine?.proc?.pid) roots.push(engine.proc.pid);
  let obs = { obs64: 0, browserPages: 0, browserPageCount: 0 };
  if (process.platform === "win32") {
    try {
      const { execFile } = await import("node:child_process");
      const script = "Get-CimInstance Win32_Process -Filter \"Name = 'obs64.exe' OR Name = 'obs-browser-page.exe'\" | Select-Object Name,ProcessId,ParentProcessId,WorkingSetSize | ConvertTo-Csv -NoTypeInformation";
      const out = await new Promise((res, rej) => execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { windowsHide: true, timeout: 4000 }, (err, so) => (err ? rej(err) : res(String(so ?? "")))));
      obs = scopedObsMemory(parseObsProcessCsv(out), roots);
    } catch {
      /* not available: report the app's own processes only, never every obs64 on the PC */
    }
  }
  return memoryReportOf(procs, obs, engine?.priority);
}
function watch(wc) {
  wc.setWindowOpenHandler(({ url }) => {
    const where = openTarget(url, trusted);
    if (where === "app")
      return {
        action: "allow",
        overrideBrowserWindowOptions: {
          autoHideMenuBar: true,
          backgroundColor: "#05070f",
          icon: ICON,
          webPreferences: { backgroundThrottling: false }
        }
      };
    if (where === "browser") void shell.openExternal(url);
    return { action: "deny" };
  });
  wc.on("did-create-window", (child) => {
    watch(child.webContents);
    child.setMenuBarVisibility(false);
    // Studio's pop-outs: its own address, or a blank window Studio itself fills.
    watchQuiet(child, () => {
      const at = child.webContents.getURL();
      return isTrusted(at) || (isBlank(at) && !wc.isDestroyed() && isTrusted(wc.getURL()));
    });
  });
  wc.on("will-prevent-unload", (e) => {
    const bw = BrowserWindow.fromWebContents(wc) ?? void 0;
    const r = dialog.showMessageBoxSync(bw, {
      type: "warning",
      buttons: ["Close anyway", "Stay"],
      defaultId: 1,
      cancelId: 1,
      title: "WhosLive Studio",
      message: "Studio is still busy",
      detail: "You may be live or recording. Closing now stops it."
    });
    appLog("busy-dialog", { answer: r === 0 ? "close-anyway" : "stay", url: wc.getURL() });
    if (r === 0) e.preventDefault();
  });
  wc.on("destroyed", () => {
    sources.closeAllFor(wc);
    dropShortcuts(wc);
    hotkeys.drop(wc);
    streamDeck.drop(wc);
    if (menuItems.delete(wc)) buildMenu();
  });
  wc.on("did-start-navigation", (d) => {
    if (!d.isMainFrame || d.isSameDocument) return;
    sources.closeAllFor(wc);
    dropShortcuts(wc);
    hotkeys.drop(wc);
    streamDeck.drop(wc);
    if (menuItems.delete(wc)) buildMenu();
  });
}
function createWindow() {
  const b = settings.bounds;
  win = new BrowserWindow({
    ...b ? { x: b.x, y: b.y, width: b.width, height: b.height } : { width: 1600, height: 950 },
    minWidth: 1024,
    minHeight: 640,
    show: false,
    title: "WhosLive Studio",
    backgroundColor: "#070b12",
    icon: ICON,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(DIST, "preload.cjs"),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      backgroundThrottling: false,
      spellcheck: true
    }
  });
  if (settings.maximized) win.maximize();
  win.once("ready-to-show", () => win?.show());
  const wc = win.webContents;
  // Behind a game, Studio's page holds its moving background and looping animations still (studioPace.js).
  watchQuiet(win, () => isTrusted(wc.getURL()));
  watch(wc);
  // OBS's preview draws the selection box itself; the page's own box would be a second border around it.
  wc.on("dom-ready", () => {
    if (isTrusted(wc.getURL())) void wc.insertCSS(STUDIO_SELECTION_CSS).catch(() => void 0);
  });
  wc.on("did-fail-load", (_e, code, _desc, url, isMain) => {
    if (isMain && code !== -3 && isTrusted(url)) showProblem(0, studioUrl());
  });
  wc.on("did-navigate", (_e, url, status) => {
    if (!isTrusted(url)) return;
    if (status >= 400) showProblem(status, studioUrl());
    else studioOpened();
  });
  wc.on("render-process-gone", (_e, d) => {
    appLog("page-gone", { reason: d.reason, exitCode: d.exitCode });
    if (d.reason === "clean-exit") return;
    // Never a blocking dialog here: showMessageBoxSync froze the whole app (and with it the engine's calls) until
    // someone answered. Studio comes straight back on its own; it learns why from the address, so the crash is
    // counted (reason: "oom", "crashed", "killed"...). Only a second crash within two minutes asks what to do.
    const now = Date.now();
    const again = now - lastGone < 120_000;
    lastGone = now;
    const back = () => void win?.loadURL(withGone(studioUrl(), d)).catch(() => void 0);
    if (!again) return back();
    void dialog.showMessageBox(win, {
      type: "error",
      buttons: ["Reload Studio", "Quit"],
      defaultId: 0,
      title: "WhosLive Studio",
      message: "Studio stopped again",
      detail: `(${d.reason}) Your stream engine keeps running while Studio reloads.`
    }).then(({ response }) => {
      appLog("page-gone-dialog", { answer: response === 0 ? "reload" : "quit" });
      response === 0 ? back() : app.quit();
    });
  });
  // Shutdown and logoff emit session-end and then kill the process. Never prevent that, or the session hangs.
  win.on("session-end", () => {
    sessionEnding = true;
  });
  win.on("close", (e) => {
    appLog("window-close", { focused: !!win?.isFocused(), minimized: !!win?.isMinimized() });
    if (!sessionEnding && closeDecision({ live: !!engine?.streaming, confirmed: closeOk, restarting: !!updates?.restarting }) === "ask") {
      e.preventDefault();
      if (asking || !win || win.isDestroyed()) return;
      asking = true;
      if (win.isMinimized()) win.restore();
      win.focus();
      void dialog.showMessageBox(win, LIVE_CLOSE_DIALOG).then(({ response }) => {
        asking = false;
        const answer = closeConfirmed(response) ? "end" : "keep";
        appLog("live-close-dialog", { answer, via: "window" });
        if (answer !== "end" || !win || win.isDestroyed()) return;
        closeOk = true;
        win.close();
      }).catch(() => {
        asking = false;
      });
      return;
    }
    if (!win) return;
    settings.maximized = win.isMaximized();
    settings.bounds = win.getNormalBounds();
    saveSettings(settings);
  });
  win.on("unresponsive", () => appLog("window-unresponsive"));
  win.on("responsive", () => appLog("window-responsive"));
  wc.on("console-message", (e) => {
    if (e.level === "error") appLog("page-error", { message: e.message, source: `${e.sourceId}:${e.lineNumber}` });
  });
  win.on("closed", () => {
    banner?.destroy();
    banner = null;
    win = null;
    for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.destroy();
  });
  void win.loadURL(studioUrl()).catch(() => void 0);
  mountUpdateNotice();
}
/** The download / restart notice. Owned by Studio's window, so it follows it and closes with it. */
function mountUpdateNotice() {
  banner?.destroy();
  banner = null;
  if (!updates || !win || win.isDestroyed()) return;
  banner = new UpdateBanner(win, {
    preload: path.join(DIST, "update-preload.cjs"),
    page: PAGE("update.html"),
    previews: () => engine?.previewRects() ?? [],
    onRestart: () => void updates?.restartNow(),
    onLater: () => {
      updates?.later();
      if (win && !win.isDestroyed()) win.focus();
    },
  });
  banner.render(updates.banner());
}
function useStudio(url) {
  settings.studioUrl = url;
  override = null;
  saveSettings(settings);
  refreshTrusted();
  buildMenu();
  if (win) void win.loadURL(studioUrl()).catch(() => void 0);
}
async function chooseStudio() {
  const url = await promptText(win, {
    title: "Open another Studio",
    label: "Studio address",
    value: studioUrl(),
    placeholder: "https://\u2026",
    ok: "Open",
    check: (v) => cleanStudioUrl(v) ? null : "Type a full address that starts with https://",
    preload: path.join(DIST, "prompt-preload.cjs"),
    page: PAGE("prompt.html"),
    icon: ICON
  });
  const clean = url ? cleanStudioUrl(url) : null;
  if (clean) useStudio(clean);
}
function menuActions() {
  return win && !win.isDestroyed() && menuItems.get(win.webContents) || [];
}
function runMenuAction(action) {
  const wc = win && !win.isDestroyed() ? win.webContents : null;
  if (wc && menuItems.get(wc)?.includes(action)) wc.send("desktop:menu", action);
}
const hostOf = (url) => {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
};
/** The GPL's "Appropriate Legal Notices": copyright, no warranty, the license and where to read it and get the source. */
async function showAbout() {
  const { response } = await dialog.showMessageBox(win && !win.isDestroyed() ? win : undefined, {
    type: "info",
    title: `About ${CHANNEL.productName}`,
    message: `${CHANNEL.productName} ${app.getVersion()}`,
    detail: [
      `Copyright (C) 2026 WhosLive, Inc.`,
      "",
      "This program is free software: you can redistribute it and/or modify it under the terms of the GNU General Public License as published by the Free Software Foundation, either version 3 of the License, or (at your option) any later version.",
      "",
      "This program is distributed in the hope that it will be useful, but WITHOUT ANY WARRANTY; without even the implied warranty of MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the GNU General Public License for more details.",
      "",
      "It includes OBS's engine, FFmpeg and other components under their own licenses. The WhosLive name and logo are trademarks of WhosLive, Inc.",
    ].join("\n"),
    buttons: ["OK", "License", "Third-party licenses", "Source code"],
    defaultId: 0,
    cancelId: 0,
  });
  if (response === 1) void shell.openPath(path.join(installDir(), app.isPackaged ? "LICENSE.txt" : "LICENSE"));
  if (response === 2) void shell.openPath(path.join(installDir(), "LICENSES", "THIRD-PARTY-NOTICES.txt"));
  if (response === 3) void shell.openExternal(sourceUrl());
}

/** This build's release, which carries its source: v<version> for the official app, the fixed "dev" release for Beta. */
function sourceUrl() {
  const v = app.getVersion();
  return `https://github.com/WhosLive0707/whoslive-studio-desktop/releases/tag/${v.includes("-dev.") ? "dev" : `v${v}`}`;
}

/** Where LICENSE.txt and LICENSES/ are: next to the exe once installed, the repo when run with `npm start`. */
function installDir() {
  return app.isPackaged ? path.dirname(process.execPath) : app.getAppPath();
}

function buildMenu() {
  const current = studioUrl();
  const actions = menuActions();
  const template = [
    ...process.platform === "darwin" ? [{ role: "appMenu" }] : [],
    {
      label: "Studio",
      submenu: [
        ...STUDIO_CHOICES.map(
          (c) => ({ label: c.label, type: "radio", checked: c.url === current, click: () => useStudio(c.url) })
        ),
        ...STUDIO_CHOICES.some((c) => c.url === current) ? [] : [{ label: hostOf(current), type: "radio", checked: true }],
        { label: "Other address\u2026", click: () => void chooseStudio() },
        ...actions.length ? [
          { type: "separator" },
          ...actions.map((a) => ({ label: MENU_ACTIONS[a] ?? a, click: () => runMenuAction(a) }))
        ] : [],
        { type: "separator" },
        { label: "Reload Studio", accelerator: "CmdOrCtrl+R", click: () => win?.webContents.reload() },
        { label: "Open Studio in your browser", click: () => void shell.openExternal(current) },
        { type: "separator" },
        { role: "quit" }
      ]
    },
    { role: "editMenu" },
    {
      label: "View",
      submenu: [
        { role: "resetZoom" },
        { role: "zoomIn" },
        { role: "zoomOut" },
        { type: "separator" },
        { role: "togglefullscreen" },
        ...OFFICIAL ? [] : [{ type: "separator" }, { role: "toggleDevTools", accelerator: "CmdOrCtrl+Shift+I" }]
      ]
    },
    {
      label: "Help",
      submenu: [
        { label: `${CHANNEL.productName} ${app.getVersion()}`, enabled: false },
        { label: `About ${CHANNEL.productName}`, click: () => void showAbout() },
        ...updates ? [{ label: updates.menuLabel(), click: () => updates?.menuClick() }] : [],
        { label: "whoslive.io", click: () => void shell.openExternal("https://whoslive.io/") },
        { type: "separator" },
        { label: "Open-source licenses", click: () => void shell.openPath(path.join(installDir(), "LICENSES", "THIRD-PARTY-NOTICES.txt")) },
        { label: "Source code", click: () => void shell.openExternal(sourceUrl()) }
      ]
    }
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}
app.whenReady().then(() => {
  Object.assign(settings, loadSettings());
  refreshTrusted();
  sources = new BrowserSources();
  app[UA_FALLBACK] = chromeIdentity(app[UA_FALLBACK] ?? "");
  setUpSession();
  registerScheme();
  setUpBridge();
  streamDeckBridge = new StreamDeckBridge({
    dataDir: app.getPath("userData"),
    port: streamDeckPort(CHANNEL.appId),
    log: (event, fields) => {
      if (event === "streamdeck-listen") console.log(`[streamdeck] listening on 127.0.0.1:${fields.port}`);
      else console.error(`[streamdeck] ${event}`, fields ?? {});
      appLog(event, fields);
    },
    getScenes: () => streamDeck.snapshotScenes(),
    getControls: () => streamDeck.snapshotControls(),
    switchScene: (id) => streamDeck.switchScene(id),
    runAction: (action) => streamDeck.runAction(action),
    openRecordings: async () => {
      try {
        const folder = recordingsDir();
        mkdirSync(folder, { recursive: true });
        const error = await shell.openPath(folder);
        if (error) {
          appLog("streamdeck-open-recordings", { error, folder });
          return { status: 500, body: { ok: false, error } };
        }
        return { status: 200, body: { ok: true, folder } };
      } catch (err) {
        const error = String(err?.message ?? err);
        appLog("streamdeck-open-recordings", { error });
        return { status: 500, body: { ok: false, error } };
      }
    },
  });
  void streamDeckBridge.start();
  if (app.isPackaged || process.env.WL_UPDATES_TEST) {
    if (!app.isPackaged) autoUpdater.forceDevUpdateConfig = true;
    updates = new AppUpdates({
      updater: autoUpdater,
      version: app.getVersion(),
      ask: (w, o) => w && !w.isDestroyed() ? dialog.showMessageBox(w, o) : dialog.showMessageBox(o),
      // The notice is not one of the windows a restart closes, or "Stay" on the busy dialog would dismiss it.
      windows: () => BrowserWindow.getAllWindows().filter((w) => w !== banner?.window),
      main: () => win,
      changed: () => {
        buildMenu();
        banner?.render(updates?.banner() ?? null);
      },
      beforeInstall: engineGone
    });
    updates.start();
  }
  buildMenu();
  createWindow();
  startEngineEarly();
  app.on("activate", () => {
    if (!win) createWindow();
  });
});
/**
 * OBS's engine runs from the install folder (resources\obs-studio-node\obs64.exe). Quitting without waiting for it left
 * it running, and an update's installer can't replace files it holds ("cannot be closed", "Failed to uninstall old
 * application files"). So quitting, and installing an update, wait for it to exit first (killed after 4 s).
 */
const ENGINE_QUIT_MS = 4000;
/** The engine gone, or 2 s past its kill: quitting never hangs on it. */
const engineGone = () => engine?.proc ? Promise.race([engine.stop(ENGINE_QUIT_MS), new Promise((r) => setTimeout(r, ENGINE_QUIT_MS + 2000))]) : Promise.resolve();
let engineDown = false;
app.on("child-process-gone", (_e, d) => appLog("process-gone", { type: d.type, reason: d.reason, exitCode: d.exitCode, name: d.name }));
// Quit from the menu, Cmd/Ctrl+Q, or app.quit() (a tray Quit included) arrives here. While live, ask the same
// question as the window's close button. Shutdown and logoff do not emit before-quit; session-end allows those.
app.on("before-quit", (e) => {
  appLog("before-quit", { engineDown });
  if (!sessionEnding && closeDecision({ live: !!engine?.streaming, confirmed: closeOk, restarting: !!updates?.restarting }) === "ask") {
    e.preventDefault();
    if (asking) return;
    asking = true;
    const parent = win && !win.isDestroyed() ? win : null;
    if (parent?.isMinimized()) parent.restore();
    parent?.focus();
    const pending = parent ? dialog.showMessageBox(parent, LIVE_CLOSE_DIALOG) : dialog.showMessageBox(LIVE_CLOSE_DIALOG);
    void pending.then(({ response }) => {
      asking = false;
      const answer = closeConfirmed(response) ? "end" : "keep";
      appLog("live-close-dialog", { answer, via: "quit" });
      if (answer !== "end") return;
      closeOk = true;
      app.quit();
    }).catch(() => {
      asking = false;
    });
    return;
  }
  // Quitting for real now: the TikTok output window closes without asking (its X still asks).
  output.letClose();
  if (engineDown || !engine?.proc) return;
  e.preventDefault();
  engineDown = true;
  void engineGone().finally(() => app.quit());
});
// One window losing focus as another of the app's gets it comes as two events: look once both have.
for (const name of ["browser-window-focus", "browser-window-blur"]) app.on(name, () => setTimeout(() => hotkeys.sync(), 0));
app.on("will-quit", () => {
  globalShortcut.unregisterAll();
  void streamDeckBridge?.stop();
  void engine?.stop();
  overlayFeed?.stop();
});
app.on("window-all-closed", () => {
  appLog("all-windows-closed", { restarting: !!updates?.restarting });
  if (updates?.restarting) return updates.install();
  if (process.platform !== "darwin") app.quit();
});
