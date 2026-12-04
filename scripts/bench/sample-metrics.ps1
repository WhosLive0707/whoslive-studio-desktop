# One JSON object per line for the process trees in RootsFile and GpuFile.
# CPU is percent of one core (100 = one core busy). GPU is the sum of 3D-engine
# utilization for those processes. Re-reads the pid files every tick so children that
# start late are included.
param(
  [Parameter(Mandatory = $true)][string]$RootsFile,
  [Parameter(Mandatory = $true)][string]$GpuFile,
  [int]$IntervalMs = 1000
)
$ErrorActionPreference = "SilentlyContinue"
$prevCpu = @{}
$prevThread = @{}
$lastT = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()

function Read-Ids([string]$path) {
  if (-not (Test-Path $path)) { return @() }
  try {
    $raw = Get-Content -Raw -Path $path
    if (-not $raw) { return @() }
    $j = $raw | ConvertFrom-Json
    return @($j | ForEach-Object { [int]$_ })
  } catch { return @() }
}

function Expand-Tree($procs, $roots) {
  $set = New-Object "System.Collections.Generic.HashSet[int]"
  foreach ($id in @($roots)) { if ($id) { [void]$set.Add([int]$id) } }
  $changed = $true
  while ($changed) {
    $changed = $false
    foreach ($p in $procs) {
      $procId = [int]$p.ProcessId
      $parentId = [int]$p.ParentProcessId
      if ($set.Contains($parentId) -and -not $set.Contains($procId)) { [void]$set.Add($procId); $changed = $true }
    }
  }
  return $set
}

while ($true) {
  Start-Sleep -Milliseconds $IntervalMs
  $now = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
  $elapsed = [math]::Max(1, $now - $lastT) * 10000
  $lastT = $now
  $procs = @(Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId, Name, CommandLine, KernelModeTime, UserModeTime, WorkingSetSize)
  $app = Expand-Tree $procs (Read-Ids $RootsFile)
  $gpuIds = Expand-Tree $procs (Read-Ids $GpuFile)
  $out = @()
  $cpuSum = 0.0
  $ramSum = 0.0
  foreach ($p in $procs) {
    $procId = [int]$p.ProcessId
    if (-not $app.Contains($procId)) { continue }
    $cmd = [string]$p.CommandLine
    if ($cmd -like "*sample-metrics.ps1*") { continue }
    $ticks = [int64]$p.KernelModeTime + [int64]$p.UserModeTime
    $delta = 0
    if ($prevCpu.ContainsKey($procId)) { $delta = $ticks - $prevCpu[$procId] }
    $prevCpu[$procId] = $ticks
    $core = [math]::Max(0, ($delta / $elapsed) * 100)
    $ram = [math]::Round(([double]$p.WorkingSetSize) / 1MB, 1)
    $cpuSum += $core
    $ramSum += $ram
    $out += [ordered]@{ pid = $procId; name = [string]$p.Name; cmd = $cmd.Substring(0, [math]::Min(240, $cmd.Length)); cpuCorePct = [math]::Round($core, 2); ramMb = $ram }
  }
  $gpu3d = $null
  $counter = Get-Counter "\GPU Engine(*)\Utilization Percentage" -ErrorAction SilentlyContinue
  if ($counter) {
    $gpu3d = 0.0
    foreach ($s in $counter.CounterSamples) {
      $inst = [string]$s.InstanceName
      if ($inst -match "pid_(\d+)_" -and $app.Contains([int]$Matches[1]) -and $inst -match "engtype_3d") { $gpu3d += [double]$s.CookedValue }
    }
    $gpu3d = [math]::Round($gpu3d, 2)
  }
  $sample = [ordered]@{
    t = $now
    cpuCorePct = [math]::Round($cpuSum, 2)
    ramMb = [math]::Round($ramSum, 1)
    gpu3d = $gpu3d
    procs = @($out)
  }
  Write-Output ($sample | ConvertTo-Json -Compress -Depth 4)
}
