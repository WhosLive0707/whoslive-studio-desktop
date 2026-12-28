import { mkdirSync } from "node:fs";
import { spawn } from "node:child_process";
import WebSocket from "ws";
import { getControls, getScenes, recordingsFolder, runAction, switchScene } from "./whoslive-api.js";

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

async function paintControl(context, action) {
  try {
    const state = await getControls();
    if (action === "com.whoslive.streamdeck.toggle-mic") {
      setState(context, state.micMuted ? 1 : 0);
      setTitle(context, state.micMuted ? "Mic muted" : "Mic live");
    } else if (action === "com.whoslive.streamdeck.toggle-desktop") {
      setState(context, state.desktopMuted ? 1 : 0);
      setTitle(context, state.desktopMuted ? "Desktop muted" : "Desktop");
    } else if (action === "com.whoslive.streamdeck.toggle-record") {
      setState(context, state.recording ? 1 : 0);
      setTitle(context, state.recording ? "Recording" : "Record");
    }
  } catch {
    setTitle(context, "Studio");
  }
}

async function onKeyDown(msg) {
  const { action, context, payload } = msg;
  const settings = payload?.settings ?? {};
  try {
    if (action === "com.whoslive.streamdeck.open-recordings") {
      const folder = recordingsFolder();
      mkdirSync(folder, { recursive: true });
      const child = spawn("explorer.exe", [folder], { detached: true, stdio: "ignore", windowsHide: true });
      child.unref();
      showOk(context);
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
    const map = {
      "com.whoslive.streamdeck.toggle-mic": "toggle_mic_mute",
      "com.whoslive.streamdeck.toggle-desktop": "toggle_desktop_mute",
      "com.whoslive.streamdeck.toggle-record": "toggle_record",
      "com.whoslive.streamdeck.save-clip": "save_clip",
    };
    if (map[action]) {
      await runAction(map[action]);
      showOk(context);
      await paintControl(context, action);
    }
  } catch {
    showAlert(context);
  }
}

ws.on("open", () => {
  send({ event: registerEvent, uuid: pluginUUID });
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
  } else if (msg.event === "keyDown") {
    void onKeyDown(msg);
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

ws.on("close", () => process.exit(0));
ws.on("error", (err) => {
  console.error(err);
  process.exit(1);
});
