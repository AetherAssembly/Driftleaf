; Tauri NSIS hooks using the installer information from build/.

!macro NSIS_HOOK_PREINSTALL
  MessageBox MB_OK|MB_ICONINFORMATION "Driftleaf is local-first. Your branch stays in the folder you choose; no account or cloud sync is required."
!macroend

!macro NSIS_HOOK_POSTINSTALL
  MessageBox MB_YESNO|MB_ICONINFORMATION "Would you like to view the getting-started notes?" IDNO postInstallDone
  ExecShell "open" "$INSTDIR\resources\build\post-install.txt"
postInstallDone:
!macroend
