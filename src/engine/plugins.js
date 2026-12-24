// The streamer's own OBS plugins: where they are, which are on, and what happened when OBS loaded them. A plugin is a
// program (a .dll) that runs inside the engine, so one only ever loads after the streamer turned it on in the app's own
// dialog (main.js), never because a page said so. One that takes the engine down while loading is turned off by itself.
// Files only (tested with a stand-in disk); loading is host.js.
import path from "node:path";

const win = path.win32;
/** OBS 28+ plugins folder: <name>/bin/64bit/<name>.dll with its data in <name>/data (obsproject.com/kb/plugins-guide). */
export const obsPluginsDir = (programData) => win.join(programData || "C:\\ProgramData", "obs-studio", "plugins");
/** The older place, inside OBS itself: obs-plugins/64bit/<name>.dll with data/obs-plugins/<name>. */
export const obsProgramDir = (programFiles) => win.join(programFiles || "C:\\Program Files", "obs-studio");

/** OBS's own modules, which the engine already has (or replaces): never offered as a plugin. */
const BUILT_IN = new Set([
  "aja", "aja-output-ui", "coreaudio-encoder", "decklink", "decklink-captions", "decklink-output-ui", "frontend-tools", "image-source", "nv-filters", "obs-amf-test",
  "obs-browser", "obs-ffmpeg", "obs-filters", "obs-nvenc", "obs-nvenc-test", "obs-outputs", "obs-qsv11", "obs-qsv-test", "obs-text", "obs-transitions", "obs-vst", "obs-webrtc", "obs-websocket",
  "obs-x264", "rtmp-services", "text-freetype2", "vlc-video", "win-capture", "win-dshow", "win-mf", "win-wasapi", "obs-ndi",
  "chrome_elf", "libcef", "libegl", "libglesv2", "vk_swiftshader", "vulkan-1", "d3dcompiler_47",
]);
const NAME = /^[\w][\w .+-]{0,79}$/;

/** Every plugin on this PC: [{ id, name, bin, data, from }]. `from`: "studio" (the app's own folder) or "obs". */
export function findPlugins({ readdirSync, existsSync }, { studioDir, programData, programFiles }) {
  const found = new Map();
  const names = (dir) => {
    try {
      return readdirSync(dir, { withFileTypes: true });
    } catch {
      return [];
    }
  };
  const add = (name, bin, data, from) => {
    const id = name.toLowerCase();
    if (found.has(id) || BUILT_IN.has(id) || !NAME.test(name) || !existsSync(bin)) return;
    found.set(id, { id, name, bin, data, from });
  };
  const modern = (root, from) => {
    for (const d of names(root)) if (d.isDirectory()) add(d.name, win.join(root, d.name, "bin", "64bit", `${d.name}.dll`), win.join(root, d.name, "data"), from);
  };
  const flat = (root, from) => {
    const bins = win.join(root, "obs-plugins", "64bit");
    for (const f of names(bins)) if (f.isFile() && /\.dll$/i.test(f.name)) add(f.name.slice(0, -4), win.join(bins, f.name), win.join(root, "data", "obs-plugins", f.name.slice(0, -4)), from);
  };
  if (studioDir) (modern(studioDir, "studio"), flat(studioDir, "studio"));
  modern(obsPluginsDir(programData), "obs");
  flat(obsProgramDir(programFiles), "obs");
  return [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** What the app remembers: { on: { id: bin }, bad: { id: why }, loading: id | null }. Anything else is dropped. */
export function cleanState(v) {
  const o = v && typeof v === "object" ? v : {};
  const map = (m) => Object.fromEntries(Object.entries(m && typeof m === "object" ? m : {}).filter(([k, x]) => typeof x === "string" && k.length <= 80).slice(0, 200));
  return { on: map(o.on), bad: map(o.bad), loading: typeof o.loading === "string" ? o.loading : null };
}

/** An engine that went down while a plugin was loading: that one is turned off, and says why. */
export function afterCrash(state) {
  if (!state.loading) return state;
  const id = state.loading;
  const { [id]: _gone, ...on } = state.on;
  return { on, bad: { ...state.bad, [id]: "It stopped the engine while loading, so it was turned off." }, loading: null };
}

/** The plugins to load: on, still where they were when the streamer turned them on. */
export const toLoad = (state, found) => found.filter((p) => state.on[p.id] === p.bin);

/** Why a plugin didn't load, in the streamer's words. */
export function loadError(message) {
  const m = String(message ?? "");
  if (/qt|frontend|126|specified module/i.test(m)) return "It needs OBS's own window, so it can't run in Studio.";
  if (/version|incompatible/i.test(m)) return "It was made for another version of OBS. Look for an update.";
  return "OBS couldn't load it. It may need a newer version, or OBS's own window.";
}
