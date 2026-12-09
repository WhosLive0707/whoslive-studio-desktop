import assert from "node:assert/strict";
import test from "node:test";
import { circleInner, circleItem } from "../../src/engine/circleLayer.js";
import { itemTransform } from "../../src/engine/layout.js";

const near = (a, b, msg) => assert.ok(Math.abs(a - b) < 1e-6, `${msg ?? ""} ${a} != ${b}`);
const vertical = { width: 1080, height: 1920 };
const cam = { width: 1920, height: 1080 };
const crop0 = { left: 0, top: 0, right: 0, bottom: 0 };
const bubble = { id: "V-cam", source: "cam", x: 340, y: 1300, w: 400, h: 400, fit: "cover", crop: crop0, flipX: false, flipY: false, visible: true, opacity: 1, selected: false, sound: null };

test("a round cover layer: the square cut from the middle of a 16:9 camera, stretched over the whole canvas", () => {
  const inner = circleInner(bubble, cam, vertical);
  // The whole nested scene, so the circle stretched over it lands on the box once the item is scaled back down.
  assert.deepEqual([inner.x, inner.y, inner.w, inner.h], [0, 0, 1080, 1920]);
  assert.equal(inner.fit, "fill");
  // Cover: the sides are cut so a square is left (1080 of 1920 wide, centred).
  near(inner.crop.left, (1920 - 1080) / 2 / 1920);
  near(inner.crop.right, (1920 - 1080) / 2 / 1920);
  near(inner.crop.top, 0);
  near(inner.crop.bottom, 0);
  // As OBS gets it: a stretched bounding box over the canvas, the camera cropped in its own pixels.
  const t = itemTransform(inner, cam);
  assert.deepEqual(t.bounds, { x: 1080, y: 1920 });
  assert.deepEqual(t.position, { x: 0, y: 0 });
  assert.deepEqual(t.crop, { left: 420, top: 0, right: 420, bottom: 0 });
});

test("the nested item sits at the box, scaled from the canvas down to it", () => {
  const t = circleItem(bubble, vertical);
  assert.deepEqual(t.position, { x: 340, y: 1300 });
  near(t.scale.x, 400 / 1080);
  near(t.scale.y, 400 / 1920);
  assert.equal(t.visible, true);
  // On the main canvas, the same box scales from 1920x1080.
  const m = circleItem({ ...bubble, x: 1480, y: 640 }, { width: 1920, height: 1080 });
  near(m.scale.x, 400 / 1920);
  near(m.scale.y, 400 / 1080);
  // A hidden layer stays hidden.
  assert.equal(circleItem({ ...bubble, visible: false }, vertical).visible, false);
});

test("the stretch cancels out: the camera keeps its shape and the circle fits the box", () => {
  // A camera pixel's size in the picture: its size inside the nested scene times the item's scale.
  const inner = circleInner(bubble, cam, vertical);
  const item = circleItem(bubble, vertical);
  const shown = { w: inner.w * item.scale.x, h: inner.h * item.scale.y };
  near(shown.w, 400);
  near(shown.h, 400);
  // 1080 camera pixels wide and 1080 tall end up 400 by 400: square pixels, nothing squashed.
  const cw = cam.width * (1 - inner.crop.left - inner.crop.right);
  near(shown.w / cw, shown.h / cam.height);
});

test("contain letterboxes inside the box; Studio's own crop and flips carry through; fill stretches", () => {
  const wide = { ...bubble, w: 400, h: 400, fit: "contain" };
  const inner = circleInner(wide, cam, vertical);
  // A 16:9 picture in a square box: full width, 225 tall, centred, then stretched with the box.
  near(inner.w, 1080);
  near(inner.h, 225 * (1920 / 400));
  near(inner.y, ((400 - 225) / 2) * (1920 / 400));
  // Studio's crop (a tenth off the left) stays, and cover cuts the rest evenly: 1728 wide left, 1080 kept.
  const cropped = circleInner({ ...bubble, crop: { left: 0.1, top: 0, right: 0, bottom: 0 } }, cam, vertical);
  near(cropped.crop.left, 0.1 + (1728 - 1080) / 2 / 1920);
  near(cropped.crop.right, (1728 - 1080) / 2 / 1920);
  const flipped = circleInner({ ...bubble, crop: { left: 0.1, top: 0, right: 0, bottom: 0 }, flipX: true }, cam, vertical);
  assert.equal(flipped.flipX, true, "OBS mirrors it (a negative scale)");
  assert.deepEqual(flipped.crop, cropped.crop);
  const fill = circleInner({ ...bubble, fit: "fill" }, cam, vertical);
  assert.deepEqual([fill.x, fill.y, fill.w, fill.h], [0, 0, 1080, 1920]);
  assert.deepEqual(fill.crop, crop0);
});

test("nothing until the camera's size is known", () => {
  assert.equal(circleInner(bubble, null, vertical), null);
  assert.equal(circleInner(bubble, { width: 0, height: 0 }, vertical), null);
  assert.equal(circleInner(bubble, cam, null), null);
});

test("scale to sound grows the round layer around its anchor", () => {
  const sound = { from: "mic", minScale: 100, maxScale: 120, quiet: -45, loud: -12, inverse: false, scaleWidth: true, scaleHeight: true, alignX: "center", alignY: "bottom", attack: 0, release: 0 };
  const t = circleItem({ ...bubble, sound }, vertical, 1.2);
  // 480 square, centred across, bottom edge kept.
  near(t.position.x, 340 - 40);
  near(t.position.y, 1300 - 80);
  near(t.scale.x, 480 / 1080);
  near(t.scale.y, 480 / 1920);
});
