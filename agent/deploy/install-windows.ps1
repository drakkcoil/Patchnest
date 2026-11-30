[CmdletBinding()]
param(
    [string]$BinaryPath,
    [string]$ServerUrl,
    [string]$CACertFile,
    [string[]]$Networks,
    [string]$NetworksCsv,
    [string]$MaxHosts,
    [string]$Name,
    [string]$ScanInterval,
    [ValidateSet('enabled', 'disabled')][string]$Updates,
    [switch]$FromEnvironment,
    [switch]$KeepExisting,
    [switch]$NoPrompt,
    [switch]$Reconfigure
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$serviceName = 'PatchnestAgent'
$legacyTaskName = 'Patchnest Agent'
$installDir = Join-Path $env:ProgramFiles 'Patchnest Agent'
$dataDir = Join-Path $env:ProgramData 'Patchnest Agent'
$binDir = Join-Path $dataDir 'bin'
$installBinary = Join-Path $binDir 'patchnest-agent.exe'
$configPath = Join-Path $dataDir 'config.json'
$statePath = Join-Path $dataDir 'state.json'
$runnerPath = Join-Path $installDir 'run-windows.ps1'
$licensePath = Join-Path $installDir 'LICENSE.txt'
$installedCACert = Join-Path $dataDir 'server-ca.pem'
$versionSyncScript = Join-Path $installDir 'sync-version-windows.ps1'
$versionSyncTaskName = 'Patchnest Agent version sync'

if ($FromEnvironment) {
    $ServerUrl = $env:PATCHNEST_SETUP_SERVER_URL
    $CACertFile = $env:PATCHNEST_SETUP_CA_CERT_FILE
    $NetworksCsv = $env:PATCHNEST_SETUP_NETWORKS
    $MaxHosts = $env:PATCHNEST_SETUP_MAX_HOSTS
    $Name = $env:PATCHNEST_SETUP_NAME
    $ScanInterval = $env:PATCHNEST_SETUP_INTERVAL
    $Updates = $env:PATCHNEST_SETUP_UPDATES
}

function Prompt-Setting([string]$Label, [string]$Current) {
    if ($NoPrompt) { return $Current }
    $answer = Read-Host "$Label [$Current]"
    if ([string]::IsNullOrWhiteSpace($answer)) { return $Current }
    return $answer.Trim()
}

function Assert-ServerUrl([string]$Value) {
    $uri = $null
    if (-not [Uri]::TryCreate($Value, [UriKind]::Absolute, [ref]$uri) -or
        $uri.Scheme -ne 'https' -or
        $uri.UserInfo -or $uri.Query -or $uri.Fragment -or $uri.AbsolutePath -ne '/') {
        throw 'Server URL must be an HTTPS origin such as https://patchnest.example.'
    }
    return $uri.GetLeftPart([UriPartial]::Authority)
}

function Resolve-KeptSetting([string]$Requested, [string]$Existing, [string]$Placeholder = '') {
    # The wizard sends placeholders for untouched fields. A real URL or a
    # selected certificate must win over an existing configuration on retry.
    if (-not [string]::IsNullOrWhiteSpace($Requested) -and $Requested -ne $Placeholder) {
        return $Requested
    }
    return $Existing
}

function Parse-Networks([string]$Value) {
    $entries = @(($Value -replace '\s*-\s*', '-') -split '[,;\s]+' | Where-Object { $_ })
    if ($entries.Count -eq 0) {
        throw 'Enter an IPv4 CIDR, inclusive range, or host, such as 10.1.0.0/16, 10.1.5.10-10.1.5.50, or 10.1.5.90.'
    }
    foreach ($entry in $entries) {
        if ($entry.Contains('-')) {
            if ($entry -notmatch '^([^-]+)-([^-]+)$') {
                throw "Invalid IPv4 range '$entry'. Use start-end, for example 10.1.5.10-10.1.5.50."
            }
            $first = $Matches[1]
            $last = $Matches[2]
            $endpointNumbers = @()
            foreach ($endpoint in @($first, $last)) {
                if ($endpoint -notmatch '^(?:0|[1-9][0-9]{0,2})(?:\.(?:0|[1-9][0-9]{0,2})){3}$') {
                    throw "Invalid IPv4 range '$entry'. Both endpoints must be full IPv4 addresses."
                }
                $number = [uint64]0
                foreach ($octet in $endpoint.Split('.')) {
                    if ([int]$octet -gt 255) { throw "Invalid IPv4 range '$entry'. Each octet must be 0 to 255." }
                    $number = $number * 256 + [uint64]$octet
                }
                $endpointNumbers += $number
            }
            if ($endpointNumbers[0] -gt $endpointNumbers[1]) {
                throw "IPv4 range '$entry' is reversed; the start must be before or equal to the end."
            }
            continue
        }
        if (-not $entry.Contains('/')) {
            if ($entry -notmatch '^(?:0|[1-9][0-9]{0,2})(?:\.(?:0|[1-9][0-9]{0,2})){3}$') {
                throw "Invalid IPv4 host '$entry'. Use a full address, for example 10.1.5.90."
            }
            foreach ($octet in $entry.Split('.')) {
                if ([int]$octet -gt 255) {
                    throw "Invalid IPv4 host '$entry'. Each octet must be 0 to 255."
                }
            }
            continue
        }
        if ($entry -notmatch '^([^/]+)/([0-9]|[12][0-9]|3[0-2])$') {
            throw "Invalid IPv4 CIDR '$entry'. Use address/prefix, for example 10.1.0.0/16."
        }
        $addressText = $Matches[1]
        if ($addressText -notmatch '^(?:0|[1-9][0-9]{0,2})(?:\.(?:0|[1-9][0-9]{0,2})){3}$') {
            throw "Invalid IPv4 CIDR '$entry'. Use a full IPv4 address."
        }
        foreach ($octet in $addressText.Split('.')) {
            if ([int]$octet -gt 255) {
                throw "Invalid IPv4 CIDR '$entry'. Each octet must be 0 to 255."
            }
        }
    }
    return @($entries | Select-Object -Unique)
}

function Invoke-AgentForInstall([string[]]$Arguments, [string]$FailureSummary, [string]$Secret) {
    # Windows PowerShell 5.1 turns redirected native stderr into error records.
    # Capture it with Continue so the agent's actual HTTP/TLS error survives.
    $previousPreference = $ErrorActionPreference
    try {
        $ErrorActionPreference = 'Continue'
        $output = @(& $installBinary @Arguments 2>&1)
        $exitCode = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $previousPreference
    }
    $safeLines = @(
        foreach ($item in $output) {
            $line = ([string]$item).Trim()
            if ($Secret) { $line = $line.Replace($Secret, '[redacted]') }
            if ($line) { $line }
        }
    )
    if ($exitCode -ne 0) {
        $agentLines = @($safeLines | Where-Object { $_ -like '*patchnest-agent:*' })
        $detail = if ($agentLines.Count) { $agentLines[-1] }
                  elseif ($safeLines.Count) { $safeLines[-1] }
                  else { "Agent exited with code $exitCode." }
        throw "$FailureSummary $detail"
    }
    foreach ($line in $safeLines) { Write-Host $line }
}

function Install-LicenseCopy {
    # NSIS embeds LICENSE.txt. A standalone script accepts LICENSE beside it
    # or from the source checkout; neither path requires network access.
    if (Test-Path -LiteralPath $licensePath) { return }
    foreach ($candidate in @((Join-Path $PSScriptRoot 'LICENSE'),
            (Join-Path $PSScriptRoot '..\..\LICENSE'))) {
        if (Test-Path -LiteralPath $candidate) {
            $header = (Get-Content -LiteralPath $candidate -TotalCount 2) -join "`n"
            if ($header -notmatch 'GNU AFFERO GENERAL PUBLIC LICENSE') { continue }
            Copy-Item -LiteralPath $candidate -Destination $licensePath -Force
            return
        }
    }
    if (-not (Test-Path -LiteralPath $licensePath)) {
        Write-Warning 'No local LICENSE was supplied. GNU AGPLv3 text is at https://github.com/drakkcoil/Patchnest/blob/main/LICENSE.'
    }
}

function Install-VersionSyncScript {
    # Runs as SYSTEM. The Local Service agent can rewrite its version file,
    # so the script accepts only a version string and changes only that value.
    $script = @'
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$uninstallKey = 'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\Patchnest Agent'
$versionFile = Join-Path $env:ProgramData 'Patchnest Agent\agent-version.txt'
if (-not (Test-Path -LiteralPath $uninstallKey)) { exit 0 }
$file = Get-Item -LiteralPath $versionFile -Force
if ($file -isnot [IO.FileInfo] -or $file.Length -gt 64 -or
    ($file.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Unexpected agent version file.' }
$version = [IO.File]::ReadAllText($file.FullName).Trim()
if ($version -cnotmatch '^[0-9]{1,9}\.[0-9]{1,9}\.[0-9]{1,9}(-[0-9A-Za-z.]{1,40})?$') { throw 'Invalid agent version.' }
$current = (Get-ItemProperty -LiteralPath $uninstallKey).PSObject.Properties['DisplayVersion']
if (-not $current -or $current.Value -ne $version) {
    Set-ItemProperty -LiteralPath $uninstallKey -Name DisplayVersion -Value $version
}
'@
    [IO.File]::WriteAllText($versionSyncScript, $script, [Text.UTF8Encoding]::new($false))
}

function Register-VersionSyncTask {
    # Managed updates replace only the executable, while Installed apps shows
    # the DisplayVersion written by setup. The agent starts this task after
    # each service start; it may run the task but cannot change it.
    $powershell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $action = New-ScheduledTaskAction -Execute $powershell `
        -Argument ('-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "{0}"' -f $versionSyncScript)
    $principal = New-ScheduledTaskPrincipal -UserId 'NT AUTHORITY\SYSTEM' -LogonType ServiceAccount -RunLevel Highest
    $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
        -ExecutionTimeLimit (New-TimeSpan -Minutes 1) -MultipleInstances Queue
    Register-ScheduledTask -TaskName $versionSyncTaskName -Action $action -Principal $principal `
        -Settings $settings -Force | Out-Null
    $scheduler = New-Object -ComObject Schedule.Service
    $scheduler.Connect()
    $scheduler.GetFolder('\').GetTask($versionSyncTaskName).SetSecurityDescriptor(
        'D:P(A;;FA;;;SY)(A;;FA;;;BA)(A;;FRFX;;;LS)', 0)
}

function Protect-Paths {
    # The agent account can replace the verified binary and write its token.
    # Interactive users cannot modify the executable, configuration, or state.
    # Apply plain ACEs to existing files first. OI/CI ACEs on files can leave
    # them with no effective access after inherited ACEs are removed.
    $dataFiles = @(Get-ChildItem -LiteralPath $dataDir -File -Recurse -Force)
    foreach ($file in $dataFiles) {
        $serviceGrant = if ($file.FullName -ieq $configPath) { '*S-1-5-19:R' } else { '*S-1-5-19:M' }
        & icacls.exe $file.FullName /inheritance:r /grant:r '*S-1-5-18:F' '*S-1-5-32-544:F' $serviceGrant | Out-Null
        if ($LASTEXITCODE -ne 0) { throw "Could not protect '$($file.FullName)'." }
    }
    $installFiles = @(Get-ChildItem -LiteralPath $installDir -File -Recurse -Force)
    foreach ($file in $installFiles) {
        & icacls.exe $file.FullName /inheritance:r /grant:r '*S-1-5-18:F' '*S-1-5-32-544:F' '*S-1-5-19:RX' '*S-1-5-32-545:RX' | Out-Null
        if ($LASTEXITCODE -ne 0) { throw "Could not protect '$($file.FullName)'." }
    }
    $dataDirectories = @(Get-ChildItem -LiteralPath $dataDir -Directory -Recurse -Force |
        Select-Object -ExpandProperty FullName)
    $dataDirectories += $dataDir
    foreach ($directory in $dataDirectories) {
        & icacls.exe $directory /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' '*S-1-5-19:(OI)(CI)M' | Out-Null
        if ($LASTEXITCODE -ne 0) { throw "Could not protect '$directory'." }
    }
    $installDirectories = @(Get-ChildItem -LiteralPath $installDir -Directory -Recurse -Force |
        Select-Object -ExpandProperty FullName)
    $installDirectories += $installDir
    foreach ($directory in $installDirectories) {
        & icacls.exe $directory /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' '*S-1-5-19:(OI)(CI)RX' '*S-1-5-32-545:(OI)(CI)RX' | Out-Null
        if ($LASTEXITCODE -ne 0) { throw "Could not protect '$directory'." }
    }
    foreach ($file in $dataFiles) {
        Assert-FileGrant $file.FullName 'S-1-5-18' ([Security.AccessControl.FileSystemRights]::FullControl)
        Assert-FileGrant $file.FullName 'S-1-5-32-544' ([Security.AccessControl.FileSystemRights]::FullControl)
        $serviceRights = if ($file.FullName -ieq $configPath) {
            [Security.AccessControl.FileSystemRights]::Read
        } else {
            [Security.AccessControl.FileSystemRights]::Modify
        }
        Assert-FileGrant $file.FullName 'S-1-5-19' $serviceRights
    }
    foreach ($file in $installFiles) {
        Assert-FileGrant $file.FullName 'S-1-5-18' ([Security.AccessControl.FileSystemRights]::FullControl)
        Assert-FileGrant $file.FullName 'S-1-5-32-544' ([Security.AccessControl.FileSystemRights]::FullControl)
        Assert-FileGrant $file.FullName 'S-1-5-19' ([Security.AccessControl.FileSystemRights]::ReadAndExecute)
        Assert-FileGrant $file.FullName 'S-1-5-32-545' ([Security.AccessControl.FileSystemRights]::ReadAndExecute)
    }
}

function Assert-FileGrant([string]$Path, [string]$Sid, [Security.AccessControl.FileSystemRights]$Rights) {
    $rules = (Get-Acl -LiteralPath $Path).GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])
    foreach ($rule in $rules) {
        if ($rule.IdentityReference.Value -eq $Sid -and
            $rule.AccessControlType -eq [Security.AccessControl.AccessControlType]::Allow -and
            ($rule.FileSystemRights -band $Rights) -eq $Rights) { return }
    }
    throw "The required file permission for $Sid was not applied to '$Path'."
}

function Wait-ForUpdateMarker {
    $marker = Join-Path $binDir '.updating'
    for ($attempt = 0; $attempt -lt 480 -and (Test-Path -LiteralPath $marker); $attempt++) {
        Start-Sleep -Milliseconds 250
    }
    if (Test-Path -LiteralPath $marker) { throw 'An agent update is still in progress. Retry setup shortly.' }
}

function Stop-AgentService {
    $service = Get-Service -Name $serviceName -ErrorAction SilentlyContinue
    if (-not $service) { return }
    $stopRequested = $false
    for ($attempt = 0; $attempt -lt 120; $attempt++) {
        $status = (Get-Service -Name $serviceName).Status
        if ($status -eq 'Stopped') { return }
        if ($status -in @('Running', 'Paused') -and -not $stopRequested) {
            Stop-Service -Name $serviceName -ErrorAction Stop
            $stopRequested = $true
        }
        Start-Sleep -Milliseconds 250
    }
    throw 'The existing Patchnest Agent service did not stop.'
}

function Stop-LegacyTask {
    $task = Get-ScheduledTask -TaskName $legacyTaskName -ErrorAction SilentlyContinue
    if ($task) {
        Stop-ScheduledTask -TaskName $legacyTaskName -ErrorAction SilentlyContinue
        for ($attempt = 0; $attempt -lt 40; $attempt++) {
            if ((Get-ScheduledTask -TaskName $legacyTaskName).State -ne 'Running') { break }
            Start-Sleep -Milliseconds 250
        }
        if ((Get-ScheduledTask -TaskName $legacyTaskName).State -eq 'Running') {
            throw 'The existing Patchnest Agent task did not stop.'
        }
    }
}

function Stop-LeftoverAgentProcess {
    Get-CimInstance Win32_Process -Filter "Name = 'patchnest-agent.exe'" -ErrorAction SilentlyContinue |
        Where-Object { $_.ExecutablePath -eq $installBinary } |
        ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction Stop }
}

