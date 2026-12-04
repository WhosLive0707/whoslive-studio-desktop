// Sets the obs64 process OBS's engine runs in: Above Normal (SetPriorityClass), then the GPU scheduling class
// OBS asks for (D3DKMTSetProcessSchedulingPriorityClass). SetGPUThreadPriority has to run on OBS's own D3D device,
// which obs-studio-node does not expose; the scheduling class is the part another process can set, and libobs
// still sets the thread priority itself when it can. A refused class falls through inside one PowerShell call.
// No administrator: Realtime is attempted and, when Windows refuses it, High then Above Normal are.
import { execFile as execFileDefault } from "node:child_process";
import { GPU_CLASS, gpuTryOrder } from "./priority.js";

const CLASS_NAME = Object.fromEntries(Object.entries(GPU_CLASS).map(([name, n]) => [n, name]));

/** PowerShell that finds this app's obs64.exe and applies the classes. The try order is gpuTryOrder's. */
export function priorityScript(rootPid) {
  const off = gpuTryOrder(false).map((name) => GPU_CLASS[name]).join(",");
  const on = gpuTryOrder(true).map((name) => GPU_CLASS[name]).join(",");
  const names = Object.entries(CLASS_NAME).map(([n, name]) => `${n} = "${name}"`).join("; ");
  return `
$ErrorActionPreference = "Stop"
$root = ${rootPid}
$names = @{ ${names} }
$hags = $false
try {
  $mode = (Get-ItemProperty -Path "HKLM:\\SYSTEM\\CurrentControlSet\\Control\\GraphicsDrivers" -Name HwSchMode -ErrorAction Stop).HwSchMode
  if ([int]$mode -eq 2) { $hags = $true }
} catch {}
$order = if ($hags) { ${on} } else { ${off} }
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class WlPri {
  [DllImport("kernel32.dll", SetLastError=true)] public static extern IntPtr OpenProcess(uint a, bool i, int pid);
  [DllImport("kernel32.dll", SetLastError=true)] public static extern bool CloseHandle(IntPtr h);
  [DllImport("kernel32.dll", SetLastError=true)] public static extern bool SetPriorityClass(IntPtr h, uint c);
  [DllImport("gdi32.dll")] public static extern int D3DKMTSetProcessSchedulingPriorityClass(IntPtr h, int p);
}
"@
$all = @(Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId, Name)
$map = @{}
foreach ($p in $all) { $map[[int]$p.ProcessId] = [int]$p.ParentProcessId }
function Under([int]$of) {
  $cur = $of
  for ($i = 0; $i -lt 6; $i++) {
    if ($cur -eq $root) { return $true }
    if (-not $map.ContainsKey($cur)) { return $false }
    $next = [int]$map[$cur]
    if ($next -eq 0 -or $next -eq $cur) { return $false }
    $cur = $next
  }
  return $false
}
$proc = "fail"
$gpu = "fail"
$found = 0
foreach ($p in $all) {
  if ($p.Name -ne "obs64.exe") { continue }
  if (-not (Under ([int]$p.ProcessId))) { continue }
  $found++
  $h = [WlPri]::OpenProcess(0x1200, $false, [int]$p.ProcessId)
  if ($h -eq [IntPtr]::Zero) { continue }
  try {
    if ([WlPri]::SetPriorityClass($h, 0x8000)) { $proc = "AboveNormal" }
    foreach ($c in $order) {
      $st = [WlPri]::D3DKMTSetProcessSchedulingPriorityClass($h, [int]$c)
      if ($st -eq 0) { $gpu = $names[[int]$c]; break }
    }
  } finally { [void][WlPri]::CloseHandle($h) }
}
Write-Output "found=$found"
Write-Output "process=$proc"
Write-Output "gpu=$gpu"
`.trim();
}

/** Lines the script prints. A missing or refused class is null, never a guess. */
export function parsePriorityOutput(text) {
  const lines = {};
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const eq = line.indexOf("=");
    if (eq > 0) lines[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
  }
  const found = Number(lines.found) > 0;
  return {
    found,
    process: lines.process === "AboveNormal" ? "AboveNormal" : null,
    gpu: lines.gpu === "Realtime" || lines.gpu === "High" || lines.gpu === "AboveNormal" ? lines.gpu : null,
  };
}

/**
 * Windows: run the script for obs64 descended from `rootPid`. Any other platform, a bad pid, or a failed
 * script resolves to nothing applied. Never throws.
 */
export function applyWindowsPriority(rootPid, { platform = process.platform, execFile = execFileDefault } = {}) {
  const empty = { found: false, process: null, gpu: null };
  if (platform !== "win32") return Promise.resolve({ ...empty, skipped: "platform" });
  const pid = Number(rootPid);
  if (!Number.isInteger(pid) || pid <= 0) return Promise.resolve({ ...empty, skipped: "pid" });
  return new Promise((resolve) => {
    let done = false;
    const finish = (row) => {
      if (done) return;
      done = true;
      resolve(row);
    };
    try {
      execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", priorityScript(pid)], { windowsHide: true, timeout: 8000 }, (err, stdout) => {
        if (err) return finish({ ...empty, skipped: "error" });
        finish({ ...parsePriorityOutput(stdout), skipped: null });
      });
    } catch {
      finish({ ...empty, skipped: "error" });
    }
  });
}
