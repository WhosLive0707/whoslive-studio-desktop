// The engine host's whole flow, outside Electron and Windows: the bundled dist/engine-host.cjs (npm run build)
// against a stand-in obs-studio-node and ffmpeg, streaming to a local stand-in relay. Proves Studio's calls drive
// OBS the right way and the stream reaches the relay; the real OBS is exercised by the Windows smoke test in CI.
import { test } from "node:test";
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";

const here = path.dirname(fileURLToPath(import.meta.url));
const host = path.resolve(here, "../../dist/engine-host.cjs");
const mock = path.join(here, "fixtures", "mock-osn");

function startHost(env = {}) {
  const logFile = path.join(mkdtempSync(path.join(tmpdir(), "wl-engine-")), "osn.log");
  const child = fork(path.join(here, "fixtures", "run-host.cjs"), [host], { env: { ...process.env, ...env, MOCK_OSN_LOG: logFile }, stdio: ["ignore", "inherit", "inherit", "ipc"], serialization: "advanced" });
  const events = [];
  const waiting = new Map();
  let seq = 0;
  child.on("message", (m) => {
    if (typeof m?.id === "number") {
      const w = waiting.get(m.id);
      waiting.delete(m.id);
      if (m.ok) w?.resolve(m.result);
      else w?.reject(new Error(m.error));
    } else if (m?.event) events.push(m);
  });
  const call = (type, args) =>
    new Promise((resolve, reject) => {
      const id = ++seq;
      waiting.set(id, { resolve, reject });
      child.send({ id, type, args });
    });
  const osnLog = () => (existsSync(logFile) ? readFileSync(logFile, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);
  const until = async (pred, ms = 5000, what = "") => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      const hit = pred();
      if (hit) return hit;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error(`timed out ${what || pred.toString().slice(0, 120)}`);
  };
  return { child, events, call, osnLog, until };
}

function startRelay() {
  return new Promise((resolve) => {
    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    const got = { urls: [], bytes: 0, ended: false, firstBytes: null };
    wss.on("connection", (ws, req) => {
      got.urls.push(req.url);
      ws.send(JSON.stringify({ type: "ready", sid: "s1", dests: ["Twitch", "YouTube"], dry: false }));
      ws.on("message", (data, isBinary) => {
        if (!isBinary) {
          if (JSON.parse(String(data)).type === "end") {
            got.ended = true;
            ws.send(JSON.stringify({ type: "ended", code: 1000, reason: "streamer ended" }));
          }
          return;
        }
        got.firstBytes ??= Buffer.from(data).subarray(0, 4);
        got.bytes += data.length;
      });
    });
    wss.on("listening", () => resolve({ wss, got, port: wss.address().port }));
  });
}

const scene = (camX = 1500) => ({
  canvas: { width: 1920, height: 1080, fps: 60 },
  sources: [
    { id: "game", kind: "game" },
    { id: "cam", kind: "camera", device: "Cam Link 4K:\\\\?\\usb#1" },
    { id: "mic", kind: "mic", device: "{0.0.1}.{mic}" },
    { id: "console", kind: "mic", device: "{0.0.1}.{line}" },
  ],
  layers: [
    { id: "L-game", source: "game", x: 0, y: 0, w: 1920, h: 1080 },
    { id: "L-cam", source: "cam", x: camX, y: 700, w: 400, h: 360, fit: "contain", flipX: true },
    { id: "L-avatar", source: "cam", x: 100, y: 600, w: 300, h: 400, sound: { on: true, from: "mic", quiet: -64, loud: -49, minScale: 79, maxScale: 100, scaleWidth: false, scaleHeight: true, alignX: "center", alignY: "bottom", attack: 0, release: 0 } },
  ],
});

// The stand-in ffmpeg is a Node script, which Windows can't start as an .exe: on Windows CI the real engine runs instead
// (scripts/engine-smoke.js).
const skip = process.platform === "win32";

