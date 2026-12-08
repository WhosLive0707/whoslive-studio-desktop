// Studio's round layers (a camera bubble): each one drawn through a nested scene of its own with OBS's alpha mask on
// it. Pure (tested).
//
// Why not a mask on the source: a mask filter covers the whole source before the layer's crop, so a 16:9 camera cut to
// a square box comes out lens-shaped, and the source is shared, so the camera would be round in both pictures when
// only one of them wants it (a rectangle in the main picture, a bubble in the vertical one).
//
// OBS draws a nested scene at the size of the canvas it's on, and its mask filter stretches the mask image over the
// whole scene. So the layer's picture is stretched over the whole nested scene (the canvas size), the mask is
// stretched over it too, and the nested item is scaled back down to the layer's box: the stretch cancels out and the
// shape lands exactly on the box, as Studio draws it (a circle in a square box, a pill in a longer one: maskImage.js).
// The nested item is not cropped (vertical.js says why).
import { clipLayer } from "./vertical.js";

/**
 * The layer's picture inside its nested scene: the part that shows in its box (cover crops, contain letterboxes, fill
 * stretches, flips mirror), stretched from the box over the whole canvas. Null until the source's size is known, or
 * when nothing of it shows.
 */
export function circleInner(layer, src, canvas) {
  if (!canvas || !(canvas.width > 0) || !(canvas.height > 0) || !(layer.w > 0) || !(layer.h > 0)) return null;
  if (!src || !(src.width > 0) || !(src.height > 0)) return null;
  const box = { ...layer, x: 0, y: 0, sound: null };
  const part = clipLayer(box, src, { w: layer.w, h: layer.h });
  if (!part || part === box) return null;
  const kx = canvas.width / layer.w;
  const ky = canvas.height / layer.h;
  return { ...part, x: part.x * kx, y: part.y * ky, w: part.w * kx, h: part.h * ky, sound: null, selected: false };
}

/**
 * The nested scene's item in its picture: top-left at the layer's box, scaled from the canvas down to the box. Scale to
 * sound grows the box around its anchor, as layout.js does for a plain layer.
 */
export function circleItem(layer, canvas, factor = 1) {
  let { x, y, w, h } = layer;
  const s = layer.sound;
  if (s) {
    const nw = w * (s.scaleWidth ? factor : 1);
    const nh = h * (s.scaleHeight ? factor : 1);
    const ax = s.alignX === "left" ? 0 : s.alignX === "right" ? 1 : 0.5;
    const ay = s.alignY === "top" ? 0 : s.alignY === "bottom" ? 1 : 0.5;
    x += (w - nw) * ax;
    y += (h - nh) * ay;
    w = nw;
    h = nh;
  }
  const cw = canvas?.width > 0 ? canvas.width : 1920;
  const ch = canvas?.height > 0 ? canvas.height : 1080;
  return {
    position: { x, y },
    scale: { x: w / cw, y: h / ch },
    visible: layer.visible !== false && w >= 0.5 && h >= 0.5,
  };
}
