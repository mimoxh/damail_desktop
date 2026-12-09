; DaMail Desktop NSIS lifecycle hooks:
; - Pre-install / Pre-uninstall: invoke native damail-desktop.exe --shutdown-engine with a bounded timeout
;   to gracefully stop local Node + PostgreSQL and run strict path-scoped Win32 cleanup (zero external shells).
; - Post-install / Post-uninstall: register / clean up per-user HKCU mailto: protocol handler (no UAC required).

!macro DAMAIL_STOP_LOCAL_ENGINE SUFFIX
  IfFileExists "$INSTDIR\damail-desktop.exe" 0 damail_skip_shutdown_${SUFFIX}
    nsExec::ExecToLog /TIMEOUT=30000 '"$INSTDIR\damail-desktop.exe" --shutdown-engine'
  damail_skip_shutdown_${SUFFIX}:
!macroend

!macro NSIS_HOOK_PREINSTALL
  !insertmacro DAMAIL_STOP_LOCAL_ENGINE PREINSTALL
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  !insertmacro DAMAIL_STOP_LOCAL_ENGINE PREUNINSTALL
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
