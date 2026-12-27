; The outer EXE is a portable launcher. Electron starts all of its children
; from the extracted directory, so renderers and native workers never unpack.
Target amd64-unicode
!include "FileFunc.nsh"
Name "SpiceBridge512"
OutFile "${OUTPUT}"
Icon "${ICON}"
RequestExecutionLevel user
SilentInstall silent
CRCCheck force
SetCompressor zlib
VIProductVersion "${VERSION}.0"
VIAddVersionKey "ProductName" "SpiceBridge512"
VIAddVersionKey "FileDescription" "SpiceBridge512 Portable"
VIAddVersionKey "FileVersion" "${VERSION}"
VIAddVersionKey "ProductVersion" "${VERSION}"
VIAddVersionKey "LegalCopyright" "LittleBuster"

Section
  ; NSIS owns a fresh temporary directory for the lifetime of this process.
  ; Exclusively create a child in it and never use a pre-existing directory.
  ClearErrors
  InitPluginsDir
  IfErrors failed
  StrCmp $PLUGINSDIR "" failed
  System::Call 'kernel32::CreateDirectoryW(w "$PLUGINSDIR\app", p 0) i.r0'
  StrCmp $0 1 0 failed
  SetOutPath "$PLUGINSDIR\app"
  IfErrors failed
  File /r "${BUNDLE}\*"
  IfErrors failed

  ; External MCP configuration must continue to point to the portable EXE.
  System::Call 'kernel32::SetEnvironmentVariableW(w "PORTABLE_EXECUTABLE_FILE", w "$EXEPATH") i.r0'
  StrCmp $0 1 0 failed
  ${GetParameters} $1
  ${GetOptions} $1 "--mcp" $0
  IfErrors gui

  ; The normal Electron browser process prints a blank line and closes stdin
  ; on Windows. Use its embedded Node runtime for this stdio child only.
  System::Call 'kernel32::SetEnvironmentVariableW(w "ELECTRON_RUN_AS_NODE", w "1") i.r0'
  StrCmp $0 1 0 failed
  ; ExecWait does not inherit the MCP client's stdin/stdout pipes. Preserve
  ; its startup handles only for --mcp. On x64 STARTUPINFOW occupies 104
  ; bytes and PROCESS_INFORMATION occupies 24 bytes.
  System::Alloc 104
  Pop $3
  System::Alloc 24
  Pop $4
  StrCmp $3 0 failed
  StrCmp $4 0 failed
  System::Call 'kernel32::GetStartupInfoW(p r3)'
  StrCpy $5 '"$OUTDIR\SpiceBridge512.exe" "$OUTDIR\resources\app\dist\mcp.cjs" $1'
  System::Call 'kernel32::CreateProcessW(w "$OUTDIR\SpiceBridge512.exe", w r5, p 0, p 0, i 1, i 0, p 0, p 0, p r3, p r4) i.r0'
  StrCmp $0 1 0 failed
  System::Call '*$4(p .r6, p .r7)'
  System::Free $4
  System::Free $3
  System::Call 'kernel32::CloseHandle(p r7)'
  System::Call 'kernel32::WaitForSingleObject(p r6, i -1) i.r0'
  StrCmp $0 0 0 failed
  System::Call 'kernel32::GetExitCodeProcess(p r6, *i .r2) i.r0'
  System::Call 'kernel32::CloseHandle(p r6)'
  StrCmp $0 1 done failed

gui:
  ClearErrors
  ExecWait '"$OUTDIR\SpiceBridge512.exe" $1' $2
  IfErrors failed
done:
  SetOutPath "$TEMP"
  SetErrorLevel $2
  Quit
failed:
  SetErrorLevel 1
  Quit
SectionEnd