test("Studio drives OBS: scene, devices, mixer, preview, then a stream that reaches the relay and ends cleanly", { skip }, async (t) => {
  const h = startHost();
  t.after(() => h.child.kill());
  await h.until(() => h.events.find((e) => e.event === "hello"));
  const init = await h.call("init", { dir: mock, appData: tmpdir(), version: "test" });
  assert.equal(init.ready, true);
  assert.deepEqual(init.priority, { process: "AboveNormal", gpu: null });
  assert.deepEqual(h.osnLog().find((e) => e[0] === "browser-hw"), ["browser-hw", true]);
  assert.deepEqual(h.osnLog().find((e) => e[0] === "priority"), ["priority", "AboveNormal"]);
  assert.deepEqual(h.osnLog().find((e) => e[0] === "gpu-render"), ["gpu-render", true]);
  const pri = await h.until(() => h.events.find((e) => e.event === "stats" && e.data.priority?.process === "AboveNormal"));
  assert.equal(pri.data.priority.gpu, null);

  const dev = await h.call("devices", {});
  assert.deepEqual(dev.cameras, [{ id: "Cam Link 4K:\\\\?\\usb#1", name: "Cam Link 4K" }]);
  assert.equal(dev.mics[1].name, "Shure MV7");
  assert.equal(dev.monitors[0].id, "monitor_capture:monitor_id:1");
  assert.ok(dev.encoders.some((e) => e.id === "obs_nvenc_h264_tex" && e.hardware));

  assert.deepEqual(await h.call("setScene", scene()), { changed: true, sizes: {} });
  let log = h.osnLog();
  const made = (l) => l.filter((e) => e[0] === "input" && !e[2].startsWith("wl-enum-"));
  assert.deepEqual(made(log).map((e) => e[1]), ["game_capture", "dshow_input", "wasapi_input_capture", "wasapi_input_capture"]);
  assert.ok(log.filter((e) => e[0] === "release" && e[1].startsWith("wl-enum-")).length >= 4); // device listing cleans up
  // Moving the camera only moves it: no source is created again.
  assert.deepEqual((await h.call("setScene", scene(1400))).changed, true);
  log = h.osnLog();
  assert.equal(made(log).length, 4);
  const camMoves = log.filter((e) => e[0] === "transform" && e[1] === "wl-cam" && e[2].scale.x === -1);
  assert.equal(camMoves.at(-1)[2].position.x, 1400);
  assert.deepEqual((await h.call("setScene", scene(1400))).changed, false);

  // Scale to sound runs natively from the mic's level (-50 dB here): between 79% and 100% of the height, bottom fixed.
  // The avatar box is 300x400 and the camera 1280x720, so the fitted picture is 300 wide and 168.75 high.
  const fitted = 300 * (720 / 1280);
  const sound = (await h.until(() => h.osnLog().filter((e) => e[0] === "transform" && e[1] === "wl-cam" && e[2].alignment === 8 && e[2].bounds.y < fitted - 0.5).at(-1)))[2];
  const expected = fitted * (0.79 + 0.21 * ((-50 + 64) / 15)); // -50 dB between -64 and -49
  assert.ok(Math.abs(sound.bounds.y - expected) < 0.5, `height ${sound.bounds.y}, expected ${expected}`);
  assert.equal(sound.bounds.x, 300); // width untouched (height only)
  assert.equal(sound.position.y, 600 + 400 / 2 + fitted / 2); // the fitted picture's bottom edge
  await h.until(() => h.events.find((e) => e.event === "levels" && e.data.mic));

  // Swapping the game for a screen recreates only that source; removing the camera removes it and its layers.
  const swapped = scene(1400);
  swapped.sources[0] = { id: "game", kind: "display", monitor: "\\\\?\\DISPLAY1" };
  await h.call("setScene", swapped);
  swapped.sources = swapped.sources.filter((x) => x.id !== "cam");
  swapped.layers = swapped.layers.filter((x) => x.source !== "cam");
  await h.call("setScene", swapped);
  log = h.osnLog();
  assert.ok(log.some((e) => e[0] === "release" && e[1] === "wl-game"));
  assert.ok(log.some((e) => e[0] === "input" && e[1] === "monitor_capture" && e[2] === "wl-game"));
  // A source no scene shows any more is kept ready (parked), as OBS keeps a source that's in another scene: its
  // layers go, the camera itself isn't released.
  assert.ok(!log.some((e) => e[0] === "release" && e[1] === "wl-cam"));
  assert.ok(log.filter((e) => e[0] === "remove-item" && e[1] === "wl-cam").length >= 2);
  assert.equal(made(log).filter((e) => e[1] === "dshow_input").length, 1); // the camera was never recreated
  // Switching back to a scene with the camera reuses it: no second camera input, no restart (no blink).
  const back = scene(1400);
  back.sources[0] = { id: "game", kind: "display", monitor: "\\\\?\\DISPLAY1" };
  await h.call("setScene", back);
  log = h.osnLog();
  assert.equal(made(log).filter((e) => e[1] === "dshow_input").length, 1);
  assert.ok(log.filter((e) => e[0] === "add-item" && e[1] === "wl-cam").length >= 3); // its layers are back
  // And away again, so the rest of the flow runs without it.
  await h.call("setScene", swapped);

  // Sound-only sources go on their own output channels (OBS only mixes what's on one), never the program's channel 0.
  log = h.osnLog();
  const channels = log.filter((e) => e[0] === "output-source" && e[1] > 0 && e[2]);
  assert.deepEqual(new Set(channels.map((e) => e[2])), new Set(["wl-mic", "wl-console"]));
  assert.notEqual(channels.find((e) => e[2] === "wl-mic")[1], channels.find((e) => e[2] === "wl-console")[1]);
  assert.ok(!channels.some((e) => e[2] === "wl-cam" || e[2] === "wl-game"));

  assert.deepEqual(await h.call("setAudio", { mic: { volume: 0.8, monitor: "off", syncMs: 120 } }), { ok: true });
  assert.deepEqual(h.osnLog().filter((e) => e[0] === "volume" && e[1] === "wl-mic").at(-1), ["volume", "wl-mic", 0.8]);
  assert.ok(!h.osnLog().some((e) => e[0] === "input-volume"), "IInput.volume (broken in obs-studio-node 0.27) is never used");
  // Over 100%: the fader at 100% and OBS's Gain filter for the rest (400% = +12.04 dB); back under 100% takes it off.
  await h.call("setAudio", { mic: { volume: 4, monitor: "off", syncMs: 120 } });
  assert.deepEqual(h.osnLog().filter((e) => e[0] === "volume" && e[1] === "wl-mic").at(-1), ["volume", "wl-mic", 1]);
  await h.call("setAudio", { mic: { volume: 2, monitor: "off", syncMs: 120 } });
  assert.deepEqual(h.osnLog().filter((e) => e[0] === "filter" && e[1] === "wl-mic-gain").at(-1), ["filter", "wl-mic-gain", { db: 6.02 }]);
  await h.call("setAudio", { mic: { volume: 0.8, monitor: "off", syncMs: 120 } });
  assert.deepEqual(h.osnLog().filter((e) => e[0] === "volume" && e[1] === "wl-mic").at(-1), ["volume", "wl-mic", 0.8]);
  // A source Studio drops and adds back (a rebuilt scene) comes back with its mixer settings, not OBS's 100%.
  await h.call("setScene", { ...swapped, sources: swapped.sources.filter((x) => x.id !== "mic") });
  await h.call("setScene", swapped);
  log = h.osnLog();
  const recreated = log.findLastIndex((e) => e[0] === "input" && e[2] === "wl-mic");
  assert.ok(recreated > log.findIndex((e) => e[0] === "release" && e[1] === "wl-mic"), "the mic was recreated");
  assert.deepEqual(log.slice(recreated).find((e) => e[0] === "volume" && e[1] === "wl-mic"), ["volume", "wl-mic", 0.8]);
  // Dropping the mic took it off its output channel and destroyed its fader; adding it back put it on one again.
  const dropped = log.findLastIndex((e) => e[0] === "release" && e[1] === "wl-mic");
  assert.ok(log.slice(0, dropped).some((e) => e[0] === "output-source" && e[1] > 0 && e[2] === null));
  assert.ok(log.slice(0, dropped).some((e) => e[0] === "fader-destroy" && e[1] === "wl-mic"));
  assert.ok(log.slice(recreated).some((e) => e[0] === "output-source" && e[1] > 0 && e[2] === "wl-mic"));
  assert.deepEqual(await h.call("preview", { show: true, hwnd: new Uint8Array(8), rect: { x: 10, y: 20, width: 960, height: 540 } }), { shown: true });
  assert.ok(h.osnLog().some((e) => e[0] === "resize" && e[2] === 960 && e[3] === 540));
  assert.ok(h.osnLog().some((e) => e[0] === "display" && e[1] === "wl-preview" && e[3] === false), "the preview is drawn on top of the page");

  const relay = await startRelay();
  t.after(() => relay.wss.close());
  const started = await h.call("startStream", { url: `ws://127.0.0.1:${relay.port}/ingest?t=tok`, kbps: 6000 });
  assert.equal(started.encoder.id, "obs_nvenc_h264_tex");
  await h.until(() => h.events.find((e) => e.event === "open"));
  const out = h.osnLog().find((e) => e[0] === "stream-start");
  assert.match(out[1], /^rtmp:\/\/127\.0\.0\.1:\d+\/live$/);
  assert.deepEqual(out[3], { rate_control: "cbr", bitrate: 6000, keyint_sec: 2 });
  assert.match(relay.got.urls[0], /t=tok&a=aac$/);
  await h.until(() => relay.got.bytes > 8000);
  assert.deepEqual([...relay.got.firstBytes], [0x1a, 0x45, 0xdf, 0xa3]); // the stream starts with its Matroska header
  assert.ok(h.events.some((e) => e.event === "relay" && e.data.type === "ready"));

  await h.call("stopStream", {});
  const closed = await h.until(() => h.events.find((e) => e.event === "closed"), 6000);
  assert.equal(relay.got.ended, true);
  assert.equal(closed.data.code, 1000);
  assert.ok(h.osnLog().some((e) => e[0] === "stream-stop"));
});

