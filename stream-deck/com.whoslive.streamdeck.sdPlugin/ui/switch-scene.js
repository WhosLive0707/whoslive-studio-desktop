let websocket = null;
let uuid = null;
let actionInfo = {};
let settings = {};

const select = document.getElementById("scenes");
const refresh = document.getElementById("refresh");
const warn = document.getElementById("warn");

function send(payload) {
  if (websocket && websocket.readyState === WebSocket.OPEN) websocket.send(JSON.stringify(payload));
}

function saveScene(sceneId, sceneName) {
  if (!sceneId) return;
  settings = { ...settings, sceneId, sceneName: sceneName || sceneId };
  send({ event: "setSettings", context: uuid, payload: settings });
  send({
    event: "sendToPlugin",
    action: actionInfo.action,
    context: uuid,
    payload: { sceneId, sceneName: settings.sceneName },
  });
}

function fillScenes(payload) {
  const scenes = Array.isArray(payload.scenes) ? payload.scenes : [];
  const saved = typeof settings.sceneId === "string" ? settings.sceneId : "";
  const active = typeof payload.active === "string" ? payload.active : "";
  select.replaceChildren();
  if (!scenes.length) {
    select.appendChild(new Option(payload.error || "Open WhosLive Studio to load scenes", ""));
    warn.classList.toggle("hidden", !saved);
    return;
  }
  for (const scene of scenes) {
    const option = document.createElement("option");
    option.value = scene.id;
    option.textContent = scene.name || scene.id;
    select.appendChild(option);
  }
  const pick = saved && scenes.some((s) => s.id === saved) ? saved : active && scenes.some((s) => s.id === active) ? active : scenes[0].id;
  select.value = pick;
  const missing = !!saved && !scenes.some((s) => s.id === saved);
  warn.classList.toggle("hidden", !missing);
  // Persist the scene that is shown as selected, even if the streamer never changes the dropdown.
  if (!missing) {
    const chosen = scenes.find((s) => s.id === pick);
    if (!saved || saved !== pick || settings.sceneName !== (chosen?.name || pick)) {
      saveScene(pick, chosen?.name || pick);
    }
  }
}

select.addEventListener("change", () => {
  const option = select.options[select.selectedIndex];
  if (!option?.value) return;
  warn.classList.add("hidden");
  saveScene(option.value, option.textContent || option.value);
});

refresh.addEventListener("click", () => {
  send({
    event: "sendToPlugin",
    action: actionInfo.action,
    context: uuid,
    payload: { type: "refreshScenes" },
  });
});

window.connectElgatoStreamDeckSocket = function connectElgatoStreamDeckSocket(inPort, inUUID, inRegisterEvent, _inInfo, inActionInfo) {
  uuid = inUUID;
  try {
    actionInfo = JSON.parse(inActionInfo);
  } catch {
    actionInfo = {};
  }
  settings = actionInfo?.payload?.settings ?? {};
  websocket = new WebSocket(`ws://127.0.0.1:${inPort}`);
  websocket.onopen = () => {
    send({ event: inRegisterEvent, uuid: inUUID });
    send({ event: "getSettings", context: inUUID });
    send({
      event: "sendToPlugin",
      action: actionInfo.action,
      context: inUUID,
      payload: { type: "refreshScenes" },
    });
  };
  websocket.onmessage = (evt) => {
    let data;
    try {
      data = JSON.parse(evt.data);
    } catch {
      return;
    }
    if (data.event === "didReceiveSettings") {
      settings = data.payload?.settings ?? {};
    }
    if (data.event === "sendToPropertyInspector" && data.payload?.type === "scenes") {
      fillScenes(data.payload);
    }
  };
};
