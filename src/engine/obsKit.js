// Everything OBS itself has, for Studio: its sources, filters and transitions (its own and a plugin's), with their
// settings described so Studio can draw them. OBS describes each one's settings; nothing here lists them by hand, so a
// new plugin's work the day it's added. Pure (tested without OBS).
//
// What a page may ask for is still limited: never a source Studio has its own way for (a screen, a camera, a web page),
// and never a file or network path the streamer didn't pick in the app's own dialog, or that OBS didn't offer itself.

const str = (v, max = 400) => (typeof v === "string" ? v.slice(0, max) : "");
export const OBS_ID = /^[A-Za-z0-9_.-]{1,80}$/;
const FILTER_ID = /^[A-Za-z0-9_-]{1,40}$/;
/** Filters on one source: more than anyone uses, few enough that a broken save can't stall OBS. */
export const MAX_FILTERS = 24;
const MAX_JSON = 200_000;

/** Sources Studio adds its own way (native-engine.md, "Scene"), and OBS's own plumbing. */
const OWN = new Set([
  "monitor_capture", "window_capture", "game_capture", "dshow_input", "wasapi_input_capture", "wasapi_output_capture",
  "wasapi_process_output_capture", "image_source", "ffmpeg_source", "browser_source", "scene", "group", "audio_line",
  "ndi_source", "mediasoupconnector", "mediasoupconnector_vsource", "mediasoupconnector_asource",
]);
/** Filters the app uses by itself (volume over 100%, Studio's noise suppression) are still the streamer's to add. */
const HIDDEN_FILTERS = new Set(["mediasoupconnector_afilter", "mediasoupconnector_vfilter", "premultiplied_alpha_filter"]);

/** OBS's own names, as its menus show them (the engine only gives ids). A plugin's id is made readable instead. */
export const NAMES = {
  color_source: "Color", slideshow: "Image slideshow", text_gdiplus: "Text (OBS)", text_ft2_source: "Text (FreeType)", vlc_source: "VLC playlist",
  "decklink-input": "Blackmagic DeckLink", spout_capture: "Spout", openvr_capture: "VR headset",
  mask_filter: "Image mask/blend", crop_filter: "Crop/pad", gain_filter: "Gain", basic_eq_filter: "3-band equalizer", hdr_tonemap_filter: "HDR tone mapping",
  color_filter: "Color correction", scale_filter: "Scaling/aspect ratio", scroll_filter: "Scroll", gpu_delay: "Render delay",
  color_key_filter: "Color key", clut_filter: "Apply LUT", sharpness_filter: "Sharpen", chroma_key_filter: "Chroma key",
  async_delay_filter: "Video delay", noise_suppress_filter: "Noise suppression", invert_polarity_filter: "Invert polarity",
  noise_gate_filter: "Noise gate", compressor_filter: "Compressor", limiter_filter: "Limiter", expander_filter: "Expander",
  upward_compressor_filter: "Upward compressor", luma_key_filter: "Luma key", vst_filter: "VST plugin", nv_greenscreen_filter: "NVIDIA background removal",
  nv_blur_filter: "NVIDIA blur", nv_background_blur_filter: "NVIDIA background blur", nv_audiofx_filter: "NVIDIA audio effects", motion_filter: "Motion",
  cut_transition: "Cut", fade_transition: "Fade", swipe_transition: "Swipe", slide_transition: "Slide", fade_to_color_transition: "Fade to color",
  wipe_transition: "Luma wipe", obs_stinger_transition: "Stinger", motion_transition: "Motion",
};

/** "color_source_v3" -> { base: "color_source", v: 3 }: OBS lists every version of a source it ever had. */
export function versionOf(id) {
  const m = /^(.*)_v(\d+)$/.exec(id);
  return m ? { base: m[1], v: Number(m[2]) } : { base: id, v: 1 };
}

const readable = (id) => {
  const s = versionOf(id).base.replace(/[._-]+/g, " ").replace(/\b(source|filter|transition|input)\b/gi, "").replace(/\s+/g, " ").trim() || id;
  return s.charAt(0).toUpperCase() + s.slice(1);
};
export const nameOf = (id) => NAMES[versionOf(id).base] ?? readable(id);

