; Build from the repository root:
; makensis /DARCH=amd64 /DVERSION=0.5.0 agent/deploy/patchnest-agent.nsi
!ifndef ARCH
  !error "Pass /DARCH=amd64 or /DARCH=arm64"
!endif
!ifndef VERSION
  !error "Pass /DVERSION=x.y.z"
!endif

Unicode true
!include "MUI2.nsh"
!include "nsDialogs.nsh"
!include "LogicLib.nsh"

Name "Patchnest Agent ${VERSION}"
OutFile "..\dist\Patchnest-Agent-Setup-${ARCH}.exe"
InstallDir "$PROGRAMFILES64\Patchnest Agent"
RequestExecutionLevel admin
ShowInstDetails show
ShowUninstDetails show
BrandingText "Patchnest Agent | Open network discovery"
VIProductVersion "${VERSION}.0"
VIAddVersionKey "ProductName" "Patchnest Agent"
VIAddVersionKey "ProductVersion" "${VERSION}"
VIAddVersionKey "CompanyName" "Patchnest"
VIAddVersionKey "FileDescription" "Patchnest Agent setup"

!define MUI_ABORTWARNING
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_LICENSE "..\dist\LICENSE"
Page custom ConnectionPage ConnectionLeave
Page custom TLSPage TLSLeave
Page custom DiscoveryPage DiscoveryLeave
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "English"

Var ServerUrl
Var CACertFile
Var Networks
Var AgentName
Var ScanInterval
Var BootstrapKey
Var UpdatesValue
Var KeepExisting
Var ServerUrlInput
Var CACertInput
Var NetworksInput
Var AgentNameInput
Var ScanIntervalInput
Var BootstrapInput
Var UpdatesInput
Var KeepInput
Var NativePowerShell
Var PurgeFlag

Function .onInit
  StrCpy $ServerUrl "https://"
  StrCpy $CACertFile ""
  StrCpy $Networks "192.168.1.0/24"
  ReadEnvStr $AgentName "COMPUTERNAME"
  StrCpy $ScanInterval "15m"
  StrCpy $BootstrapKey ""
  StrCpy $UpdatesValue "enabled"
  StrCpy $KeepExisting "0"
FunctionEnd

Function ConnectionPage
  !insertmacro MUI_HEADER_TEXT "Connect this agent" "Enter your Patchnest server and choose how this computer appears in the app."
  nsDialogs::Create 1018
  Pop $0
  ${If} $0 == error
    Abort
  ${EndIf}

  ${NSD_CreateLabel} 0 0 100% 11u "Patchnest server URL (HTTPS)"
  Pop $0
  ${NSD_CreateText} 0 12u 100% 12u "$ServerUrl"
  Pop $ServerUrlInput

  ${NSD_CreateLabel} 0 32u 100% 11u "Agent name"
  Pop $0
  ${NSD_CreateText} 0 44u 100% 12u "$AgentName"
  Pop $AgentNameInput

  ${NSD_CreateLabel} 0 64u 100% 11u "Scan interval (for example 15m or 1h)"
  Pop $0
  ${NSD_CreateText} 0 76u 100% 12u "$ScanInterval"
  Pop $ScanIntervalInput

  IfFileExists "$COMMONPROGRAMDATA\Patchnest Agent\config.json" showKeep noKeep
showKeep:
    ${NSD_CreateCheckbox} 0 100u 100% 12u "Keep existing settings (recommended when upgrading)"
    Pop $KeepInput
    ${NSD_SetState} $KeepInput 1
noKeep:
  nsDialogs::Show
FunctionEnd

Function ConnectionLeave
  ${NSD_GetText} $ServerUrlInput $ServerUrl
  ${NSD_GetText} $AgentNameInput $AgentName
  ${NSD_GetText} $ScanIntervalInput $ScanInterval
  StrCpy $KeepExisting "0"
  IfFileExists "$COMMONPROGRAMDATA\Patchnest Agent\config.json" readKeep afterKeep
readKeep:
    ${NSD_GetState} $KeepInput $0
    ${If} $0 == 1
      StrCpy $KeepExisting "1"
    ${EndIf}
afterKeep:

  ${If} $KeepExisting != "1"
    ${If} $ServerUrl == ""
    ${OrIf} $ServerUrl == "https://"
      MessageBox MB_ICONEXCLAMATION "Enter the Patchnest server URL."
      Abort
    ${EndIf}
    ${If} $AgentName == ""
      MessageBox MB_ICONEXCLAMATION "Enter an agent name."
      Abort
    ${EndIf}
    ${If} $ScanInterval == ""
      MessageBox MB_ICONEXCLAMATION "Enter a scan interval."
      Abort
    ${EndIf}
  ${EndIf}
