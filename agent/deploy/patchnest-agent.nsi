; Build from the repository root:
; makensis /DARCH=amd64 /DVERSION=0.5.15 agent/deploy/patchnest-agent.nsi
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
Var MaxHosts
Var AgentName
Var ScanInterval
Var BootstrapKey
Var UpdatesValue
Var KeepExisting
Var ServerUrlInput
Var CACertInput
Var CACertBrowseInput
Var NetworksInput
Var MaxHostsInput
Var AgentNameInput
Var ScanIntervalInput
Var BootstrapInput
Var UpdatesInput
Var KeepInput
Var NativePowerShell
Var InstallExitCode
Var PurgeFlag

Function .onInit
  StrCpy $ServerUrl "https://"
  StrCpy $CACertFile ""
  StrCpy $Networks "192.168.1.0/24"
  StrCpy $MaxHosts "1024"
  ReadEnvStr $AgentName "COMPUTERNAME"
  StrCpy $ScanInterval "15m"
  StrCpy $BootstrapKey ""
  StrCpy $UpdatesValue "enabled"
  StrCpy $KeepExisting "0"
  ; Silent upgrades have no wizard pages to choose Keep existing settings.
  ; Reuse an enrolled configuration and reject first-time silent installs.
  IfSilent 0 initDone
  IfFileExists "$COMMONPROGRAMDATA\Patchnest Agent\config.json" 0 silentNeedsEnrollment
  IfFileExists "$COMMONPROGRAMDATA\Patchnest Agent\state.json" 0 silentNeedsEnrollment
  StrCpy $KeepExisting "1"
  Goto initDone
silentNeedsEnrollment:
  SetErrorLevel 1
  Abort
initDone:
FunctionEnd

Function ConnectionPage
  !insertmacro MUI_HEADER_TEXT "Connect this agent" "Enter your Patchnest server and choose how this computer appears in the app."
  nsDialogs::Create 1018
  Pop $0
  ${If} $0 == error
    Abort
  ${EndIf}

  ${NSD_CreateLabel} 0 0 100% 11u "Patchnest server URL (HTTPS; enter a new URL to switch servers)"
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

  ; A failed first install may leave a config but no enrollment. Never offer
  ; Keep existing settings until both the config and registration are present.
  IfFileExists "$COMMONPROGRAMDATA\Patchnest Agent\config.json" 0 noKeep
  IfFileExists "$COMMONPROGRAMDATA\Patchnest Agent\state.json" showKeep noKeep
showKeep:
    ${NSD_CreateCheckbox} 0 100u 100% 12u "Keep existing discovery and agent settings"
    Pop $KeepInput
    ${NSD_SetState} $KeepInput 1
    ${NSD_CreateLabel} 0 116u 100% 25u "A new server URL or certificate still applies. Changing servers requires a new site enrollment key."
    Pop $0
noKeep:
  nsDialogs::Show
FunctionEnd

Function ConnectionLeave
  ${NSD_GetText} $ServerUrlInput $ServerUrl
  ${NSD_GetText} $AgentNameInput $AgentName
  ${NSD_GetText} $ScanIntervalInput $ScanInterval
  StrCpy $KeepExisting "0"
  IfFileExists "$COMMONPROGRAMDATA\Patchnest Agent\config.json" 0 afterKeep
  IfFileExists "$COMMONPROGRAMDATA\Patchnest Agent\state.json" readKeep afterKeep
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
  ${NSD_CreateText} 0 30u 80% 12u "$CACertFile"
  Pop $CACertInput
  ${NSD_CreateBrowseButton} 82% 30u 18% 12u "&Browse..."
  Pop $CACertBrowseInput
  ${NSD_OnClick} $CACertBrowseInput BrowseCACert
  ${NSD_CreateLabel} 0 54u 100% 40u "Leave blank if your server uses a publicly trusted certificate. For a private certificate, select its public PEM certificate file. The installer stores a copy for the Windows service. Never select a private key."
  Pop $0
  ${If} $KeepExisting == "1"
    ${NSD_CreateLabel} 0 101u 100% 22u "A selected PEM replaces the saved certificate, even when other settings are kept."
    Pop $0
  ${EndIf}
  nsDialogs::Show
FunctionEnd

