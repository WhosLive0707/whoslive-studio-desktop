// How a stored Studio layer would be drawn on a desktop that opts in.
// This is the spec for a later change in whoslive-discovery's buildNativeScene. The app does not import it.
// Storage is not an input that gets rewritten: the same layer comes back as a route.
//
// A missing capability is today's path (the overlay page). A layer OBS cannot draw the same way stays there too.

const hexColor = (v) => typeof v === "string" && /^#[0-9a-f]{6}$/i.test(v);

function looksGif(source) {
  const name = `${source.file ?? ""} ${source.name ?? ""} ${source.mime ?? ""}`;
  return /gif/i.test(name);
}

function hasBytesOrFile(source) {
  return typeof source.file === "string" && source.file.length > 0 || source.bytes != null || source.data != null;
}

/** Circle-ish, same bar the web already uses before it will consider OBS's circle mask. */
function circleish(layer) {
  const radius = layer?.radius ?? 0;
  const side = Math.min(layer?.w ?? 0, layer?.h ?? 0);
  return side >= 16 && radius >= side * 0.45;
}

function unsupportedLook(layer, source) {
  if (layer?.props?.sound) return true;
  const blend = layer?.blend ?? source?.blend;
  if (blend && blend !== "normal" && blend !== "source-over") return true;
  if (layer?.shadow || source?.shadow || layer?.blur || source?.blur) return true;
  const key = source?.keying;
  if (key && key.mode && key.mode !== "off" && key.mode !== "chroma") return true;
  return false;
}

/**
 * @param {object} layer stored layer (position, fit, effects). Not modified.
 * @param {object} source stored source.
 * @param {object|null} caps engine.capabilities from the connected desktop. Null keeps today's path.
 * @param {{ gifs?: boolean }} [opt] GIFs stay on the overlay until a beta timing check says otherwise.
 * @returns {'native-image'|'native-media'|'native-text'|'overlay'}
 */
export function renderRoute(layer, source, caps, opt = {}) {
  const c = caps && typeof caps === "object" ? caps : {};
  if (!source || !layer) return "overlay";
  const id = String(source.id ?? layer.sourceId ?? "");
  if (id.startsWith("@")) return "overlay";
  if (source.kind === "browser" || source.kind === "text" && c.nativeText !== true) return source.kind === "text" && c.nativeText === true ? "native-text" : "overlay";
  if (unsupportedLook(layer, source)) return "overlay";

  if (source.kind === "text" && c.nativeText === true && plainText(source)) return "native-text";

  if (source.kind === "image" && c.nativeImages === true && hasBytesOrFile(source) && imageOk(layer, source, c, opt)) {
    return "native-image";
  }
  if ((source.kind === "video" || source.kind === "media") && c.nativeMedia === true && hasBytesOrFile(source) && mediaOk(layer, source, c)) {
    return "native-media";
  }
  return "overlay";
}

function plainText(source) {
  if (source.font && source.font !== "default") return false;
  if (source.outline || source.gradient || source.emoji) return false;
  return true;
}

function imageOk(layer, source, caps, opt) {
  if (looksGif(source) && !opt.gifs) return false;
  return effectsOk(layer, source, caps);
}

function mediaOk(layer, source, caps) {
  if (source.phone || source.iphone || source.webrtc) return false;
  return effectsOk(layer, source, caps);
}

function effectsOk(layer, source, caps) {
  const key = source.keying;
  if (key && key.mode === "chroma") {
    if (caps.chromaKey !== true || !hexColor(key.color)) return false;
  }
  const mask = source.mask ?? layer?.mask;
  const rounded = (layer?.radius ?? 0) > 0;
  if (mask === "circle" || rounded) {
    if (caps.circleMask !== true || !circleish(layer) && mask !== "circle") return false;
    if (rounded && !circleish(layer)) return false;
  } else if (mask) return false;
  return true;
}

/** Layers that still have to be drawn by the overlay page. A plane with none is not created. */
export function overlayLayers(layers, routeOf) {
  return layers.filter((l) => routeOf(l) === "overlay");
}

export const routeNeedsPlane = (routes) => routes.includes("overlay");
