[CmdletBinding()]
param(
    [string]$BinaryPath,
    [string]$ServerUrl,
    [string[]]$Networks,
    [string]$NetworksCsv,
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
$taskName = 'Patchnest Agent'
$installDir = Join-Path $env:ProgramFiles 'Patchnest Agent'
$dataDir = Join-Path $env:ProgramData 'Patchnest Agent'
$binDir = Join-Path $dataDir 'bin'
$installBinary = Join-Path $binDir 'patchnest-agent.exe'
$configPath = Join-Path $dataDir 'config.json'
$statePath = Join-Path $dataDir 'state.json'
$runnerPath = Join-Path $installDir 'run-windows.ps1'

if ($FromEnvironment) {
    $ServerUrl = $env:PATCHNEST_SETUP_SERVER_URL
    $NetworksCsv = $env:PATCHNEST_SETUP_NETWORKS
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
        $uri.Scheme -notin @('https', 'http') -or
        $uri.UserInfo -or $uri.Query -or $uri.Fragment -or $uri.AbsolutePath -ne '/') {
        throw 'Server URL must be an HTTPS origin such as https://patchnest.example.'
    }
    if ($uri.Scheme -eq 'http' -and $uri.Host -notin @('localhost', '127.0.0.1', '::1')) {
        throw 'Use HTTPS for a Patchnest server on another machine.'
    }
    return $uri.GetLeftPart([UriPartial]::Authority)
}

function Parse-Networks([string]$Value) {
    $entries = @($Value -split '[,;\s]+' | Where-Object { $_ })
    if ($entries.Count -eq 0) { throw 'Enter at least one IPv4 CIDR, such as 192.168.1.0/24.' }
    foreach ($entry in $entries) {
        if ($entry -notmatch '^([^/]+)/([0-9]|[12][0-9]|3[0-2])$') { throw "Invalid IPv4 CIDR: $entry" }
        $address = $null
        if (-not [Net.IPAddress]::TryParse($Matches[1], [ref]$address) -or
            $address.AddressFamily -ne [Net.Sockets.AddressFamily]::InterNetwork) {
            throw "Invalid IPv4 CIDR: $entry"
        }
    }
    return @($entries | Select-Object -Unique)
}

function Protect-Paths {
    # The agent account can replace the verified binary and write its token.
    # Interactive users cannot modify the executable, configuration, or state.
    & icacls.exe $dataDir /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' '*S-1-5-19:(OI)(CI)M' /T | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Could not protect the agent data directory.' }
    & icacls.exe $installDir /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' '*S-1-5-19:(OI)(CI)RX' '*S-1-5-32-545:(OI)(CI)RX' /T | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Could not protect the installer directory.' }
    & icacls.exe $configPath /inheritance:r /grant:r '*S-1-5-18:F' '*S-1-5-32-544:F' '*S-1-5-19:R' | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Could not protect the agent configuration.' }
}

function Stop-AgentTask {
    $task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
    if ($task) {
        Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
        for ($attempt = 0; $attempt -lt 40; $attempt++) {
            if ((Get-ScheduledTask -TaskName $taskName).State -ne 'Running') { break }
            Start-Sleep -Milliseconds 250
        }
        if ((Get-ScheduledTask -TaskName $taskName).State -eq 'Running') {
            throw 'The existing Patchnest Agent task did not stop.'
        }
    }
    Get-CimInstance Win32_Process -Filter "Name = 'patchnest-agent.exe'" -ErrorAction SilentlyContinue |
        Where-Object { $_.ExecutablePath -eq $installBinary } |
        ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction Stop }
    $marker = Join-Path $binDir '.updating'
    for ($attempt = 0; $attempt -lt 80 -and (Test-Path -LiteralPath $marker); $attempt++) {
        Start-Sleep -Milliseconds 250
    }
    if (Test-Path -LiteralPath $marker) { throw 'An agent update is still in progress. Retry setup shortly.' }
    return [bool]$task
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
$sourceRunner = Join-Path $PSScriptRoot 'run-windows.ps1'
if (-not (Test-Path -LiteralPath $sourceRunner)) { throw 'run-windows.ps1 must be beside install-windows.ps1.' }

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
if ($existingConfig -and -not $Reconfigure -and -not $NoPrompt) {
    $answer = Read-Host 'Keep existing agent settings? [Y/n]'
    $keepExisting = $answer -notmatch '^[Nn]'
}
if ($keepExisting) {
    $ServerUrl = [string]$existingConfig.server_url
    $Networks = @($existingConfig.networks)
    $Name = [string]$existingConfig.name
    $ScanInterval = [string]$existingConfig.scan_interval
    $Updates = if ($existingUpdateSetting) { 'enabled' } else { 'disabled' }
}
if ([string]::IsNullOrWhiteSpace($ServerUrl)) {
    $ServerUrl = if ($existingConfig) { [string]$existingConfig.server_url } else { 'https://patchnest.example' }
}
$ServerUrl = Assert-ServerUrl (Prompt-Setting 'Patchnest server URL' $ServerUrl)
if ($Networks -and $Networks.Count -gt 0) {
    $networkText = $Networks -join ','
} elseif ($NetworksCsv) {
    $networkText = $NetworksCsv
} elseif ($existingConfig) {
    $networkText = @($existingConfig.networks) -join ','
} else {
    $networkText = '192.168.1.0/24'
}
$Networks = Parse-Networks (Prompt-Setting 'Allowed IPv4 CIDRs (include switch management IPs)' $networkText)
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