test("a failed GPU encoder: the link closes for a reconnect, and the reconnect uses the next encoder", { skip }, async (t) => {
  const h = startHost({ MOCK_NVENC_FAIL: "1" });
  t.after(() => h.child.kill());
  await h.until(() => h.events.find((e) => e.event === "hello"));
  await h.call("init", { dir: mock, appData: tmpdir(), version: "test" });
  await h.call("setScene", scene());
  const relay = await startRelay();
  t.after(() => relay.wss.close());
  const first = await h.call("startStream", { url: `ws://127.0.0.1:${relay.port}/ingest?t=a`, kbps: 6000 });
  assert.equal(first.encoder.id, "obs_nvenc_h264_tex");
  const failed = await h.until(() => h.events.find((e) => e.event === "encoder-failed"));
  assert.equal(failed.data.encoder.id, "obs_nvenc_h264_tex");
  const closed = await h.until(() => h.events.find((e) => e.event === "closed"));
  assert.equal(closed.data.code, 4500); // Studio mints a fresh token and calls reconnect, as it does today
  const again = await h.call("reconnectStream", { url: `ws://127.0.0.1:${relay.port}/ingest?t=b` });
  assert.equal(again.encoder.id, "obs_x264");
  await h.until(() => relay.got.urls.length === 2 && relay.got.bytes > 0);
  assert.match(relay.got.urls[1], /t=b&a=aac$/);
  await h.call("stopStream", {});
  await h.until(() => h.events.filter((e) => e.event === "closed").length === 2, 6000);
});

