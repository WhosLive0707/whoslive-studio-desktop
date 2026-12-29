import WebSocket from "ws";
import { getControls, getScenes, openRecordings, runAction, switchScene } from "./whoslive-api.js";
import { CONTROL_ACTIONS, endStreamHoldReady, paintFor, shortErrorTitle } from "./key-state.mjs";
import { ensureAndOpenRecordings } from "./recordings-folder.mjs";

const POLL_MS = 750;

const args = Object.fromEntries(
  process.argv.slice(2).reduce((pairs, value, i, all) => {
    if (value.startsWith("-") && all[i + 1] && !all[i + 1].startsWith("-")) pairs.push([value.slice(1), all[i + 1]]);
    return pairs;
  }, []),
);

const port = args.port;
const pluginUUID = args.pluginUUID;
const registerEvent = args.registerEvent;
if (!port || !pluginUUID || !registerEvent) {
  console.error("WhosLive Stream Deck plugin needs -port, -pluginUUID and -registerEvent");
  process.exit(1);
}

const ws = new WebSocket(`ws://127.0.0.1:${port}`);
const contexts = new Map();
const endHolds = new Map();
const holdUntil = new Map();
let pollTimer = null;

function send(payload) {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(payload));
}

function setTitle(context, title) {
  send({ event: "setTitle", context, payload: { title: String(title ?? ""), target: 0 } });
}

function setState(context, state) {
  send({ event: "setState", context, payload: { state } });
}

function showOk(context) {
  send({ event: "showOk", context });
}

function showAlert(context) {
  send({ event: "showAlert", context });
}

function setSettings(context, payload) {
  send({ event: "setSettings", context, payload });
}

function sendToPropertyInspector(action, context, payload) {
  send({ event: "sendToPropertyInspector", action, context, payload });
}

async function refreshSceneInspector(action, context, settings) {
  try {
    const data = await getScenes();
    const missing = !!(settings?.sceneId && !data.scenes.some((s) => s.id === settings.sceneId));
    sendToPropertyInspector(action, context, {
      type: "scenes",
      scenes: data.scenes,
      active: data.active,
      selected: settings?.sceneId || "",
      missing,
      ready: data.ready,
    });
    if (missing) {
      setTitle(context, "Missing");
      showAlert(context);
    }
  } catch (err) {
    sendToPropertyInspector(action, context, {
      type: "scenes",
      scenes: [],
      active: "",
      selected: settings?.sceneId || "",
      missing: !!settings?.sceneId,
      error: String(err?.message ?? err),
    });
  }
}

function applyPaint(context, action, state) {
  if ((holdUntil.get(context) ?? 0) > Date.now()) return;
  if (endHolds.has(context)) return;
  const painted = paintFor(action, state);
  if (!painted) return;
  setState(context, painted.state);
  setTitle(context, painted.title);
}

async function paintControl(context, action) {
  try {
    const state = await getControls();
    applyPaint(context, action, state);
  } catch {
    setTitle(context, "Studio");
  }
}

async function paintVisibleControls() {
  let state;
  try {
    state = await getControls();
  } catch {
    return;
  }
  for (const [context, info] of contexts) {
    if (CONTROL_ACTIONS.has(info.action)) applyPaint(context, info.action, state);
  }
}

function startPolling() {
  if (pollTimer) return;
  pollTimer = setInterval(() => {
    void paintVisibleControls();
  }, POLL_MS);
}

function failKey(context, err) {
  holdUntil.set(context, Date.now() + 2500);
  setTitle(context, shortErrorTitle(err?.message ?? err));
  showAlert(context);
}

async function openRecordingsFolder(context) {
  try {
    await openRecordings();
    showOk(context);
    return;
  } catch (err) {
    if (err?.status && err.status !== 0 && err.status !== 404) {
      /* Studio answered but could not open; still try locally so a missing folder is created. */
    }
  }
  try {
    ensureAndOpenRecordings();
    showOk(context);
  } catch (err) {
    failKey(context, err);
  }
}

