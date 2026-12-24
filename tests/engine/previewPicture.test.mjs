import { test } from "node:test";
import assert from "node:assert/strict";
import { pictureWindow, PREVIEW_UI_ROOM } from "../../src/engine/layout.js";

// OBS's own math for where the picture goes inside its preview window (obs-studio-node's nodeobs_display.cpp:
// RecalculateApectRatioConstrainedSize, then the padding at the sides and, in proportion, above and below).
function obsPicture(win, canvas, padding) {
  const cx = win.width, cy = win.height;
  const sourceAR = canvas.width / canvas.height;
  let w, h;
  if (cx / cy > sourceAR) {
    w = Math.trunc(cy * sourceAR);
    h = cy;
  } else {
    w = cx;
    h = Math.trunc(cx * (1 / sourceAR));
  }
  let x = Math.trunc(cx / 2) - Math.trunc(w / 2);
  let y = Math.trunc(cy / 2) - Math.trunc(h / 2);
  const offX = padding;
  const offY = Math.trunc((offX * canvas.height) / canvas.width);
  x += offX;
  w -= offX * 2;
  if (h <= offY * 2) {
    y = Math.trunc((y - 1) / 2);
    h = 1;
  } else {
    y += offY;
    h -= offY * 2;
  }
  return { x: win.x + x, y: win.y + y, w, h };
}

/** As the engine places the window (host.js placePreview). */
const placed = (r) => ({ x: Math.round(r.x), y: Math.round(r.y), width: Math.max(1, Math.round(r.width)), height: Math.max(1, Math.round(r.height)) });

const MAIN = { width: 1920, height: 1080 };
const VERTICAL = { width: 1080, height: 1920 };

test("OBS draws the picture right on Studio's rect, at any size and Windows scaling, main and vertical", () => {
  let worst = 0;
  for (const canvas of [MAIN, VERTICAL]) {
    for (const scale of [1, 1.25, 1.5, 1.75, 2]) {
      for (let cssW = 160; cssW <= 1400; cssW += 37) {
        // Studio's editor box: the canvas's own shape, at a CSS position with fractions, as the browser lays it out.
        const cssH = (cssW * canvas.height) / canvas.width;
        const rect = { x: (13.4 + cssW / 7) * scale, y: (61.7 + cssW / 11) * scale, width: cssW * scale, height: cssH * scale };
        const pic = obsPicture(placed(pictureWindow(rect, canvas)), canvas, PREVIEW_UI_ROOM);
        const off = Math.max(
          Math.abs(pic.x - rect.x),
          Math.abs(pic.y - rect.y),
          Math.abs(pic.x + pic.w - (rect.x + rect.width)),
          Math.abs(pic.y + pic.h - (rect.y + rect.height)),
        );
        worst = Math.max(worst, off);
        assert.ok(off <= 2, `${canvas.width}x${canvas.height} at ${scale}x, ${cssW}px wide: ${off.toFixed(2)} px off`);
      }
    }
  }
  assert.ok(worst <= 2, `worst ${worst}`);
});

test("without the picture flag the window is exactly Studio's rect (older Studio)", () => {
  // placePreview only grows the window for picture: true; this is the old placement OBS fits the picture into.
  const rect = { x: 100, y: 50, width: 800, height: 450 };
  const pic = obsPicture(placed(rect), MAIN, PREVIEW_UI_ROOM);
  assert.deepEqual(pic, { x: 102, y: 51, w: 796, h: 448 });
});

test("the window never goes left of or above Studio's window", () => {
  assert.deepEqual(pictureWindow({ x: 1, y: 0, width: 800, height: 450 }, MAIN), { x: 0, y: 0, width: 803, height: 451 });
  assert.deepEqual(pictureWindow({ x: 10, y: 10, width: 270, height: 480 }, VERTICAL), { x: 8, y: 7, width: 274, height: 486 });
  // No canvas yet (the preview came before the first scene): a 16:9 picture.
  assert.deepEqual(pictureWindow({ x: 10, y: 10, width: 800, height: 450 }, null), { x: 8, y: 9, width: 804, height: 452 });
});
