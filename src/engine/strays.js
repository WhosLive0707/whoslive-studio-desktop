// A frozen engine's OBS process (obs64.exe) doesn't go away when its host is ended, and it keeps holding the camera
// and the graphics card's encoder, so a fresh engine couldn't use them. This ends only the obs64.exe that runs from
// this install's own engine folder: never the streamer's own OBS, never another app's. Best effort, Windows only.
import { execFile } from "node:child_process";
import path from "node:path";

/** The PowerShell that ends obs64.exe processes started from `dir`. `dir` goes in as a single-quoted literal. */
export function straysScript(dir) {
  const folder = path.win32.normalize(String(dir ?? "")).replace(/\\+$/, "") + "\\";
  const literal = folder.replace(/'/g, "''");
  return [
    `$d = '${literal}'`,
    `Get-CimInstance Win32_Process -Filter "Name='obs64.exe'" |`,
    "Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($d, [System.StringComparison]::OrdinalIgnoreCase) } |",
    "ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }",
  ].join(" ");
}

/** Ends this install's leftover obs64.exe processes. Resolves either way (within `timeoutMs`), never rejects. */
export function killStrays(dir, { execFileImpl = execFile, platform = process.platform, timeoutMs = 10_000 } = {}) {
  if (platform !== "win32" || !dir) return Promise.resolve(false);
  return new Promise((resolve) => {
    try {
      execFileImpl(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", straysScript(dir)],
        { windowsHide: true, timeout: timeoutMs },
        (err) => resolve(!err),
      );
    } catch {
      resolve(false);
    }
  });
}
