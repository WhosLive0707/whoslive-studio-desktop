// The engine host's whole flow, outside Electron and Windows: the bundled dist/engine-host.cjs (npm run build)
// against a stand-in obs-studio-node and ffmpeg, streaming to a local stand-in relay. Proves Studio's calls drive
// OBS the right way and the stream reaches the relay; the real OBS is exercised by the Windows smoke test in CI.
import { test } from "node:test";
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";
import { readPng } from "./fixtures/png.mjs";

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
  // OBS's default priority while nothing is streamed or recorded: a game in front gets the processor as next to OBS.
  assert.deepEqual(init.priority, { process: "Normal", gpu: null });
  assert.deepEqual(h.osnLog().find((e) => e[0] === "browser-hw"), ["browser-hw", true]);
  assert.deepEqual(h.osnLog().filter((e) => e[0] === "priority"), [["priority", "Normal"]]);
  assert.deepEqual(h.osnLog().find((e) => e[0] === "gpu-render"), ["gpu-render", true]);
  const pri = await h.until(() => h.events.find((e) => e.event === "stats" && e.data.priority?.process === "Normal"));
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
  // OBS draws the selection box just outside the layer: the main preview keeps room for it on all four sides.
  assert.deepEqual(h.osnLog().find((e) => e[0] === "padding" && e[1] === "wl-preview"), ["padding", "wl-preview", 2]);

  const relay = await startRelay();
  t.after(() => relay.wss.close());
  const started = await h.call("startStream", { url: `ws://127.0.0.1:${relay.port}/ingest?t=tok`, kbps: 6000 });
  assert.equal(started.encoder.id, "obs_nvenc_h264_tex");
  await h.until(() => h.events.find((e) => e.event === "open"));
  const out = h.osnLog().find((e) => e[0] === "stream-start");
  assert.match(out[1], /^rtmp:\/\/127\.0\.0\.1:\d+\/live$/);
  assert.deepEqual(out[3], { rate_control: "cbr", bitrate: 6000, keyint_sec: 2 });
  // No dynamic bitrate: changing the encoder's bitrate mid-stream can stop a hardware encoder for good.
  assert.deepEqual(out[4], { dynamicBitrate: false });
  // One planned rendition: the same main encode as before, no extra picture canvas or encoder.
  assert.ok(h.osnLog().some((e) => e[0] === "encoder" && e[2] === "wl-video"));
  assert.ok(!h.osnLog().some((e) => e[0] === "encoder" && /^wl-video-r/.test(e[2])));
  assert.ok(!h.osnLog().some((e) => e[0] === "scene" && /^wl-r/.test(e[1])));
  assert.match(relay.got.urls[0], /t=tok&a=aac$/);
  await h.until(() => relay.got.bytes > 8000);
  assert.deepEqual([...relay.got.firstBytes], [0x1a, 0x45, 0xdf, 0xa3]); // the stream starts with its Matroska header
  assert.ok(h.events.some((e) => e.event === "relay" && e.data.type === "ready"));
  // Live: Above Normal, so a busy game can't starve the encode (OBS's own setting for that).
  const up = await h.until(() => h.events.find((e) => e.event === "stats" && e.data.live && e.data.priority?.process === "AboveNormal"), 4000);
  assert.ok(up);
  assert.deepEqual(h.osnLog().filter((e) => e[0] === "priority").map((e) => e[1]), ["Normal", "AboveNormal"]);

  await h.call("stopStream", {});
  const closed = await h.until(() => h.events.find((e) => e.event === "closed"), 6000);
  assert.equal(relay.got.ended, true);
  assert.equal(closed.data.code, 1000);
  assert.ok(h.osnLog().some((e) => e[0] === "stream-stop"));
  // The stream ended: back to OBS's default, once.
  const at = h.events.length;
  await h.until(() => h.events.slice(at).find((e) => e.event === "stats" && e.data.priority?.process === "Normal"), 4000);
  assert.deepEqual(h.osnLog().filter((e) => e[0] === "priority").map((e) => e[1]), ["Normal", "AboveNormal", "Normal"]);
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

test("a GPU encoder that never starts: OBS stops before a frame, the close says why, and the reconnect uses the next encoder", { skip }, async (t) => {
  const h = startHost({ MOCK_START_FAIL: "-4" });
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
  assert.equal(closed.data.code, 4500);
  assert.equal(closed.data.why, "obs:-4");
  // The stop is in the app's log with OBS's code and how many frames went out.
  const logged = await h.until(() => h.events.find((e) => e.event === "log" && /stopped code=-4 frames=0/.test(e.data?.msg ?? "")));
  assert.equal(logged.data.level, "error");
  const again = await h.call("reconnectStream", { url: `ws://127.0.0.1:${relay.port}/ingest?t=b` });
  assert.equal(again.encoder.id, "obs_x264");
  await h.until(() => relay.got.urls.length === 2 && relay.got.bytes > 0);
  await h.call("stopStream", {});
  await h.until(() => h.events.filter((e) => e.event === "closed").length === 2, 6000);
});

test("encoders an earlier engine found broken this session are skipped from the first start", { skip }, async (t) => {
  const h = startHost();
  t.after(() => h.child.kill());
  await h.until(() => h.events.find((e) => e.event === "hello"));
  await h.call("init", { dir: mock, appData: tmpdir(), version: "test", failedEncoders: ["obs_nvenc_h264_tex", "not-an-encoder"] });
  await h.call("setScene", scene());
  const relay = await startRelay();
  t.after(() => relay.wss.close());
  const first = await h.call("startStream", { url: `ws://127.0.0.1:${relay.port}/ingest?t=a`, kbps: 6000 });
  assert.equal(first.encoder.id, "obs_x264");
  await h.call("stopStream", {});
  await h.until(() => h.events.find((e) => e.event === "closed"), 6000);
});

test("ffmpeg.exe can't run on this PC: the same Go Live starts on the built-in bridge, and later streams stay on it", { skip }, async (t) => {
  const h = startHost({ MOCK_FFMPEG_FAIL: "1" });
  t.after(() => h.child.kill());
  await h.until(() => h.events.find((e) => e.event === "hello"));
  await h.call("init", { dir: mock, appData: tmpdir(), version: "test" });
  await h.call("setScene", scene());
  const relay = await startRelay();
  t.after(() => relay.wss.close());
  const first = await h.call("startStream", { url: `ws://127.0.0.1:${relay.port}/ingest?t=a`, kbps: 6000 });
  assert.equal(first.encoder.id, "obs_nvenc_h264_tex");
  const open = await h.until(() => h.events.find((e) => e.event === "open"));
  assert.equal(open.data.bridge, "js");
  // The app hears it, to remember for a restarted engine; Studio never saw the failed try as a closed stream.
  assert.ok(h.events.some((e) => e.event === "bridge" && e.data?.kind === "js"));
  assert.equal(h.events.filter((e) => e.event === "closed").length, 0);
  assert.ok(h.events.some((e) => e.event === "log" && /built-in bridge/.test(e.data?.msg ?? "")));
  // OBS publishes to the app itself: rtmp://127.0.0.1:<port>/live with the link's key, and one token reached the relay.
  const started = h.osnLog().filter((l) => l[0] === "stream-start");
  assert.match(started.at(-1)[1], /^rtmp:\/\/127\.0\.0\.1:\d+\/live$/);
  assert.equal(relay.got.urls.length, 1);
  // A reconnect (a fresh token) goes straight to the built-in bridge.
  const again = await h.call("reconnectStream", { url: `ws://127.0.0.1:${relay.port}/ingest?t=b` });
  assert.equal(again.encoder.id, "obs_nvenc_h264_tex");
  await h.until(() => h.events.filter((e) => e.event === "open").length === 2);
  assert.equal(h.events.filter((e) => e.event === "open")[1].data.bridge, "js");
  await h.call("stopStream", {});
  await h.until(() => h.events.some((e) => e.event === "closed"), 6000);
});

