import { test } from "node:test";
import assert from "node:assert/strict";
import { overlayDrawFps, withOverlayCap } from "../../src/engine/overlayPace.js";

test("an overlay caps at the stream fps while it is moving, and drops to 2 when nothing changed", () => {
  assert.equal(overlayDrawFps({ busy: true, pageFps: 60, streamFps: 60 }), 60);
  assert.equal(overlayDrawFps({ busy: true, pageFps: 60, streamFps: 30 }), 30);
  assert.equal(overlayDrawFps({ busy: true, pageFps: 30, streamFps: 60 }), 30);
  assert.equal(overlayDrawFps({ busy: false, pageFps: 60, streamFps: 60 }), 2);
  assert.equal(overlayDrawFps({ busy: false, pageFps: 30, streamFps: 30 }), 2);
  const url = "http://127.0.0.1:9/overlay.html?plane=0&fps=60";
  const capped = withOverlayCap(url, 30);
  assert.equal(capped, `${url}&cap=30`);
  assert.equal(withOverlayCap(capped, 30), capped);
});

