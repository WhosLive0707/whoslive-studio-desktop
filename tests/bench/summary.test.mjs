import assert from "node:assert/strict";
import test from "node:test";
import { renderRoute, routeNeedsPlane } from "../../scripts/bench/lib/render-route.mjs";
import { summarizeRun, toCsv } from "../../scripts/bench/lib/summary.mjs";
import { classifyProc } from "../../scripts/bench/lib/classify.mjs";

const caps = { nativeImages: true, nativeMedia: true, chromaKey: true, circleMask: true };

test("a missing capability keeps today's overlay path", () => {
  const layer = { id: "a", sourceId: "logo", x: 0, y: 0, w: 200, h: 100 };
  const source = { id: "logo", kind: "image", file: "C:\\logo.png" };
  assert.equal(renderRoute(layer, source, null), "overlay");
  assert.equal(renderRoute(layer, source, {}), "overlay");
});

test("a plain image is native only when the desktop says so", () => {
  const layer = { id: "a", sourceId: "logo", x: 1, y: 2, w: 200, h: 100 };
  const source = { id: "logo", kind: "image", file: "C:\\logo.png", mime: "image/png" };
  assert.equal(renderRoute(layer, source, caps), "native-image");
});

test("GIFs stay on the overlay until a timing check opts in", () => {
  const layer = { id: "g", sourceId: "spark", w: 80, h: 80 };
  const source = { id: "spark", kind: "image", file: "C:\\spark.gif", mime: "image/gif" };
  assert.equal(renderRoute(layer, source, caps), "overlay");
  assert.equal(renderRoute(layer, source, caps, { gifs: true }), "native-image");
});

test("chat, alerts, styled text, odd masks and non-chroma effects stay on the overlay", () => {
  assert.equal(renderRoute({ id: "c", sourceId: "@chat", w: 10, h: 10 }, { id: "@chat", kind: "text" }, { ...caps, nativeText: true }), "overlay");
  assert.equal(renderRoute({ id: "t", sourceId: "title", w: 10, h: 10 }, { id: "title", kind: "text", font: "Comic Sans" }, { ...caps, nativeText: true }), "overlay");
  assert.equal(renderRoute({ id: "t", sourceId: "title", w: 10, h: 10 }, { id: "title", kind: "text" }, caps), "overlay");
  assert.equal(renderRoute({ id: "t", sourceId: "title", w: 10, h: 10 }, { id: "title", kind: "text" }, { ...caps, nativeText: true }), "native-text");
  const round = { id: "i", sourceId: "logo", w: 200, h: 200, radius: 8 };
  assert.equal(renderRoute(round, { id: "logo", kind: "image", file: "a.png" }, caps), "overlay");
  assert.equal(renderRoute({ id: "i", sourceId: "logo", w: 100, h: 100 }, { id: "logo", kind: "image", file: "a.png", keying: { mode: "blur" } }, caps), "overlay");
  assert.equal(renderRoute({ id: "i", sourceId: "cam", w: 100, h: 100, props: { sound: { on: true } } }, { id: "cam", kind: "image", file: "a.png" }, caps), "overlay");
});

test("a simple chroma key and a real circle can be native", () => {
  const layer = { id: "i", sourceId: "logo", w: 200, h: 200, radius: 100 };
  const source = { id: "logo", kind: "image", file: "a.png", keying: { mode: "chroma", color: "#00ff00" } };
  assert.equal(renderRoute(layer, source, caps), "native-image");
  assert.equal(renderRoute(layer, source, { ...caps, chromaKey: false }), "overlay");
});

test("phone video and a plain file take different routes", () => {
  const layer = { id: "v", sourceId: "clip", w: 320, h: 180 };
  assert.equal(renderRoute(layer, { id: "clip", kind: "video", file: "C:\\a.mp4" }, caps), "native-media");
  assert.equal(renderRoute(layer, { id: "phone", kind: "video", file: "C:\\a.mp4", phone: true }, caps), "overlay");
});

test("an empty leftover plane is not created", () => {
  assert.equal(routeNeedsPlane(["native-image", "native-image"]), false);
  assert.equal(routeNeedsPlane(["native-image", "overlay"]), true);
});

test("process roles pick out Chromium, Electron, obs and the bridge", () => {
  assert.equal(classifyProc("obs64.exe", "obs64.exe --type=renderer"), "cef-renderer");
  assert.equal(classifyProc("obs64.exe", "C:\\obs\\obs64.exe"), "obs64");
  assert.equal(classifyProc("electron.exe", "electron.exe"), "electron-main");
  assert.equal(classifyProc("electron.exe", "electron.exe --type=renderer"), "electron-renderer");
  assert.equal(classifyProc("ffmpeg.exe", "ffmpeg -c copy"), "ffmpeg");
});

test("summary uses OBS render totals and Studio's lagged counter", () => {
  const obs = summarizeRun({
    id: "obs",
    label: "OBS",
    t0: 0,
    t1: 2000,
    warmupMs: 0,
    targetFps: 60,
    samples: [
      { t: 500, cpuCorePct: 100, ramMb: 400, gpu3d: 10, procs: [{ role: "obs64", cpuCorePct: 80, ramMb: 300 }, { role: "cef-renderer", cpuCorePct: 20, ramMb: 100 }] },
      { t: 1500, cpuCorePct: 140, ramMb: 500, gpu3d: 12, procs: [{ role: "obs64", cpuCorePct: 90, ramMb: 300 }, { role: "cef-renderer", cpuCorePct: 50, ramMb: 200 }] },
    ],
    stats: [
      { t: 100, renderMs: 1, fps: 60, renderSkipped: 0, renderTotal: 0, outputSkipped: 0, outputTotal: 0 },
      { t: 1900, renderMs: 3, fps: 58, renderSkipped: 10, renderTotal: 100, outputSkipped: 5, outputTotal: 100 },
    ],
    gpuFps: [{ t: 500, fps: 40 }, { t: 1500, fps: 60 }],
    baselineFps: 100,
  });
  assert.equal(obs.renderLagPct, 10);
  assert.equal(obs.encoderLagPct, 5);
  assert.equal(obs.gameFps, 50);
  assert.equal(obs.gameFpsRatio, 0.5);
  assert.equal(obs.cpuCorePct, 120);
  const cef = obs.processes.find((p) => p.role === "cef-renderer");
  assert.equal(cef.cpuCorePct, 35);
  const studio = summarizeRun({
    id: "studio",
    label: "Studio",
    t0: 0,
    t1: 1000,
    warmupMs: 0,
    targetFps: 60,
    samples: [{ t: 500, cpuCorePct: 10, ramMb: 10, procs: [] }],
    stats: [
      { t: 0, renderMs: 2, fps: 60, laggedFrames: 0, skippedFrames: 0, encodedFrames: 0 },
      { t: 1000, renderMs: 4, fps: 30, laggedFrames: 30, skippedFrames: 0, encodedFrames: 30 },
    ],
    gpuFps: [],
    baselineFps: 10,
  });
  assert.equal(studio.renderLagPct, 50);
  assert.equal(studio.encoderLagPct, 0);
  const csv = toCsv([obs]);
  assert.match(csv, /^id,label,/);
  assert.match(csv, /obs,OBS,yes,/);
});