test("ffmpeg.exe runs but OBS can't reach it: the stream closes with OBS's reason and the reconnect uses the built-in bridge", { skip }, async (t) => {
  const h = startHost({ MOCK_FFMPEG_SILENT: "1", MOCK_CONNECT_FAIL: "1" });
  t.after(() => h.child.kill());
  await h.until(() => h.events.find((e) => e.event === "hello"));
  await h.call("init", { dir: mock, appData: tmpdir(), version: "test" });
  await h.call("setScene", scene());
  const relay = await startRelay();
  t.after(() => relay.wss.close());
  await h.call("startStream", { url: `ws://127.0.0.1:${relay.port}/ingest?t=a`, kbps: 6000 });
  const closed = await h.until(() => h.events.find((e) => e.event === "closed"));
  assert.equal(closed.data.code, 4500);
  assert.equal(closed.data.why, "obs:-2");
  assert.equal(h.events.find((e) => e.event === "open").data.bridge, "ffmpeg");
  assert.ok(h.events.some((e) => e.event === "bridge" && e.data?.kind === "js"));
  assert.ok(h.events.some((e) => e.event === "log" && /can't be used on this PC \(obs:-2\)/.test(e.data?.msg ?? "")));
  await h.call("reconnectStream", { url: `ws://127.0.0.1:${relay.port}/ingest?t=b` });
  await h.until(() => h.events.filter((e) => e.event === "open").length === 2);
  assert.equal(h.events.filter((e) => e.event === "open")[1].data.bridge, "js");
  await h.call("stopStream", {});
  await h.until(() => h.events.filter((e) => e.event === "closed").length === 2, 6000);
});

test("an engine the app told ffmpeg.exe is unusable starts straight on the built-in bridge", { skip }, async (t) => {
  const h = startHost({ MOCK_FFMPEG_FAIL: "1" });
  t.after(() => h.child.kill());
  await h.until(() => h.events.find((e) => e.event === "hello"));
  await h.call("init", { dir: mock, appData: tmpdir(), version: "test", bridge: "js" });
  await h.call("setScene", scene());
  const relay = await startRelay();
  t.after(() => relay.wss.close());
  await h.call("startStream", { url: `ws://127.0.0.1:${relay.port}/ingest?t=a`, kbps: 6000 });
  const open = await h.until(() => h.events.find((e) => e.event === "open"));
  assert.equal(open.data.bridge, "js");
  // Nothing to switch: no second try, no "bridge" event.
  assert.equal(h.events.filter((e) => e.event === "bridge").length, 0);
  assert.equal(relay.got.urls.length, 1);
  await h.call("stopStream", {});
  await h.until(() => h.events.some((e) => e.event === "closed"), 6000);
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
  assert.deepEqual(log.find((e) => e[0] === "padding" && e[1] === "wl-preview-vertical"), ["padding", "wl-preview-vertical", 2], "OBS draws its selection box there too, so room for it");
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

test("an extra picture: its own encode, a scaled canvas only when size or fps differs, main stays live", { skip }, async (t) => {
  const h = startHost();
  t.after(() => h.child.kill());
  await h.until(() => h.events.find((e) => e.event === "hello"));
  await h.call("init", { dir: mock, appData: tmpdir(), version: "test" });
  await h.call("setScene", { ...scene(), canvas: { width: 2560, height: 1440, fps: 60 } });
  const relay = await startRelay();
  t.after(() => relay.wss.close());
  await h.call("startStream", { url: `ws://127.0.0.1:${relay.port}/ingest?t=main`, kbps: 18000, width: 2560, height: 1440, fps: 60 });
  await h.until(() => h.events.find((e) => e.event === "open" && (e.data.canvas === "main" || !e.data.canvas)));
  const videosBefore = h.osnLog().filter((e) => e[0] === "video-set").length;
  // Same size and fps as the main mix: a second encoder, no second canvas.
  await h.call("startStream", { url: `ws://127.0.0.1:${relay.port}/ingest?t=same`, kbps: 6000, width: 2560, height: 1440, fps: 60, canvas: "r2" });
  await h.until(() => h.events.find((e) => e.event === "open" && e.data.canvas === "r2"));
  assert.equal(h.osnLog().filter((e) => e[0] === "video-set").length, videosBefore);
  assert.ok(h.osnLog().some((e) => e[0] === "encoder" && e[2] === "wl-video-r2" && e[3]?.bitrate === 6000));
  await h.call("stopStream", { canvas: "r2" });
  await h.until(() => h.events.find((e) => e.event === "closed" && e.data.canvas === "r2"), 6000);
  assert.ok(!h.events.some((e) => e.event === "closed" && (e.data.canvas === "main" || !e.data.canvas)));
  // Kick's 1080p60 beside a 1440p main picture: its own canvas, scaled down, 8000 kbps, 2 s keyframes.
  await h.call("startStream", { url: `ws://127.0.0.1:${relay.port}/ingest?t=kick`, kbps: 8000, width: 1920, height: 1080, fps: 60, canvas: "r1" });
  await h.until(() => h.events.find((e) => e.event === "open" && e.data.canvas === "r1"));
  await h.until(() => relay.got.urls.length === 3);
  const scaled = h.osnLog().filter((e) => e[0] === "video-set" && e[4] === 1920 && e[5] === 1080);
  assert.ok(scaled.length >= 1, "the extra picture's canvas is scaled to 1080p");
  const kickEnc = h.osnLog().filter((e) => e[0] === "encoder" && e[2] === "wl-video-r1").at(-1);
  assert.equal(kickEnc[3].bitrate, 8000);
  assert.equal(kickEnc[3].keyint_sec, 2);
  const format = h.events.find((e) => e.event === "format" && e.data.canvas === "r1");
  assert.deepEqual({ width: format.data.width, height: format.data.height, fps: format.data.fps, kbps: format.data.kbps }, { width: 1920, height: 1080, fps: 60, kbps: 8000 });
  await h.until(() => h.events.find((e) => e.event === "stats" && e.data.canvas === "r1" && e.data.live));
  await h.call("stopStream", { canvas: "r1" });
  await h.until(() => h.events.find((e) => e.event === "closed" && e.data.canvas === "r1"), 6000);
  assert.ok(!h.events.some((e) => e.event === "closed" && (e.data.canvas === "main" || !e.data.canvas)));
  await h.call("stopStream", {});
  await h.until(() => h.events.find((e) => e.event === "closed" && (e.data.canvas === "main" || !e.data.canvas)), 6000);
});

test("the output window for TikTok LIVE Studio: the vertical picture in its own display, kept while it's open, then gone", { skip }, async (t) => {
  const h = startHost();
  t.after(() => h.child.kill());
  await h.until(() => h.events.find((e) => e.event === "hello"));
  await h.call("init", { dir: mock, appData: tmpdir(), version: "test" });
  await h.call("setScene", scene());
  await h.call("preview", { show: true, hwnd: new Uint8Array(8), rect: { x: 0, y: 0, width: 960, height: 540 } });
  const vscene = {
    canvas: { width: 1080, height: 1920, fps: 30 },
    sources: [{ id: "wl-program", kind: "program" }],
    layers: [{ id: "V-main", source: "wl-program", x: 0, y: 656, w: 1080, h: 608, fit: "contain" }],
  };
  const win = { show: true, hwnd: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]), rect: { x: 0, y: 0, width: 540, height: 960 } };
  const displays = () => h.osnLog().filter((e) => e[0] === "display" && e[1] === "wl-output-vertical");
  const canvasesGone = () => h.osnLog().filter((e) => e[0] === "video-destroy").length;
  // Opened before Studio sent a vertical picture: it waits for the canvas, then shows it.
  assert.deepEqual(await h.call("outputWindow", win), { shown: false, waiting: true });
  assert.equal(displays().length, 0);
  assert.deepEqual(await h.call("setVerticalScene", vscene), { changed: true });
  let log = h.osnLog();
  const mainVid = log.find((e) => e[0] === "display" && e[1] === "wl-preview")?.[2];
  const out = displays()[0];
  assert.ok(out, "the output window's display was made");
  assert.deepEqual(log.find((e) => e[0] === "padding" && e[1] === "wl-output-vertical"), ["padding", "wl-output-vertical", 0], "TikTok gets the whole picture, edge to edge");
  assert.ok(out[2] !== null && out[2] !== mainVid, "it draws the vertical canvas, not the main one");
  assert.ok(log.some((e) => e[0] === "resize" && e[1] === "wl-output-vertical" && e[2] === 540 && e[3] === 960));
  // Resizing the window resizes the picture in it.
  assert.deepEqual(await h.call("outputWindow", { ...win, rect: { x: 0, y: 0, width: 720, height: 1280 } }), { shown: true });
  assert.ok(h.osnLog().some((e) => e[0] === "resize" && e[1] === "wl-output-vertical" && e[2] === 720 && e[3] === 1280));
  assert.equal(displays().length, 1, "the same display, not a new one");
  // Studio takes the vertical picture away (the 9:16 tile closes, a stream ends): it stays for the output window.
  const before = canvasesGone();
  assert.deepEqual(await h.call("setVerticalScene", { off: true }), { changed: false, kept: "output" });
  assert.equal(canvasesGone(), before);
  assert.ok(!h.osnLog().some((e) => e[0] === "display-destroy" && e[1] === "wl-output-vertical"));
  // The window closes: its display goes, then the vertical picture Studio took away.
  assert.deepEqual(await h.call("outputWindow", { show: false }), { shown: false });
  log = h.osnLog();
  const dGone = log.findIndex((e) => e[0] === "display-destroy" && e[1] === "wl-output-vertical");
  const vGone = log.findLastIndex((e) => e[0] === "video-destroy");
  assert.ok(dGone >= 0 && vGone > dGone, "the display goes, then its canvas");
  // Opened again on another window: a new display once Studio sends the vertical picture again.
  assert.deepEqual(await h.call("outputWindow", { ...win, hwnd: new Uint8Array([9, 9, 9, 9, 9, 9, 9, 9]) }), { shown: false, waiting: true });
  await h.call("setVerticalScene", vscene);
  assert.equal(displays().length, 2);
  // Taken away and then wanted again while it's open: the picture Studio wants stays after the window closes.
  await h.call("setVerticalScene", { off: true });
  await h.call("setVerticalScene", vscene);
  const kept = canvasesGone();
  await h.call("outputWindow", { show: false });
  assert.equal(canvasesGone(), kept);
  // The main preview was never touched.
  assert.ok(!h.osnLog().some((e) => e[0] === "display-destroy" && e[1] === "wl-preview"));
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

test("a camera chroma key is an OBS filter on the camera; a circle is drawn per layer with OBS's alpha mask", { skip }, async (t) => {
  const h = startHost();
  t.after(() => h.child.kill());
  await h.until(() => h.events.find((e) => e.event === "hello"));
  await h.call("init", { dir: mock, appData: tmpdir(), version: "test" });
  await h.call("setScene", {
    canvas: { width: 1920, height: 1080, fps: 60 },
    sources: [{ id: "cam", kind: "camera", device: "Cam Link 4K:\\\\?\\usb#1", chroma: { color: "#00ff00" }, mask: "circle" }],
    layers: [{ id: "L-cam", source: "cam", x: 0, y: 0, w: 640, h: 360 }],
  });
  const log = h.osnLog();
  const added = log.filter((e) => e[0] === "filter-add" && String(e[1]).startsWith("wl-cam-"));
  assert.equal(added.length, 1, "only the chroma key goes on the camera itself");
  assert.equal(added[0][2], "chroma_key_filter_v2");
  assert.equal(added[0][3].key_color, 0x00ff00);
  // The round layer is its own nested scene in the picture, with the mask OBS reads: the effect's file name as "type"
  // and the circle as "image_path".
  assert.ok(log.some((e) => e[0] === "scene" && e[1] === "wl-circle-m-L-cam" && e[2] === true));
  assert.ok(log.some((e) => e[0] === "add-item" && e[1] === "wl-circle-m-L-cam" && e[2] === "wl-program"));
  assert.ok(log.some((e) => e[0] === "add-item" && e[1] === "wl-cam" && e[2] === "wl-circle-m-L-cam"));
  assert.ok(!log.some((e) => e[0] === "add-item" && e[1] === "wl-cam" && e[2] === "wl-program"), "not straight on the canvas");
  const mask = log.find((e) => e[0] === "filter-add" && e[1] === "wl-circle-m-L-cam-mask");
  assert.equal(mask[2], "mask_filter");
  assert.equal(mask[3].type, "mask_alpha_filter.effect");
  assert.equal(mask[3].stretch, true);
  // A 16:9 box: the pill Studio draws there (both ends round), not a squashed circle.
  assert.match(mask[3].image_path, /round-1\.78\.png$/);
  assert.ok(existsSync(mask[3].image_path), "the mask image is written");
  // The nested item sits at the box, scaled down from the canvas; the camera fills the nested scene.
  const outer = await h.until(() => h.osnLog().filter((e) => e[0] === "transform" && e[1] === "wl-circle-m-L-cam").at(-1));
  assert.deepEqual(outer[2].position, { x: 0, y: 0 });
  assert.deepEqual(outer[2].scale, { x: 640 / 1920, y: 360 / 1080 });
  assert.deepEqual(outer[2].crop, { left: 0, top: 0, right: 0, bottom: 0 });
  const inner = await h.until(() => h.osnLog().filter((e) => e[0] === "transform" && e[1] === "wl-cam" && e[2].visible).at(-1));
  assert.deepEqual(inner[2].bounds, { x: 1920, y: 1080 });
  // No longer round: the camera goes straight on the canvas and the nested scene goes.
  await h.call("setScene", {
    canvas: { width: 1920, height: 1080, fps: 60 },
    sources: [{ id: "cam", kind: "camera", device: "Cam Link 4K:\\\\?\\usb#1", chroma: { color: "#00ff00" } }],
    layers: [{ id: "L-cam", source: "cam", x: 0, y: 0, w: 640, h: 360 }],
  });
  const after = h.osnLog();
  assert.ok(after.some((e) => e[0] === "remove-item" && e[1] === "wl-circle-m-L-cam" && e[2] === "wl-program"));
  assert.ok(after.some((e) => e[0] === "add-item" && e[1] === "wl-cam" && e[2] === "wl-program"));
  assert.ok(after.some((e) => e[0] === "filter-release" && e[1] === "wl-circle-m-L-cam-mask"));
  assert.equal(after.filter((e) => e[0] === "input" && e[1] === "dshow_input").length, 1, "the camera itself was never recreated");
});

test("a camera that's a rectangle in the main picture and a bubble in the vertical one", { skip }, async (t) => {
  const h = startHost();
  t.after(() => h.child.kill());
  await h.until(() => h.events.find((e) => e.event === "hello"));
  await h.call("init", { dir: mock, appData: tmpdir(), version: "test" });
  const cam = { id: "cam", kind: "camera", device: "Cam Link 4K:\\\\?\\usb#1" };
  await h.call("setScene", { canvas: { width: 1920, height: 1080, fps: 60 }, sources: [cam], layers: [{ id: "L-cam", source: "cam", x: 1500, y: 700, w: 400, h: 225, fit: "cover" }] });
  await h.call("setVerticalScene", {
    canvas: { width: 1080, height: 1920, fps: 30 },
    sources: [{ ...cam, mask: "circle" }],
    layers: [{ id: "V-cam", source: "cam", x: 340, y: 1300, w: 400, h: 400, fit: "cover" }],
  });
  const log = h.osnLog();
  // One camera, a rectangle on the main canvas and, in the vertical picture, a nested scene with the alpha mask.
  assert.equal(log.filter((e) => e[0] === "input" && e[1] === "dshow_input").length, 1);
  assert.ok(log.some((e) => e[0] === "add-item" && e[1] === "wl-cam" && e[2] === "wl-program"));
  assert.ok(log.some((e) => e[0] === "add-item" && e[1] === "wl-circle-v-V-cam" && e[2] === "wl-vertical"));
  assert.ok(log.some((e) => e[0] === "add-item" && e[1] === "wl-cam" && e[2] === "wl-circle-v-V-cam"));
  assert.ok(!log.some((e) => e[0] === "filter-add" && String(e[1]).startsWith("wl-cam-")), "no mask on the camera itself");
  const vmask = log.find((e) => e[0] === "filter-add" && e[1] === "wl-circle-v-V-cam-mask")?.[3];
  assert.equal(vmask.type, "mask_alpha_filter.effect");
  assert.match(vmask.image_path, /round-1\.00\.png$/, "a square box: a circle");
  assert.ok(!log.some((e) => e[0] === "scene" && e[1] === "wl-circle-m-L-cam"), "the main picture's layer isn't round");
  // The bubble: at its box, scaled down from the vertical canvas; the camera's middle square fills the nested scene.
  const outer = await h.until(() => h.osnLog().filter((e) => e[0] === "transform" && e[1] === "wl-circle-v-V-cam").at(-1));
  assert.deepEqual(outer[2].position, { x: 340, y: 1300 });
  assert.deepEqual(outer[2].scale, { x: 400 / 1080, y: 400 / 1920 });
  const inner = await h.until(() => h.osnLog().filter((e) => e[0] === "transform" && e[1] === "wl-cam" && e[2].bounds?.x === 1080 && e[2].bounds?.y === 1920).at(-1));
  // The stand-in camera is 1280x720: cover in a square cuts 280 off each side.
  assert.deepEqual(inner[2].crop, { left: 280, top: 0, right: 280, bottom: 0 });
  assert.deepEqual(inner[2].position, { x: 0, y: 0 });
  // The vertical picture goes: its bubble and nested scene go, the main picture's camera stays.
  await h.call("setVerticalScene", null);
  const after = h.osnLog();
  assert.ok(after.some((e) => e[0] === "filter-release" && e[1] === "wl-circle-v-V-cam-mask"));
  assert.ok(!after.some((e) => e[0] === "remove-item" && e[1] === "wl-cam" && e[2] === "wl-program"));
});

test("a round layer's mask an older version left, one OBS can't read, is replaced with one it can", { skip }, async (t) => {
  const h = startHost();
  t.after(() => h.child.kill());
  await h.until(() => h.events.find((e) => e.event === "hello"));
  const appData = mkdtempSync(path.join(tmpdir(), "wl-appdata-"));
  const old = path.join(appData, "masks", "round-1.00.png");
  mkdirSync(path.dirname(old), { recursive: true });
  // As older versions wrote it: a PNG signature and header with four stray bytes where the checksum goes.
  writeFileSync(old, Buffer.concat([Buffer.from("89504e470d0a1a0a0000000d49484452", "hex"), Buffer.alloc(13), Buffer.alloc(4), Buffer.from("aa6971de", "hex")]));
  assert.throws(() => readPng(readFileSync(old)), "the old file is one OBS refuses");
  await h.call("init", { dir: mock, appData, version: "test" });
  await h.call("setScene", {
    canvas: { width: 1920, height: 1080, fps: 60 },
    sources: [{ id: "cam", kind: "camera", device: "Cam Link 4K:\\\\?\\usb#1", mask: "circle" }],
    layers: [{ id: "L-cam", source: "cam", x: 1500, y: 700, w: 300, h: 300 }],
  });
  const mask = await h.until(() => h.osnLog().find((e) => e[0] === "filter-add" && e[1] === "wl-circle-m-L-cam-mask"));
  assert.equal(mask[3].image_path, old, "the same file, rewritten");
  const png = readPng(readFileSync(old));
  assert.deepEqual([png.w, png.h], [1024, 1024]);
  assert.equal(png.alpha(512, 512), 255, "inside the circle");
  assert.equal(png.alpha(0, 0), 0, "the box's corner is cut off");
  assert.deepEqual(readdirSync(path.dirname(old)), ["round-1.00.png"], "nothing left beside it");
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

/* ---------------- Record and Clip ---------------- */

const recFolder = () => path.join(mkdtempSync(path.join(tmpdir(), "wl-rec-")), "WhosLive Studio");
const inFolder = (file, dir) => typeof file === "string" && path.dirname(file) === dir && file.endsWith(".mp4") && existsSync(file);

test("Record: the main picture to an MP4 on its own encoder, live or not; Clip stays off while live", { skip }, async (t) => {
  const h = startHost();
  t.after(() => h.child.kill());
  await h.until(() => h.events.find((e) => e.event === "hello"));
  const dir = recFolder(); // not there yet: the engine makes it
  await h.call("init", { dir: mock, appData: tmpdir(), version: "test", recordings: dir });
  // Nothing to stop and nothing to clip yet; no recording before there's a picture.
  assert.deepEqual(await h.call("stopRecording", {}), { state: "stopped", file: "", seconds: 0 });
  await assert.rejects(h.call("saveClip", {}), /replay buffer first/);
  await assert.rejects(h.call("startRecording", {}), /nothing to record/);
  await h.call("setScene", scene());

  const started = await h.call("startRecording", {});
  assert.equal(started.ok, true);
  assert.equal(started.encoder.id, "obs_nvenc_h264_tex");
  assert.ok(existsSync(dir));
  let log = h.osnLog();
  const rec = log.find((e) => e[0] === "rec-start")[1];
  assert.equal(rec.path, dir);
  assert.equal(rec.format, "mp4");
  assert.match(rec.fileFormat, /^WhosLive %CCYY-%MM-%DD %hh-%mm-%ss$/);
  assert.match(rec.muxerSettings, /movflags=frag_keyframe\+empty_moov/); // a crash still leaves a playable file
  assert.equal(rec.mixer, 1); // track 1: the stream's sound
  assert.equal(rec.useStreamEncoders, false);
  assert.equal(rec.encoder, "wl-record-video");
  assert.equal(rec.settings.bitrate, 15_000); // 1080p60
  assert.equal(rec.video, 1); // the main picture
  assert.deepEqual(log.filter((e) => e[0] === "audio-track-at"), [["audio-track-at", "wl-stream", 1]]);
  await h.until(() => h.events.find((e) => e.event === "recording" && e.data.state === "started"));
  assert.ok(Math.abs(started.startedAt - Date.now()) < 5000);
  // Studio reloaded mid-recording and presses Rec: it gets the running recording back, not a second one.
  const again = await h.call("startRecording", {});
  assert.deepEqual([again.ok, again.already, again.startedAt], [true, true, started.startedAt]);
  assert.equal(h.osnLog().filter((e) => e[0] === "rec-start").length, 1);

  // A stream while recording: it shares track 1 and doesn't rescale the recorded picture. Clip is off (recording.js
  // CLIPS_ON): no replay buffer runs on the stream, so a dropped link can't hang on tearing one down.
  const relay = await startRelay();
  t.after(() => relay.wss.close());
  await h.call("startStream", { url: `ws://127.0.0.1:${relay.port}/ingest?t=rec`, kbps: 6000, width: 1280, height: 720 });
  const format = await h.until(() => h.events.find((e) => e.event === "format"));
  assert.deepEqual([format.data.width, format.data.height], [1920, 1080]);
  assert.ok(!h.osnLog().some((e) => e[0] === "video-set" && e[1] === 1 && e[4] === 1280), "the recorded picture keeps its size");
  await h.until(() => h.events.find((e) => e.event === "open"));
  log = h.osnLog();
  assert.equal(log.filter((e) => e[0] === "audio-track").length, 1);
  assert.ok(!log.some((e) => e[0] === "rb-start"), "no replay buffer while Clip is off");
  assert.ok(!h.events.some((e) => e.event === "clips" && e.data.ready));
  assert.deepEqual(log.filter((e) => e[0] === "encoder").map((e) => e[2]), ["wl-record-video", "wl-video"]);
  await assert.rejects(h.call("saveClip", {}), /replay buffer first/);

  // The stream ends: nothing of Clip to tear down, and the recording keeps going.
  await h.call("stopStream", {});
  await h.until(() => h.events.find((e) => e.event === "closed"), 6000);
  log = h.osnLog();
  assert.ok(!log.some((e) => e[0] === "rb-destroy"));
  assert.ok(!log.some((e) => e[0] === "rec-stop"));
  assert.ok(!log.some((e) => e[0] === "encoder-release" && e[1] === "wl-record-video"));
  await assert.rejects(h.call("saveClip", {}), /replay buffer first/);

  const stopped = await h.call("stopRecording", {});
  assert.equal(stopped.state, "stopped");
  assert.ok(inFolder(stopped.file, dir), stopped.file);
  assert.ok(stopped.seconds >= 0);
  assert.equal(stopped.error, undefined);
  log = h.osnLog();
  assert.ok(log.some((e) => e[0] === "rec-destroy"));
  assert.ok(log.some((e) => e[0] === "encoder-release" && e[1] === "wl-record-video"));
  // Studio hears it too, once.
  const ends = h.events.filter((e) => e.event === "recording" && e.data.state === "stopped" && e.data.file);
  assert.equal(ends.length, 1);
  assert.equal(ends[0].data.file, stopped.file);
  // Stopping with nothing recording (as at the start, or Studio out of step after an engine restart) still says it
  // stopped, with no file, so Studio never waits on a stop.
  assert.deepEqual(await h.call("stopRecording", {}), { state: "stopped", file: "", seconds: 0 });
  await h.until(() => h.events.filter((e) => e.event === "recording" && e.data.state === "stopped" && e.data.file === "").length === 2);
});

test("Record while a stream is scaled down: the recording keeps the stream's size; the canvas goes back after both end", { skip }, async (t) => {
  const h = startHost();
  t.after(() => h.child.kill());
  await h.until(() => h.events.find((e) => e.event === "hello"));
  await h.call("init", { dir: mock, appData: tmpdir(), version: "test", recordings: recFolder() });
  await h.call("setScene", scene());
  const relay = await startRelay();
  t.after(() => relay.wss.close());
  await h.call("startStream", { url: `ws://127.0.0.1:${relay.port}/ingest?t=s`, kbps: 4000, width: 1280, height: 720 });
  assert.deepEqual(h.osnLog().filter((e) => e[0] === "video-set" && e[1] === 1).at(-1), ["video-set", 1, 1920, 1080, 1280, 720]);
  await h.call("startRecording", {});
  assert.equal(h.osnLog().find((e) => e[0] === "rec-start")[1].settings.bitrate, 6500); // 720p60
  // A bigger canvas from Studio waits: one size per file.
  await h.call("setScene", { ...scene(), canvas: { width: 2560, height: 1440, fps: 60 } });
  await h.call("stopStream", {});
  await h.until(() => h.events.find((e) => e.event === "closed"), 6000);
  assert.deepEqual(h.osnLog().filter((e) => e[0] === "video-set" && e[1] === 1).at(-1), ["video-set", 1, 1920, 1080, 1280, 720]);
  await h.call("stopRecording", {});
  // Now the canvas is back to its own size, and the next scene's bigger canvas applies.
  assert.deepEqual(h.osnLog().filter((e) => e[0] === "video-set" && e[1] === 1).at(-1), ["video-set", 1, 1920, 1080, 1920, 1080]);
  await h.call("setScene", { ...scene(), canvas: { width: 2560, height: 1440, fps: 60 } });
  assert.deepEqual(h.osnLog().filter((e) => e[0] === "video-set" && e[1] === 1).at(-1), ["video-set", 1, 2560, 1440, 2560, 1440]);
});

test("a recording OBS stops on its own says why and keeps its file; a failed encoder moves the next recording on, not the stream", { skip }, async (t) => {
  const h = startHost({ MOCK_REC_FAIL: "-8" });
  t.after(() => h.child.kill());
  await h.until(() => h.events.find((e) => e.event === "hello"));
  const dir = recFolder();
  await h.call("init", { dir: mock, appData: tmpdir(), version: "test", recordings: dir });
  await h.call("setScene", scene());
  const first = await h.call("startRecording", {});
  assert.equal(first.encoder.id, "obs_nvenc_h264_tex");
  const ended = await h.until(() => h.events.find((e) => e.event === "recording" && e.data.state === "stopped"));
  assert.match(ended.data.error, /encoder failed/);
  assert.ok(inFolder(ended.data.file, dir));
  const next = await h.call("startRecording", {});
  assert.equal(next.encoder.id, "obs_x264");
  await h.until(() => h.events.filter((e) => e.event === "recording" && e.data.state === "stopped").length === 2);
  // The stream still gets the GPU encoder.
  const relay = await startRelay();
  t.after(() => relay.wss.close());
  const live = await h.call("startStream", { url: `ws://127.0.0.1:${relay.port}/ingest?t=x`, kbps: 6000 });
  assert.equal(live.encoder.id, "obs_nvenc_h264_tex");
  await h.call("stopStream", {});
  await h.until(() => h.events.find((e) => e.event === "closed"), 6000);
});

test("Clip still finishes when OBS doesn't say it wrote the file: the new file on disk says so", { skip: skip || "Clip is off (recording.js CLIPS_ON)" }, async (t) => {
  const h = startHost({ MOCK_RB_NO_WROTE: "1" });
  t.after(() => h.child.kill());
  await h.until(() => h.events.find((e) => e.event === "hello"));
  const dir = recFolder();
  await h.call("init", { dir: mock, appData: tmpdir(), version: "test", recordings: dir });
  await h.call("setScene", scene());
  const relay = await startRelay();
  t.after(() => relay.wss.close());
  await h.call("startStream", { url: `ws://127.0.0.1:${relay.port}/ingest?t=c`, kbps: 6000 });
  await h.until(() => h.events.find((e) => e.event === "clips" && e.data.ready));
  const t0 = Date.now();
  const clip = await h.call("saveClip", {});
  assert.ok(inFolder(clip.file, dir), clip.file);
  assert.ok(Date.now() - t0 < 5000);
  await h.call("stopStream", {});
  await h.until(() => h.events.find((e) => e.event === "closed"), 6000);
});

test("shutting the engine down finishes a recording's file first", { skip }, async (t) => {
  const h = startHost();
  t.after(() => h.child.kill());
  await h.until(() => h.events.find((e) => e.event === "hello"));
  const dir = recFolder();
  await h.call("init", { dir: mock, appData: tmpdir(), version: "test", recordings: dir });
  await h.call("setScene", scene());
  await h.call("startRecording", {});
  await h.call("shutdown", {});
  const log = h.osnLog();
  assert.ok(log.some((e) => e[0] === "rec-stop"));
  assert.ok(log.some((e) => e[0] === "rec-destroy"));
  const end = h.events.find((e) => e.event === "recording" && e.data.state === "stopped");
  assert.ok(inFolder(end?.data.file, dir));
});

/** An engine folder as the app ships it: OBS (the stand-in) with obs-browser and CEF's files in OBS's plugin folder. */
function laterEngine({ parkedOnly = false } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "wl-osn-"));
  writeFileSync(path.join(dir, "index.js"), `module.exports = require(${JSON.stringify(path.join(mock, "index.js"))});\n`);
  const folder = path.join(dir, "obs-plugins", "64bit");
  mkdirSync(folder, { recursive: true });
  mkdirSync(path.join(dir, "data", "obs-plugins", "obs-browser"), { recursive: true });
  writeFileSync(path.join(folder, parkedOnly ? "obs-browser.dll.wait" : "obs-browser.dll"), "MZ");
  for (const f of ["libcef.dll", "obs-browser-page.exe", "chrome_elf.dll", "libEGL.dll", "icudtl.dat", "resources.pak", "win-capture.dll"]) writeFileSync(path.join(folder, f), "MZ");
  return { dir, dll: path.join(folder, "obs-browser.dll") };
}

const camAndOverlay = (overlays = ["ov"]) => ({
  canvas: { width: 1920, height: 1080, fps: 30 },
  sources: [{ id: "cam", kind: "camera", device: "Cam Link 4K:\\\\?\\usb#1" }, ...overlays.map((id) => ({ id, kind: "overlay", url: `http://127.0.0.1:9/overlay.html?plane=0&fps=30&o=${id}`, fps: 30 }))],
  layers: [{ id: "L-cam", source: "cam", x: 0, y: 0, w: 1920, h: 1080 }, ...overlays.map((id) => ({ id: `L-${id}`, source: id, x: 0, y: 0, w: 1920, h: 1080 }))],
});

async function startLater(env = {}, opts = {}) {
  const eng = laterEngine(opts);
  const h = startHost(env);
  await h.until(() => h.events.find((e) => e.event === "hello"));
  await h.call("init", { dir: eng.dir, appData: tmpdir(), version: "test" });
  return Object.assign(h, { eng });
}

test("OBS starts without its browser source: the setup comes up at once, the overlay joins once it has loaded", { skip }, async (t) => {
  const h = await startLater();
  t.after(() => h.child.kill());
  // OBS started without it (it was parked under another name), and it's back under its own name right after.
  assert.deepEqual(h.osnLog().find((e) => e[0] === "init-browser"), ["init-browser", false]);
  assert.ok(existsSync(h.eng.dll), "obs-browser.dll is back where Chromium's helper processes load it");
  assert.ok(!existsSync(h.eng.dll + ".wait"));
  // CEF's program files were looked at (opened once) while OBS started.
  const files = await h.until(() => h.events.find((e) => e.event === "startup" && e.data.step === "overlay-files"));
  assert.equal(files.data.files, 4);
  assert.ok(!h.osnLog().some((e) => e[0] === "module-open"), "nothing loads before Studio wants an overlay");

  assert.deepEqual(await h.call("setScene", camAndOverlay()), { changed: true, sizes: {} });
  // The camera is up right away. The overlay waits for the browser source, and that isn't a failure.
  let log = h.osnLog();
  assert.ok(log.some((e) => e[0] === "input" && e[2] === "wl-cam"));
  assert.ok(!log.some((e) => e[0] === "input" && e[2] === "wl-ov"));
  assert.ok(!h.events.some((e) => e.event === "source-error"));
  // Studio's preview, right after its scene, goes before the load (which holds OBS).
  assert.deepEqual(await h.call("preview", { show: true, hwnd: new Uint8Array(8), rect: { x: 0, y: 0, width: 960, height: 540 } }), { shown: true });
  const open = await h.until(() => h.osnLog().find((e) => e[0] === "module-open"), 5000, "the browser source loads");
  log = h.osnLog();
  assert.ok(log.findIndex((e) => e[0] === "display" && e[1] === "wl-preview") < log.indexOf(log.find((e) => e[0] === "module-open")));
  // From OBS's plugin folder, with forward slashes (so OBS names it "obs-browser", as when it loads it itself), and its data.
  assert.match(open[1], /\/obs-plugins\/64bit\/obs-browser\.dll$/);
  assert.doesNotMatch(open[1], /\\/);
  assert.match(open[2], /\/data\/obs-plugins\/obs-browser$/);
  // Then the overlay is made and goes on top of the camera, in the stream's picture.
  await h.until(() => h.osnLog().some((e) => e[0] === "add-item" && e[1] === "wl-ov"));
  log = h.osnLog();
  const adds = log.filter((e) => e[0] === "add-item" && e[2] === "wl-program").map((e) => e[1]);
  assert.deepEqual(adds, ["wl-cam", "wl-ov"]);
  assert.equal(log.find((e) => e[0] === "input" && e[2] === "wl-ov")[1], "browser_source");
  const ready = h.events.find((e) => e.event === "startup" && e.data.step === "overlay-engine");
  assert.equal(ready.data.ok, true);
  assert.ok(ready.data.waited >= 700, `waited for a quiet moment (${ready.data.waited} ms)`);
  // The app was told OBS was busy loading it, and when it was free again.
  const busy = h.events.findIndex((e) => e.event === "busy");
  assert.ok(busy >= 0 && h.events.findIndex((e) => e.event === "idle") > busy);
  const d = await h.call("describe", {});
  assert.deepEqual(d.main.map((x) => x.layer), ["L-cam", "L-ov"]);
  assert.equal(d.browser.later, true);
  assert.equal(d.browser.ok, true);
  // Loaded once: another overlay is made with its scene, and the browser source never loads again.
  await h.call("setScene", camAndOverlay(["ov", "ov2"]));
  assert.ok(h.osnLog().some((e) => e[0] === "input" && e[2] === "wl-ov2"));
  assert.equal(h.osnLog().filter((e) => e[0] === "module-open").length, 1);
  // Every page's Chromium helper processes found obs-browser.dll where they load it from.
  assert.ok(!h.osnLog().some((e) => e[0] === "cef-child-failed"));
});

test("a start that ended while obs-browser was parked puts it back, and the next start works as usual", { skip }, async (t) => {
  const h = await startLater({}, { parkedOnly: true });
  t.after(() => h.child.kill());
  assert.deepEqual(h.osnLog().find((e) => e[0] === "init-browser"), ["init-browser", false]);
  assert.ok(existsSync(h.eng.dll));
  assert.ok(!existsSync(h.eng.dll + ".wait"));
  await h.call("setScene", camAndOverlay());
  await h.until(() => h.osnLog().some((e) => e[0] === "add-item" && e[1] === "wl-ov"), 5000, "the overlay joins");
  assert.ok(!h.osnLog().some((e) => e[0] === "cef-child-failed"));
});

test("when obs64.exe can't start, the start says why, puts obs-browser back, and the engine stays up to try again", { skip }, async (t) => {
  const eng = laterEngine();
  const h = startHost({ MOCK_HOST_FAIL: "253" });
  t.after(() => h.child.kill());
  let exited = null;
  h.child.on("exit", (code) => (exited = code));
  await h.until(() => h.events.find((e) => e.event === "hello"));
  const args = { dir: eng.dir, appData: tmpdir(), version: "test" };
  await assert.rejects(h.call("init", args), /antivirus.*\[obs64 253\]/);
  assert.ok(existsSync(eng.dll), "obs-browser is back under its own name");
  assert.ok(!existsSync(eng.dll + ".wait"));
  assert.ok(!h.osnLog().some((e) => e[0] === "init-browser"), "OBS itself never started");
  // Before: the next call ended the engine's process with exit code 1 and no reason.
  await assert.rejects(h.call("init", args), /\[obs64 253\]/);
  assert.equal(h.osnLog().filter((e) => e[0] === "ipc-host").length, 2, "the second try starts obs64.exe again");
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(exited, null, "the engine's process is still up");
});

test("a slow first load holds OBS: the app hears busy and idle, and a call sent meanwhile is answered after", { skip }, async (t) => {
  const h = await startLater({ MOCK_BROWSER_LOAD_MS: "1500" });
  t.after(() => h.child.kill());
  await h.call("setScene", camAndOverlay());
  await h.until(() => h.events.find((e) => e.event === "busy"), 5000);
  const t0 = Date.now();
  assert.deepEqual(await h.call("setAudio", { cam: { volume: 0.5 } }), { ok: true });
  assert.ok(h.events.some((e) => e.event === "idle"), "answered once OBS was free");
  assert.ok(Date.now() - t0 >= 500, "it waited for the load");
  await h.until(() => h.osnLog().some((e) => e[0] === "add-item" && e[1] === "wl-ov"));
});

test("an overlay in the vertical picture joins it too, and one Studio dropped before the load is never made", { skip }, async (t) => {
  const h = await startLater();
  t.after(() => h.child.kill());
  await h.call("setScene", camAndOverlay(["gone"]));
  // Dropped before the browser source loaded: nothing to load for.
  await h.call("setScene", camAndOverlay([]));
  await new Promise((r) => setTimeout(r, 1200));
  assert.ok(!h.osnLog().some((e) => e[0] === "module-open"));
  await h.call("setVerticalScene", {
    canvas: { width: 1080, height: 1920, fps: 30 },
    sources: [{ id: "wl-program", kind: "program" }, { id: "vov", kind: "overlay", url: "http://127.0.0.1:9/overlay.html?plane=1&fps=30", fps: 30 }],
    layers: [
      { id: "V-main", source: "wl-program", x: 0, y: 656, w: 1080, h: 608, fit: "contain" },
      { id: "V-ov", source: "vov", x: 0, y: 0, w: 1080, h: 1920 },
    ],
  });
  await h.until(() => h.osnLog().some((e) => e[0] === "add-item" && e[1] === "wl-vov" && e[2] === "wl-vertical"), 5000, "the vertical overlay joins");
  const d = await h.call("describe", {});
  assert.deepEqual(d.vertical.map((x) => x.layer), ["V-main", "V-ov"]);
  assert.ok(!h.osnLog().some((e) => e[0] === "input" && e[2] === "wl-gone"));
});

test("when Windows blocks the browser source, its overlays say they couldn't start, as before", { skip }, async (t) => {
  const h = await startLater({ MOCK_BROWSER_FAIL: "1" });
  t.after(() => h.child.kill());
  await h.call("setScene", camAndOverlay());
  const err = await h.until(() => h.events.find((e) => e.event === "source-error"), 5000);
  assert.deepEqual(err.data, { id: "ov", kind: "overlay", message: "This source couldn't start in the engine." });
  assert.equal(h.events.find((e) => e.event === "startup" && e.data.step === "overlay-engine").data.ok, false);
  // The rest of the setup is untouched.
  assert.ok(h.osnLog().some((e) => e[0] === "add-item" && e[1] === "wl-cam"));
});

test("the selected layer gets OBS's selection box on its frame, game capture with no picture yet and round layers too, never in the picture", { skip }, async (t) => {
  // A game capture that hasn't caught a game yet is 0 x 0: OBS draws no box around such an item itself.
  const h = startHost({ MOCK_NO_PICTURE: "game_capture" });
  t.after(() => h.child.kill());
  await h.until(() => h.events.find((e) => e.event === "hello"));
  await h.call("init", { dir: mock, appData: tmpdir(), version: "test" });
  const pick = (id, s = scene()) => ({ ...s, layers: s.layers.map((l) => (l.id === id ? { ...l, selected: true } : l)) });
  const box = () => h.osnLog().filter((e) => e[0] === "transform" && e[1] === "wl-selection-box").at(-1)?.[2];
  const selected = () => h.osnLog().filter((e) => e[0] === "selected");

  // Click the game capture: OBS's box goes on its frame at once.
  await h.call("setScene", pick("L-game"));
  let log = h.osnLog();
  const made = log.filter((e) => e[0] === "input" && e[1] === "color_source_v3");
  assert.equal(made.length, 1);
  assert.equal(made[0][2], "wl-selection-box");
  assert.equal(made[0][3].color, 0, "see-through");
  assert.ok(log.some((e) => e[0] === "add-item" && e[1] === "wl-selection-box" && e[2] === "wl-program"));
  assert.deepEqual(box(), {
    position: { x: 0, y: 0 },
    bounds: { x: 1920, y: 1080 },
    alignment: 5,
    boundsType: 1,
    scale: { x: 1, y: 1 },
    crop: { left: 0, top: 0, right: 0, bottom: 0 },
    visible: false,
    cropToBounds: false,
  });
  assert.deepEqual(selected(), [["selected", "wl-selection-box", true]], "only the stand-in is selected, never a layer's own item");

  // Click the camera: the same box moves to it; nothing new is made.
  await h.call("setScene", pick("L-cam", scene(1400)));
  assert.deepEqual(box().position, { x: 1400, y: 700 });
  assert.deepEqual(box().bounds, { x: 400, y: 360 });
  assert.equal(box().visible, false);
  log = h.osnLog();
  assert.equal(log.filter((e) => e[0] === "input" && e[1] === "color_source_v3").length, 1);
  assert.equal(log.filter((e) => e[0] === "add-item" && e[1] === "wl-selection-box").length, 1);
  assert.deepEqual(selected(), [["selected", "wl-selection-box", true]]);

  // Click off: the box goes away.
  await h.call("setScene", scene(1400));
  assert.deepEqual(selected().at(-1), ["selected", "wl-selection-box", false]);
  assert.equal((await h.call("describe", {})).selection.on, false);

  // A round camera: its box is the layer's frame, not the nested scene's.
  await h.call("setScene", {
    canvas: { width: 1920, height: 1080, fps: 60 },
    sources: [{ id: "cam", kind: "camera", device: "Cam Link 4K:\\\\?\\usb#1", mask: "circle" }],
    layers: [{ id: "L-cam", source: "cam", x: 100, y: 200, w: 640, h: 360, selected: true }],
  });
  assert.deepEqual(box().position, { x: 100, y: 200 });
  assert.deepEqual(box().bounds, { x: 640, y: 360 });
  assert.deepEqual(selected().at(-1), ["selected", "wl-selection-box", true]);
  const d = await h.call("describe", {});
  assert.deepEqual(d.selection, { on: true, frame: { x: 100, y: 200, w: 640, h: 360 } });
  // The stand-in is never a layer of the picture.
  assert.ok(!d.main.some((x) => x.source === "selection-box"));
});

test("the vertical picture's selected layer gets OBS's selection box in the vertical preview, never in the main one, the picture or the TikTok window", { skip }, async (t) => {
  const h = startHost();
  t.after(() => h.child.kill());
  await h.until(() => h.events.find((e) => e.event === "hello"));
  await h.call("init", { dir: mock, appData: tmpdir(), version: "test" });
  await h.call("setScene", scene());
  await h.call("preview", { show: true, hwnd: new Uint8Array(8), rect: { x: 0, y: 0, width: 960, height: 540 } });
  const vscene = (picked) => ({
    canvas: { width: 1080, height: 1920, fps: 30 },
    sources: [
      { id: "wl-program", kind: "program" },
      { id: "cam", kind: "camera", device: "Cam Link 4K:\\\\?\\usb#1" },
    ],
    layers: [
      { id: "V-main", source: "wl-program", x: 0, y: 656, w: 1080, h: 608, fit: "contain", ...(picked === "V-main" ? { selected: true } : {}) },
      { id: "V-cam", source: "cam", x: 40, y: 1300, w: 1000, h: 560, fit: "cover", ...(picked === "V-cam" ? { selected: true } : {}) },
    ],
  });
  const NAME = "wl-vertical-selection-box";
  const vbox = () => h.osnLog().filter((e) => e[0] === "transform" && e[1] === NAME).at(-1)?.[2];
  const vsel = () => h.osnLog().filter((e) => e[0] === "selected" && e[1] === NAME);
  await h.call("preview", { show: true, canvas: "vertical", hwnd: new Uint8Array(8), rect: { x: 1000, y: 20, width: 270, height: 480 } });
  await h.call("setVerticalScene", vscene(null));
  let log = h.osnLog();
  // Both previews draw OBS's editing UI, with room for its box. Nothing is picked yet: no stand-in.
  assert.deepEqual(log.filter((e) => e[0] === "draw-ui").map((e) => [e[1], e[2]]), [["wl-preview", true], ["wl-preview-vertical", true]]);
  assert.deepEqual(log.find((e) => e[0] === "padding" && e[1] === "wl-preview-vertical"), ["padding", "wl-preview-vertical", 2]);
  assert.ok(!log.some((e) => e[0] === "input" && e[2] === NAME));
  assert.equal((await h.call("describe", {})).vselection, null);
  const vVid = log.find((e) => e[0] === "display" && e[1] === "wl-preview-vertical")[2];
  const mainVid = log.find((e) => e[0] === "display" && e[1] === "wl-preview")[2];
  assert.ok(vVid !== null && vVid !== mainVid);

  // The camera is picked in the vertical preview: OBS's box goes on its frame, on the vertical canvas.
  await h.call("setVerticalScene", vscene("V-cam"));
  log = h.osnLog();
  const made = log.filter((e) => e[0] === "input" && e[1] === "color_source_v3" && e[2] === NAME);
  assert.equal(made.length, 1);
  assert.equal(made[0][3].color, 0, "see-through");
  assert.ok(log.some((e) => e[0] === "add-item" && e[1] === NAME && e[2] === "wl-program"), "in the scene OBS draws boxes for");
  assert.deepEqual(log.filter((e) => e[0] === "item-video" && e[1] === NAME), [["item-video", NAME, vVid]], "on the vertical canvas, so only the vertical preview draws it");
  assert.deepEqual(vbox(), {
    position: { x: 40, y: 1300 },
    bounds: { x: 1000, y: 560 },
    alignment: 5,
    boundsType: 1,
    scale: { x: 1, y: 1 },
    crop: { left: 0, top: 0, right: 0, bottom: 0 },
    visible: false,
    cropToBounds: false,
  });
  assert.deepEqual(vsel(), [["selected", NAME, true]]);
  // Only the stand-in is selected: never a layer's own item, and the main picture's box stays off.
  assert.deepEqual(log.filter((e) => e[0] === "selected" && e[2] === true).map((e) => e[1]), [NAME]);
  assert.deepEqual((await h.call("describe", {})).vselection, { on: true, frame: { x: 40, y: 1300, w: 1000, h: 560 } });

  // Another layer is picked: the same stand-in moves to it; nothing new is made.
  await h.call("setVerticalScene", vscene("V-main"));
  assert.deepEqual(vbox().position, { x: 0, y: 656 });
  assert.deepEqual(vbox().bounds, { x: 1080, y: 608 });
  assert.equal(h.osnLog().filter((e) => e[0] === "input" && e[2] === NAME).length, 1);
  assert.deepEqual(vsel(), [["selected", NAME, true]]);

  // Clicked off: the box goes away.
  await h.call("setVerticalScene", vscene(null));
  assert.deepEqual(vsel().at(-1), ["selected", NAME, false]);
  assert.equal((await h.call("describe", {})).vselection.on, false);

  // The TikTok output window shows the vertical picture with no editing UI at all.
  await h.call("outputWindow", { show: true, hwnd: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]), rect: { x: 0, y: 0, width: 540, height: 960 } });
  assert.deepEqual(h.osnLog().filter((e) => e[0] === "draw-ui" && e[1] === "wl-output-vertical").map((e) => e[2]), [false]);
  await h.call("outputWindow", { show: false });

  // The vertical picture goes while a layer is picked: its stand-in goes before its canvas.
  await h.call("setVerticalScene", vscene("V-cam"));
  await h.call("setVerticalScene", { off: true });
  log = h.osnLog();
  const standInGone = log.findLastIndex((e) => e[0] === "remove-item" && e[1] === NAME);
  const canvasGone = log.findLastIndex((e) => e[0] === "video-destroy");
  assert.ok(standInGone >= 0 && standInGone < canvasGone, "the stand-in goes, then its canvas");
  assert.ok(log.some((e) => e[0] === "release" && e[1] === NAME));
  assert.equal((await h.call("describe", {})).vselection, null);
  // Back again and picked: a fresh stand-in on the new canvas.
  await h.call("setVerticalScene", vscene("V-cam"));
  log = h.osnLog();
  const newVid = log.filter((e) => e[0] === "display" && e[1] === "wl-preview-vertical").at(-1)[2];
  assert.deepEqual(log.filter((e) => e[0] === "item-video" && e[1] === NAME).at(-1), ["item-video", NAME, newVid]);
  assert.deepEqual(vsel().at(-1), ["selected", NAME, true]);
});

test("a GPU encoder that won't open: the same start goes out on the next encoder, and Studio hears which one failed", { skip }, async (t) => {
  const h = startHost({ MOCK_ENCODER_OPEN_FAIL: "obs_nvenc_h264_tex" });
  t.after(() => h.child.kill());
  await h.until(() => h.events.find((e) => e.event === "hello"));
  await h.call("init", { dir: mock, appData: tmpdir(), version: "test" });
  await h.call("setScene", scene());
  const relay = await startRelay();
  t.after(() => relay.wss.close());
  const started = await h.call("startStream", { url: `ws://127.0.0.1:${relay.port}/ingest?t=a`, kbps: 6000 });
  assert.equal(started.encoder.id, "obs_x264");
  assert.equal(h.events.find((e) => e.event === "encoder-failed")?.data.encoder.id, "obs_nvenc_h264_tex");
  await h.until(() => relay.got.bytes > 0);
  assert.ok(h.osnLog().some((l) => l[0] === "encoder-release" && l[1] === "wl-video"));
  await h.call("stopStream", {});
  await h.until(() => h.events.find((e) => e.event === "closed"), 6000);
});

test("an ffmpeg that dies as it starts: the start tries a second one and the stream reaches the relay", { skip }, async (t) => {
  const marker = path.join(mkdtempSync(path.join(tmpdir(), "wl-ff-")), "failed");
  const h = startHost({ MOCK_FFMPEG_FAIL_ONCE: marker });
  t.after(() => h.child.kill());
  await h.until(() => h.events.find((e) => e.event === "hello"));
  await h.call("init", { dir: mock, appData: tmpdir(), version: "test" });
  await h.call("setScene", scene());
  const relay = await startRelay();
  t.after(() => relay.wss.close());
  await h.call("startStream", { url: `ws://127.0.0.1:${relay.port}/ingest?t=a`, kbps: 6000 });
  await h.until(() => relay.got.bytes > 0);
  assert.ok(existsSync(marker));
  assert.ok(h.events.some((e) => e.event === "log" && /bridge exited code=1 .*try 1 of 2/.test(e.data.msg)));
  assert.equal(h.events.filter((e) => e.event === "closed").length, 0);
  await h.call("stopStream", {});
});

test("a GPU encoder that opens but sends nothing: after 10 s the link closes, and the reconnect uses the next encoder", { skip }, async (t) => {
  const marker = path.join(mkdtempSync(path.join(tmpdir(), "wl-ff-")), "silent");
  const h = startHost({ MOCK_FFMPEG_SILENT_ONCE: marker, MOCK_SILENT_ENCODER: "obs_nvenc_h264_tex" });
  t.after(() => h.child.kill());
  await h.until(() => h.events.find((e) => e.event === "hello"));
  await h.call("init", { dir: mock, appData: tmpdir(), version: "test" });
  await h.call("setScene", scene());
  const relay = await startRelay();
  t.after(() => relay.wss.close());
  const first = await h.call("startStream", { url: `ws://127.0.0.1:${relay.port}/ingest?t=a`, kbps: 6000 });
  assert.equal(first.encoder.id, "obs_nvenc_h264_tex");
  const closed = await h.until(() => h.events.find((e) => e.event === "closed"), 15000);
  assert.equal(closed.data.code, 4500);
  assert.equal(closed.data.why, "output:silent");
  assert.equal(h.events.find((e) => e.event === "encoder-failed")?.data.encoder.id, "obs_nvenc_h264_tex");
  assert.equal(relay.got.bytes, 0);
  const again = await h.call("reconnectStream", { url: `ws://127.0.0.1:${relay.port}/ingest?t=b` });
  assert.equal(again.encoder.id, "obs_x264");
  await h.until(() => relay.got.bytes > 0);
  await h.call("stopStream", {});
});

test("nothing comes out even on x264: one fresh link more, then reconnects are refused so Studio ends the stream", { skip }, async (t) => {
  const h = startHost({ MOCK_FFMPEG_SILENT: "1" });
  t.after(() => h.child.kill());
  await h.until(() => h.events.find((e) => e.event === "hello"));
  await h.call("init", { dir: mock, appData: tmpdir(), version: "test" });
  await h.call("setScene", scene());
  const relay = await startRelay();
  t.after(() => relay.wss.close());
  const url = (tok) => `ws://127.0.0.1:${relay.port}/ingest?t=${tok}`;
  await h.call("startStream", { url: url("a"), kbps: 6000, prefer: "obs_x264" });
  await h.until(() => h.events.filter((e) => e.event === "closed").length === 1, 15000);
  assert.equal(h.events.filter((e) => e.event === "encoder-failed").length, 0); // x264 isn't skipped
  await h.call("reconnectStream", { url: url("b") });
  await h.until(() => h.events.filter((e) => e.event === "closed").length === 2, 15000);
  await assert.rejects(h.call("reconnectStream", { url: url("c") }), /Engine output failed: no video/);
  // A new Go Live starts afresh.
  await h.call("startStream", { url: url("d"), kbps: 6000, prefer: "obs_x264" });
  await h.call("stopStream", {});
});

test("a reconnect after the link closed streams as Go Live asked: the streamer's encoder pick and bitrate hold", { skip }, async (t) => {
  const marker = path.join(mkdtempSync(path.join(tmpdir(), "wl-ff-")), "silent");
  const h = startHost({ MOCK_FFMPEG_SILENT_ONCE: marker });
  t.after(() => h.child.kill());
  await h.until(() => h.events.find((e) => e.event === "hello"));
  await h.call("init", { dir: mock, appData: tmpdir(), version: "test" });
  await h.call("setScene", scene());
  const relay = await startRelay();
  t.after(() => relay.wss.close());
  await h.call("startStream", { url: `ws://127.0.0.1:${relay.port}/ingest?t=a`, kbps: 3500, prefer: "obs_x264" });
  await h.until(() => h.events.find((e) => e.event === "closed"), 15000);
  const again = await h.call("reconnectStream", { url: `ws://127.0.0.1:${relay.port}/ingest?t=b` });
  assert.equal(again.encoder.id, "obs_x264");
  // OBS's output starts once the relay link opens.
  const starts = await h.until(() => {
    const s = h.osnLog().filter((l) => l[0] === "stream-start");
    return s.length === 2 && s;
  });
  assert.deepEqual(starts.map((l) => [l[2], l[3].bitrate]), [["obs_x264", 3500], ["obs_x264", 3500]]);
  await h.until(() => relay.got.bytes > 0);
  await h.call("stopStream", {});
});

test("OBS sends frames but nothing comes out of ffmpeg: the link starts over and the GPU encoder is kept", { skip }, async (t) => {
  const marker = path.join(mkdtempSync(path.join(tmpdir(), "wl-ff-")), "silent");
  const h = startHost({ MOCK_FFMPEG_SILENT_ONCE: marker });
  t.after(() => h.child.kill());
  await h.until(() => h.events.find((e) => e.event === "hello"));
  await h.call("init", { dir: mock, appData: tmpdir(), version: "test" });
  await h.call("setScene", scene());
  const relay = await startRelay();
  t.after(() => relay.wss.close());
  await h.call("startStream", { url: `ws://127.0.0.1:${relay.port}/ingest?t=a`, kbps: 6000 });
  const closed = await h.until(() => h.events.find((e) => e.event === "closed"), 15000);
  assert.equal(closed.data.why, "output:silent");
  assert.equal(h.events.filter((e) => e.event === "encoder-failed").length, 0);
  assert.ok(h.events.some((e) => e.event === "log" && /OBS sent 600 frames/.test(e.data.msg)));
  const again = await h.call("reconnectStream", { url: `ws://127.0.0.1:${relay.port}/ingest?t=b` });
  assert.equal(again.encoder.id, "obs_nvenc_h264_tex");
  await h.until(() => relay.got.bytes > 0);
  await h.call("stopStream", {});
});

test("a camera Studio takes over is let go of at once (never parked), in both pictures, and comes back as a camera", { skip }, async (t) => {
  const h = startHost();
  t.after(() => h.child.kill());
  await h.until(() => h.events.find((e) => e.event === "hello"));
  await h.call("init", { dir: mock, appData: tmpdir(), version: "test" });
  const native = scene();
  const taken = { ...native, sources: native.sources.map((s) => (s.id === "cam" ? { id: "cam", kind: "color", color: "#000000" } : s)), layers: native.layers.filter((l) => l.source !== "cam") };
  const vertical = (src) => ({ canvas: { width: 1080, height: 1920, fps: 60 }, sources: [src], layers: src.kind === "camera" ? [{ id: "V-cam", source: "cam", x: 0, y: 0, w: 1080, h: 600 }] : [] });
  const cam = native.sources.find((s) => s.id === "cam");
  await h.call("setScene", native);
  await h.call("setVerticalScene", vertical(cam));
  const mark = h.osnLog().length;
  await h.call("setScene", taken);
  await h.call("setVerticalScene", vertical({ id: "cam", kind: "color", color: "#000000" }));
  const after = h.osnLog().slice(mark);
  assert.ok(after.some((e) => e[0] === "release" && e[1] === "wl-cam"), "the camera is released right away");
  assert.ok(!(await h.call("debug", { op: "parked" })).ids.includes("cam"), "not kept open for later");
  assert.ok(!after.some((e) => e[0] === "input" && e[1] === "dshow_input"), "and never opened again by the other picture");
  const back = h.osnLog().length;
  await h.call("setScene", native);
  await h.call("setVerticalScene", vertical(cam));
  assert.equal(h.osnLog().slice(back).filter((e) => e[0] === "input" && e[1] === "dshow_input").length, 1, "given back: opened once");
});

test("one list on its own while live: only that kind is looked at, nothing in the scene is touched", { skip }, async (t) => {
  const h = startHost();
  t.after(() => h.child.kill());
  await h.until(() => h.events.find((e) => e.event === "hello"));
  await h.call("init", { dir: mock, appData: tmpdir(), version: "test" });
  await h.call("setScene", scene());
  const mark = h.osnLog().length;
  const got = await h.call("devices", { only: ["games", "cameras", "__proto__"] });
  assert.deepEqual(Object.keys(got), ["games"], "never the cameras or mics, whatever is asked");
  assert.ok(got.games.length > 0);
  const after = h.osnLog().slice(mark);
  assert.deepEqual(after.filter((e) => e[0] === "input").map((e) => e[1]), ["game_capture"], "one throwaway look at the open windows");
  assert.equal(after.filter((e) => e[0] === "release").length, 1);
  assert.ok(after.filter((e) => e[0] === "release").every((e) => String(e[1]).startsWith("wl-enum-")), "only the throwaway one goes");
});

test("NDI: listed when its runtime is there, null when it isn't, and a source like any other", { skip }, async (t) => {
  const h = startHost();
  const without = startHost({ MOCK_NO_NDI: "1" });
  t.after(() => (h.child.kill(), without.child.kill()));
  for (const x of [h, without]) {
    await x.until(() => x.events.find((e) => e.event === "hello"));
    await x.call("init", { dir: mock, appData: tmpdir(), version: "test" });
  }
  assert.equal((await without.call("devices")).ndi, null);
  assert.ok((await h.call("devices")).ndi.length > 0);
  assert.ok((await h.call("devices")).cameras, "the whole list is still the whole list");
  const s = scene();
  await h.call("setScene", { ...s, sources: [...s.sources, { id: "gamepc", kind: "ndi", name: "GAMING-PC (OBS)" }], layers: [...s.layers, { id: "L-ndi", source: "gamepc", x: 0, y: 0, w: 1920, h: 1080 }] });
  assert.ok(h.osnLog().some((e) => e[0] === "input" && e[1] === "ndi_source" && e[2] === "wl-gamepc"));
});

const boot = async (t, env = {}, init = {}) => {
  const h = startHost(env);
  t.after(() => h.child.kill());
  await h.until(() => h.events.find((e) => e.event === "hello"));
  await h.call("init", { dir: mock, appData: mkdtempSync(path.join(tmpdir(), "wl-app-")), version: "test", ...init });
  return h;
};
const withSource = (src, layer) => { const s = scene(); return { ...s, sources: [...s.sources, src], layers: layer ? [...s.layers, { id: "L-x", source: src.id, x: 0, y: 0, w: 640, h: 360 }] : s.layers }; };

test("any OBS or plugin source goes in a scene; one that's only sound gets its own channel", { skip }, async (t) => {
  const h = await boot(t);
  const c = await h.call("obsCatalog");
  assert.ok(c.sources.some((s) => s.id === "my_plugin_source") && !c.sources.some((s) => /capture$/.test(s.id) && s.video));
  await h.call("setScene", withSource({ id: "plug", kind: "obs", obsId: "my_plugin_source", settings: { size: 5, file: "C:\\\\secret.txt" } }, true));
  const made = h.osnLog().find((e) => e[0] === "input" && e[2] === "wl-plug");
  assert.deepEqual(made[3], { size: 5 }, "a file nobody picked never reaches OBS");
  assert.ok(h.osnLog().some((e) => e[0] === "add-item" && e[1] === "wl-plug"));
  await h.call("setScene", withSource({ id: "asio", kind: "obs", sound: true, obsId: "asio_input_capture", settings: {} }, true));
  assert.ok(h.osnLog().some((e) => e[0] === "output-source" && e[2] === "wl-asio"), "heard");
  assert.ok(!h.osnLog().some((e) => e[0] === "add-item" && e[1] === "wl-asio"), "never drawn");
  assert.ok(h.osnLog().some((e) => e[0] === "release" && e[1] === "wl-plug"), "gone from the scene: let go, not kept");
});

test("filters: a moved slider changes the running one; off, order and removal work; Studio's own settings are described live", { skip }, async (t) => {
  const h = await boot(t);
  const mic = (filters) => { const s = scene(); return { ...s, sources: [...s.sources.filter((x) => x.id !== "studio-mic"), { id: "studio-mic", kind: "mic", device: "default", filters }] }; };
  const comp = (settings, on) => ({ id: "c1", obsId: "compressor_filter", settings, on });
  await h.call("setScene", mic([comp({ ratio: 4, sidechain: "none" })]));
  const added = () => h.osnLog().filter((e) => e[0] === "filter-add" && e[1] === "wl-studio-mic-f-c1").length;
  assert.equal(added(), 1);
  await h.call("setScene", mic([comp({ ratio: 8, sidechain: "none" })]));
  await h.call("setScene", mic([comp({ ratio: 8, sidechain: "none" }, false)]));
  assert.equal(added(), 1, "never made again");
  assert.ok(h.osnLog().some((e) => e[0] === "filter" && e[2].ratio === 8));
  assert.ok(h.osnLog().some((e) => e[0] === "filter-on" && e[2] === false));
  const a = await h.call("obsProps", { source: "studio-mic", filter: "c1" });
  assert.deepEqual(a.props.map((p) => p.name), ["ratio", "sidechain"]);
  const b = await h.call("obsProps", { source: "studio-mic", filter: "c1", set: { sidechain: "game" } });
  assert.deepEqual(b.props.map((p) => p.name), ["ratio", "sidechain", "attack"], "OBS says which settings appear");
  assert.equal(b.settings.sidechain, "game");
  await h.call("setScene", mic([]));
  assert.ok(h.osnLog().some((e) => e[0] === "filter-release" && e[1] === "wl-studio-mic-f-c1"));
  assert.deepEqual(await h.call("obsProps", { source: "gone" }), { props: [], settings: {}, gone: true });
});

test("a VST: only one OBS found itself, never a file a page names; its window opens on a press", { skip }, async (t) => {
  const h = await boot(t);
  const mic = (p) => { const s = scene(); return { ...s, sources: [...s.sources.filter((x) => x.id !== "studio-mic"), { id: "studio-mic", kind: "mic", device: "default", filters: [{ id: "v", obsId: "vst_filter", settings: { plugin_path: p } }] }] }; };
  await h.call("setScene", mic("C:\\\\Users\\\\me\\\\evil.dll"));
  assert.ok(!h.osnLog().some((e) => JSON.stringify(e).includes("evil")));
  await h.call("setScene", mic("C:\\Program Files\\VSTPlugins\\reverb.dll"));
  assert.ok(h.osnLog().some((e) => e[0] === "filter" && /reverb/.test(e[2].plugin_path)));
  await h.call("obsProps", { source: "studio-mic", filter: "v", press: "open_ui" });
  assert.ok(h.osnLog().some((e) => e[0] === "button" && e[2] === "open_ui"));
});

test("files the streamer picked: that file or that folder, nothing next to it, no way back out of it", { skip }, async (t) => {
  const h = await boot(t, {}, { picked: ["D:\\slides\\"] });
  const go = async (file) => { await h.call("setScene", withSource({ id: "s", kind: "obs", obsId: "slideshow_v2", settings: {} }, true)); await h.call("setScene", withSource({ id: "s", kind: "obs", obsId: "slideshow_v2", settings: { path: file } }, true)); const u = h.osnLog().filter((e) => e[0] === "update" && e[1] === "wl-s"); return u.at(-1)?.[2]?.path; };
  assert.equal(await go("D:\\slides\\a.png"), "D:\\slides\\a.png");
  for (const bad of ["D:\\other\\a.png", "D:\\slides\\..\\other\\a.png", "\\\\evil\\share\\a.png"]) assert.notEqual(await go(bad), bad, bad);
  await h.call("addPicked", { paths: ["D:\\other\\a.png"] });
  assert.equal(await go("D:\\other\\a.png"), "D:\\other\\a.png");
});

test("a scene switch with a transition: from a copy of what's on screen, then cleaned up; two in a row and a bad one are fine", { skip }, async (t) => {
  const h = await boot(t);
  await h.call("setScene", scene());
  await h.call("setVerticalScene", { canvas: { width: 1080, height: 1920, fps: 60 }, sources: [], layers: [] });
  const mark = h.osnLog().length;
  await h.call("setScene", { ...withSource({ id: "plug", kind: "obs", obsId: "my_plugin_source" }, true), transition: { obsId: "wipe_transition", ms: 200, settings: { luma_softness: 0.3 } } });
  const log = h.osnLog().slice(mark);
  const at = (f) => log.findIndex(f);
  const inCopy = log.filter((e) => e[0] === "add-item" && /^wl-program-before/.test(e[2])).map((e) => e[1]);
  assert.ok(inCopy.length > 0 && !inCopy.includes("wl-vertical"), "what's on screen is in the copy, the vertical picture isn't");
  assert.ok(at((e) => e[0] === "scene" && /^wl-program-before/.test(e[1])) < at((e) => e[0] === "add-item" && e[1] === "wl-plug" && e[2] === "wl-program"), "copied before the switch");
  assert.ok(at((e) => e[0] === "add-item" && e[1] === "wl-plug") < at((e) => e[0] === "transition-start"), "started once the new layers are in");
  await h.call("setScene", { ...scene(5), transition: { obsId: "fade_transition", ms: 100 } });
  await new Promise((r) => setTimeout(r, 600));
  const all = h.osnLog().slice(mark);
  assert.equal(all.filter((e) => e[0] === "scene-release" && /^wl-program-before/.test(e[1])).length, 2, "both copies gone");
  assert.ok(all.filter((e) => e[0] === "scene" && /^wl-program-before/.test(e[1])).every((e) => e[2] === true), "a private copy: OBS keeps a public scene until it's removed");
  for (const name of new Set(all.filter((e) => e[0] === "scene-release" && /^wl-program-before/.test(e[1])).map((e) => e[1]))) {
    const put = all.filter((e) => e[0] === "add-item" && e[2] === name).length;
    const gone = all.slice(0, all.findIndex((e) => e[0] === "scene-release" && e[1] === name)).filter((e) => e[0] === "remove-item" && e[2] === name).length;
    assert.ok(put > 0 && gone === put, `${name}: its ${put} items go before it does (${gone} did)`);
  }
  assert.equal(all.filter((e) => e[0] === "output-source" && e[1] === 0).at(-1)[2], "wl-transition", "back on the scene itself");
  const after = h.osnLog().length;
  await h.call("setScene", { ...scene(9), transition: { obsId: "not_a_transition", ms: 100 } });
  await h.call("setScene", { ...scene(11), transition: { obsId: "cut_transition" } });
  assert.ok(!h.osnLog().slice(after).some((e) => e[0] === "scene" && /^wl-program-before/.test(e[1])), "a plain cut");
});

test("the virtual camera: started once, stopped, and never started where it isn't installed", { skip }, async (t) => {
  const h = await boot(t);
  assert.deepEqual(await h.call("virtualCamera", {}), { installed: true, on: false });
  assert.deepEqual(await h.call("virtualCamera", { op: "start" }), { installed: true, on: true });
  await h.call("virtualCamera", { op: "start" });
  assert.equal(h.osnLog().filter((e) => e[0] === "vcam" && e[1] === "start").length, 1);
  assert.deepEqual(await h.call("virtualCamera", { op: "stop" }), { installed: true, on: false });
  const none = await boot(t, { MOCK_VCAM: "0" });
  assert.deepEqual(await none.call("virtualCamera", { op: "start" }), { installed: false, on: false });
});

test("the streamer's plugins load with the engine; one that can't says why and the engine carries on", { skip }, async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "wl-plug-"));
  const bin = path.join(dir, "good.dll");
  writeFileSync(bin, "MZ");
  const h = await boot(t, {}, { plugins: [{ id: "good", bin, data: dir }, { id: "missing", bin: path.join(dir, "no.dll"), data: "" }] });
  assert.ok(h.osnLog().some((e) => e[0] === "module-open" && e[1] === bin));
  assert.deepEqual((await h.call("obsCatalog")).plugins, [{ id: "good", ok: true }]);
  await h.call("setScene", scene());
  assert.equal((await startHostless(h)).ndiWhy, "");
});
const startHostless = (h) => h.call("devices");

