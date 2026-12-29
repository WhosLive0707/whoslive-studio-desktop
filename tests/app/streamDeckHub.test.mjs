import { test } from "node:test";
import assert from "node:assert/strict";
import { cleanAction, cleanScenes, createStreamDeckHub } from "../../src/streamDeckHub.js";

function rig({ timeoutMs = 200, sendSwitch, sendAction } = {}) {
  const sent = [];
  const owner = { id: "studio" };
  const hub = createStreamDeckHub({
    timeoutMs,
    sendSwitch: sendSwitch ?? ((payload) => {
      sent.push(["switch", payload]);
      return true;
    }),
    sendAction: sendAction ?? ((payload) => {
      sent.push(["action", payload]);
      return true;
    }),
  });
  return { hub, owner, sent };
}

test("scene ids and control actions are cleaned before Studio sees them", () => {
  assert.deepEqual(cleanScenes([{ id: " camera ", name: " Camera " }, { id: "camera" }, { id: "" }, { name: "Nope" }]), [
    { id: "camera", name: "Camera" },
  ]);
  assert.equal(cleanAction("toggle_mic_mute"), "toggle_mic_mute");
  assert.equal(cleanAction("start_stream"), "start_stream");
  assert.equal(cleanAction("end_stream"), "end_stream");
  assert.equal(cleanAction("drop_table"), "");
});

test("a scene switch waits for Studio to confirm before it succeeds", async () => {
  const r = rig();
  r.hub.registerScenes(r.owner, { scenes: [{ id: "camera", name: "Camera" }, { id: "brb", name: "BRB" }], active: "camera" });
  r.hub.armSwitch(r.owner);
  const pending = r.hub.switchScene("brb");
  await Promise.resolve();
  assert.equal(r.sent.length, 1);
  assert.equal(r.sent[0][1].sceneId, "brb");
  r.hub.confirmSwitch(r.owner, r.sent[0][1].requestId, { ok: true, active: "brb" });
  const result = await pending;
  assert.equal(result.status, 200);
  assert.equal(result.body.active, "brb");
  assert.equal(r.hub.snapshotScenes().active, "brb");
});

test("a deleted scene is 404 and never asks Studio to switch", async () => {
  const r = rig();
  r.hub.registerScenes(r.owner, { scenes: [{ id: "camera", name: "Camera" }], active: "camera" });
  r.hub.armSwitch(r.owner);
  const missing = await r.hub.switchScene("gone");
  assert.equal(missing.status, 404);
  assert.equal(r.sent.length, 0);
});

test("Studio saying the scene was deleted is 404", async () => {
  const r = rig();
  r.hub.registerScenes(r.owner, { scenes: [{ id: "camera", name: "Camera" }, { id: "brb", name: "BRB" }], active: "camera" });
  r.hub.armSwitch(r.owner);
  const pending = r.hub.switchScene("brb");
  await Promise.resolve();
  r.hub.confirmSwitch(r.owner, r.sent[0][1].requestId, { ok: false, error: "Scene deleted", active: null });
  const result = await pending;
  assert.equal(result.status, 404);
});

test("Studio that never confirms times out with 504", async () => {
  const r = rig({ timeoutMs: 40 });
  r.hub.registerScenes(r.owner, { scenes: [{ id: "camera", name: "Camera" }], active: "camera" });
  r.hub.armSwitch(r.owner);
  const result = await r.hub.switchScene("camera");
  assert.equal(result.status, 504);
});

test("a switch before Studio registers scenes or a handler is 409", async () => {
  const r = rig();
  assert.equal((await r.hub.switchScene("camera")).status, 409);
  r.hub.registerScenes(r.owner, { scenes: [{ id: "camera", name: "Camera" }], active: "camera" });
  assert.equal((await r.hub.switchScene("camera")).status, 409);
});

test("control actions wait for Studio and return the confirmed state", async () => {
  const r = rig();
  r.hub.registerControls(r.owner, { micMuted: false, desktopMuted: false, recording: false, live: true });
  r.hub.armAction(r.owner);
  const pending = r.hub.runAction("toggle_mic_mute");
  await Promise.resolve();
  assert.equal(r.sent[0][1].action, "toggle_mic_mute");
  r.hub.confirmAction(r.owner, r.sent[0][1].requestId, { ok: true, state: { micMuted: true, desktopMuted: false, recording: false, live: true } });
  const result = await pending;
  assert.equal(result.status, 200);
  assert.equal(result.body.state.micMuted, true);
  assert.equal(r.hub.snapshotControls().micMuted, true);
});

test("an unknown control action is 400, and a missing handler is 409", async () => {
  const r = rig();
  assert.equal((await r.hub.runAction("explode")).status, 400);
  assert.equal((await r.hub.runAction("save_clip")).status, 409);
});

test("start_stream and end_stream wait for Studio and keep canGoLive", async () => {
  const r = rig();
  r.hub.registerControls(r.owner, { micMuted: false, desktopMuted: false, recording: false, live: false, canGoLive: true });
  r.hub.armAction(r.owner);
  const pending = r.hub.runAction("start_stream");
  await Promise.resolve();
  assert.equal(r.sent[0][1].action, "start_stream");
  r.hub.confirmAction(r.owner, r.sent[0][1].requestId, {
    ok: true,
    state: { micMuted: false, desktopMuted: false, recording: false, live: true, canGoLive: true },
  });
  const started = await pending;
  assert.equal(started.status, 200);
  assert.equal(started.body.state.live, true);
  assert.equal(r.hub.snapshotControls().canGoLive, true);

  const ending = r.hub.runAction("end_stream");
  await Promise.resolve();
  r.hub.confirmAction(r.owner, r.sent[1][1].requestId, {
    ok: false,
    error: "Not live",
    state: { micMuted: false, desktopMuted: false, recording: false, live: false, canGoLive: true },
  });
  const ended = await ending;
  assert.equal(ended.status, 409);
  assert.equal(ended.body.error, "Not live");
});

test("Go Live can wait longer than a mute toggle for Studio's pre-live check", async () => {
  const r = rig({ timeoutMs: 30 });
  r.hub = createStreamDeckHub({
    timeoutMs: 30,
    startTimeoutMs: 200,
    sendAction: (payload) => {
      r.sent.push(["action", payload]);
      return true;
    },
  });
  r.hub.registerControls(r.owner, { micMuted: false, desktopMuted: false, recording: false, live: false });
  r.hub.armAction(r.owner);
  const mute = r.hub.runAction("toggle_mic_mute");
  const live = r.hub.runAction("start_stream");
  const muteResult = await mute;
  assert.equal(muteResult.status, 504);
  await Promise.resolve();
  r.hub.confirmAction(r.owner, r.sent.find((row) => row[1].action === "start_stream")[1].requestId, {
    ok: true,
    state: { live: true },
  });
  const liveResult = await live;
  assert.equal(liveResult.status, 200);
  assert.equal(liveResult.body.state.live, true);
});

test("dropping the Studio page fails in-flight Stream Deck requests", async () => {
  const r = rig({ timeoutMs: 500 });
  r.hub.registerScenes(r.owner, { scenes: [{ id: "camera", name: "Camera" }], active: "camera" });
  r.hub.armSwitch(r.owner);
  const pending = r.hub.switchScene("camera");
  await Promise.resolve();
  r.hub.drop(r.owner);
  const result = await pending;
  assert.equal(result.status, 409);
});