FunctionEnd

Function TLSPage
  !insertmacro MUI_HEADER_TEXT "Secure connection" "Use the Windows trust store or supply a private CA certificate for your HTTPS server."
  nsDialogs::Create 1018
  Pop $0
  ${If} $0 == error
    Abort
  ${EndIf}

  ${NSD_CreateLabel} 0 0 100% 26u "Private CA or self-signed server certificate (PEM file; optional)"
  Pop $0
  ${NSD_CreateText} 0 30u 100% 12u "$CACertFile"
  Pop $CACertInput
  ${NSD_CreateLabel} 0 54u 100% 40u "Leave blank if your server uses a publicly trusted certificate. For a private certificate, select its public PEM certificate file. The installer stores a copy for the Windows service. Never select a private key."
  Pop $0
  nsDialogs::Show
FunctionEnd

Function TLSLeave
  ${NSD_GetText} $CACertInput $CACertFile
  ${If} $CACertFile != ""
    IfFileExists "$CACertFile" tlsCertFound
    MessageBox MB_ICONEXCLAMATION "The CA certificate PEM file does not exist."
    Abort
tlsCertFound:
  ${EndIf}
FunctionEnd

Function DiscoveryPage
  !insertmacro MUI_HEADER_TEXT "Discover your network" "Set the scan scope and enroll this agent. Switch discovery options are managed in the web app."
  nsDialogs::Create 1018
  Pop $0
  ${If} $0 == error
    Abort
  ${EndIf}

  ${NSD_CreateLabel} 0 0 100% 11u "Network CIDRs (comma separated; include switch management IPs)"
  Pop $0
  ${NSD_CreateText} 0 12u 100% 12u "$Networks"
  Pop $NetworksInput

  ${NSD_CreateLabel} 0 32u 100% 11u "Site enrollment key (from Sites; blank if already enrolled)"
  Pop $0
  ${NSD_CreatePassword} 0 44u 100% 12u "$BootstrapKey"
  Pop $BootstrapInput

  ${NSD_CreateCheckbox} 0 68u 100% 12u "Allow verified agent updates from the Patchnest web app"
  Pop $UpdatesInput
  ${NSD_SetState} $UpdatesInput 1
  ${NSD_CreateLabel} 0 92u 100% 26u "The agent runs as a Windows service. Configure SNMP, LLDP/CDP, and switch-port discovery from its page in Patchnest."
  Pop $0
  nsDialogs::Show
FunctionEnd

Function DiscoveryLeave
  ${NSD_GetText} $NetworksInput $Networks
  ${NSD_GetText} $BootstrapInput $BootstrapKey
  ${NSD_GetState} $UpdatesInput $0
  ${If} $0 == 1
    StrCpy $UpdatesValue "enabled"
  ${Else}
    StrCpy $UpdatesValue "disabled"
  ${EndIf}
  ${If} $KeepExisting != "1"
    ${If} $Networks == ""
      MessageBox MB_ICONEXCLAMATION "Enter at least one network CIDR."
      Abort
    ${EndIf}
  ${EndIf}
  IfFileExists "$COMMONPROGRAMDATA\Patchnest Agent\state.json" hasState needsKey
needsKey:
    ${If} $BootstrapKey == ""
      MessageBox MB_ICONEXCLAMATION "Enter the enrollment key for this site from Patchnest Sites."
      Abort
    ${EndIf}
hasState:
FunctionEnd

