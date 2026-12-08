; Register DaMail Desktop as a Windows mailto: protocol handler (per-user HKCU, no UAC required)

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