function Get-AgentImagePath {
    # SCM stores the full command line, including these inner quotes.
    return ('"{0}" -config "{1}"' -f $installBinary, $configPath)
}

function Assert-ExistingAgentService {
    $existing = Get-CimInstance -ClassName Win32_Service -Filter "Name = '$serviceName'" -ErrorAction Stop
    if ($existing -and $existing.PathName.Trim() -ine (Get-AgentImagePath)) {
        throw "A service named '$serviceName' already exists with a different executable or configuration path. Remove or repair that service before installing Patchnest Agent."
    }
}

function Configure-AgentService {
    $imagePath = Get-AgentImagePath
    if (Get-Service -Name $serviceName -ErrorAction SilentlyContinue) {
        # Keep the existing account, startup mode, and recovery settings on upgrades.
        # No SCM configuration is changed, so file rollback restores the prior service.
        Assert-ExistingAgentService
        return
    }
    # WMI passes PathName as a string directly. PowerShell 5.1's sc.exe native
    # argument quoting can otherwise strip the quotes around paths with spaces.
    $created = Invoke-CimMethod -ClassName Win32_Service -MethodName Create -Arguments @{
        Name = $serviceName
        DisplayName = 'Patchnest Agent'
        PathName = $imagePath
        ServiceType = [byte]16
        ErrorControl = [byte]1
        StartMode = 'Automatic'
        DesktopInteract = $false
        StartName = 'NT AUTHORITY\LocalService'
        StartPassword = ''
    } -ErrorAction Stop
    if ($created.ReturnValue -ne 0) { throw "Could not create the Patchnest Agent service (Win32 error $($created.ReturnValue))." }
    $script:serviceCreated = $true
    Assert-ExistingAgentService
    & sc.exe description $serviceName 'Patchnest local network discovery agent' | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Could not describe the Patchnest Agent service.' }
    & sc.exe failure $serviceName 'reset=' '86400' 'actions=' 'restart/90000/restart/90000/restart/90000' | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Could not configure Patchnest Agent recovery.' }
    & sc.exe failureflag $serviceName '1' | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Could not enable Patchnest Agent recovery after updates.' }
}