Section "Install"
  SetShellVarContext all
  SetRegView 64
  InitPluginsDir
  SetOutPath "$PLUGINSDIR"
  File "/oname=patchnest-agent.exe" "..\dist\patchnest-agent-windows-${ARCH}.exe"
  SetOutPath "$INSTDIR"
  File "install-windows.ps1"
  File "uninstall-windows.ps1"
  File "/oname=LICENSE.txt" "..\dist\LICENSE"

  StrCpy $NativePowerShell "$WINDIR\Sysnative\WindowsPowerShell\v1.0\powershell.exe"
  System::Call 'kernel32::SetEnvironmentVariableW(w, w)i ("PATCHNEST_SETUP_SERVER_URL", "$ServerUrl").r0'
  System::Call 'kernel32::SetEnvironmentVariableW(w, w)i ("PATCHNEST_SETUP_CA_CERT_FILE", "$CACertFile").r0'
  System::Call 'kernel32::SetEnvironmentVariableW(w, w)i ("PATCHNEST_SETUP_NETWORKS", "$Networks").r0'
  System::Call 'kernel32::SetEnvironmentVariableW(w, w)i ("PATCHNEST_SETUP_NAME", "$AgentName").r0'
  System::Call 'kernel32::SetEnvironmentVariableW(w, w)i ("PATCHNEST_SETUP_INTERVAL", "$ScanInterval").r0'
  System::Call 'kernel32::SetEnvironmentVariableW(w, w)i ("PATCHNEST_SETUP_UPDATES", "$UpdatesValue").r0'
  System::Call 'kernel32::SetEnvironmentVariableW(w, w)i ("PATCHNEST_BOOTSTRAP_KEY", "$BootstrapKey").r0'
  ${If} $KeepExisting == "1"
    nsExec::ExecToLog '"$NativePowerShell" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$INSTDIR\install-windows.ps1" -BinaryPath "$PLUGINSDIR\patchnest-agent.exe" -FromEnvironment -NoPrompt -KeepExisting'
  ${Else}
    nsExec::ExecToLog '"$NativePowerShell" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$INSTDIR\install-windows.ps1" -BinaryPath "$PLUGINSDIR\patchnest-agent.exe" -FromEnvironment -NoPrompt -Reconfigure'
  ${EndIf}
  Pop $0
  System::Call 'kernel32::SetEnvironmentVariableW(w, w)i ("PATCHNEST_BOOTSTRAP_KEY", "").r0'
  StrCpy $BootstrapKey ""
  ${If} $0 != 0
    MessageBox MB_ICONSTOP "Patchnest Agent setup failed. Review the installation log above, then retry."
    Abort
  ${EndIf}

  WriteUninstaller "$INSTDIR\Uninstall.exe"
  CreateDirectory "$SMPROGRAMS\Patchnest Agent"
  CreateShortcut "$SMPROGRAMS\Patchnest Agent\Uninstall Patchnest Agent.lnk" "$INSTDIR\Uninstall.exe"
  WriteRegStr HKLM "Software\Microsoft\Windows\CurrentVersion\Uninstall\Patchnest Agent" "DisplayName" "Patchnest Agent"
  WriteRegStr HKLM "Software\Microsoft\Windows\CurrentVersion\Uninstall\Patchnest Agent" "DisplayVersion" "${VERSION}"
  WriteRegStr HKLM "Software\Microsoft\Windows\CurrentVersion\Uninstall\Patchnest Agent" "Publisher" "Patchnest"
  WriteRegStr HKLM "Software\Microsoft\Windows\CurrentVersion\Uninstall\Patchnest Agent" "UninstallString" '$"$INSTDIR\Uninstall.exe$"'
  WriteRegStr HKLM "Software\Microsoft\Windows\CurrentVersion\Uninstall\Patchnest Agent" "DisplayIcon" "$INSTDIR\Uninstall.exe"
  WriteRegDWORD HKLM "Software\Microsoft\Windows\CurrentVersion\Uninstall\Patchnest Agent" "NoModify" 1
  WriteRegDWORD HKLM "Software\Microsoft\Windows\CurrentVersion\Uninstall\Patchnest Agent" "NoRepair" 1
SectionEnd

Function un.onInit
  StrCpy $PurgeFlag ""
  MessageBox MB_YESNO|MB_ICONQUESTION "Also remove this agent's configuration and registration? Select No to keep them for a future reinstall." IDYES purge IDNO done
purge:
    StrCpy $PurgeFlag "-PurgeData"
done:
FunctionEnd

Section "Uninstall"
  SetShellVarContext all
  SetRegView 64
  StrCpy $NativePowerShell "$WINDIR\Sysnative\WindowsPowerShell\v1.0\powershell.exe"
  nsExec::ExecToLog '"$NativePowerShell" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$INSTDIR\uninstall-windows.ps1" $PurgeFlag'
  Pop $0
  ${If} $0 != 0
    MessageBox MB_ICONSTOP "Could not stop and remove the Patchnest Agent service or legacy task."
    Abort
  ${EndIf}
  Delete "$SMPROGRAMS\Patchnest Agent\Uninstall Patchnest Agent.lnk"
  RMDir "$SMPROGRAMS\Patchnest Agent"
  Delete "$INSTDIR\run-windows.ps1"
  Delete "$INSTDIR\install-windows.ps1"
  Delete "$INSTDIR\uninstall-windows.ps1"
  Delete "$INSTDIR\LICENSE.txt"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"
  DeleteRegKey HKLM "Software\Microsoft\Windows\CurrentVersion\Uninstall\Patchnest Agent"
SectionEnd
