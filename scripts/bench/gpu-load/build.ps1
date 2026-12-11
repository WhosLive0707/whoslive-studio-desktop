# Builds spin.exe with the Visual Studio C++ tools. Exits non-zero when they are not installed.
$ErrorActionPreference = "Stop"
$dir = Split-Path -Parent $MyInvocation.MyCommand.Path
$vswhere = "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\vswhere.exe"
if (-not (Test-Path $vswhere)) { Write-Error "vswhere not found"; exit 1 }
$vs = & $vswhere -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
if (-not $vs) { Write-Error "MSVC is not installed"; exit 1 }
$bat = Join-Path $vs "VC\Auxiliary\Build\vcvars64.bat"
$src = Join-Path $dir "spin.cpp"
$out = Join-Path $dir "spin.exe"
$log = Join-Path $dir "build.log"
cmd /c "`"$bat`" && cl /nologo /O2 /EHsc /Fo`"$dir\\`" /Fe:`"$out`" `"$src`"" > $log 2>&1
if ($LASTEXITCODE -ne 0 -or -not (Test-Path $out)) {
  Get-Content $log -ErrorAction SilentlyContinue | Write-Output
  exit 1
}
Write-Output $out
