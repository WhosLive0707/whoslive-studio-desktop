// OBS's browser source (obs-browser and the Chromium it embeds, CEF) is the part of OBS that holds Studio's setup back:
// loading it loads libcef.dll (250 MB), which Windows' antivirus checks again after every app update and now and then
// after a restart, and OBS's start took 15 s and more instead of 2.
//
// Its files stay exactly where they ship. OBS's own Chromium helper processes (obs64.exe started with --type=...)
// load obs-plugins/64bit/obs-browser.dll by that exact path, so moving it breaks every overlay page (and Chromium keeps
// relaunching its GPU process, which made Windows show the busy cursor nonstop). Instead, the engine (host.js) parks
// obs-browser.dll under another name only while OBS starts, so OBS's plugin scan (every *.dll in obs-plugins/64bit)
// passes it over, puts it straight back, has the antivirus look at the browser files in the background, and loads it
// once Studio wants an overlay or a browser page.
import path from "node:path";

/** OBS's id for a browser source (Studio's overlays and browser pages). */
export const BROWSER_SOURCE = "browser_source";
/** Not *.dll (nor, as an 8.3 short name, *.DLL), so OBS's plugin scan passes over it. */
export const PARKED_SUFFIX = ".wait";

/** Calls quiet for this long before the overlay part loads (OBS answers nothing while it loads). */
export const BROWSER_QUIET_MS = 750;
/** ...but never more than this after Studio first asked for an overlay. */
export const BROWSER_WAIT_MS = 8_000;
/** The longest the engine waits for the antivirus to finish with the files before it loads them anyway. */
export const BROWSER_FILES_MS = 20_000;

/** CEF's program files next to obs-browser.dll: the ones the antivirus checks before they run (libcef.dll first). */
export const BROWSER_PROGRAMS = ["libcef.dll", "chrome_elf.dll", "libEGL.dll", "libGLESv2.dll", "obs-browser-page.exe", "d3dcompiler_47.dll", "dxcompiler.dll", "dxil.dll", "vk_swiftshader.dll", "vulkan-1.dll"];

const slash = (p) => p.replace(/\\/g, "/");

/** Where obs-browser is, and the paths OBS's module loader takes for it (forward slashes, as OBS's own scan uses). */
export function browserPaths(dir) {
  const folder = path.join(dir, "obs-plugins", "64bit");
  const file = path.join(folder, "obs-browser.dll");
  return { folder, file, parked: file + PARKED_SUFFIX, bin: slash(file), data: slash(path.join(dir, "data", "obs-plugins", "obs-browser")) };
}

/**
 * Before OBS starts: obs-browser.dll under its parked name, so OBS starts without it. A start that ended while it was
 * parked (the engine was killed mid-start) has it put back first. Returns whether it's parked now; when it can't be
 * (in use, a read-only install), OBS loads it with its other plugins, as it always did. `fs`: { existsSync, renameSync }.
 */
export function parkBrowser(p, fs) {
  try {
    if (!fs.existsSync(p.file) && fs.existsSync(p.parked)) fs.renameSync(p.parked, p.file);
  } catch {
    /* tried again below */
  }
  if (!fs.existsSync(p.file)) return false;
  try {
    fs.renameSync(p.file, p.parked);
    return true;
  } catch {
    return false;
  }
}

/**
 * After OBS has started: obs-browser.dll back under its own name (Chromium's helper processes need it there). A few
 * tries a moment apart; false when it's still parked, and then the overlay part must not load this time.
 */
export function unparkBrowser(p, fs, { tries = 5, pauseMs = 50, sleep = sleepSync } = {}) {
  for (let i = 0; i < tries; i++) {
    try {
      if (fs.existsSync(p.file)) return true;
      fs.renameSync(p.parked, p.file);
      return true;
    } catch {
      if (i < tries - 1) sleep(pauseMs);
    }
  }
  return fs.existsSync(p.file);
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Opens each of CEF's program files once, on Node's worker threads, so the antivirus checks them now, while OBS starts,
 * rather than while OBS loads them. Every open is queued before this returns (OBS's start then holds the engine's own
 * thread, and the opens must not wait for it). Resolves with how long it took and how many files opened; never
 * rejects (a file it couldn't open is checked when OBS loads it, as before). `open`: fs/promises open.
 */
export async function warmFiles(folder, open, names = BROWSER_PROGRAMS) {
  const t0 = Date.now();
  let opened = 0;
  await Promise.all(
    names.map(async (n) => {
      let h = null;
      try {
        h = await open(path.join(folder, n), "r");
        await h.read(Buffer.alloc(4096), 0, 4096, 0);
        opened++;
      } catch {
        /* checked when OBS loads it */
      } finally {
        await h?.close().catch(() => undefined);
      }
    }),
  );
  return { ms: Date.now() - t0, files: opened };
}

/**
 * Whether the overlay part should load now: Studio wants a browser source it doesn't have yet, its files were looked
 * at, and the engine has had a quiet moment (or Studio has waited long enough for its overlays).
 */
export function browserLoadNow({ wanted, warmed, now, lastCall, since }) {
  if (!wanted || !warmed) return { now: false };
  const quiet = now - lastCall;
  if (quiet >= BROWSER_QUIET_MS || now - since >= BROWSER_WAIT_MS) return { now: true };
  return { now: false, retryMs: Math.max(50, Math.min(BROWSER_QUIET_MS - quiet, BROWSER_WAIT_MS - (now - since))) };
}