test("the vertical picture: its own canvas and layers, the main picture's copies, its own stream, then gone", { skip }, async (t) => {
  const h = startHost();
  t.after(() => h.child.kill());
  await h.until(() => h.events.find((e) => e.event === "hello"));
  await h.call("init", { dir: mock, appData: tmpdir(), version: "test" });
  await h.call("setScene", scene());
  const vscene = {
    canvas: { width: 1080, height: 1920, fps: 30 },
    sources: [
      { id: "wl-program-blur", kind: "program-blur" },
      { id: "wl-program", kind: "program" },
      { id: "cam", kind: "camera", device: "Cam Link 4K:\\\\?\\usb#1" },
    ],
    layers: [
      { id: "V-bg", source: "wl-program-blur", x: 0, y: 0, w: 1080, h: 1920, fit: "cover" },
      { id: "V-main", source: "wl-program", x: 0, y: 656, w: 1080, h: 608, fit: "contain" },
      { id: "V-cam", source: "cam", x: 0, y: 1300, w: 1080, h: 608, fit: "cover" },
    ],
  };
  // Studio's 9:16 tile asks for the vertical preview before the vertical picture exists: it waits for the canvas.
  const tile = { show: true, canvas: "vertical", hwnd: new Uint8Array(8), rect: { x: 1000, y: 20, width: 270, height: 480 } };
  assert.deepEqual(await h.call("preview", tile), { shown: false, waiting: true });
  assert.ok(!h.osnLog().some((e) => e[0] === "display" && e[1] === "wl-preview-vertical"));
  assert.deepEqual(await h.call("setVerticalScene", vscene), { changed: true });
  let log = h.osnLog();
  // ...and shows once it does: its own display, drawing the vertical canvas (not the main one), at the tile.
  const mainVid = log.find((e) => e[0] === "display" && e[1] === "wl-preview")?.[2];
  const vDisplay = log.find((e) => e[0] === "display" && e[1] === "wl-preview-vertical");
  assert.ok(vDisplay, "the vertical preview display was made");
  assert.equal(vDisplay[3], false, "the vertical preview is drawn on top of the page too");
  assert.ok(vDisplay[2] !== null && vDisplay[2] !== mainVid && vDisplay[2] !== 1, "it draws the vertical canvas");
  assert.ok(log.some((e) => e[0] === "resize" && e[1] === "wl-preview-vertical" && e[2] === 270 && e[3] === 480));
  // Moving the tile moves it; hiding it parks it off screen; the main preview is a separate display.
  assert.deepEqual(await h.call("preview", { ...tile, rect: { x: 1010, y: 30, width: 300, height: 533 } }), { shown: true });
  assert.ok(h.osnLog().some((e) => e[0] === "resize" && e[1] === "wl-preview-vertical" && e[2] === 300 && e[3] === 533));
  assert.deepEqual(await h.call("preview", { show: false, canvas: "vertical" }), { shown: false });
  assert.ok(h.osnLog().some((e) => e[0] === "move" && e[1] === "wl-preview-vertical" && e[2] === -32000));
  assert.deepEqual(await h.call("preview", { show: true, hwnd: new Uint8Array(8), rect: { x: 0, y: 0, width: 960, height: 540 } }), { shown: true });
  assert.ok(h.osnLog().some((e) => e[0] === "display" && e[1] === "wl-preview" && e[2] === 1));
  assert.deepEqual(await h.call("preview", tile), { shown: true });
  log = h.osnLog();
  // The vertical layers live in their own scene, nested on the vertical canvas; each program copy is a scene too.
  assert.ok(log.some((e) => e[0] === "scene" && e[1] === "wl-vertical" && e[2] === true));
  assert.ok(log.some((e) => e[0] === "add-item" && e[1] === "wl-vertical" && e[2] === "wl-program"));
  assert.ok(log.some((e) => e[0] === "scene" && e[1] === "wl-wl-program" && e[2] === true));
  // The camera is shared with the main picture: no second camera source.
  assert.equal(log.filter((e) => e[0] === "input" && e[1] === "dshow_input").length, 1);
  // The main picture's copy holds the main layers, placed where they show in the box (contain: x0.5625).
  const copied = log.filter((e) => e[0] === "add-item" && e[2] === "wl-wl-program").map((e) => e[1]);
  assert.deepEqual(copied, ["wl-game", "wl-cam", "wl-cam"]);
  const camInCopy = log.filter((e) => e[0] === "transform" && e[1] === "wl-cam" && Math.abs(e[2].bounds.x - 400 * 0.5625) < 0.01);
  assert.ok(camInCopy.length >= 1);
  // The program items sit at their boxes, uncropped (the copy's layers are clipped to the box instead); the backdrop
  // is scaled back up.
  const prog = log.filter((e) => e[0] === "transform" && e[1] === "wl-wl-program").at(-1)[2];
  assert.deepEqual(prog.position, { x: 0, y: 656 });
  assert.deepEqual(prog.crop, { left: 0, top: 0, right: 0, bottom: 0 });
  // Copied layers are stretched into the part of them that shows inside the box.
  const copiedGame = log.filter((e) => e[0] === "transform" && e[1] === "wl-game" && e[2].bounds.x > 500 && e[2].bounds.x < 1500).map((e) => e[2]);
  assert.ok(copiedGame.length >= 1);
  for (const t of copiedGame) {
    assert.ok(t.position.x >= 0 && t.position.x + t.bounds.x <= 1080.5);
    assert.ok(t.position.y >= 0 && t.position.y + t.bounds.y <= 608.5);
  }
  const blur = log.filter((e) => e[0] === "transform" && e[1] === "wl-wl-program-blur").at(-1)[2];
  assert.equal(blur.scale.x, 16);

  // Moving the main camera moves its copy too.
  await h.call("setScene", scene(1000));
  log = h.osnLog();
  assert.ok(log.some((e) => e[0] === "transform" && e[1] === "wl-cam" && Math.abs(e[2].position.x - 1000 * 0.5625) < 0.01));

  // Both pictures stream, each to its own relay link; the vertical one's events say so.
  const relay = await startRelay();
  t.after(() => relay.wss.close());
  await h.call("startStream", { url: `ws://127.0.0.1:${relay.port}/ingest?t=main`, kbps: 6000 });
  const v = await h.call("startStream", { url: `ws://127.0.0.1:${relay.port}/ingest?t=vert`, kbps: 4000, canvas: "vertical" });
  assert.ok(v.encoder.id);
  await h.until(() => relay.got.urls.length === 2);
  assert.ok(relay.got.urls.some((u) => /t=vert&a=aac$/.test(u)));
  await h.until(() => h.events.find((e) => e.event === "open" && e.data.canvas === "vertical"));
  await h.until(() => h.events.find((e) => e.event === "stats" && e.data.canvas === "vertical" && e.data.live));
  await assert.rejects(h.call("setVerticalScene", { off: true }), /live/);
  await h.call("stopStream", { canvas: "vertical" });
  await h.until(() => h.events.find((e) => e.event === "closed" && e.data.canvas === "vertical"), 6000);
  assert.ok(!h.events.some((e) => e.event === "closed" && e.data.canvas === "main"));
  await h.call("stopStream", {});
  await h.until(() => h.events.find((e) => e.event === "closed" && e.data.canvas === "main"), 6000);

  // Off: the vertical items, copies and canvas go; the camera stays for the main picture.
  assert.deepEqual(await h.call("setVerticalScene", { off: true }), { changed: true });
  log = h.osnLog();
  assert.ok(log.some((e) => e[0] === "video-destroy"));
  assert.ok(!log.some((e) => e[0] === "release" && e[1] === "wl-cam"));
  // Its preview went first (a display never outlives its canvas); the main preview stays.
  const vGone = log.findIndex((e) => e[0] === "display-destroy" && e[1] === "wl-preview-vertical");
  assert.ok(vGone >= 0 && vGone < log.findLastIndex((e) => e[0] === "video-destroy"));
  assert.ok(!log.some((e) => e[0] === "display-destroy" && e[1] === "wl-preview"));
  // The tile is still open: the next vertical scene brings its preview back on the new canvas.
  await h.call("setVerticalScene", vscene);
  log = h.osnLog();
  assert.equal(log.filter((e) => e[0] === "display" && e[1] === "wl-preview-vertical").length, 2);
});

