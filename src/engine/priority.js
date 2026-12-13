// The engine's process priority and the GPU scheduling class libobs asks for on Windows
// (D3DKMTSetProcessSchedulingPriorityClass, then SetGPUThreadPriority on the device). The process runs at OBS's default,
// Normal (Settings > Advanced > Process Priority), so a game in front gets the processor exactly as it would next to
// OBS. Only while a stream or a recording runs does it go up to Above Normal, the setting streamers pick in OBS so a
// busy game can't starve the encode; it comes back down when they end. Neither needs an administrator. Realtime GPU
// scheduling often does, and OBS skips it when hardware-accelerated GPU scheduling is on (it stutters), so a refused
// level falls through to the next.

/** OBS's default process priority: the engine's whenever nothing is being streamed or recorded. */
export const IDLE_PRIORITY = "Normal";
/** OBS's "Above Normal": while a stream or a recording runs. No administrator required. */
export const LIVE_PRIORITY = "AboveNormal";

/** The process priority for what the engine is doing now. */
export function processPriorityFor({ streaming = false, recording = false } = {}) {
  return streaming || recording ? LIVE_PRIORITY : IDLE_PRIORITY;
}

/** D3DKMT_SCHEDULINGPRIORITYCLASS values OBS uses. */
export const GPU_CLASS = { Realtime: 5, High: 4, AboveNormal: 3 };

const PROCESS_NAMES = new Set([IDLE_PRIORITY, LIVE_PRIORITY]);
const GPU_NAMES = new Set(Object.keys(GPU_CLASS));

/**
 * GPU classes to try, highest first. With hardware GPU scheduling, OBS uses High rather than Realtime.
 * Each later name is the silent fallback when the one before it is refused.
 */
export function gpuTryOrder(hags) {
  return hags ? ["High", "AboveNormal"] : ["Realtime", "High", "AboveNormal"];
}

/** The first class in OBS's order whose attempt succeeded, or null when every one was refused. */
export function gpuChoice(hags, results) {
  return gpuTryOrder(hags).find((level) => results?.[level] === true) ?? null;
}

/** What the memory and stats reports show. Unknown names are left off rather than invented. */
export function reportPriority(p) {
  return {
    process: PROCESS_NAMES.has(p?.process) ? p.process : null,
    gpu: GPU_NAMES.has(p?.gpu) ? p.gpu : null,
  };
}

/** The process priority osn set, and the GPU class the native call landed. */
export function combinePriority(processName, native) {
  return reportPriority({
    process: processName || null,
    gpu: native?.gpu || null,
  });
}

/**
 * Puts the engine process at OBS's default (Normal), then (Windows only) asks for the GPU class.
 * `setProcess` returning false, or throwing, leaves the process priority unset.
 * `applyNative` throwing, or a non-Windows platform, leaves the GPU class unset. Nothing here throws.
 * `onResult` runs once with the process priority, then again if the native call adds a GPU class.
 */
export function beginEnginePriority({ platform, rootPid, setProcess, applyNative, onResult }) {
  let processName = null;
  try {
    if (setProcess) {
      const ok = setProcess(IDLE_PRIORITY);
      if (ok !== false) processName = IDLE_PRIORITY;
    }
  } catch {
    processName = null;
  }
  const first = { process: processName, gpu: null };
  onResult?.(first);
  if (platform !== "win32") return first;
  Promise.resolve()
    .then(() => applyNative?.(rootPid))
    .then((native) => {
      const next = combinePriority(processName, native);
      if (next.process === first.process && next.gpu === first.gpu) return;
      onResult?.(next);
    })
    .catch(() => undefined);
  return first;
}