async function onKeyDown(msg) {
  const { action, context, payload } = msg;
  const settings = payload?.settings ?? {};
  try {
    if (action === "com.whoslive.streamdeck.open-recordings") {
      await openRecordingsFolder(context);
      return;
    }
    if (action === "com.whoslive.streamdeck.switch-scene") {
      const id = typeof settings.sceneId === "string" ? settings.sceneId.trim() : "";
      if (!id) {
        setTitle(context, "Pick scene");
        showAlert(context);
        return;
      }
      try {
        const scenes = await getScenes();
        if (!scenes.scenes.some((s) => s.id === id)) {
          setTitle(context, "Missing");
          showAlert(context);
          return;
        }
      } catch {
        /* switchScene reports Studio being closed */
      }
      await switchScene(id);
      showOk(context);
      return;
    }
    if (action === "com.whoslive.streamdeck.end-stream") {
      endHolds.set(context, Date.now());
      try {
        const state = await getControls();
        if (!state.live) {
          setTitle(context, "Not live");
          showAlert(context);
          return;
        }
        setTitle(context, "Hold to end");
      } catch (err) {
        failKey(context, err);
      }
      return;
    }
    if (action === "com.whoslive.streamdeck.start-stream") {
      setTitle(context, "Going live");
      const result = await runAction("start_stream");
      showOk(context);
      applyPaint(context, action, result.state ?? (await getControls()));
      await paintVisibleControls();
      return;
    }
    if (action === "com.whoslive.streamdeck.toggle-live") {
      const state = await getControls();
      if (state.live) {
        endHolds.set(context, Date.now());
        setTitle(context, "Hold to end");
        return;
      }
      setTitle(context, "Going live");
      const result = await runAction("start_stream");
      showOk(context);
      applyPaint(context, action, result.state ?? (await getControls()));
      await paintVisibleControls();
      return;
    }
    const map = {
      "com.whoslive.streamdeck.toggle-mic": "toggle_mic_mute",
      "com.whoslive.streamdeck.toggle-desktop": "toggle_desktop_mute",
      "com.whoslive.streamdeck.toggle-record": "toggle_record",
      "com.whoslive.streamdeck.save-clip": "save_clip",
    };
    if (map[action]) {
      const result = await runAction(map[action]);
      showOk(context);
      if (result.state) applyPaint(context, action, result.state);
      else await paintControl(context, action);
      await paintVisibleControls();
    }
  } catch (err) {
    failKey(context, err);
  }
}

async function onKeyUp(msg) {
  const { action, context } = msg;
  if (action !== "com.whoslive.streamdeck.end-stream" && action !== "com.whoslive.streamdeck.toggle-live") return;
  if (action === "com.whoslive.streamdeck.toggle-live" && !endHolds.has(context)) return;
  const downAt = endHolds.get(context);
  endHolds.delete(context);
  if (!endStreamHoldReady(downAt, Date.now())) {
    try {
      const state = await getControls();
      if (state.live) {
        setTitle(context, "Hold to end");
        if (action === "com.whoslive.streamdeck.toggle-live") showAlert(context);
      } else applyPaint(context, action, state);
    } catch {
      setTitle(context, "Studio");
    }
    return;
  }
  try {
    const state = await getControls();
    if (!state.live) {
      applyPaint(context, action, state);
      showAlert(context);
      return;
    }
    const result = await runAction("end_stream");
    showOk(context);
    applyPaint(context, action, result.state ?? (await getControls()));
    await paintVisibleControls();
  } catch (err) {
    failKey(context, err);
  }
}

ws.on("open", () => {
  send({ event: registerEvent, uuid: pluginUUID });
  startPolling();
});

ws.on("message", (raw) => {
  let msg;
  try {
    msg = JSON.parse(String(raw));
  } catch {
    return;
  }
  const context = msg.context;
  if (context) contexts.set(context, { action: msg.action, settings: msg.payload?.settings ?? contexts.get(context)?.settings ?? {} });
  if (msg.event === "willAppear") {
    const settings = msg.payload?.settings ?? {};
    if (msg.action === "com.whoslive.streamdeck.switch-scene") {
      const name = typeof settings.sceneName === "string" ? settings.sceneName.trim() : "";
      if (name) setTitle(context, name);
      else if (settings.sceneId) setTitle(context, settings.sceneId);
      void getScenes()
        .then((data) => {
          if (settings.sceneId && !data.scenes.some((s) => s.id === settings.sceneId)) {
            setTitle(context, "Missing");
            showAlert(context);
          }
        })
        .catch(() => void 0);
    } else {
      void paintControl(context, msg.action);
    }
  } else if (msg.event === "willDisappear") {
    if (context) {
      contexts.delete(context);
      endHolds.delete(context);
    }
  } else if (msg.event === "keyDown") {
    void onKeyDown(msg);
  } else if (msg.event === "keyUp") {
    void onKeyUp(msg);
  } else if (msg.event === "propertyInspectorDidAppear" || msg.event === "didReceiveSettings") {
    if (msg.action === "com.whoslive.streamdeck.switch-scene") {
      void refreshSceneInspector(msg.action, context, msg.payload?.settings ?? {});
    }
  } else if (msg.event === "sendToPlugin" && msg.action === "com.whoslive.streamdeck.switch-scene") {
    const payload = msg.payload ?? {};
    if (typeof payload.sceneId === "string" && payload.sceneId) {
      const sceneName = typeof payload.sceneName === "string" && payload.sceneName ? payload.sceneName : payload.sceneId;
      setSettings(context, { sceneId: payload.sceneId, sceneName });
      setTitle(context, sceneName);
      const current = contexts.get(context) ?? {};
      contexts.set(context, { ...current, settings: { sceneId: payload.sceneId, sceneName } });
      return;
    }
    void refreshSceneInspector(msg.action, context, contexts.get(context)?.settings ?? {});
  }
});

ws.on("close", () => {
  if (pollTimer) clearInterval(pollTimer);
  process.exit(0);
});
ws.on("error", (err) => {
  console.error(err);
  process.exit(1);
});
