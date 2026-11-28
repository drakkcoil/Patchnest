param(
    [Parameter(Mandatory = $true)][string]$BinaryPath,
    [Parameter(Mandatory = $true)][string]$ServerUrl,
    [Parameter(Mandatory = $true)][string[]]$Networks,
    [string]$Name = $env:COMPUTERNAME
)

$ErrorActionPreference = 'Stop'
$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw 'Run PowerShell as Administrator.'
}

$sourceBinary = (Resolve-Path $BinaryPath).Path
$installDir = Join-Path $env:ProgramFiles 'Patchnest Agent'
$dataDir = Join-Path $env:ProgramData 'Patchnest Agent'
$installBinary = Join-Path $installDir 'patchnest-agent.exe'
$configPath = Join-Path $dataDir 'config.json'
$statePath = Join-Path $dataDir 'state.json'
New-Item -ItemType Directory -Force -Path $installDir, $dataDir | Out-Null
$existingTask = Get-ScheduledTask -TaskName 'Patchnest Agent' -ErrorAction SilentlyContinue
if ($existingTask) { Stop-ScheduledTask -TaskName 'Patchnest Agent' -ErrorAction SilentlyContinue }
if ($sourceBinary -ne $installBinary) { Copy-Item -Force $sourceBinary $installBinary }

# Local Service can read configuration and write its token; ordinary users cannot.
& icacls $dataDir /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' '*S-1-5-19:(OI)(CI)M' /T | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'Could not protect the agent data directory ACL.' }

if (-not (Test-Path $configPath)) {
    $config = @{
        server_url = $ServerUrl
        name = $Name
        networks = $Networks
        state_file = $statePath
    }
    $json = $config | ConvertTo-Json -Depth 4
    [System.IO.File]::WriteAllText($configPath, $json, (New-Object System.Text.UTF8Encoding($false)))
}

if (-not (Test-Path $statePath)) {
    $secret = Read-Host 'Patchnest bootstrap key' -AsSecureString
    $pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secret)
    try {
        $env:PATCHNEST_BOOTSTRAP_KEY = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer)
        & $installBinary -config $configPath -once
        if ($LASTEXITCODE -ne 0) { throw 'Agent registration or first scan failed.' }
    }
    finally {
        Remove-Item Env:PATCHNEST_BOOTSTRAP_KEY -ErrorAction SilentlyContinue
        [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer)
    }
}

$action = New-ScheduledTaskAction -Execute $installBinary -Argument ('-config "{0}"' -f $configPath)
$trigger = New-ScheduledTaskTrigger -AtStartup
$taskPrincipal = New-ScheduledTaskPrincipal -UserId 'NT AUTHORITY\LOCAL SERVICE' -LogonType ServiceAccount
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Seconds 0) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
Register-ScheduledTask -TaskName 'Patchnest Agent' -Action $action -Trigger $trigger -Principal $taskPrincipal -Settings $settings -Force | Out-Null
Start-ScheduledTask -TaskName 'Patchnest Agent'
Write-Host 'Patchnest Agent installed and started. Check Task Scheduler for its status.'