New-Item -ItemType Directory -Force -Path $installDir, $dataDir, $binDir | Out-Null
$hadTask = [bool](Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue)
$configBackup = "$configPath.install-backup"
$stateBackup = "$statePath.install-backup"
$binaryBackup = "$installBinary.install-backup"
$backupsCreated = $false
try {
    $null = Stop-AgentTask
    if (Test-Path $configPath) { Copy-Item -LiteralPath $configPath -Destination $configBackup -Force }
    if (Test-Path $statePath) { Copy-Item -LiteralPath $statePath -Destination $stateBackup -Force }
    if (Test-Path $installBinary) { Copy-Item -LiteralPath $installBinary -Destination $binaryBackup -Force }
    $backupsCreated = $true
    if ($sourceBinary -ne $installBinary) { Copy-Item -LiteralPath $sourceBinary -Destination $installBinary -Force }
    if ($sourceRunner -ne $runnerPath) { Copy-Item -LiteralPath $sourceRunner -Destination $runnerPath -Force }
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
    $config['name'] = $Name
    $config['networks'] = @($Networks)
    $config['scan_interval'] = $ScanInterval
    $config['state_file'] = $statePath
    $config['allow_remote_updates'] = ($Updates -eq 'enabled')
    [IO.File]::WriteAllText($configPath, ($config | ConvertTo-Json -Depth 5), [Text.UTF8Encoding]::new($false))
    if ($serverChanged -and (Test-Path $statePath)) { Remove-Item -LiteralPath $statePath -Force }
    Protect-Paths
    if ($needsRegistration) {
        $env:PATCHNEST_BOOTSTRAP_KEY = $bootstrap
        $previousInstallType = $env:PATCHNEST_INSTALL_TYPE
        $env:PATCHNEST_INSTALL_TYPE = 'windows-task'
        try {
            & $installBinary -config $configPath -register-only
            if ($LASTEXITCODE -ne 0) { throw 'Agent enrollment failed. Check the server URL, CIDRs, and site enrollment key.' }
        } finally {
            Remove-Item Env:PATCHNEST_BOOTSTRAP_KEY -ErrorAction SilentlyContinue
            if ($previousInstallType) { $env:PATCHNEST_INSTALL_TYPE = $previousInstallType }
            else { Remove-Item Env:PATCHNEST_INSTALL_TYPE -ErrorAction SilentlyContinue }
        }
    }
    $actionArgument = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "{0}" -AgentBinary "{1}" -ConfigPath "{2}"' -f $runnerPath, $installBinary, $configPath
    $windowsPowerShell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $action = New-ScheduledTaskAction -Execute $windowsPowerShell -Argument $actionArgument
    $trigger = New-ScheduledTaskTrigger -AtStartup
    $taskPrincipal = New-ScheduledTaskPrincipal -UserId 'NT AUTHORITY\LOCAL SERVICE' -LogonType ServiceAccount
    $settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Seconds 0) -MultipleInstances IgnoreNew
    Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Principal $taskPrincipal -Settings $settings -Force | Out-Null
    Start-ScheduledTask -TaskName $taskName
    Remove-Item -LiteralPath $configBackup, $stateBackup, $binaryBackup -Force -ErrorAction SilentlyContinue
    Write-Host "Patchnest Agent installed. Task Scheduler runs '$taskName' as Local Service."
    Write-Host "Configured networks: $($Networks -join ', ')"
    Write-Host "Web updates: $Updates"
} catch {
    if ($backupsCreated) {
        if (Test-Path $configBackup) { Copy-Item -LiteralPath $configBackup -Destination $configPath -Force }
        if (Test-Path $stateBackup) { Copy-Item -LiteralPath $stateBackup -Destination $statePath -Force }
        if (Test-Path $binaryBackup) { Copy-Item -LiteralPath $binaryBackup -Destination $installBinary -Force }
    }
    if ($hadTask) { Start-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue }
    throw
} finally {
    $bootstrap = $null
    Remove-Item Env:PATCHNEST_BOOTSTRAP_KEY -ErrorAction SilentlyContinue
}
