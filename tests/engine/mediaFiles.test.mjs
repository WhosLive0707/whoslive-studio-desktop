import { test } from "node:test";
import assert from "node:assert/strict";
import { materializeSource, winMediaDir } from "../../src/engine/mediaFiles.js";
import { toInput } from "../../src/engine/sources.js";

test("image and video bytes become a file OBS can open, and anything else is refused", () => {
  assert.equal(winMediaDir("C:/Users/me/AppData/engine"), "C:\\Users\\me\\AppData\\engine\\media");
  assert.equal(winMediaDir("/tmp/engine"), "");
  const writes = [];
  const gif = materializeSource({ id: "logo", kind: "image", mime: "image/gif", bytes: new Uint8Array([1, 2, 3, 4]) }, "C:\\wl\\media", (file, buf) => writes.push([file, buf.length]));
  assert.equal(gif.file, "C:\\wl\\media\\logo.gif");
  assert.equal(gif.bytes, undefined);
  assert.equal(writes.length, 1);
  assert.equal(toInput(gif).obsId, "image_source");
  assert.equal(toInput(gif).settings.file, "C:\\wl\\media\\logo.gif");
  const clip = materializeSource({ id: "intro", kind: "media", mime: "video/mp4", loop: false, bytes: Buffer.from([9]) }, "C:\\wl\\media", () => undefined);
  assert.equal(clip.file, "C:\\wl\\media\\intro.mp4");
  assert.equal(clip.loop, false);
  assert.equal(toInput(clip).settings.hw_decode, true);
  const bad = materializeSource({ id: "x", kind: "image", mime: "text/html", bytes: Buffer.from("hi") }, "C:\\wl\\media", () => undefined);
  assert.equal(bad.file, undefined);
  assert.equal(bad.bytes, undefined);
  assert.equal(toInput(bad), null);
  const huge = materializeSource({ id: "big", kind: "image", mime: "image/png", bytes: Buffer.alloc(33 * 1024 * 1024) }, "C:\\wl\\media", () => undefined);
  assert.equal(huge.file, undefined);
  const kept = materializeSource({ id: "i", kind: "image", file: "C:\\already.png", bytes: Buffer.from([1]) }, "C:\\wl\\media", () => undefined);
  assert.equal(kept.file, "C:\\already.png");
});