test("scene switches reuse a camera, and release game capture and browser pages instead of parking them", { skip }, async (t) => {
  const h = startHost();
  t.after(() => h.child.kill());
  await h.until(() => h.events.find((e) => e.event === "hello"));
  await h.call("init", { dir: mock, appData: tmpdir(), version: "test" });
  const a = scene();
  const b = { ...scene(), sources: scene().sources.filter((s) => s.id !== "game"), layers: scene().layers.filter((l) => l.source !== "game") };
  b.sources = [...b.sources, { id: "page", kind: "browser", url: "https://example.com/widget", width: 800, height: 600 }];
  b.layers = [...b.layers, { id: "L-page", source: "page", x: 0, y: 0, w: 800, h: 600 }];
  await h.call("setScene", a);
  await h.call("setScene", b);
  const made = () => h.osnLog().filter((e) => e[0] === "input" && !e[2].startsWith("wl-enum-") && e[2] === "wl-cam");
  const before = made().length;
  for (let i = 0; i < 25; i++) {
    await h.call("setScene", a);
    await h.call("setScene", b);
  }
  assert.equal(made().length, before, "the camera was not created again");
  assert.ok(h.osnLog().some((e) => e[0] === "release" && e[1] === "wl-game"), "game capture is released when the scene leaves it");
  assert.ok(h.osnLog().some((e) => e[0] === "release" && e[1] === "wl-page"), "a browser page is released when the scene leaves it");
  const parked = await h.call("debug", { op: "parked" });
  assert.ok(!parked.ids.includes("game") && !parked.ids.includes("page"));
  assert.equal(parked.max, 2);
  assert.equal(parked.ms, 60_000);
});

