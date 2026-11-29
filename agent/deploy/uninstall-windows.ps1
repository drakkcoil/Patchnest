[CmdletBinding()]
param([switch]$PurgeData)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = [Security.Principal.WindowsPrincipal]::new($identity)
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw 'Run the uninstaller as an administrator.'
}

$serviceName = 'PatchnestAgent'
$service = Get-Service -Name $serviceName -ErrorAction SilentlyContinue
if ($service) {
    $stopRequested = $false
    for ($attempt = 0; $attempt -lt 120; $attempt++) {
        $status = (Get-Service -Name $serviceName).Status
        if ($status -eq 'Stopped') { break }
        if ($status -in @('Running', 'Paused') -and -not $stopRequested) {
            Stop-Service -Name $serviceName -ErrorAction Stop
            $stopRequested = $true
        }
        Start-Sleep -Milliseconds 250
    }
    if ((Get-Service -Name $serviceName).Status -ne 'Stopped') {
        throw 'The Patchnest Agent service did not stop.'
    }
    & sc.exe delete $serviceName | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Could not remove the Patchnest Agent service.' }
}

# Remove the v0.4.0 startup task as well when upgrading or uninstalling it.
$legacyTaskName = 'Patchnest Agent'
$task = Get-ScheduledTask -TaskName $legacyTaskName -ErrorAction SilentlyContinue
if ($task) {
    Stop-ScheduledTask -TaskName $legacyTaskName -ErrorAction SilentlyContinue
    for ($attempt = 0; $attempt -lt 40; $attempt++) {
        if ((Get-ScheduledTask -TaskName $legacyTaskName).State -ne 'Running') { break }
        Start-Sleep -Milliseconds 250
    }
    if ((Get-ScheduledTask -TaskName $legacyTaskName).State -eq 'Running') {
        throw 'The legacy Patchnest Agent task did not stop.'
    }
    Unregister-ScheduledTask -TaskName $legacyTaskName -Confirm:$false
}

$dataDir = Join-Path $env:ProgramData 'Patchnest Agent'
$installBinary = Join-Path $dataDir 'bin\patchnest-agent.exe'
Get-CimInstance Win32_Process -Filter "Name = 'patchnest-agent.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.ExecutablePath -eq $installBinary } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction Stop }
$markerPath = Join-Path $dataDir 'bin\.updating'
for ($attempt = 0; $attempt -lt 480 -and (Test-Path -LiteralPath $markerPath); $attempt++) {
    Start-Sleep -Milliseconds 250
}
if (Test-Path -LiteralPath $markerPath) { throw 'An agent update is still in progress. Retry uninstall shortly.' }
if ($PurgeData) {
    if (Test-Path -LiteralPath $dataDir) { Remove-Item -LiteralPath $dataDir -Recurse -Force }
} else {
    $binDir = Join-Path $dataDir 'bin'
    if (Test-Path -LiteralPath $binDir) { Remove-Item -LiteralPath $binDir -Recurse -Force }
}
