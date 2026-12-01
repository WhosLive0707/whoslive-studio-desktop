; WhosLive Studio installer hooks (electron-builder `nsis.include`, electron-builder.config.cjs).
;
; electron-builder's own "is the app running" check treats any process whose path starts with the install folder as the
; app, with no trailing "\". Two things broke installs and updates with it:
;   - OBS's engine (resources\obs-studio-node\obs64.exe) counts as the app, and it could outlive the app's quit.
;   - The official app lives in ...\Programs\@studiodesktop and Beta in ...\Programs\@studiodesktop-dev, so a running
;     Beta app counted as the official one; one started as administrator can't be closed by the installer at all.
; These hooks close only what runs from this install folder (with the "\"), one process at a time, and never another
; folder's processes or a creator's own OBS. Never whole trees: the updater starts this installer from the app, so
; ending the app's tree would end the installer too.

!include "getProcessInfo.nsh"
Var wlPid
Var wlLeft

; Ends every process running from $INSTDIR\, retrying for about 15 s. $R0 = 0 when none are left; $wlLeft = the names
; of any still running.
!macro wlStopInstalled
  ${GetProcessInfo} 0 $wlPid $1 $2 $3 $4
  nsExec::ExecToStack `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "$$d = '$INSTDIR\'; $$me = $wlPid; for ($$i = 0; $$i -lt 30; $$i++) { $$p = @(Get-CimInstance Win32_Process | Where-Object { $$_.ExecutablePath -and $$_.ExecutablePath.StartsWith($$d, [StringComparison]::OrdinalIgnoreCase) -and $$_.ProcessId -ne $$me }); if ($$p.Count -eq 0) { exit 0 }; foreach ($$x in $$p) { Stop-Process -Id $$x.ProcessId -Force -ErrorAction SilentlyContinue }; Start-Sleep -Milliseconds 500 }; (($$p | ForEach-Object { $$_.Name }) | Sort-Object -Unique) -join ', '; exit 1"`
  Pop $R0
  Pop $wlLeft
  ${if} $R0 == "error"
    ; No PowerShell: fall back to the app's own executable, by name, current user only.
    nsExec::Exec `"$SYSDIR\cmd.exe" /C taskkill /F /IM "${APP_EXECUTABLE_FILENAME}" /FI "USERNAME eq %USERNAME%"`
    Pop $R0
    StrCpy $R0 0
    StrCpy $wlLeft ""
  ${endif}
!macroend

!macro customCheckAppRunning
  ${if} ${isUpdated}
    ; An update: the app is quitting on its own (it waits for the engine first); give it a moment.
    Sleep 1500
  ${endif}
  wlCheckAgain:
  !insertmacro wlStopInstalled
  ${if} $R0 != 0
    MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "WhosLive Studio is still running ($wlLeft) and couldn't be closed.$\r$\n$\r$\nClose it in Task Manager (Details tab, End task), then click Retry. If it was started as administrator, Task Manager asks for permission first." /SD IDCANCEL IDRETRY wlCheckAgain
    Quit
  ${endif}
!macroend

; After the previous version's uninstaller ran. Its own running-app check is the old one, so it can refuse because of
; something outside this folder (the Beta app). When nothing runs from this folder, installing over the old files is
; safe, so the install carries on instead of stopping.
!macro customUnInstallCheck
  IfErrors 0 +3
    DetailPrint `Uninstall was not successful. Not able to launch uninstaller!`
    Return
  ${if} $R0 != 0
    DetailPrint `The previous version's uninstaller returned $R0.`
    !insertmacro wlStopInstalled
    ${if} $R0 != 0
      MessageBox MB_OK|MB_ICONEXCLAMATION "WhosLive Studio is still running ($wlLeft) and couldn't be closed.$\r$\n$\r$\nClose it in Task Manager (Details tab, End task), then run the installer again."
      SetErrorLevel 2
      Quit
    ${endif}
    DetailPrint `Nothing runs from the install folder: installing over the previous version.`
  ${endif}
!macroend