/** The newest version of each, by name. */
function newest(ids, skip) {
  const best = new Map();
  for (const id of Array.isArray(ids) ? ids : []) {
    if (typeof id !== "string" || !OBS_ID.test(id)) continue;
    const { base, v } = versionOf(id);
    if (skip.has(base) || skip.has(id)) continue;
    if (!best.has(base) || best.get(base).v < v) best.set(base, { id, v });
  }
  return [...best.values()].map(({ id }) => ({ id, name: nameOf(id) })).sort((a, b) => a.name.localeCompare(b.name));
}

/** OBS's source flags (obs-source.h): what a source or filter is made of. */
export const FLAG = { video: 1, audio: 2, asyncVideo: 5, composite: 64, deprecated: 256, disabled: 1024 };

/** What Studio can offer. `flags(id)`: OBS's own flags for it, 0 when it can't say. */
export function catalog({ sources, filters, transitions }, flags = () => 0) {
  const kind = (x) => {
    const f = flags(x.id) || 0;
    return { ...x, video: !f || (f & FLAG.video) !== 0, audio: (f & FLAG.audio) !== 0 };
  };
  const on = (x) => ((flags(x.id) || 0) & FLAG.disabled) === 0;
  return {
    sources: newest(sources, OWN).filter(on).map(kind),
    // A filter is for sound or for picture, never both: OBS shows each only where it works.
    filters: newest(filters, HIDDEN_FILTERS).filter(on).map((x) => {
      const f = flags(x.id) || 0;
      const audio = (f & FLAG.audio) !== 0;
      return { ...x, audio, video: !audio, ...(audio ? {} : { asyncOnly: (f & FLAG.asyncVideo) === FLAG.asyncVideo }) };
    }),
    transitions: newest(transitions, new Set()),
  };
}
export const mayUseSource = (id) => typeof id === "string" && OBS_ID.test(id) && !OWN.has(versionOf(id).base) && !OWN.has(id);
export const mayUseFilter = (id) => typeof id === "string" && OBS_ID.test(id) && !HIDDEN_FILTERS.has(versionOf(id).base);

/* ---------------- settings ---------------- */

/** A file on this PC or the network, however it's written: C:\x, C:/x, \\server\x, //server/x, file://x. */
const PATHY = /^(?:[A-Za-z]:[\\/]|[\\/]{2}|file:)/i;
export const isPath = (v) => typeof v === "string" && PATHY.test(v.trim());
export const pathKey = (p) => String(p).trim().replace(/\//g, "\\").toLowerCase();

/**
 * Settings as a page sent them, with every path it may not use left out (by name, in `dropped`). `allowed(path)`: the
 * streamer picked it, or it's one of the engine's own files.
 */
export function cleanSettings(settings, allowed = () => false, dropped = []) {
  let json;
  try {
    json = JSON.stringify(settings ?? {});
  } catch {
    return {};
  }
  if (!json || json.length > MAX_JSON) return {};
  const walk = (v, key, depth) => {
    if (depth > 6) return undefined;
    if (typeof v === "string") {
      if (!isPath(v)) return v;
      if (allowed(v)) return v;
      dropped.push({ key, path: v });
      return undefined;
    }
    if (typeof v === "number") return Number.isFinite(v) ? v : undefined;
    if (typeof v === "boolean") return v;
    if (Array.isArray(v)) return v.slice(0, 500).map((x) => walk(x, key, depth + 1)).filter((x) => x !== undefined);
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).slice(0, 200).map(([k, x]) => [k.slice(0, 120), walk(x, depth ? key : k, depth + 1)]).filter(([, x]) => x !== undefined));
    return undefined;
  };
  const out = walk(JSON.parse(json), "", 0);
  return out && typeof out === "object" && !Array.isArray(out) ? out : {};
}

