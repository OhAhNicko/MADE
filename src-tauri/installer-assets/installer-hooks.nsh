; External CLI clients (including WSL) can keep the MCP adapter mapped
; after MADE exits. Windows allows renaming a running image on the same
; volume even when opening it for writing fails.
Var MadeOldAdapter

!macro NSIS_HOOK_PREINSTALL
  StrCpy $MadeOldAdapter ""
  IfFileExists "$INSTDIR\made-knowledge-mcp.exe" 0 made_adapter_done
  Push $0

  ; Append mode probes write access without truncating the existing binary.
  ClearErrors
  FileOpen $0 "$INSTDIR\made-knowledge-mcp.exe" a
  IfErrors made_adapter_busy
  FileClose $0
  Goto made_adapter_pop

  made_adapter_busy:
    ; The stock template checks MADE *after* this hook. Run the same
    ; main-app check first so a cancelled prompt leaves the helper intact.
    !insertmacro CheckIfAppIsRunning "${MAINBINARYNAME}.exe" "${PRODUCTNAME}"
    StrCpy $0 0
  made_adapter_next:
    IntOp $0 $0 + 1
    StrCpy $MadeOldAdapter "$INSTDIR\made-knowledge-mcp.exe.made-update-$0.old"
    IfFileExists "$MadeOldAdapter" made_adapter_next
    ClearErrors
    Rename "$INSTDIR\made-knowledge-mcp.exe" "$MadeOldAdapter"
    IfErrors 0 made_adapter_pop
    StrCpy $MadeOldAdapter ""
    MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "Setup could not replace the MADE knowledge helper. Close the CLI using it and choose Retry." /SD IDCANCEL IDRETRY made_adapter_busy
    Abort

  made_adapter_pop:
    Pop $0
  made_adapter_done:
    ClearErrors
!macroend

; If installation aborts before extraction, keep the old registration usable.
Function .onInstFailed
  StrCmp $MadeOldAdapter "" made_adapter_failed_done
  IfFileExists "$INSTDIR\made-knowledge-mcp.exe" made_adapter_failed_done
  Rename "$MadeOldAdapter" "$INSTDIR\made-knowledge-mcp.exe"
  made_adapter_failed_done:
FunctionEnd

!macro NSIS_HOOK_POSTINSTALL
  ; The current user may have no reboot-delete privileges. A client still
  ; using an old copy can finish normally. Retry cleanup on later installs.
  Delete "$INSTDIR\made-knowledge-mcp.exe.made-update-*.old"
  ClearErrors
!macroend
