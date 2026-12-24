import { test } from "node:test";
import assert from "node:assert/strict";
import { MASK_ALPHA, changedSettings, toInput } from "../../src/engine/sources.js";

test("screen, window and game capture use OBS's capture sources (Windows Graphics Capture, game hook)", () => {
  const d = toInput({ id: "s1", kind: "display", monitor: "\\\\?\\DISPLAY#GSM5B7F" });
  assert.equal(d.obsId, "monitor_capture");
  assert.equal(d.settings.method, 2);
  const w = toInput({ id: "s2", kind: "window", window: "Game:UnityWndClass:game.exe" });
  assert.equal(w.obsId, "window_capture");
  assert.equal(w.settings.window, "Game:UnityWndClass:game.exe");
  const g = toInput({ id: "s3", kind: "game" });
  assert.equal(g.obsId, "game_capture");
  assert.equal(g.settings.capture_mode, "any_fullscreen");
  assert.equal(g.settings.anti_cheat_hook, true);
  assert.equal(toInput({ id: "s4", kind: "game", window: "X:Y:z.exe" }).settings.capture_mode, "window");
});

test("cameras and capture cards are DirectShow inputs; their own mic stays muted unless asked", () => {
  const c = toInput({ id: "cam", kind: "camera", device: "Elgato HD60 X:\\\\?\\usb#vid", resolution: "1920x1080", fps: 60 });
  assert.equal(c.obsId, "dshow_input");
  assert.equal(c.settings.res_type, 1);
  assert.equal(c.settings.frame_interval, 166667);
  assert.equal(c.audio, false);
  assert.equal(toInput({ id: "cam", kind: "camera", device: "x", audio: true }).audio, true);
  assert.equal(toInput({ id: "cam", kind: "camera", device: "x" }).settings.res_type, 0);
});

test("mics, line-ins, desktop audio and per-app audio are WASAPI sources", () => {
  assert.equal(toInput({ id: "m", kind: "mic", device: "{0.0.1.00000000}.{abc}" }).obsId, "wasapi_input_capture");
  assert.equal(toInput({ id: "m", kind: "mic" }).settings.device_id, "default");
  assert.equal(toInput({ id: "d", kind: "speakers" }).obsId, "wasapi_output_capture");
  assert.equal(toInput({ id: "a", kind: "app-audio", window: "Spotify:Chrome_WidgetWin_0:Spotify.exe" }).obsId, "wasapi_process_output_capture");
  assert.equal(toInput({ id: "a", kind: "app-audio" }), null);
});

test("overlays fill the canvas with a transparent page; only https (or this PC) pages load", () => {
  const o = toInput({ id: "ov", kind: "overlay", url: "https://beta.whoslive.io/studio/overlay?k=abc" }, { width: 2560, height: 1440 });
  assert.equal(o.obsId, "browser_source");
  assert.equal(o.settings.width, 2560);
  assert.equal(o.settings.fps, 30);
  assert.match(o.settings.css, /rgba\(0, 0, 0, 0\)/);
  assert.equal(toInput({ id: "ov", kind: "overlay", url: "http://127.0.0.1:9/overlay.html", fps: 60 }).settings.fps, 60);
  const capped = toInput({ id: "ov", kind: "overlay", url: "http://127.0.0.1:9/overlay.html?fps=60", fps: 60 }, { width: 1920, height: 1080, fps: 30 });
  assert.equal(capped.settings.fps, 30);
  assert.match(capped.settings.url, /cap=30/);
  assert.equal(toInput({ id: "b", kind: "browser", url: "http://127.0.0.1:9/page", fps: 60 }, { width: 1920, height: 1080, fps: 30 }).settings.fps, 60);
  assert.equal(toInput({ id: "ov", kind: "overlay", url: "javascript:alert(1)" }), null);
  assert.equal(toInput({ id: "b", kind: "browser", url: "http://evil.example/" }), null);
  assert.ok(toInput({ id: "b", kind: "browser", url: "http://127.0.0.1:4455/alerts" }));
});

test("files must be real Windows paths; bad ids and unknown kinds are refused", () => {
  assert.ok(toInput({ id: "i", kind: "image", file: "C:\\Users\\me\\logo.png" }));
  assert.equal(toInput({ id: "i", kind: "image", file: "../../etc/passwd" }), null);
  assert.equal(toInput({ id: "bad id", kind: "mic" }), null);
  assert.equal(toInput({ id: "x", kind: "vlc_source" }), null);
});

test("chroma key and a mask file are filters on a camera, image or video; a circle is the picture's, not a filter", () => {
  const c = toInput({ id: "cam", kind: "camera", device: "x", chroma: { color: "#00ff00", similarity: 500 }, mask: "circle" });
  assert.equal(c.filters.length, 1);
  assert.equal(c.filters[0].obsId, "chroma_key_filter_v2");
  assert.equal(c.filters[0].settings.key_color, 0x00ff00);
  assert.equal(c.filters[0].settings.similarity, 500);
  // Drawn per layer (circleLayer.js): the other picture can show the same camera as a rectangle.
  assert.equal(c.circle, true);
  assert.equal(toInput({ id: "cam", kind: "camera", device: "x" }).circle, undefined);
  assert.equal(toInput({ id: "g", kind: "game", mask: "circle" }).circle, undefined);
  assert.equal(toInput({ id: "cam", kind: "camera", device: "x", chroma: { color: "green" } }).filters, undefined);
  // OBS's mask filter reads "image_path", and "type" is the effect's file name (alpha: the image's transparency).
  const img = toInput({ id: "i", kind: "image", file: "C:\\Users\\me\\logo.gif", mask: { file: "C:\\Users\\me\\mask.png" } });
  assert.deepEqual(img.filters[0].settings, { type: MASK_ALPHA, stretch: true, image_path: "C:\\Users\\me\\mask.png" });
  assert.equal(MASK_ALPHA, "mask_alpha_filter.effect");
  assert.equal(toInput({ id: "g", kind: "game", chroma: { color: "#00ff00" } }).filters, undefined);
});

test("colors become OBS's ABGR", () => {
  assert.equal(toInput({ id: "c", kind: "color", color: "#ff0000" }).settings.color, 0xff0000ff);
});

test("only changed settings are sent", () => {
  assert.equal(changedSettings({ a: 1, b: "x" }, { a: 1, b: "x" }), null);
  assert.deepEqual(changedSettings({ a: 1, b: "x" }, { a: 2, b: "x" }), { a: 2 });
});

test("an NDI source: its name, full quality, its sound on; no name, no source", () => {
  const i = toInput({ id: "n", kind: "ndi", name: "GAMING-PC (OBS)" });
  assert.equal(i.obsId, "ndi_source");
  assert.deepEqual(i.settings, { ndi_source_name: "GAMING-PC (OBS)", ndi_behavior: 0, ndi_bw_mode: 0, ndi_recv_hw_accel: true, ndi_audio: true });
  assert.equal(toInput({ id: "n", kind: "ndi", name: "X", audio: false }).settings.ndi_audio, false);
  assert.equal(toInput({ id: "n", kind: "ndi", name: "" }), null);
});
