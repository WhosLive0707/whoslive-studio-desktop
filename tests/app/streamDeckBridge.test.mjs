import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createStreamDeckHub } from "../../src/streamDeckHub.js";
import {
  STREAM_DECK_BETA_PORT,
  STREAM_DECK_PORT,
  StreamDeckBridge,
  hostAllowed,
  isLoopbackAddress,
  streamDeckPort,
} from "../../src/streamDeckBridge.js";

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "whoslive-streamdeck-"));
}

async function withBridge(t, extra = {}) {
  const dir = tmp();
  const owner = { id: "studio" };
  const hub = extra.hub ?? createStreamDeckHub({
    timeoutMs: extra.timeoutMs ?? 300,
    sendSwitch: extra.sendSwitch ?? ((payload) => {
      queueMicrotask(() => hub.confirmSwitch(owner, payload.requestId, extra.switchResult ?? { ok: true, active: payload.sceneId }));
      return true;
    }),
    sendAction: extra.sendAction ?? ((payload) => {
      queueMicrotask(() => hub.confirmAction(owner, payload.requestId, extra.actionResult ?? { ok: true, state: { micMuted: true, desktopMuted: false, recording: false, live: false } }));
      return true;
    }),
  });
  if (!extra.hub) {
    hub.registerScenes(owner, { scenes: [{ id: "camera", name: "Camera" }, { id: "brb", name: "BRB" }], active: "camera" });
    hub.armSwitch(owner);
    hub.registerControls(owner, { micMuted: false, desktopMuted: true, recording: false, live: true });
    hub.armAction(owner);
  }
  const logs = [];
  const bridge = new StreamDeckBridge({
    dataDir: dir,
    port: extra.port ?? 0,
    log: (event, fields) => logs.push([event, fields]),
    getScenes: () => hub.snapshotScenes(),
    getControls: () => hub.snapshotControls(),
    switchScene: (id) => hub.switchScene(id),
    runAction: (action) => hub.runAction(action),
    openRecordings: extra.openRecordings ?? (async () => ({ status: 200, body: { ok: true, folder: extra.folder ?? dir } })),
  });
  const started = await bridge.start();
  t.after(async () => {
    await bridge.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, hub, owner, bridge, started, logs, config: started.ok ? JSON.parse(fs.readFileSync(bridge.configFile(), "utf8")) : null };
}

function auth(config, extra = {}) {
  return { Authorization: `Bearer ${config.token}`, ...extra };
}

test("prod and Beta pick different loopback ports", () => {
  assert.equal(streamDeckPort("io.whoslive.studio"), STREAM_DECK_PORT);
  assert.equal(streamDeckPort("io.whoslive.studio.dev"), STREAM_DECK_BETA_PORT);
  assert.equal(STREAM_DECK_PORT, 48127);
  assert.equal(STREAM_DECK_BETA_PORT, 48128);
});

test("only loopback addresses and Host headers are accepted", () => {
  assert.equal(isLoopbackAddress("127.0.0.1"), true);
  assert.equal(isLoopbackAddress("::1"), true);
  assert.equal(isLoopbackAddress("::ffff:127.0.0.1"), true);
  assert.equal(isLoopbackAddress("10.0.0.8"), false);
  assert.equal(isLoopbackAddress("192.168.1.20"), false);
  assert.equal(hostAllowed("127.0.0.1:48127", 48127), true);
  assert.equal(hostAllowed("localhost:48127", 48127), true);
  assert.equal(hostAllowed("example.com:48127", 48127), false);
  assert.equal(hostAllowed("127.0.0.1:9", 48127), false);
});

test("the bridge binds loopback, writes a local token, and lists scenes", async (t) => {
  const r = await withBridge(t);
  assert.equal(r.started.ok, true);
  assert.equal(r.bridge.server.address().address, "127.0.0.1");
  assert.equal(r.config.host, "127.0.0.1");
  assert.equal(typeof r.config.token, "string");
  assert.ok(r.config.token.length >= 16);
  const scenes = await fetch(`http://127.0.0.1:${r.config.port}/v1/scenes`, { headers: auth(r.config) });
  assert.equal(scenes.status, 200);
  const body = await scenes.json();
  assert.deepEqual(body.scenes.map((s) => s.id), ["camera", "brb"]);
  assert.equal(body.active, "camera");
});

test("requests without the bearer token are 401", async (t) => {
  const r = await withBridge(t);
  const missing = await fetch(`http://127.0.0.1:${r.config.port}/v1/scenes`);
  assert.equal(missing.status, 401);
  const wrong = await fetch(`http://127.0.0.1:${r.config.port}/v1/scenes`, { headers: { Authorization: "Bearer nope" } });
  assert.equal(wrong.status, 401);
});

test("a confirmed scene switch, including BRB, returns 200 only after Studio applies it", async (t) => {
  let applied = "";
  const owner = { id: "studio" };
  let hub;
  hub = createStreamDeckHub({
    timeoutMs: 400,
    sendSwitch: (payload) => {
      applied = payload.sceneId;
      setTimeout(() => hub.confirmSwitch(owner, payload.requestId, { ok: true, active: payload.sceneId }), 30);
      return true;
    },
    sendAction: () => true,
  });
  hub.registerScenes(owner, { scenes: [{ id: "camera", name: "Camera" }, { id: "brb", name: "BRB" }], active: "camera" });
  hub.armSwitch(owner);
  const r = await withBridge(t, { hub });
  const started = Date.now();
  const switched = await fetch(`http://127.0.0.1:${r.config.port}/v1/scenes/switch`, {
    method: "POST",
    headers: auth(r.config, { "Content-Type": "application/json" }),
    body: JSON.stringify({ id: "brb" }),
  });
  assert.equal(switched.status, 200);
  assert.ok(Date.now() - started >= 25);
  assert.equal(applied, "brb");
  assert.equal((await switched.json()).active, "brb");
});

test("switching a deleted scene is 404", async (t) => {
  const r = await withBridge(t);
  const missing = await fetch(`http://127.0.0.1:${r.config.port}/v1/scenes/switch`, {
    method: "POST",
    headers: auth(r.config, { "Content-Type": "application/json" }),
    body: JSON.stringify({ id: "gone" }),
  });
  assert.equal(missing.status, 404);
});

test("a renderer that never confirms is 504", async (t) => {
  const owner = { id: "studio" };
  const hub = createStreamDeckHub({ timeoutMs: 50, sendSwitch: () => true, sendAction: () => true });
  hub.registerScenes(owner, { scenes: [{ id: "camera", name: "Camera" }], active: "camera" });
  hub.armSwitch(owner);
  const r = await withBridge(t, { hub, timeoutMs: 50 });
  const timed = await fetch(`http://127.0.0.1:${r.config.port}/v1/scenes/switch`, {
    method: "POST",
    headers: auth(r.config, { "Content-Type": "application/json" }),
    body: JSON.stringify({ id: "camera" }),
  });
  assert.equal(timed.status, 504);
});

test("control actions round-trip through Studio", async (t) => {
  const r = await withBridge(t);
  const controls = await fetch(`http://127.0.0.1:${r.config.port}/v1/controls`, { headers: auth(r.config) });
  assert.equal(controls.status, 200);
  assert.equal((await controls.json()).desktopMuted, true);
  const muted = await fetch(`http://127.0.0.1:${r.config.port}/v1/controls/action`, {
    method: "POST",
    headers: auth(r.config, { "Content-Type": "application/json" }),
    body: JSON.stringify({ action: "toggle_mic_mute" }),
  });
  assert.equal(muted.status, 200);
  assert.equal((await muted.json()).state.micMuted, true);
});

test("opening the recordings folder is a confirmed bridge command", async (t) => {
  const opened = [];
  const r = await withBridge(t, {
    openRecordings: async () => {
      opened.push("Videos/WhosLive Studio");
      return { status: 200, body: { ok: true, folder: "Videos/WhosLive Studio" } };
    },
  });
  const missing = await fetch(`http://127.0.0.1:${r.config.port}/v1/recordings/open`, { method: "POST" });
  assert.equal(missing.status, 401);
  const openedRes = await fetch(`http://127.0.0.1:${r.config.port}/v1/recordings/open`, {
    method: "POST",
    headers: auth(r.config),
  });
  assert.equal(openedRes.status, 200);
  assert.equal((await openedRes.json()).folder, "Videos/WhosLive Studio");
  assert.deepEqual(opened, ["Videos/WhosLive Studio"]);
});

test("start_stream is accepted as a control action", async (t) => {
  const r = await withBridge(t, {
    actionResult: { ok: true, state: { micMuted: false, desktopMuted: true, recording: false, live: true } },
  });
  const started = await fetch(`http://127.0.0.1:${r.config.port}/v1/controls/action`, {
    method: "POST",
    headers: auth(r.config, { "Content-Type": "application/json" }),
    body: JSON.stringify({ action: "start_stream" }),
  });
  assert.equal(started.status, 200);
  assert.equal((await started.json()).state.live, true);
});

test("EADDRINUSE is logged and does not throw", async (t) => {
  const blocker = http.createServer();
  await new Promise((resolve) => blocker.listen(0, "127.0.0.1", resolve));
  const port = blocker.address().port;
  t.after(() => new Promise((resolve) => blocker.close(resolve)));
  const logs = [];
  const dir = tmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bridge = new StreamDeckBridge({ dataDir: dir, port, log: (event, fields) => logs.push([event, fields]) });
  const started = await bridge.start();
  assert.equal(started.ok, false);
  assert.equal(started.error, "EADDRINUSE");
  assert.equal(logs[0][0], "streamdeck-bind");
  assert.equal(fs.existsSync(bridge.configFile()), false);
  await bridge.stop();
});

test("stopping the bridge removes the token file", async (t) => {
  const r = await withBridge(t);
  const file = r.bridge.configFile();
  assert.equal(fs.existsSync(file), true);
  await r.bridge.stop();
  assert.equal(fs.existsSync(file), false);
});
