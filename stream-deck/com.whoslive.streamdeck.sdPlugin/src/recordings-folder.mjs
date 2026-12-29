// Resolve Videos\WhosLive Studio the same way Windows and Electron do (the Videos known folder, which may be
// redirected, e.g. into OneDrive). Opening Explorer must not pass windowsHide: that flag makes Explorer create
// a hidden window, so the key looks like it did nothing.
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export const RECORDINGS_FOLDER = "WhosLive Studio";
const USER_SHELL_FOLDERS = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\User Shell Folders";

export function expandEnv(value, env = process.env) {
  return String(value ?? "").replace(/%([^%]+)%/g, (_, name) => {
    const got = env[name] ?? env[name.toUpperCase()] ?? env[name.toLowerCase()];
    return got == null || got === "" ? `%${name}%` : got;
  });
}

export function parseMyVideoReg(stdout) {
  const match = /My Video\s+REG_(?:EXPAND_)?SZ\s+(.+)$/im.exec(String(stdout ?? ""));
  return match ? match[1].trim() : "";
}

function defaultQueryReg() {
  return execFileSync("reg", ["query", USER_SHELL_FOLDERS, "/v", "My Video"], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 3000,
  });
}

export function videosDir({ env = process.env, platform = process.platform, queryReg } = {}) {
  if (typeof env.WL_VIDEOS_DIR === "string" && env.WL_VIDEOS_DIR.trim()) return env.WL_VIDEOS_DIR.trim();
  if (platform === "win32") {
    try {
      const raw = parseMyVideoReg((queryReg ?? defaultQueryReg)());
      const expanded = expandEnv(raw, env);
      if (expanded && !expanded.includes("%")) return expanded;
    } catch {
      /* fall through to the profile Videos folder */
    }
  }
  const profile = env.USERPROFILE || env.HOME || "";
  if (!profile) throw new Error("Could not find the Videos folder");
  return path.join(profile, "Videos");
}

export function recordingsFolder(opts) {
  return path.join(videosDir(opts), RECORDINGS_FOLDER);
}

/** Spawn options for explorer.exe. windowsHide must be false or the File Explorer window is created hidden. */
export function explorerSpawnOptions() {
  return { detached: true, stdio: "ignore", windowsHide: false };
}

export function ensureRecordingsFolder(folder, { mkdirSync = fs.mkdirSync, existsSync = fs.existsSync } = {}) {
  mkdirSync(folder, { recursive: true });
  if (!existsSync(folder)) throw new Error("Could not create the recordings folder");
  return folder;
}

export function openFolderInExplorer(folder, { spawnFn = spawn } = {}) {
  const child = spawnFn("explorer.exe", [folder], explorerSpawnOptions());
  child?.unref?.();
  child?.on?.("error", () => void 0);
  return child;
}

export function ensureAndOpenRecordings(opts = {}) {
  const folder = opts.folder ?? recordingsFolder(opts);
  ensureRecordingsFolder(folder, opts);
  openFolderInExplorer(folder, opts);
  return folder;
}
