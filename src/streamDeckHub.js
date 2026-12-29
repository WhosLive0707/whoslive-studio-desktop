// Studio's Stream Deck state: the scenes and controls the trusted Studio page registered, and the confirmed
// round-trip when a Stream Deck key asks for a scene switch or a control action. The HTTP bridge waits for
// that confirmation (or a timeout) before it answers the plugin.

export const STREAM_DECK_TIMEOUT_MS = 5000;
/** Go Live runs Studio's pre-live check, which can take longer than a mute or record toggle. */
export const STREAM_DECK_START_TIMEOUT_MS = 120000;
export const MAX_SCENES = 200;
export const CONTROL_ACTIONS = ["toggle_mic_mute", "toggle_desktop_mute", "toggle_record", "save_clip", "start_stream", "end_stream"];
const ACTION_SET = new Set(CONTROL_ACTIONS);
const ID = /^[\w.:@-]{1,200}$/;

export function cleanSceneId(raw) {
  if (typeof raw !== "string") return "";
  const id = raw.trim().slice(0, 200);
  return ID.test(id) ? id : "";
}

export function cleanScenes(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw.slice(0, MAX_SCENES)) {
    const id = cleanSceneId(item?.id);
    if (!id || seen.has(id)) continue;
    const name = typeof item?.name === "string" ? item.name.trim().slice(0, 200) : "";
    seen.add(id);
    out.push({ id, name: name || id });
  }
  return out;
}

export function cleanControls(raw) {
  const controls = {
    micMuted: raw?.micMuted === true,
    desktopMuted: raw?.desktopMuted === true,
    recording: raw?.recording === true,
    live: raw?.live === true,
  };
  if (raw?.canGoLive === true || raw?.canGoLive === false) controls.canGoLive = raw.canGoLive;
  return controls;
}

export function cleanAction(raw) {
  return typeof raw === "string" && ACTION_SET.has(raw) ? raw : "";
}

function fail(status, error, extra = {}) {
  return { status, body: { ok: false, error, ...extra } };
}

function ok(body) {
  return { status: 200, body: { ok: true, ...body } };
}

/**
 * sendSwitch({ requestId, sceneId }) / sendAction({ requestId, action }): deliver the request to the Studio page.
 * Return false when the page is gone. timeoutMs: how long the HTTP bridge waits for Studio to confirm.
 */
export function createStreamDeckHub({ sendSwitch, sendAction, timeoutMs = STREAM_DECK_TIMEOUT_MS, startTimeoutMs = STREAM_DECK_START_TIMEOUT_MS } = {}) {
  let owner = null;
  let scenes = [];
  let active = null;
  let scenesReady = false;
  let switchArmed = false;
  let controls = cleanControls({});
  let controlsReady = false;
  let actionArmed = false;
  let seq = 0;
  const pending = new Map();

  const same = (who) => owner !== null && who === owner;

  function settle(requestId, result) {
    const wait = pending.get(requestId);
    if (!wait) return false;
    pending.delete(requestId);
    clearTimeout(wait.timer);
    wait.resolve(result);
    return true;
  }

  function dropPending(reason) {
    for (const requestId of [...pending.keys()]) settle(requestId, fail(409, reason));
  }

  function waitFor(kind, payload, waitMs = timeoutMs) {
    const requestId = `sd-${++seq}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        pending.delete(requestId);
        resolve(fail(504, "Studio did not confirm in time"));
      }, waitMs);
      pending.set(requestId, { kind, payload, resolve, timer });
      const sent = kind === "switch"
        ? sendSwitch?.({ requestId, sceneId: payload })
        : sendAction?.({ requestId, action: payload });
      if (!sent) settle(requestId, fail(409, "Studio is not ready"));
    });
  }

  function applySwitchResult(result, sceneId) {
    if (result?.ok === true) {
      const next = result.active === null ? null : cleanSceneId(result.active) || sceneId;
      if (next && scenes.some((s) => s.id === next)) active = next;
      else if (scenes.some((s) => s.id === sceneId)) active = sceneId;
      return ok({ id: sceneId, active });
    }
    const error = typeof result?.error === "string" && result.error.trim() ? result.error.trim().slice(0, 200) : "Scene switch failed";
    const missing = /not found|deleted|missing|unknown scene|no such scene/i.test(error) || result?.active === null;
    return fail(missing ? 404 : 409, error, { id: sceneId, active: result?.active === null ? null : active });
  }

  function applyActionResult(result, action) {
    if (result?.state && typeof result.state === "object") controls = { ...controls, ...cleanControls({ ...controls, ...result.state }) };
    if (result?.ok === true) return ok({ action, state: { ...controls } });
    const error = typeof result?.error === "string" && result.error.trim() ? result.error.trim().slice(0, 200) : "Control action failed";
    return fail(409, error, { action, state: { ...controls } });
  }

  return {
    snapshotScenes: () => ({ scenes: scenes.map((s) => ({ ...s })), active, ready: scenesReady && switchArmed }),
    snapshotControls: () => ({ ...controls, ready: controlsReady && actionArmed }),

    registerScenes(who, data) {
      owner = who;
      scenes = cleanScenes(data?.scenes);
      const want = cleanSceneId(data?.active);
      active = want && scenes.some((s) => s.id === want) ? want : null;
      scenesReady = true;
      return this.snapshotScenes();
    },

    registerControls(who, data) {
      owner = who;
      controls = cleanControls(data);
      controlsReady = true;
      return this.snapshotControls();
    },

    armSwitch(who) {
      owner = who;
      switchArmed = true;
    },

    disarmSwitch(who) {
      if (!who || same(who)) switchArmed = false;
    },

    armAction(who) {
      owner = who;
      actionArmed = true;
    },

    disarmAction(who) {
      if (!who || same(who)) actionArmed = false;
    },

    drop(who) {
      if (who && owner && who !== owner) return;
      dropPending("Studio is not ready");
      owner = null;
      scenes = [];
      active = null;
      scenesReady = false;
      switchArmed = false;
      controls = cleanControls({});
      controlsReady = false;
      actionArmed = false;
    },

    confirmSwitch(who, requestId, result) {
      if (!same(who) || typeof requestId !== "string") return false;
      const wait = pending.get(requestId);
      if (!wait || wait.kind !== "switch") return false;
      return settle(requestId, applySwitchResult(result ?? {}, wait.payload));
    },

    confirmAction(who, requestId, result) {
      if (!same(who) || typeof requestId !== "string") return false;
      const wait = pending.get(requestId);
      if (!wait || wait.kind !== "action") return false;
      return settle(requestId, applyActionResult(result ?? {}, wait.payload));
    },

    async switchScene(id) {
      const sceneId = cleanSceneId(id);
      if (!sceneId) return fail(400, "A scene id is required");
      if (!scenesReady || !switchArmed || !owner) return fail(409, "Studio is not ready");
      if (!scenes.some((s) => s.id === sceneId)) return fail(404, "Scene not found", { id: sceneId, active });
      return waitFor("switch", sceneId);
    },

    async runAction(action) {
      const name = cleanAction(action);
      if (!name) return fail(400, "A known control action is required");
      if (!controlsReady || !actionArmed || !owner) return fail(409, "Studio is not ready");
      return waitFor("action", name, name === "start_stream" ? startTimeoutMs : timeoutMs);
    },
  };
}
