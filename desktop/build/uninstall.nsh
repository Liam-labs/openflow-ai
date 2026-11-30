; Uninstalling asks before it deletes OpenFlow's own Linux space, and an update never touches it.
!macro customUnInstall
  ${ifNot} ${isUpdated}
    MessageBox MB_YESNO|MB_ICONQUESTION "Also delete OpenFlow's data on this computer?$\r$\n$\r$\nThis deletes OpenFlow's own Linux space: your channels, your agents' work inside OpenFlow, and their sign-ins. Files in your Windows folders are kept.$\r$\n$\r$\nChoose No to keep it for a later install." /SD IDNO IDNO openflow_keep_space
      ; A 32-bit installer sees System32 through a redirect that has no wsl.exe. Sysnative is the real one.
      IfFileExists "$WINDIR\Sysnative\wsl.exe" 0 +3
        nsExec::Exec '"$WINDIR\Sysnative\wsl.exe" --unregister OpenFlow'
        Goto openflow_keep_space
      nsExec::Exec '"$SYSDIR\wsl.exe" --unregister OpenFlow'
    openflow_keep_space:
  ${endIf}
!macroend