test("NDI missing: the list says why", { skip }, async (t) => {
  const h = await boot(t, { MOCK_NO_NDI: "1" });
  const d = await h.call("devices");
  assert.equal(d.ndi, null);
  assert.equal(d.ndiWhy, "missing");
});

test("the replay buffer: its own encoder, saves again and again, and a stream starting or ending never touches it", { skip }, async (t) => {
  const dir = recFolder();
  const h = await boot(t, {}, { recordings: dir });
  await assert.rejects(h.call("replay", { op: "start" }), /nothing to replay/);
  await h.call("setScene", scene());
  assert.deepEqual(await h.call("replay", {}), { on: false, seconds: 0 });
  await assert.rejects(h.call("saveClip", {}), /replay buffer first/);
  assert.deepEqual(await h.call("replay", { op: "start", seconds: 999 }), { on: true, seconds: 120 });
  const rb = h.osnLog().find((e) => e[0] === "rb-start")[1];
  assert.equal(rb.usesStream, false);
  assert.equal(rb.sharesStream, false);
  assert.match(rb.encoder, /^wl-replay-video/);
  assert.deepEqual(h.events.filter((e) => e.event === "clips").at(-1).data, { ready: true, seconds: 120, replay: true });
  // On already: the same one.
  await h.call("replay", { op: "start" });
  assert.equal(h.osnLog().filter((e) => e[0] === "rb-start").length, 1);
  const relay = await startRelay();
  t.after(() => relay.wss.close());
  await h.call("startStream", { url: `ws://127.0.0.1:${relay.port}/ingest?t=tok`, kbps: 6000 });
  await h.until(() => h.events.find((e) => e.event === "open"));
  const clip = await h.call("saveClip", {});
  assert.ok(inFolder(clip.file, dir) && clip.seconds === 120);
  // The link to the relay drops mid-stream: what used to hang the engine.
  for (const c of relay.wss.clients) c.terminate();
  await h.until(() => h.events.find((e) => e.event === "closed"), 6000);
  assert.ok(!h.osnLog().some((e) => e[0] === "rb-stop" || e[0] === "rb-destroy"), "still running");
  assert.deepEqual(await h.call("replay", {}), { on: true, seconds: 120 });
  await h.call("saveClip", {});
  assert.deepEqual(await h.call("replay", { op: "stop" }), { on: false, seconds: 0 });
  await h.until(() => h.osnLog().some((e) => e[0] === "encoder-release" && /^wl-replay-video/.test(e[1])));
  const order = h.osnLog().map((e) => e[0]).filter((x) => x.startsWith("rb-"));
  assert.deepEqual(order.slice(-2), ["rb-stop", "rb-destroy"], "let go only after it stopped");
  assert.deepEqual(h.events.filter((e) => e.event === "clips").at(-1).data, { ready: false });
  assert.deepEqual(await h.call("replay", { op: "start", seconds: 30 }), { on: true, seconds: 30 }, "and on again");
});

test("a replay buffer that can't start says so and leaves nothing behind", { skip }, async (t) => {
  const h = await boot(t, { MOCK_RB_FAIL: "1" }, { recordings: recFolder() });
  await h.call("setScene", scene());
  await assert.rejects(h.call("replay", { op: "start" }), /couldn't start/);
  await h.until(() => h.osnLog().some((e) => e[0] === "rb-destroy"));
  assert.deepEqual(await h.call("replay", {}), { on: false, seconds: 0 });
});

test("OBS never says the replay buffer stopped: it's never pulled out from under OBS, and the engine carries on", { skip, timeout: 30_000 }, async (t) => {
  const h = await boot(t, { MOCK_RB_NO_STOP: "1" }, { recordings: recFolder() });
  await h.call("setScene", scene());
  await h.call("replay", { op: "start" });
  assert.deepEqual(await h.call("replay", { op: "stop" }), { on: false, seconds: 0 });
  assert.ok(!h.osnLog().some((e) => e[0] === "rb-destroy"));
  await h.call("setScene", scene());
});
