import fs from "node:fs";
import path from "node:path";

const TIMEOUT_MS = 8000;
export const START_STREAM_TIMEOUT_MS = 125000;

function appDataDir() {
  return process.env.APPDATA || path.join(process.env.USERPROFILE || "", "AppData", "Roaming");
}

export function readBridgeConfig() {
  const root = appDataDir();
  const candidates = [
    path.join(root, "WhosLive Studio", "streamdeck.json"),
    path.join(root, "WhosLive Studio Beta", "streamdeck.json"),
  ];
  try {
    for (const name of fs.readdirSync(root)) {
      if (/^whoslive/i.test(name)) candidates.push(path.join(root, name, "streamdeck.json"));
    }
  } catch {
    /* Studio may not be running */
  }
  for (const file of [...new Set(candidates)]) {
    try {
      const config = JSON.parse(fs.readFileSync(file, "utf8"));
      if (Number.isInteger(config.port) && typeof config.token === "string" && config.token) {
        return { port: config.port, token: config.token, host: "127.0.0.1" };
      }
    } catch {
      /* try the next folder */
    }
  }
  return null;
}

async function request(method, pathname, body, timeoutMs = TIMEOUT_MS) {
  const config = readBridgeConfig();
  if (!config) {
    const err = new Error("Open WhosLive Studio to use this key");
    err.status = 0;
    throw err;
  }
  const response = await fetch(`http://127.0.0.1:${config.port}${pathname}`, {
    method,
    headers: {
      Authorization: `Bearer ${config.token}`,
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  let data = {};
  try {
    data = await response.json();
  } catch {
    data = {};
  }
  if (!response.ok) {
    const err = new Error(typeof data.error === "string" ? data.error : `WhosLive returned ${response.status}`);
    err.status = response.status;
    err.data = data;
    throw err;
  }
  return data;
}

export async function getScenes() {
  const data = await request("GET", "/v1/scenes");
  return {
    scenes: Array.isArray(data.scenes) ? data.scenes.filter((s) => s && typeof s.id === "string") : [],
    active: typeof data.active === "string" ? data.active : "",
    ready: data.ready === true,
  };
}

export async function switchScene(id) {
  return request("POST", "/v1/scenes/switch", { id });
}

export async function getControls() {
  return request("GET", "/v1/controls");
}

export async function runAction(action) {
  const timeoutMs = action === "start_stream" ? START_STREAM_TIMEOUT_MS : TIMEOUT_MS;
  return request("POST", "/v1/controls/action", { action }, timeoutMs);
}

export async function openRecordings() {
  return request("POST", "/v1/recordings/open");
}