/** One source's filters, checked: [{ id, obsId, on, settings }], in order. */
export function cleanFilters(list, allowed) {
  const seen = new Set();
  const out = [];
  for (const f of Array.isArray(list) ? list.slice(0, MAX_FILTERS) : []) {
    const id = str(f?.id, 40), obsId = str(f?.obsId, 80);
    if (!FILTER_ID.test(id) || seen.has(id) || !mayUseFilter(obsId)) continue;
    seen.add(id);
    const dropped = [];
    const settings = cleanSettings(f.settings, allowed, dropped);
    out.push({ id, obsId, on: f.on !== false, settings, ...(dropped.length ? { ask: dropped } : {}) });
  }
  return out;
}

/** OBS's property types (obs-properties.h) as Studio's panel draws them. */
const TYPES = ["", "check", "number", "number", "text", "path", "list", "color", "button", "font", "files", "fps", "group", "color", "capture"];

/** One OBS property as plain data, or null for one that has nothing to show. */
export function describeProp(p) {
  const kind = TYPES[p.type] || "";
  if (!kind || p.visible === false) return null;
  const d = p.details ?? {};
  const base = { name: str(p.name, 120), label: str(p.description, 200) || nameOf(str(p.name, 120)), kind, ...(p.longDescription ? { help: str(p.longDescription, 600) } : {}), ...(p.enabled === false ? { off: true } : {}) };
  if (!base.name) return null;
  if (kind === "button" || kind === "capture") return kind === "button" ? base : null;
  const value = p.value && typeof p.value === "object" && !Array.isArray(p.value) && "value" in p.value ? p.value.value : p.value;
  const out = { ...base, value: value ?? null };
  if (kind === "number") {
    const n = (v, dflt) => (Number.isFinite(Number(v)) ? Number(v) : dflt);
    const step = n(d.step, 1) || 1;
    return { ...out, float: p.type === 3, min: n(d.min, 0), max: n(d.max, 100), step, slider: d.type === 1 };
  }
  if (kind === "text") return { ...out, long: d.type === 2, secret: d.type === 1, info: d.type === 3 };
  if (kind === "path") return { ...out, folder: d.type === 2, save: d.type === 1, filter: str(d.filter, 400) };
  if (kind === "files") return { ...out, filter: str(d.filter, 400) };
  if (kind === "color") return { ...out, alpha: p.type === 13 };
  if (kind === "list") {
    const items = (Array.isArray(d.items) ? d.items : []).slice(0, 1000).map((i) => ({ name: str(String(i?.name ?? ""), 200), value: i?.value ?? "" }));
    return { ...out, items };
  }
  return out;
}

/**
 * One setting by name, for as long as `fn` needs it. obs-studio-node's property objects point straight at the Properties
 * object they came from and don't keep it alive: once that one is collected, reading them can take the engine down. So it's
 * held here (used again at the end) until `fn` is done.
 */
export function withProp(properties, name, fn) {
  const p = properties?.get?.(name);
  try {
    return p ? fn(p) : undefined;
  } finally {
    properties?.count?.();
  }
}

/**
 * Everything OBS says about a source's settings, in its order. Never property.next(): what it returns points at a copy of
 * the whole list that nothing holds (see withProp), so it can be gone by the next read. Each one is made on the list held here.
 */
export function describeProps(properties, max = 300) {
  const out = [];
  try {
    const n = Number(properties?.count?.()) || 0;
    const Prop = n ? properties.first()?.constructor : null;
    // A kind of setting obs-studio-node can't read leaves a gap in the numbering.
    for (let i = 0, seen = 0; Prop && seen < Math.min(n, max) && i < n + 50; i++) {
      const p = new Prop(properties, i);
      if (p.name === undefined) continue;
      seen++;
      const one = describeProp(p);
      if (one) out.push(one);
    }
  } catch {
    /* what was read so far */
  } finally {
    try {
      properties?.count?.();
    } catch {
      /* gone */
    }
  }
  return out;
}

/** A path the page asked for that OBS itself lists for that setting (a VST it found, a bundled LUT): fine to use. */
export function offered(props, ask) {
  return (ask ?? []).filter(({ key, path }) => props.some((p) => p.name === key && p.kind === "list" && p.items.some((i) => pathKey(i.value) === pathKey(path))));
}