function Start-AgentService {
    if ((Get-Service -Name $serviceName).Status -ne 'Running') {
        Start-Service -Name $serviceName -ErrorAction Stop
    }
    for ($attempt = 0; $attempt -lt 120; $attempt++) {
        if ((Get-Service -Name $serviceName).Status -eq 'Running') {
            Start-Sleep -Seconds 2
            if ((Get-Service -Name $serviceName).Status -eq 'Running') { return }
            throw 'The Patchnest Agent service stopped shortly after starting.'
        }
        Start-Sleep -Milliseconds 250
    }
    throw 'The Patchnest Agent service did not reach the Running state.'
}

$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = [Security.Principal.WindowsPrincipal]::new($identity)
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw 'Run the Patchnest installer from an elevated PowerShell window.'
}
if ([string]::IsNullOrWhiteSpace($BinaryPath)) {
    if ($NoPrompt) { throw 'BinaryPath is required.' }
    $BinaryPath = Read-Host 'Path to patchnest-agent-windows binary'
}
$sourceBinary = (Resolve-Path -LiteralPath $BinaryPath).Path

$existingConfig = $null
if (Test-Path -LiteralPath $configPath) {
    $existingConfig = Get-Content -LiteralPath $configPath -Raw | ConvertFrom-Json
}
$existingUpdateSetting = $false
if ($existingConfig -and $existingConfig.PSObject.Properties['allow_remote_updates']) {
    $existingUpdateSetting = [bool]$existingConfig.allow_remote_updates
}
$keepExisting = [bool]$KeepExisting
if ($KeepExisting -and -not $existingConfig) { throw 'No existing Patchnest Agent configuration was found.' }
if ($KeepExisting -and -not (Test-Path -LiteralPath $statePath)) {
    throw 'No completed agent enrollment was found. Enter the corrected server URL and site enrollment key to retry setup.'
}
if ($existingConfig -and -not $Reconfigure -and -not $NoPrompt) {
    $answer = Read-Host 'Keep existing agent settings? [Y/n]'
    $keepExisting = $answer -notmatch '^[Nn]'
}
if ($keepExisting) {
    $ServerUrl = Resolve-KeptSetting $ServerUrl ([string]$existingConfig.server_url) 'https://'
    $existingCACertFile = if ($existingConfig.PSObject.Properties['ca_cert_file']) { [string]$existingConfig.ca_cert_file } else { '' }
    $CACertFile = Resolve-KeptSetting $CACertFile $existingCACertFile
    $Networks = @($existingConfig.networks)
    $MaxHosts = if ($existingConfig.PSObject.Properties['max_hosts']) { [string]$existingConfig.max_hosts } else { '1024' }
    $Name = [string]$existingConfig.name
    $ScanInterval = [string]$existingConfig.scan_interval
    $Updates = if ($existingUpdateSetting) { 'enabled' } else { 'disabled' }
}
if ([string]::IsNullOrWhiteSpace($ServerUrl)) {
    $ServerUrl = if ($existingConfig) { [string]$existingConfig.server_url } else { 'https://patchnest.example' }
}
$ServerUrl = Assert-ServerUrl (Prompt-Setting 'Patchnest server URL' $ServerUrl)
$CACertFile = Prompt-Setting 'Private CA certificate PEM file (optional)' $CACertFile
if ($CACertFile) {
    if (-not [IO.File]::Exists($CACertFile)) { throw "CA certificate file not found: $CACertFile" }
    $CACertFile = (Resolve-Path -LiteralPath $CACertFile).Path
}
if ($Networks -and $Networks.Count -gt 0) {
    $networkText = $Networks -join ','
} elseif ($NetworksCsv) {
    $networkText = $NetworksCsv
} elseif ($existingConfig) {
    $networkText = @($existingConfig.networks) -join ','
} else {
    $networkText = '192.168.1.0/24'
}
$Networks = Parse-Networks (Prompt-Setting 'Authorized IPv4 CIDRs, ranges, or individual IPs' $networkText)
if ([string]::IsNullOrWhiteSpace($MaxHosts)) {
    $MaxHosts = if ($existingConfig -and $existingConfig.PSObject.Properties['max_hosts']) {
        [string]$existingConfig.max_hosts
    } else { '1024' }
}
$MaxHosts = Prompt-Setting 'Addresses per scan (1-4096)' $MaxHosts
$maxHostsValue = 0
if (-not [int]::TryParse($MaxHosts, [ref]$maxHostsValue) -or $maxHostsValue -lt 1 -or $maxHostsValue -gt 4096) {
    throw 'Addresses per scan must be a whole number from 1 to 4,096.'
}
if ([string]::IsNullOrWhiteSpace($Name)) {
    $Name = if ($existingConfig) { [string]$existingConfig.name } else { $env:COMPUTERNAME }
}
$Name = Prompt-Setting 'Agent name' $Name
if ([string]::IsNullOrWhiteSpace($Name) -or $Name.Length -gt 120) {
    throw 'Agent name must contain 1 to 120 characters.'
}
if ([string]::IsNullOrWhiteSpace($ScanInterval)) {
    $ScanInterval = if ($existingConfig -and $existingConfig.scan_interval) { [string]$existingConfig.scan_interval } else { '15m' }
}
$ScanInterval = Prompt-Setting 'Scan interval (for example 15m or 1h)' $ScanInterval
if ($ScanInterval -notmatch '^([1-9][0-9]*)(m|h)$') {
    throw 'Scan interval must be at least 1m, for example 15m or 1h.'
}
if (-not $Updates) {
    $Updates = if ($existingConfig -and -not $existingUpdateSetting) { 'disabled' } else { 'enabled' }
}
if (-not $NoPrompt -and -not $keepExisting) {
    $answer = Read-Host 'Allow verified updates from the Patchnest web app? [Y/n]'
    if ($answer -match '^[Nn]') { $Updates = 'disabled' }
}