Function BrowseCACert
  Pop $0 ; button handle from nsDialogs
  ${NSD_GetText} $CACertInput $1
  ${If} $1 == ""
    StrCpy $1 "$DOCUMENTS"
  ${EndIf}
  nsDialogs::SelectFileDialog open "$1" "Certificate files (*.pem;*.crt;*.cer)|*.pem;*.crt;*.cer|PEM files (*.pem)|*.pem"
  Pop $1
  ${If} $1 != ""
    StrCpy $CACertFile "$1"
    ${NSD_SetText} $CACertInput "$1"
  ${EndIf}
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
  !insertmacro MUI_HEADER_TEXT "Choose authorized networks" "Large ranges are scanned in rotating batches, with a bounded number of addresses per pass."
  nsDialogs::Create 1018
  Pop $0
  ${If} $0 == error
    Abort
  ${EndIf}

  ${NSD_CreateLabel} 0 0 100% 11u "IPv4 CIDRs, ranges, or hosts (comma separated)"
  Pop $0
  ${NSD_CreateText} 0 12u 100% 12u "$Networks"
  Pop $NetworksInput

  ${NSD_CreateLabel} 0 30u 100% 26u "Examples: 10.1.0.0/16, 10.1.5.10-10.1.5.50, 10.1.5.90. Include switch IPs; large scopes rotate using the budget below."
  Pop $0

  ${NSD_CreateLabel} 0 59u 40% 11u "Addresses per scan"
  Pop $0
  ${NSD_CreateNumber} 0 71u 38% 12u "$MaxHosts"
  Pop $MaxHostsInput

  ${NSD_CreateLabel} 42% 59u 58% 11u "Site enrollment key (from Sites)"
  Pop $0
  ${NSD_CreatePassword} 42% 71u 58% 12u "$BootstrapKey"
  Pop $BootstrapInput

  ${NSD_CreateCheckbox} 0 91u 100% 12u "Allow verified agent updates from the Patchnest web app"
  Pop $UpdatesInput
  ${NSD_SetState} $UpdatesInput 1
  ${If} $KeepExisting == "1"
    ${NSD_CreateLabel} 0 110u 100% 28u "Network and scan fields stay unchanged. Enter a site key if you changed the server URL."
  ${Else}
    ${NSD_CreateLabel} 0 110u 100% 24u "Windows service. Existing registrations can leave the key blank; set switch discovery in Patchnest."
  ${EndIf}
  Pop $0
  nsDialogs::Show
FunctionEnd

Function DiscoveryLeave
  ${NSD_GetText} $NetworksInput $Networks
  ${NSD_GetText} $MaxHostsInput $MaxHosts
  ${NSD_GetText} $BootstrapInput $BootstrapKey
  ${NSD_GetState} $UpdatesInput $0
  ${If} $0 == 1
    StrCpy $UpdatesValue "enabled"
  ${Else}
    StrCpy $UpdatesValue "disabled"
  ${EndIf}
  ${If} $KeepExisting != "1"
    ${If} $Networks == ""
      MessageBox MB_ICONEXCLAMATION "Enter an IPv4 CIDR, range, or address. Example: 10.1.0.0/16, 10.1.5.10-10.1.5.50, 10.1.5.90."
      Abort
    ${EndIf}
    ${If} $MaxHosts == ""
    ${OrIf} $MaxHosts < 1
    ${OrIf} $MaxHosts > 4096
      MessageBox MB_ICONEXCLAMATION "Addresses per scan must be a number from 1 to 4,096."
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
  System::Call 'kernel32::SetEnvironmentVariableW(w, w)i ("PATCHNEST_SETUP_MAX_HOSTS", "$MaxHosts").r0'
  System::Call 'kernel32::SetEnvironmentVariableW(w, w)i ("PATCHNEST_SETUP_NAME", "$AgentName").r0'
  System::Call 'kernel32::SetEnvironmentVariableW(w, w)i ("PATCHNEST_SETUP_INTERVAL", "$ScanInterval").r0'
  System::Call 'kernel32::SetEnvironmentVariableW(w, w)i ("PATCHNEST_SETUP_UPDATES", "$UpdatesValue").r0'
  System::Call 'kernel32::SetEnvironmentVariableW(w, w)i ("PATCHNEST_BOOTSTRAP_KEY", "$BootstrapKey").r0'
  ${If} $KeepExisting == "1"
    nsExec::ExecToLog '"$NativePowerShell" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$INSTDIR\install-windows.ps1" -BinaryPath "$PLUGINSDIR\patchnest-agent.exe" -FromEnvironment -NoPrompt -KeepExisting'
  ${Else}
    nsExec::ExecToLog '"$NativePowerShell" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$INSTDIR\install-windows.ps1" -BinaryPath "$PLUGINSDIR\patchnest-agent.exe" -FromEnvironment -NoPrompt -Reconfigure'
  ${EndIf}
  ; Preserve the PowerShell result before System::Call overwrites $0 with the
  ; success flag from clearing the enrollment key.
  Pop $InstallExitCode
  System::Call 'kernel32::SetEnvironmentVariableW(w, w)i ("PATCHNEST_BOOTSTRAP_KEY", "").r0'
  StrCpy $BootstrapKey ""
  ${If} $InstallExitCode != 0
    SetErrorLevel 1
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
  Delete "$INSTDIR\sync-version-windows.ps1"
  Delete "$INSTDIR\LICENSE.txt"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"
  DeleteRegKey HKLM "Software\Microsoft\Windows\CurrentVersion\Uninstall\Patchnest Agent"
SectionEnd