test("a parked source is never heard: muted and off monitoring while no scene shows it, its sound back exactly when shown", { skip }, async (t) => {
  const h = startHost();
  t.after(() => h.child.kill());
  await h.until(() => h.events.find((e) => e.event === "hello"));
  await h.call("init", { dir: mock, appData: tmpdir(), version: "test" });
  const a = scene();
  a.sources = [...a.sources, { id: "page", kind: "window", window: "Music:Chrome_WidgetWin_1:chrome.exe" }, { id: "clip", kind: "media", file: "C:\\clips\\intro.mp4" }, { id: "alerts", kind: "browser", url: "https://example.com/alerts", width: 400, height: 300 }];
  a.layers = [...a.layers, { id: "L-page", source: "page", x: 0, y: 0, w: 800, h: 600 }, { id: "L-clip", source: "clip", x: 0, y: 0, w: 640, h: 360 }, { id: "L-alerts", source: "alerts", x: 0, y: 0, w: 400, h: 300 }];
  const b = { ...scene(), sources: scene().sources.filter((s) => s.id !== "game"), layers: scene().layers.filter((l) => l.source !== "game") };
  await h.call("setScene", a);
  // The streamer hears the page in their headphones (monitor and output) at 70%.
  await h.call("setAudio", { page: { volume: 0.7, muted: false, monitor: "output" } });
  const last = (kind, name, from = 0) => h.osnLog().slice(from).filter((e) => e[0] === kind && e[1] === name).at(-1)?.[2];
  assert.equal(last("monitoring", "wl-page"), 2);

  // Scene B doesn't show the page: it's kept alive but silent (muted, monitoring off), and never on an output channel.
  let mark = h.osnLog().length;
  await h.call("setScene", b);
  assert.equal(last("muted", "wl-page", mark), true, "parked page muted");
  assert.equal(last("monitoring", "wl-page", mark), 0, "parked page off the headphones");
  assert.ok(!h.osnLog().some((e) => e[0] === "output-source" && e[2] === "wl-page"));
  assert.ok(!h.osnLog().some((e) => e[0] === "release" && e[1] === "wl-page"), "kept alive");
  assert.ok(h.osnLog().slice(mark).some((e) => e[0] === "release" && e[1] === "wl-game"), "game capture is not parked");
  assert.ok(h.osnLog().slice(mark).some((e) => e[0] === "release" && e[1] === "wl-alerts"), "a browser page is not parked");
  // A media file is never parked: it's released, so it can't keep looping with nobody watching.
  assert.ok(h.osnLog().slice(mark).some((e) => e[0] === "release" && e[1] === "wl-clip"), "media released");
  // Studio changes the page's mixer while it's parked: it must stay silent until shown.
  mark = h.osnLog().length;
  await h.call("setAudio", { page: { volume: 0.5, muted: false, monitor: "output" } });
  assert.equal(last("muted", "wl-page", mark), undefined, "a mixer change doesn't unmute a parked source");
  assert.equal(last("monitoring", "wl-page", mark), undefined);

  // Back to A: the same page, with its sound exactly as the mixer says now (unmuted, monitored, 50%).
  mark = h.osnLog().length;
  await h.call("setScene", a);
  assert.equal(last("muted", "wl-page", mark), false);
  assert.equal(last("monitoring", "wl-page", mark), 2);
  assert.deepEqual(h.osnLog().slice(mark).filter((e) => e[0] === "volume" && e[1] === "wl-page").at(-1), ["volume", "wl-page", 0.5]);
  assert.equal(h.osnLog().filter((e) => e[0] === "input" && e[2] === "wl-page").length, 1, "the page was reused");

  // A muted source stays muted when it comes back (parking never unmutes anything on its own).
  await h.call("setAudio", { page: { volume: 0.5, muted: true, monitor: "off" } });
  await h.call("setScene", b);
  mark = h.osnLog().length;
  await h.call("setScene", a);
  assert.equal(last("muted", "wl-page", mark), true);
  assert.equal(last("monitoring", "wl-page", mark), 0);

  // The mic and desktop audio are never parked: dropped means released and off their channel, as before.
  mark = h.osnLog().length;
  await h.call("setScene", { ...a, sources: a.sources.filter((s) => s.id !== "mic") });
  assert.ok(h.osnLog().slice(mark).some((e) => e[0] === "release" && e[1] === "wl-mic"));
  assert.ok(h.osnLog().slice(mark).some((e) => e[0] === "output-source" && e[1] > 0 && e[2] === null));
});