$previousServer = if ($existingConfig) { [string]$existingConfig.server_url } else { '' }
$serverChanged = $previousServer -and ($previousServer.TrimEnd('/') -ne $ServerUrl.TrimEnd('/'))
$needsRegistration = -not (Test-Path -LiteralPath $statePath) -or $serverChanged
$bootstrap = $env:PATCHNEST_BOOTSTRAP_KEY
if ($needsRegistration -and [string]::IsNullOrWhiteSpace($bootstrap)) {
    if ($NoPrompt) { throw 'A site enrollment key in PATCHNEST_BOOTSTRAP_KEY is required for first enrollment.' }
    $secret = Read-Host 'Site enrollment key from Patchnest Sites' -AsSecureString
    $pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secret)
    try { $bootstrap = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer) }
    finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer) }
}

$hadConfig = Test-Path -LiteralPath $configPath
New-Item -ItemType Directory -Force -Path $installDir, $dataDir, $binDir | Out-Null
$hadService = [bool](Get-Service -Name $serviceName -ErrorAction SilentlyContinue)
$hadTask = [bool](Get-ScheduledTask -TaskName $legacyTaskName -ErrorAction SilentlyContinue)
$hadVersionSyncTask = [bool](Get-ScheduledTask -TaskName $versionSyncTaskName -ErrorAction SilentlyContinue)
$hadServiceRunning = $hadService -and (Get-Service -Name $serviceName).Status -eq 'Running'
$hadTaskRunning = $hadTask -and (Get-ScheduledTask -TaskName $legacyTaskName).State -eq 'Running'
$serviceCreated = $false
$configBackup = "$configPath.install-backup"
$stateBackup = "$statePath.install-backup"
$binaryBackup = "$installBinary.install-backup"
$caBackup = "$installedCACert.install-backup"
$backupsCreated = $false
$installStage = 'check for an existing installation'
try {
    Write-Host "Install: $installStage"
    if ($hadService) { Assert-ExistingAgentService }
    Wait-ForUpdateMarker

    $installStage = 'stop existing agent runners'
    Write-Host "Install: $installStage"
    Stop-AgentService
    Stop-LegacyTask
    Stop-LeftoverAgentProcess
    Wait-ForUpdateMarker

    $installStage = 'back up agent files'
    Write-Host "Install: $installStage"
    if (Test-Path $configPath) { Copy-Item -LiteralPath $configPath -Destination $configBackup -Force }
    if (Test-Path $statePath) { Copy-Item -LiteralPath $statePath -Destination $stateBackup -Force }
    if (Test-Path $installBinary) { Copy-Item -LiteralPath $installBinary -Destination $binaryBackup -Force }
    if (Test-Path $installedCACert) { Copy-Item -LiteralPath $installedCACert -Destination $caBackup -Force }
    $backupsCreated = $true

    $installStage = 'copy agent executable'
    Write-Host "Install: $installStage"
    if ($sourceBinary -ne $installBinary) { Copy-Item -LiteralPath $sourceBinary -Destination $installBinary -Force }
    if ($CACertFile -and $CACertFile -ine $installedCACert) {
        Copy-Item -LiteralPath $CACertFile -Destination $installedCACert -Force
    }
    Install-LicenseCopy
    Install-VersionSyncScript
    # Keep advanced discovery and scan settings when reinstalling. The Go
    # decoder rejects unknown fields, so only carry forward supported keys.
    $config = [ordered]@{}
    if ($existingConfig) {
        foreach ($property in $existingConfig.PSObject.Properties) {
            if ($property.Name -in @('ports', 'dial_timeout', 'concurrency', 'max_hosts',
                    'allow_public_cidrs', 'update_check_interval')) {
                $config[$property.Name] = $property.Value
            }
        }
    }
    $config['server_url'] = $ServerUrl
    if ($CACertFile) { $config['ca_cert_file'] = $installedCACert }
    $config['name'] = $Name
    $config['networks'] = @($Networks)
    $config['max_hosts'] = $maxHostsValue
    $config['scan_interval'] = $ScanInterval
    $config['state_file'] = $statePath
    $config['allow_remote_updates'] = ($Updates -eq 'enabled')

    $installStage = 'write agent configuration'
    Write-Host "Install: $installStage"
    [IO.File]::WriteAllText($configPath, ($config | ConvertTo-Json -Depth 5), [Text.UTF8Encoding]::new($false))
    if ($serverChanged -and (Test-Path $statePath)) { Remove-Item -LiteralPath $statePath -Force }
    Write-Host "Install: connect to Patchnest at $ServerUrl"

    $installStage = 'protect agent files'
    Write-Host "Install: $installStage"
    Protect-Paths
    $installStage = 'validate agent configuration'
    Write-Host "Install: $installStage"
    Invoke-AgentForInstall -Arguments @('-config', $configPath, '-check-config') `
        -FailureSummary 'Agent configuration validation failed:' -Secret $bootstrap
    if ($needsRegistration) {
        $installStage = 'enroll agent with site'
        Write-Host "Install: $installStage"
        $env:PATCHNEST_BOOTSTRAP_KEY = $bootstrap
        $previousInstallType = $env:PATCHNEST_INSTALL_TYPE
        $env:PATCHNEST_INSTALL_TYPE = 'windows-service'
        try {
            Invoke-AgentForInstall -Arguments @('-config', $configPath, '-register-only') `
                -FailureSummary 'Agent setup could not complete:' -Secret $bootstrap
        } finally {
            Remove-Item Env:PATCHNEST_BOOTSTRAP_KEY -ErrorAction SilentlyContinue
            if ($previousInstallType) { $env:PATCHNEST_INSTALL_TYPE = $previousInstallType }
            else { Remove-Item Env:PATCHNEST_INSTALL_TYPE -ErrorAction SilentlyContinue }
        }
    }

    $installStage = 'configure Windows service'
    Write-Host "Install: $installStage"
    Configure-AgentService

    $installStage = 'register Installed apps version sync'
    Write-Host "Install: $installStage"
    Register-VersionSyncTask

    $installStage = 'start Windows service'
    Write-Host "Install: $installStage"
    Start-AgentService

    $installStage = 'retire legacy scheduled task'
    Write-Host "Install: $installStage"
    if ($hadTask) { Unregister-ScheduledTask -TaskName $legacyTaskName -Confirm:$false }
    if (Test-Path -LiteralPath $runnerPath) { Remove-Item -LiteralPath $runnerPath -Force -ErrorAction SilentlyContinue }
    Remove-Item -LiteralPath $configBackup, $stateBackup, $binaryBackup, $caBackup -Force -ErrorAction SilentlyContinue
    Write-Host "Patchnest Agent installed. The '$serviceName' Windows service is running."
    Write-Host "Authorized networks: $($Networks -join ', ')"
    Write-Host "Each scan checks at most $maxHostsValue addresses and rotates through larger ranges."
    Write-Host "Web updates: $Updates"
} catch {
    $installError = $_
    Write-Warning "Installation failed during '$installStage': $($installError.Exception.Message)"
    try { Stop-AgentService }
    catch { Write-Warning "Rollback could not stop the service: $($_.Exception.Message)" }
    try { Stop-LeftoverAgentProcess }
    catch { Write-Warning "Rollback could not stop the agent process: $($_.Exception.Message)" }
    if ($serviceCreated) {
        try {
            & sc.exe delete $serviceName | Out-Null
            if ($LASTEXITCODE -ne 0) { throw "sc.exe delete exited with code $LASTEXITCODE" }
        } catch { Write-Warning "Rollback could not delete the new service: $($_.Exception.Message)" }
    }
    if (-not $hadVersionSyncTask -and (Get-ScheduledTask -TaskName $versionSyncTaskName -ErrorAction SilentlyContinue)) {
        try { Unregister-ScheduledTask -TaskName $versionSyncTaskName -Confirm:$false -ErrorAction Stop }
        catch { Write-Warning "Rollback could not remove the version sync task: $($_.Exception.Message)" }
    }
    if ($backupsCreated) {
        if (Test-Path $configBackup) {
            try { Copy-Item -LiteralPath $configBackup -Destination $configPath -Force }
            catch { Write-Warning "Rollback could not restore configuration: $($_.Exception.Message)" }
        } elseif (-not $hadConfig -and (Test-Path -LiteralPath $configPath)) {
            try { Remove-Item -LiteralPath $configPath -Force }
            catch { Write-Warning "Rollback could not remove the new configuration: $($_.Exception.Message)" }
        }
        if (Test-Path $stateBackup) {
            try { Copy-Item -LiteralPath $stateBackup -Destination $statePath -Force }
            catch { Write-Warning "Rollback could not restore registration state: $($_.Exception.Message)" }
        }
        if (Test-Path $binaryBackup) {
            try { Copy-Item -LiteralPath $binaryBackup -Destination $installBinary -Force }
            catch { Write-Warning "Rollback could not restore executable: $($_.Exception.Message)" }
        }
        if (Test-Path $caBackup) {
            try { Copy-Item -LiteralPath $caBackup -Destination $installedCACert -Force }
            catch { Write-Warning "Rollback could not restore CA certificate: $($_.Exception.Message)" }
        } elseif ($CACertFile -and (Test-Path $installedCACert)) {
            Remove-Item -LiteralPath $installedCACert -Force -ErrorAction SilentlyContinue
        }
    }
    if ($hadServiceRunning) {
        try { Start-Service -Name $serviceName -ErrorAction Stop }
        catch { Write-Warning "Rollback could not restart the previous service: $($_.Exception.Message)" }
    }
    if ($hadTaskRunning) {
        try { Start-ScheduledTask -TaskName $legacyTaskName -ErrorAction Stop }
        catch { Write-Warning "Rollback could not restart the previous task: $($_.Exception.Message)" }
    }
    if ($FromEnvironment) {
        # NSIS already shows this log. End with one useful line instead of a
        # PowerShell exception dump that hides the HTTP/TLS diagnosis.
        Write-Host "Setup failed during '$installStage': $($installError.Exception.Message)"
        exit 1
    }
    throw $installError
} finally {
    $bootstrap = $null
    Remove-Item Env:PATCHNEST_BOOTSTRAP_KEY -ErrorAction SilentlyContinue
}
