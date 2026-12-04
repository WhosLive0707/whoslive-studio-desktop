// OBS's own process priority (Settings > Advanced > Process Priority: Above Normal) and the GPU scheduling
// class libobs asks for on Windows (D3DKMTSetProcessSchedulingPriorityClass, then SetGPUThreadPriority on the
// device). Above Normal needs no administrator. Realtime GPU scheduling often does, and OBS skips it when
// hardware-accelerated GPU scheduling is on (it stutters), so a refused level falls through to the next.

/** The process priority class OBS calls "Above Normal". No administrator required. */
export const PROCESS_PRIORITY = "AboveNormal";

/** D3DKMT_SCHEDULINGPRIORITYCLASS values OBS uses. */
export const GPU_CLASS = { Realtime: 5, High: 4, AboveNormal: 3 };

const PROCESS_NAMES = new Set([PROCESS_PRIORITY]);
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

/** osn's result wins when it landed; the native call fills whatever osn could not (GPU class, or the process class). */
export function combinePriority(processName, native) {
  return reportPriority({
    process: processName || native?.process || null,
    gpu: native?.gpu || null,
  });
}

/**
 * Asks for Above Normal on the engine process, then (Windows only) for the GPU class.
 * `setProcess` returning false, or throwing, leaves the process priority unset.
 * `applyNative` throwing, or a non-Windows platform, leaves the GPU class unset. Nothing here throws.
 * `onResult` runs once with the process priority, then again if the native call adds a GPU class.
 */
export function beginEnginePriority({ platform, rootPid, setProcess, applyNative, onResult }) {
  let processName = null;
  try {
    if (setProcess) {
      const ok = setProcess();
      if (ok !== false) processName = PROCESS_PRIORITY;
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