test("a webcam with its mic off stays muted when it comes back from parking", { skip }, async (t) => {
  const h = startHost();
  t.after(() => h.child.kill());
  await h.until(() => h.events.find((e) => e.event === "hello"));
  await h.call("init", { dir: mock, appData: tmpdir(), version: "test" });
  const a = scene();
  const cam = a.sources.find((s) => s.id === "cam");
  assert.ok(cam, "the test scene has a camera");
  assert.notEqual(cam.audio, true);
  const b = { ...a, sources: a.sources.filter((s) => s.id !== "cam"), layers: a.layers.filter((l) => l.source !== "cam") };
  await h.call("setScene", a);
  await h.call("setScene", b);
  const mark = h.osnLog().length;
  await h.call("setScene", a);
  const muted = h.osnLog().slice(mark).filter((e) => e[0] === "muted" && e[1] === "wl-cam").at(-1);
  assert.deepEqual(muted, ["muted", "wl-cam", true]);
});

test("at most two sources stay parked, a color is dropped before a camera, and they go after a minute", { skip }, async (t) => {
  const h = startHost();
  t.after(() => h.child.kill());
  await h.until(() => h.events.find((e) => e.event === "hello"));
  await h.call("init", { dir: mock, appData: tmpdir(), version: "test" });
  const full = {
    canvas: { width: 1920, height: 1080, fps: 60 },
    sources: [
      { id: "cam", kind: "camera", device: "Cam Link 4K:\\\\?\\usb#1" },
      { id: "win", kind: "window", window: "A:B:c.exe" },
      { id: "mon", kind: "display", monitor: "\\\\?\\DISPLAY1" },
      { id: "box", kind: "color", color: "#112233" },
    ],
    layers: [
      { id: "L-cam", source: "cam", x: 0, y: 0, w: 400, h: 300 },
      { id: "L-win", source: "win", x: 0, y: 0, w: 800, h: 600 },
      { id: "L-mon", source: "mon", x: 0, y: 0, w: 1920, h: 1080 },
      { id: "L-box", source: "box", x: 0, y: 0, w: 100, h: 100 },
    ],
  };
  const onlyCam = { ...full, sources: full.sources.filter((s) => s.id === "cam"), layers: full.layers.filter((l) => l.source === "cam") };
  await h.call("setScene", full);
  await h.call("setScene", onlyCam);
  const parked = await h.call("debug", { op: "parked" });
  assert.deepEqual([...parked.ids].sort(), ["mon", "win"]);
  assert.ok(h.osnLog().some((e) => e[0] === "release" && e[1] === "wl-box"), "the color was released to stay within two parked sources");
  assert.ok(!h.osnLog().some((e) => e[0] === "release" && e[1] === "wl-cam"));
  const gone = await h.call("debug", { op: "sweep", now: Date.now() + 120_000 });
  assert.deepEqual(gone.ids, []);
  assert.ok(h.osnLog().some((e) => e[0] === "release" && e[1] === "wl-win"));
});

