; DaMail Desktop NSIS lifecycle hooks:
; - Pre-install / Pre-uninstall: gracefully stop local engine (Node + PostgreSQL) before overwriting/removing files,
;   followed by a path-scoped fallback strictly limited to executables inside $INSTDIR\.
; - Post-install / Post-uninstall: register / clean up per-user HKCU mailto: protocol handler (no UAC required).

!macro DAMAIL_STOP_LOCAL_ENGINE
  ${If} ${FileExists} "$INSTDIR\damail-desktop.exe"
    nsExec::ExecToLog '"$INSTDIR\damail-desktop.exe" --shutdown-engine'
    Sleep 1500
  ${EndIf}
  ; Strictly path-scoped fallback: ONLY stop postgres.exe / node.exe whose image path is inside $INSTDIR\.
  ; Pass $INSTDIR via environment variable so spaces, quotes, or `$` characters in install paths never break quoting.
  System::Call 'kernel32::SetEnvironmentVariableW(w "DAMAIL_NSIS_INSTDIR", w "$INSTDIR") i'
  nsExec::ExecToLog `powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -Command "$$raw = [Environment]::GetEnvironmentVariable('DAMAIL_NSIS_INSTDIR'); if (-not [string]::IsNullOrWhiteSpace($$raw) -and (Test-Path -LiteralPath $$raw)) { $$root = [System.IO.Path]::GetFullPath($$raw).TrimEnd([char]92) + [char]92; Get-Process -Name postgres,node -ErrorAction SilentlyContinue | Where-Object { $$_.Path -and $$_.Path.StartsWith($$root, [System.StringComparison]::OrdinalIgnoreCase) } | Stop-Process -Force -ErrorAction SilentlyContinue }; exit 0"`
  System::Call 'kernel32::SetEnvironmentVariableW(w "DAMAIL_NSIS_INSTDIR", p 0) i'
!macroend

!macro NSIS_HOOK_PREINSTALL
  !insertmacro DAMAIL_STOP_LOCAL_ENGINE
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  !insertmacro DAMAIL_STOP_LOCAL_ENGINE
!macroend

!macro NSIS_HOOK_POSTINSTALL
  WriteRegStr HKCU "Software\Classes\DaMailDesktop.mailto" "" "URL:DaMail MailTo Protocol"
  WriteRegStr HKCU "Software\Classes\DaMailDesktop.mailto" "URL Protocol" ""
  WriteRegStr HKCU "Software\Classes\DaMailDesktop.mailto\DefaultIcon" "" '"$INSTDIR\damail-desktop.exe",0'
  WriteRegStr HKCU "Software\Classes\DaMailDesktop.mailto\shell\open\command" "" '"$INSTDIR\damail-desktop.exe" -- "%1"'

  WriteRegStr HKCU "Software\DaMailDesktop\Capabilities" "ApplicationName" "DaMail Desktop"
  WriteRegStr HKCU "Software\DaMailDesktop\Capabilities" "ApplicationDescription" "Community Windows Desktop Client for DaMail"
  WriteRegStr HKCU "Software\DaMailDesktop\Capabilities\URLAssociations" "mailto" "DaMailDesktop.mailto"
  WriteRegStr HKCU "Software\RegisteredApplications" "DaMailDesktop" "Software\DaMailDesktop\Capabilities"
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  DeleteRegValue HKCU "Software\RegisteredApplications" "DaMailDesktop"
  DeleteRegKey HKCU "Software\DaMailDesktop"
  DeleteRegKey HKCU "Software\Classes\DaMailDesktop.mailto"
!macroend