test("an idle overlay page is sampled slower, and a scene update does not put it back to 30", { skip }, async (t) => {
  const h = startHost();
  t.after(() => h.child.kill());
  await h.until(() => h.events.find((e) => e.event === "hello"));
  await h.call("init", { dir: mock, appData: tmpdir(), version: "test" });
  const sceneOv = (fps = 30) => ({
    canvas: { width: 1920, height: 1080, fps: 60 },
    sources: [{ id: "ov", kind: "overlay", url: "http://127.0.0.1:9/overlay.html?plane=1&fps=30", fps }],
    layers: [{ id: "L-ov", source: "ov", x: 0, y: 0, w: 1920, h: 1080 }],
  });
  await h.call("setScene", sceneOv());
  assert.deepEqual(await h.call("setOverlayPace", { page: "m1", fps: 2 }), { ok: true, updated: 1 });
  assert.deepEqual(h.osnLog().filter((e) => e[0] === "update" && e[1] === "wl-ov").at(-1), ["update", "wl-ov", { fps: 2 }]);
  await h.call("setScene", sceneOv());
  assert.equal(h.osnLog().filter((e) => e[0] === "update" && e[1] === "wl-ov" && e[2].fps === 30).length, 0);
  await h.call("setOverlayPace", { page: "m1", fps: 30 });
  assert.equal(h.osnLog().filter((e) => e[0] === "update" && e[1] === "wl-ov").at(-1)[2].fps, 30);
});

test("a camera chroma key and a circle mask become OBS filters", { skip }, async (t) => {
  const h = startHost();
  t.after(() => h.child.kill());
  await h.until(() => h.events.find((e) => e.event === "hello"));
  await h.call("init", { dir: mock, appData: tmpdir(), version: "test" });
  await h.call("setScene", {
    canvas: { width: 1920, height: 1080, fps: 60 },
    sources: [{ id: "cam", kind: "camera", device: "Cam Link 4K:\\\\?\\usb#1", chroma: { color: "#00ff00" }, mask: "circle" }],
    layers: [{ id: "L-cam", source: "cam", x: 0, y: 0, w: 640, h: 360 }],
  });
  const added = h.osnLog().filter((e) => e[0] === "filter-add" && String(e[1]).startsWith("wl-cam-"));
  assert.equal(added.length, 2);
  assert.equal(added.find((e) => e[2] === "chroma_key_filter_v2")[3].key_color, 0x00ff00);
  const mask = added.find((e) => e[2] === "mask_filter");
  assert.equal(mask[3].type, 0);
  assert.match(mask[3].image, /circle\.png$/);
});

test("a refused process priority does not stop the engine", { skip }, async (t) => {
  const h = startHost({ MOCK_PRIORITY_FAIL: "1" });
  t.after(() => h.child.kill());
  await h.until(() => h.events.find((e) => e.event === "hello"));
  const init = await h.call("init", { dir: mock, appData: tmpdir(), version: "test" });
  assert.equal(init.ready, true);
  assert.deepEqual(init.priority, { process: null, gpu: null });
  assert.equal(h.osnLog().some((e) => e[0] === "priority"), false);
  assert.deepEqual(h.osnLog().find((e) => e[0] === "gpu-render"), ["gpu-render", true]);
  const stats = await h.until(() => h.events.find((e) => e.event === "stats"));
  assert.deepEqual(stats.data.priority, { process: null, gpu: null });
});

test("an overlay is not sampled faster than the stream, and an idle page still drops to 2", { skip }, async (t) => {
  const h = startHost();
  t.after(() => h.child.kill());
  await h.until(() => h.events.find((e) => e.event === "hello"));
  await h.call("init", { dir: mock, appData: tmpdir(), version: "test" });
  await h.call("setScene", {
    canvas: { width: 1920, height: 1080, fps: 30 },
    sources: [{ id: "ov", kind: "overlay", url: "http://127.0.0.1:9/overlay.html?plane=0&fps=60", fps: 60 }],
    layers: [{ id: "L-ov", source: "ov", x: 0, y: 0, w: 1920, h: 1080 }],
  });
  const made = h.osnLog().find((e) => e[0] === "input" && e[2] === "wl-ov");
  assert.equal(made[3].fps, 30);
  assert.match(made[3].url, /cap=30/);
  assert.deepEqual(await h.call("setOverlayPace", { page: "m0", fps: 60 }), { ok: true, updated: 0 });
  assert.deepEqual(await h.call("setOverlayPace", { page: "m0", fps: 2 }), { ok: true, updated: 1 });
  assert.equal(h.osnLog().filter((e) => e[0] === "update" && e[1] === "wl-ov").at(-1)[2].fps, 2);
  assert.deepEqual(await h.call("setOverlayPace", { page: "m0", fps: 60 }), { ok: true, updated: 1 });
  assert.equal(h.osnLog().filter((e) => e[0] === "update" && e[1] === "wl-ov").at(-1)[2].fps, 30);
});
